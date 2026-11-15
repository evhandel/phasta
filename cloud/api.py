import hashlib
import json
import logging
import os
from contextlib import asynccontextmanager
from typing import Annotated
from uuid import UUID, uuid4

from botocore.exceptions import BotoCoreError, ClientError
from fastapi import FastAPI, Header, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator
from psycopg import OperationalError

from auth import Verifier
from database import connect, migrate
from lap_exchange import decode_lap
from storage import Storage


class ManifestLap(BaseModel):
    model_config = ConfigDict(extra='forbid')
    lap: int = Field(strict=True, gt=0, le=2147483647)
    size: int = Field(strict=True, gt=0, le=256 * 1024)
    sha256: str = Field(pattern=r'^[0-9a-f]{64}$', min_length=64, max_length=64)


class Draft(BaseModel):
    model_config = ConfigDict(extra='forbid')
    request_id: UUID
    configuration_id: str = Field(min_length=1, max_length=128, pattern=r'^[a-z0-9-]+$')
    nickname: str = Field(min_length=1, max_length=64)
    laps: list[ManifestLap] = Field(min_length=1, max_length=32)

    @field_validator('nickname')
    @classmethod
    def public_name(cls, name):
        name = name.strip()
        if not name or not name.isprintable():
            raise ValueError('Enter a printable nickname')
        return name

    @field_validator('laps')
    @classmethod
    def distinct_numbers(cls, laps):
        if len({item.lap for item in laps}) != len(laps):
            raise ValueError('Duplicate lap number')
        return sorted(laps, key=lambda item: item.lap)


def create_app(env=None, verifier=None):
    env = os.environ if env is None else env
    db_url = env['DATABASE_URL']
    storage = Storage(env)
    verifier = verifier or Verifier(env.get('AUTH0_DOMAIN'), env.get('API_AUDIENCE', 'https://api.phasta.local'))

    @asynccontextmanager
    async def lifespan(app):
        migrate(db_url)
        yield

    app = FastAPI(title='Phasta', version='1', lifespan=lifespan, docs_url=None, redoc_url=None)

    async def unavailable(request, exc):
        logging.getLogger(__name__).warning('Cloud dependency unavailable (%s)', type(exc).__name__)
        return JSONResponse(status_code=503, content={'detail':'Cloud service temporarily unavailable'})

    for error in (OperationalError, ClientError, BotoCoreError):
        app.add_exception_handler(error, unavailable)

    def owned(db, id, owner):
        row = db.execute('SELECT state, owner_subject FROM publications WHERE id=%s FOR UPDATE', (id,)).fetchone()
        if not row:
            raise HTTPException(404, 'Publication not found')
        if row['owner_subject'] != owner:
            raise HTTPException(403, 'Only the publication owner can change it')
        return row['state']

    @app.get('/health')
    def health():
        with connect(db_url) as db:
            version = db.execute('SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1').fetchone()
        return {'ok':True, 'schema':version['version']}

    @app.get('/v1/tracks')
    def tracks():
        with connect(db_url) as db:
            rows = db.execute("""SELECT t.id,t.name,jsonb_agg(jsonb_build_object('id',c.id,'name',c.name)
                ORDER BY c.name) AS configurations FROM tracks t JOIN configurations c ON c.track_id=t.id
                GROUP BY t.id ORDER BY t.name""").fetchall()
        return {'tracks':rows}

    @app.get('/v1/publications')
    def catalog(configuration_id: str, authorization: Annotated[str | None, Header()] = None):
        owner = verifier.subject(authorization, required=False)
        with connect(db_url) as db:
            rows = db.execute("""SELECT p.id,p.configuration_id,p.nickname,p.published_at,
                COALESCE(p.owner_subject=%s,false) AS owned,
                jsonb_agg(jsonb_build_object('lap',l.lap,'duration_ms',l.duration_ms,'has_rpm',l.has_rpm)
                    ORDER BY l.lap) AS laps
                FROM publications p JOIN laps l ON l.publication_id=p.id
                WHERE p.state='published' AND p.configuration_id=%s
                GROUP BY p.id ORDER BY p.published_at DESC,p.id""", (owner, configuration_id)).fetchall()
        return {'publications':rows}

    @app.post('/v1/drafts')
    def draft(body: Draft, authorization: Annotated[str | None, Header()] = None):
        owner = verifier.subject(authorization)
        fingerprint = hashlib.sha256(json.dumps(body.model_dump(exclude={'request_id'}), sort_keys=True).encode()).hexdigest()
        id = uuid4()
        with connect(db_url) as db:
            if not db.execute('SELECT 1 FROM configurations WHERE id=%s', (body.configuration_id,)).fetchone():
                raise HTTPException(422, 'Unknown circuit configuration')
            inserted = db.execute("""INSERT INTO publications(id,owner_subject,request_id,manifest_sha256,configuration_id,nickname,state)
                VALUES (%s,%s,%s,%s,%s,%s,'draft') ON CONFLICT (owner_subject,request_id) DO NOTHING RETURNING id""",
                (id, owner, body.request_id, fingerprint, body.configuration_id, body.nickname)).fetchone()
            if inserted:
                with db.cursor() as cursor:
                    cursor.executemany('INSERT INTO laps(publication_id,lap,sha256,size) VALUES (%s,%s,%s,%s)',
                                       [(id, item.lap, item.sha256, item.size) for item in body.laps])
            row = db.execute("""SELECT id,state,manifest_sha256 FROM publications WHERE owner_subject=%s
                                AND request_id=%s FOR UPDATE""", (owner, body.request_id)).fetchone()
            if row['manifest_sha256'] != fingerprint:
                raise HTTPException(409, 'Request ID already used with a different selection')
            if row['state'] == 'withdrawn':
                raise HTTPException(410, 'Publication has been withdrawn')
            published = row['state'] == 'published'
            uploads = [] if published else [{'lap':item.lap, 'url':storage.put_url(row['id'], item.model_dump())} for item in body.laps]
        if published:
            storage.remove(row['id'], [item.lap for item in body.laps], published=False)
        return {'id':row['id'], 'published':published, 'uploads':uploads}

    @app.post('/v1/drafts/{id}/complete')
    def complete(id: UUID, authorization: Annotated[str | None, Header()] = None):
        owner = verifier.subject(authorization)
        with connect(db_url) as db:
            state = owned(db, id, owner)
            if state == 'withdrawn':
                raise HTTPException(410, 'Publication has been withdrawn')
            rows = db.execute('SELECT lap,size,sha256 FROM laps WHERE publication_id=%s ORDER BY lap', (id,)).fetchall()
            if state == 'draft':
                # Validate the complete selection before writing the first final key.
                # The manifest bounds the verified bytes retained here to 8 MiB.
                checked = []
                for row in rows:
                    data = storage.uploaded(id, row)
                    if len(data) != row['size'] or hashlib.sha256(data).hexdigest() != row['sha256']:
                        raise HTTPException(422, 'Lap package does not match the manifest')
                    try:
                        lap = decode_lap(data)
                    except ValueError:
                        raise HTTPException(422, 'Invalid lap package') from None
                    if lap['lap'] != row['lap']:
                        raise HTTPException(422, 'Lap number does not match the manifest')
                    has_rpm = any(rpm is not None for rpm in lap.get('rpm', []))
                    checked.append((row['lap'], data, lap['duration_ms'], has_rpm))

                # Persist exact validated bytes, so an outstanding upload URL can
                # never change the result. A failed storage write can safely retry.
                for number, data, duration, has_rpm in checked:
                    storage.persist(id, number, data)
                    db.execute('UPDATE laps SET duration_ms=%s,has_rpm=%s WHERE publication_id=%s AND lap=%s',
                               (duration, has_rpm, id, number))
                db.execute("UPDATE publications SET state='published',published_at=clock_timestamp() WHERE id=%s", (id,))
        # All entries are published atomically. Orphan draft keys are private.
        storage.remove(id, [row['lap'] for row in rows], published=False)
        return {'id':id, 'published':True}

    @app.get('/v1/publications/{id}/laps/{lap}')
    def read_lap(id: UUID, lap: int):
        with connect(db_url) as db:
            row = db.execute("""SELECT p.nickname,l.sha256 FROM publications p JOIN laps l ON p.id=l.publication_id
                WHERE p.id=%s AND p.state='published' AND l.lap=%s""", (id, lap)).fetchone()
        if not row:
            raise HTTPException(404, 'Published lap not found')
        return {**row, 'url':storage.get_url(id, lap)}

    @app.delete('/v1/publications/{id}')
    def withdraw(id: UUID, authorization: Annotated[str | None, Header()] = None):
        owner = verifier.subject(authorization)
        with connect(db_url) as db:
            owned(db, id, owner)
            db.execute("UPDATE publications SET state='withdrawn' WHERE id=%s", (id,))
            rows = db.execute('SELECT lap FROM laps WHERE publication_id=%s', (id,)).fetchall()
        numbers = [row['lap'] for row in rows]
        # Access disappears even during a storage outage. Another DELETE retries cleanup.
        storage.remove(id, numbers, published=True)
        storage.remove(id, numbers, published=False)
        return {'id':id, 'withdrawn':True}

    return app

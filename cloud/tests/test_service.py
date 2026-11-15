"""Uses a disposable local PostgreSQL database and HTTP S3-compatible service.

PYTHONPATH=cloud:cloud/tests:app_core python -m unittest discover -s cloud/tests
Set PHASTA_TEST_DATABASE_URL and PHASTA_TEST_S3_ENDPOINT (HTTP loopback).
Additional test dependencies: httpx, moto[server] for the S3 emulator.
"""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import os
import unittest
from urllib.parse import urlsplit
from unittest.mock import patch
from uuid import uuid4

import httpx
import jwt
from fastapi import HTTPException
from fastapi.testclient import TestClient

from api import create_app
from auth import Verifier
from database import connect
from lap_exchange import encode_lap, decode_lap
from provider import DriverProvider
from storage import Storage


def package(number, rpm=False):
    lap = {'type':'full', 'eligible':True, 'lap':number, 'length_m':1080,
           'duration_ms':61000, 'time_ms':[61*i for i in range(1001)], 'speed_kmh':[63.8]*1001,
           'latitude_deg':[0.0]*1001, 'longitude_deg':[i / 100000 for i in range(1001)]}
    if rpm:
        lap['rpm'] = [None]+[7400]*1000
    return encode_lap(lap)


@unittest.skipUnless(os.getenv('PHASTA_TEST_DATABASE_URL') and os.getenv('PHASTA_TEST_S3_ENDPOINT'), 'Requires disposable local database and S3')
class ServiceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        database = os.environ['PHASTA_TEST_DATABASE_URL']
        endpoint = os.environ['PHASTA_TEST_S3_ENDPOINT']
        if any(urlsplit(url).hostname not in ('127.0.0.1','localhost') for url in (database, endpoint)):
            raise ValueError('Integration fixtures require loopback services')
        cls.env = {'DATABASE_URL':database, 'S3_ENDPOINT_URL':endpoint, 'S3_BUCKET':'laps-'+uuid4().hex,
                   'S3_ADDRESSING_STYLE':'path', 'S3_ACCESS_KEY_ID':'local', 'S3_SECRET_ACCESS_KEY':'local', 'S3_REGION':'us-east-1'}
        cls.identity = DriverProvider()
        cls.addClassCleanup(cls.identity.close)
        verifier = Verifier('test.example', DriverProvider.audience)
        verifier.issuer = cls.identity.issuer
        verifier.keys = jwt.PyJWKClient(verifier.issuer+'.well-known/jwks.json')
        cls.storage = Storage(cls.env)
        cls.storage.client.create_bucket(Bucket=cls.env['S3_BUCKET'])
        cls.api = cls.enterClassContext(TestClient(create_app(cls.env, verifier)))
        cls.A = {'Authorization':'Bearer '+cls.identity.token('A')}
        cls.B = {'Authorization':'Bearer '+cls.identity.token('B')}

    def manifest(self, data):
        return {'request_id':str(uuid4()),'configuration_id':'rim-sport','nickname':'Driver A',
                'laps':[{'lap':n,'size':len(blob),'sha256':hashlib.sha256(blob).hexdigest()} for n,blob in data.items()]}

    def draft(self, body):
        return self.api.post('/v1/drafts', headers=self.A, json=body)

    def put(self, ticket, data):
        httpx.put(ticket, content=data, headers={'Content-Type':'application/octet-stream'}).raise_for_status()

    def test_lifecycle(self):
        data = {2:package(2, True), 7:package(7)}
        body = self.manifest(data)
        with ThreadPoolExecutor(max_workers=2) as pool:
            drafts = list(pool.map(lambda _:self.draft(body).raise_for_status().json(), range(2)))
        id = drafts[0]['id']
        self.assertEqual(drafts[1]['id'], id)
        complete = '/v1/drafts/'+id+'/complete'
        publication = '/v1/publications/'+id
        catalog = '/v1/publications?configuration_id=rim-sport'
        ticket = {row['lap']:row['url'] for row in drafts[0]['uploads']}
        self.put(ticket[2], data[2])
        self.assertEqual(self.api.post(complete, headers=self.A).status_code,409)
        self.assertEqual(self.storage.client.list_objects_v2(Bucket=self.env['S3_BUCKET'], Prefix='published/'+id+'/')['KeyCount'],0)
        self.assertNotIn(id,[r['id'] for r in self.api.get(catalog).json()['publications']])
        self.assertEqual(self.api.get(publication+'/laps/2').status_code,404)
        self.assertEqual(self.api.post(complete,headers=self.B).status_code,403)
        retried = self.draft(body).json()
        self.assertEqual(retried['id'], id)
        self.put(retried['uploads'][1]['url'], data[7])
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda _:self.api.post(complete,headers=self.A).status_code,range(2)))
        self.assertEqual(results, [200,200])
        self.assertEqual(self.draft(body).json(), {'id':id,'published':True,'uploads':[]})
        self.assertEqual(self.draft({**body,'nickname':'different'}).status_code,409)
        self.put(ticket[2], b'x'*len(data[2]))
        for driver,ownership in (({},False),(self.B,False),(self.A,True)):
            matching = [r for r in self.api.get(catalog,headers=driver).json()['publications'] if r['id']==id]
            self.assertEqual(len(matching),1)
            self.assertEqual(matching[0]['owned'], ownership)
            self.assertEqual(matching[0]['laps'],[{'lap':2,'duration_ms':61000,'has_rpm':True},
                                                  {'lap':7,'duration_ms':61000,'has_rpm':False}])
        self.assertNotIn(id,[r['id'] for r in self.api.get('/v1/publications?configuration_id=rus-right').json()['publications']])
        self.assertEqual(self.api.delete(publication, headers=self.B).status_code,403)
        for number,blob in data.items():
            read=self.api.get(publication+f'/laps/{number}').raise_for_status().json()
            content=httpx.get(read['url']).raise_for_status().content
            self.assertEqual(content,blob)
            self.assertEqual(read['sha256'],hashlib.sha256(blob).hexdigest())
            self.assertEqual(decode_lap(content)['lap'],number)
        self.assertEqual(self.api.delete(publication,headers=self.A).status_code,200)
        self.assertEqual(self.api.delete(publication,headers=self.A).status_code,200)
        self.assertEqual(self.api.get(publication+'/laps/2').status_code,404)
        self.assertEqual(httpx.get(read['url']).status_code,404)
        self.assertNotIn(id,[r['id'] for r in self.api.get(catalog).json()['publications']])
        self.assertEqual(self.draft(body).status_code,410)

    def test_validation(self):
        for number,blob in [(1,b'invalid package'),(2,package(1))]:
            draft = self.draft(self.manifest({number:blob})).raise_for_status().json()
            self.put(draft['uploads'][0]['url'],blob)
            id = draft['id']
            self.assertEqual(self.api.post(f'/v1/drafts/{id}/complete',headers=self.A).status_code,422)
            self.assertEqual(self.api.get(f'/v1/publications/{id}/laps/{number}').status_code,404)
            self.api.delete(f'/v1/publications/{id}', headers=self.A).raise_for_status()

    def test_cleanup_after_lost_completion(self):
        data = package(5)
        manifest = self.manifest({5:data})
        draft = self.draft(manifest).raise_for_status().json()
        self.put(draft['uploads'][0]['url'],data)
        id = draft['id']
        end = f'/v1/drafts/{id}/complete'
        with patch.object(Storage, 'remove', side_effect=HTTPException(503, 'simulated storage outage')):
            self.assertEqual(self.api.post(end,headers=self.A).status_code,503)
        self.assertEqual(self.storage.client.list_objects_v2(Bucket=self.env['S3_BUCKET'], Prefix='drafts/'+id+'/')['KeyCount'],1)
        self.assertTrue(self.draft(manifest).raise_for_status().json()['published'])
        self.api.post(end,headers=self.A).raise_for_status()
        self.assertEqual(self.storage.client.list_objects_v2(Bucket=self.env['S3_BUCKET'], Prefix='drafts/'+id+'/')['KeyCount'],0)
        self.api.delete(f'/v1/publications/{id}',headers=self.A).raise_for_status()

    def test_access(self):
        body = self.manifest({1:package(1)})
        tokens = ['junk',self.identity.token('A',aud='other'),self.identity.token('A',exp=1),
                  self.identity.token('A',iss='https://wrong.example/')]
        for token in tokens:
            self.assertEqual(self.api.post('/v1/drafts',headers={'Authorization':'Bearer '+token},json=body).status_code,401)
        self.assertEqual(self.api.post('/v1/drafts',json=body).status_code,401)
        with TestClient(create_app(self.env)) as no_auth:
            self.assertEqual(no_auth.post('/v1/drafts',headers=self.A,json=body).status_code,401)
            self.assertEqual(no_auth.get('/health').json(), {'ok':True,'schema':'001_catalog'})
            self.assertEqual(len(no_auth.get('/v1/tracks').json()['tracks']),3)
        with connect(self.env['DATABASE_URL']) as db:
            self.assertEqual(db.execute('SELECT count(*) AS n FROM schema_migrations').fetchone()['n'],1)

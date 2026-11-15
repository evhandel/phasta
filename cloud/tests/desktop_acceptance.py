"""Local two-driver acceptance against a disposable PostgreSQL database and Moto S3.

Run from the repository root with the cloud environment (including playwright, httpx).
Set PHASTA_TEST_DATABASE_URL, PHASTA_TEST_S3_ENDPOINT; local endpoints only.
Uses system Chrome and the app's .venv-build/bin/python. All recording data is synthetic.
"""
import json
import math
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Thread
import time
from urllib.parse import urlsplit
from urllib.request import urlopen
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT), str(ROOT / 'cloud'), str(ROOT / 'app_core')]


def wait_until(probe, description):
    for _ in range(200):
        if probe():
            return
        time.sleep(.05)
    raise RuntimeError('Timed out: ' + description)


def desktop(options):
    from app_backend.api import API
    from app_backend.community import Community
    from app_core.community_auth import DriverAuth
    from app_core.jobs import Cancellation, Jobs
    from app_core.library import ARRAYS, Library, write_json
    from app_core.paths import Paths
    from comparison import PAIR_LIMITS

    root, name = Path(options['root']), options['user']
    library = Library(Paths(root))
    source = root / f'private-{name}.xrk'
    source.write_bytes(f'Synthetic acceptance recording for driver {name}'.encode())
    row, ready = library.ingest(source, Cancellation())
    sid = row['id']
    if not ready:
        derived = root / 'synthetic-analysis'
        (derived / 'laps').mkdir(parents=True)
        metadata = {'session_id':sid, 'track':'RIM', 'date':'2026-01-01','source_name':source.name,
                    'eligible_count':3, 'full_lap_count':3, 'limits':PAIR_LIMITS, 'defaults':[2,3],
                    'warning':'', 'gap_threshold_ms':200, 'rpm':{'available':True}, 'laps':[]}
        for n in (2, 3, 4):
            duration = (60 + n + (name == 'B')) * 1000
            fractions = [i/1000 for i in range(1001)]
            lap = {'lap':n, 'id':f'{sid}:{n}', 'session_id':sid, 'duration_ms':duration,
                   'time':f'1:{duration // 1000 - 60:02}.000', 'type':'full', 'eligible':True,
                   'length_m':1000, 'time_ms':[v * duration for v in fractions],
                   'speed_kmh':[3600000 / duration] * 1001,
                   'latitude_deg':[.002 * math.sin(v * 2 * math.pi) for v in fractions],
                   'longitude_deg':[.002 * math.cos(v * 2 * math.pi) for v in fractions]}
            if n != 3:
                lap.update(rpm=[10400] * 1001, rpm_coverage=1)
            write_json(derived / 'laps' / f'{n}.json', lap)
            metadata['laps'].append({k:v for k,v in lap.items() if k not in ARRAYS})
        write_json(derived / 'viewer-metadata.json', metadata)
        library.publish(sid, derived, {**metadata, 'best_full_lap':metadata['laps'][0]})
    class TestStore:
        path = root / 'test-credential'
        def read(self):
            return self.path.read_text() if self.path.exists() else None
        def write(self, value):
            self.path.write_text(value)
        def delete(self):
            self.path.unlink(missing_ok=True)

    def simulate_browser(url):
        def visit():
            with urlopen(url, timeout=10) as response:
                response.read()
        Thread(target=visit, daemon=True).start()

    auth = DriverAuth(options['issuer'], options['client_id'], TestStore(), simulate_browser)
    api = API(library, Jobs(library), None, secrets.token_urlsafe(32))
    community = api.community = Community(library, base=options['base'], auth=auth)
    if options['interrupt']:
        send = community.signed
        def stop_after_first_put(method, *args):
            result = send(method, *args)
            if method == 'PUT':
                (root / 'first-upload').touch()
                # The orchestrator kills this process after confirming catalog invisibility.
                time.sleep(60)
            return result
        community.signed = stop_after_first_put
    print(json.dumps({'url':f'http://127.0.0.1:{api.server.server_port}',
                      'sid':sid,'cookie':api.token}), flush=True)
    api.server.serve_forever()


def run():
    from contextlib import ExitStack
    import httpx
    import jwt
    from playwright.sync_api import sync_playwright, expect
    import uvicorn
    from api import create_app
    from auth import Verifier
    from database import connect
    from provider import DriverProvider
    from storage import Storage

    database = os.environ['PHASTA_TEST_DATABASE_URL']
    endpoint = os.environ['PHASTA_TEST_S3_ENDPOINT']
    if any(urlsplit(url).hostname not in ('127.0.0.1','localhost') for url in (database, endpoint)):
        raise ValueError('Only disposable loopback dependencies may be used')
    env = {'DATABASE_URL':database,'S3_ENDPOINT_URL':endpoint,'S3_BUCKET': 'phasta-e2e',
           'S3_ADDRESSING_STYLE':'path','S3_REGION':'us-east-1','S3_SECRET_ACCESS_KEY':'local','S3_ACCESS_KEY_ID':'local'}
    storage = Storage(env)
    storage.client.create_bucket(Bucket=env['S3_BUCKET'])
    nickname = 'Acceptance ' + uuid4().hex[:12]

    with ExitStack() as stack:
        temp = Path(stack.enter_context(TemporaryDirectory(prefix='phasta-driver-acceptance-')))
        provider = DriverProvider()
        stack.callback(provider.close)
        verifier = Verifier('test.example', provider.audience)
        verifier.issuer = provider.issuer
        verifier.keys = jwt.PyJWKClient(provider.issuer + '.well-known/jwks.json')
        sock = stack.enter_context(socket.socket())
        sock.bind(('127.0.0.1',0))
        base = f'http://127.0.0.1:{sock.getsockname()[1]}'
        service = uvicorn.Server(uvicorn.Config(create_app(env, verifier), log_level='error', access_log=False))
        cloud = Thread(target=service.run, kwargs={'sockets':[sock]}, daemon=True)
        cloud.start()
        def stop_cloud():
            service.should_exit = True
            cloud.join(5)
        stack.callback(stop_cloud)
        wait_until(lambda: service.started, 'cloud startup')

        pw = stack.enter_context(sync_playwright())
        chrome = pw.chromium.launch(channel='chrome', headless=True)
        stack.callback(chrome.close)

        def open_desktop(user, interrupt=False):
            root = temp / user
            config = dict(root=str(root), user=user, issuer=provider.issuer, client_id=provider.client_id,
                          base=base, interrupt=interrupt)
            proc = subprocess.Popen([ROOT/'.venv-build/bin/python', __file__, '--desktop'],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE,text=True)
            stack.callback(lambda: (proc.terminate(), proc.wait(5)) if proc.poll() is None else None)
            proc.stdin.write(json.dumps(config) + '\n')
            proc.stdin.close()
            session = json.loads(proc.stdout.readline())
            context = chrome.new_context()
            stack.callback(context.close)
            context.add_cookies([{'name':'lapscope_session','value':session['cookie'],'url':session['url'],
                                  'httpOnly':True,'sameSite':'Strict'}])
            page = context.new_page()
            page.goto(session['url'] + '/#session=' + session['sid'])
            expect(page.locator('#communityShare')).to_be_enabled()
            return proc, page, session

        def panel(page, mode, login=None):
            page.locator('#community' + mode).click()
            page.locator('#communityTrack').select_option('rim')
            page.locator('#communityConfig').select_option('rim-sport')
            if login:
                provider.user = login
                expect(page.locator('#communityLogin')).to_have_text('Войти через Google')
                page.locator('#communityLogin').click()
            expect(page.locator('#communityAccount')).to_have_text('Вход выполнен')

        def submit(page):
            checked = page.locator('#communityLaps input:checked')
            assert checked.count() == 1 and checked.input_value() == '2'
            page.locator('#communityLaps input[value="3"]').check()
            page.locator('#communityNick').fill(nickname)
            page.locator('#communitySubmit').click()

        proc, a, session_a = open_desktop('A', interrupt=True)
        panel(a, 'Share', login='A')
        outgoing = []
        def capture(req):
            if req.url.endswith('/community/publish'):
                outgoing.append(req.post_data_json['request_id'])
        a.on('request', capture)
        submit(a)
        wait_until(lambda:(temp/'A/first-upload').exists(), 'interrupted PUT')
        proc.kill()
        proc.wait(5)
        def records(configuration='rim-sport'):
            cards = httpx.get(base+'/v1/publications',params={'configuration_id':configuration}).raise_for_status().json()
            return [row for row in cards['publications'] if row['nickname'] == nickname]
        assert not records()
        with connect(database) as db:
            draft = db.execute('SELECT id,state FROM publications WHERE nickname=%s', (nickname,)).fetchall()
        assert len(draft) == 1 and draft[0]['state'] == 'draft'
        publication = str(draft[0]['id'])
        assert len(storage.client.list_objects_v2(Bucket=storage.bucket,Prefix='drafts/'+publication+'/')['Contents']) == 1
        print('First real S3 PUT completed; terminated A before the second PUT. Draft is invisible.',flush=True)

        _, a, _ = open_desktop('A')
        panel(a, 'Share')
        a.on('request', capture)
        submit(a)
        expect(a.locator('#communityList h3', has_text=nickname)).to_be_visible()
        assert len(outgoing) == 2 and outgoing[0] != outgoing[1]
        public = records()
        assert len(public) == 1 and public[0]['id'] == publication and not public[0]['owned']
        assert public[0]['laps'] == [{'lap':2,'duration_ms':62000,'has_rpm':True},{'lap':3,'duration_ms':63000,'has_rpm':False}]
        assert not records('pomposa-k2')
        print('Restart, refresh grant and a different client request UUID resumed the same publication.',flush=True)

        _, b, session_b = open_desktop('B')
        panel(b, 'Browse', login='B')
        card = b.locator('.community-card').filter(has_text=nickname)
        expect(card).to_be_visible()
        expect(card.get_by_text('Снять публикацию')).to_have_count(0)
        response = b.request.delete(session_b['url'] + '/api/v1/community/publications/' + publication)
        assert response.status == 403, response.text()
        b.locator('#communityLocalLap').select_option(session_b['sid']+':4')
        card.locator('select').select_option('2')
        card.get_by_role('button',name='Сравнить с моим кругом').click()
        expect(b.locator('#comparison')).to_have_value('community-'+publication+':2')
        expect(b.locator('#readingB')).to_contain_text('км/ч')
        b.locator('#cursor').evaluate("el=>{el.value=500;el.dispatchEvent(new Event('input'))}")
        expect(b.locator('#delta')).to_have_text('+1.500 с')
        assert b.locator('#reference').input_value() == session_b['sid']+':4'
        expect(b.locator('#rpmReadingB')).to_contain_text('10')
        print('B selected A’s public lap 2 against own lap 4 in the viewer; midpoint +1.500 s. B delete returned 403.',flush=True)

        card_a = a.locator('.community-card').filter(has_text=nickname)
        card_a.get_by_text('Снять публикацию').click()
        expect(card_a).to_have_count(0)
        assert not records()
        assert httpx.get(base+'/v1/publications/'+publication+'/laps/2').status_code == 404
        with connect(database) as db:
            final = db.execute('SELECT id,state FROM publications WHERE nickname=%s', (nickname,)).fetchall()
        assert len(final) == 1 and final[0]['state'] == 'withdrawn'
        stop_cloud()
        b.goto(session_b['url'] + '/#session=' + session_b['sid'])
        expect(b.locator('#openLap')).to_be_enabled()
        b.locator('#openLap').click()
        expect(b.locator('#readingA')).to_contain_text('км/ч')
        print('Owner withdrew; catalog and package disappeared. Local library and viewer remained usable with API stopped.',flush=True)


if __name__ == '__main__':
    if sys.argv[1:] == ['--desktop']:
        desktop(json.loads(sys.stdin.readline()))
    else:
        run()

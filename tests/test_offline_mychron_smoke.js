// Contract tests for the offline harness: never contacts the network or hardware.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const source = fs.readFileSync(path.join(__dirname, '../scripts/ui-smoke-mychron-offline.js'), 'utf8');

async function run(config = {}, options = {}) {
  const calls = [];
  const completed = {id: 'abc', status: 'completed', progress: 1,
    result: {sessions: [{id: 'hash', status: 'ready'}], errors: []}};
  const document = {createElement: () => ({style: {}}), body: {append() {}},
    getElementById: () => ({hidden: true})};
  const fetch = async (url, request) => {
    calls.push({url, body: request.body && JSON.parse(request.body)});
    const values = {
      '/api/v1/health': {ok: true}, '/api/v1/network': {address: '192.168.0.2'},
      '/api/v1/sessions': {sessions: []},
      '/api/v1/devices/list': {job: {id: 'abc', status: 'queued', progress: 0}},
      '/api/v1/downloads': {job: {id: 'abc', status: 'queued', progress: 0}},
      '/api/v1/discovery': {job: {id: 'abc', status: 'queued', progress: 0}},
      '/api/v1/jobs/abc': options.job || completed,
      '/api/v1/jobs/abc/cancel': {job: {id: 'abc', status: 'cancelled'}}
    };
    assert.ok(url in values, 'Unexpected endpoint ' + url);
    const failure = options.fail === url;
    return {ok: !failure, status: failure ? 500 : 200,
      json: async () => failure ? {error: 'denied'} : values[url]};
  };
  const result = await new AsyncFunction('OFFLINE_TEST_CONFIG', 'document', 'fetch', source)(
    {operation: 'list', timeoutSeconds: 90, host: '192.168.0.10', simulation: true, ...config}, document, fetch);
  return {result, calls};
}

test('startup never submits a device job', async () => {
  const {result, calls} = await run({operation: 'startup'});
  assert.equal(result.ok, true);
  assert.equal(calls.some(c => c.body), false);
});
test('discovery is bounded to the quick scan', async () => {
  const {calls} = await run({operation: 'discovery'});
  assert.deepEqual(calls.find(c => c.url === '/api/v1/discovery').body, {full: false});
});
test('network enumeration failure preserves manual-IP list test', async () => {
  const {result} = await run({}, {fail: '/api/v1/network'});
  assert.equal(result.ok, true);
  assert.match(result.networkError, /denied/);
});
test('failed worker cannot produce a passing report', async () => {
  const {result} = await run({}, {job: {id: 'abc', status: 'failed', error: {message: 'connection refused'}}});
  assert.equal(result.ok, false);
  assert.match(result.error, /connection refused/);
});
test('job deadline requests cancellation and retains last progress', async () => {
  const {result, calls} = await run({timeoutSeconds: -1}, {job: {id: 'abc', status: 'running', progress: .25}});
  assert.equal(result.ok, false);
  assert.equal(result.jobs.at(-1).progress, .25);
  assert.ok(calls.some(c => c.url === '/api/v1/jobs/abc/cancel'));
});
test('download submits only the selected recording', async () => {
  const {result, calls} = await run({operation: 'download', recording: 'chosen.xrz'});
  assert.equal(result.ok, true);
  assert.deepEqual(calls.find(c => c.url === '/api/v1/downloads').body,
    {host: '192.168.0.10', names: ['chosen.xrz']});
});
test('completed transfer without a ready analyzed session is not a pass', async () => {
  const {result} = await run({operation: 'download'}, {job: {id: 'abc', status: 'completed', result: {sessions: []}}});
  assert.equal(result.ok, false);
  assert.match(result.error, /анализ не завершён/);
});
test('polling failure preserves error and cancels the active job', async () => {
  const {result, calls} = await run({}, {fail: '/api/v1/jobs/abc'});
  assert.equal(result.ok, false);
  assert.match(result.error, /HTTP 500/);
  assert.ok(calls.some(c => c.url.endsWith('/cancel')));
});

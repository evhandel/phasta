const test = require('node:test');
const assert = require('node:assert/strict');
const {viewerSessions, pairLoader, combine, applySelection} = require('../web/viewer-loader.js');

test('publication links load only the chosen lap, preserving it through single/compare switches', async () => {
  const publication = '9a643e23-749a-4925-a82d-9d52fd7b20dc';
  const local = {session_id:'s', full_lap_count:2, laps:[2,3].map(lap => ({lap, eligible:true, duration_ms:lap*10}))};
  const external = {session_id:'community-' + publication, external:true, full_lap_count:1,
    laps:[{lap:2, eligible:true, duration_ms:15, time_ms:[0,15]}]};
  const requests = [];
  async function request(path) {
    requests.push(path);
    if (path === 'sessions/s/laps') return local;
    if (path === 'community/external?publication_id=' + publication + '&lap=2') return external;
    if (path === 'laps/s%3A3/samples') return {time_ms:[0,30]};
    assert.fail('Unexpected request ' + path);
  }
  const params = new URLSearchParams({session:'s', scope:'track', externalPublication:publication, externalLap:2, lapA:'s:3'});
  const data = applySelection(combine(await viewerSessions(params,request)),params);
  const sharedId = 'community-' + publication + ':2';
  assert.deepEqual(data.defaults,['s:3',sharedId]);
  const load = pairLoader(request);
  await load(data,data.defaults);
  await load(data,['s:3']);
  await load(data,[sharedId,'s:3']);
  assert.deepEqual(data.laps.find(lap => lap.id === sharedId).time_ms, [0,15]);
  assert.equal(requests.length,3);
});

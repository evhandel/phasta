const assert = require('node:assert/strict');
const test = require('node:test');
const {pairLoader,combine} = require('../web/viewer-loader.js');
const {matches,viewerURL} = require('../web/app.js');
const lap = (id,duration_ms=10000,eligible=true) => ({id,lap:Number(id.split(':')[1]),duration_ms,eligible});
test('library searches track, date and original filename and encodes selected IDs', () => {
  const session = {track:'Rustavi',date:'2026-10-29',source_name:'My Chron.xrk'};
  assert.ok(matches(session,' RUSTAVI ')); assert.ok(matches(session,'10-29')); assert.ok(matches(session,'my chron'));
  assert.ok(!matches(session,'Lilo'));
  assert.equal(viewerURL(['abc:1','a&b']),'/viewer?session=abc%3A1&session=a%26b');
});
test('metadata combines selected sessions with best eligible defaults without sample arrays', () => {
  const data=combine([{session_id:'one',full_lap_count:2,laps:[lap('one:1',10000),lap('one:2',9000,false)]},
    {session_id:'two',full_lap_count:1,laps:[lap('two:1',11000)]}]);
  assert.deepEqual(data.defaults,['one:1','two:1']);assert.equal(data.full_lap_count,3);assert.equal(data.eligible_count,2);
  assert.equal(data.sessions[0].laps,undefined);assert.ok(!data.laps[0].time_ms);
});
test('dynamic loader requests only the pair, reuses cached pair, releases other arrays', async () => {
  const calls=[]; const load=pairLoader(async path => {calls.push(path);return {time_ms:[0,100],latitude_deg:[1,2],rpm:[1000,2000]};});
  const data={laps:[lap('one:1'),lap('one:2'),lap('one:3')]};
  await load(data,['one:1','one:1']);assert.equal(calls.length,1);
  await load(data,['one:1','one:2']);assert.equal(calls.length,2);
  await load(data,['one:2','one:3']);assert.equal(calls.length,3);
  assert.equal(data.laps[0].time_ms,undefined);assert.equal(data.laps[0].rpm,undefined);
  assert.deepEqual(data.laps[2].time_ms,[0,100]);
});
test('late responses cannot overwrite a newer pair even if transport ignores abort', async () => {
  const pending=[];const load=pairLoader((path,{signal})=>new Promise(resolve=>pending.push({path,signal,resolve})));
  const data={laps:[lap('one:1'),lap('one:2')]};
  const old=load(data,['one:1','one:1']);const current=load(data,['one:2','one:2']);
  assert.ok(pending[0].signal.aborted);
  pending[1].resolve({time_ms:[0,200]});await current;
  pending[0].resolve({time_ms:[0,100]});await old;
  assert.equal(data.laps[0].time_ms,undefined);assert.deepEqual(data.laps[1].time_ms,[0,200]);
});
test('failed pair load preserves existing cached data and rejects for UI error reporting', async () => {
  const load=pairLoader(async()=>{throw new Error('Offline');});
  const data={laps:[{...lap('one:1'),time_ms:[0,100]},lap('one:2')]};
  await assert.rejects(load(data,['one:1','one:2']),/Offline/);
  assert.deepEqual(data.laps[0].time_ms,[0,100]);assert.equal(data.laps[1].time_ms,undefined);
});

const assert = require('node:assert/strict');
const test = require('node:test');
const {rankLaps, matchCircuit} = require('../web/community.js');
const {viewerURL} = require('../web/app.js');

test('default publication lap is the fastest eligible full lap with stable tie-breaking', () => {
  const laps = [[1,'out',1,true],[2,'full',10,false],[3,'full',18,true],[5,'full',13,true],[4,'full',13,true]]
    .map(([lap,type,duration_ms,eligible]) => ({lap,type,duration_ms,eligible}));
  assert.deepEqual(rankLaps(laps).map(item=>item.lap), [4,5,3]);
  assert.equal(laps[0].lap, 1);
});

test('external comparison carries the requested local and external lap into the viewer', () => {
  const url = new URL(viewerURL(['abc'], {view:'compare',lapA:'abc:2',externalPublication:'my-pub',externalLap:7}), 'http://localhost');
  assert.deepEqual(Object.fromEntries(url.searchParams), {session:'abc',lapA:'abc:2',view:'compare',externalPublication:'my-pub',externalLap:'7'});
});

test('match complete recorded labels, or a circuit and explicitly entered layout', () => {
  const tracks = [['pomposa','Pomposa','K2'], ['rim','RIM','sport'], ['rus','RUS','right']]
    .map(([id,name,layout])=>({id,name,configurations:[{id:id+'-'+layout.toLowerCase(),name:layout}]}));
  for (const [name,layout,venue,id] of [['  POMPOSA K2 ', '', 'pomposa','pomposa-k2'],
    ['rim','SPORT','rim','rim-sport'],['RUS_right','','rus','rus-right'],['RIM','','rim','rim-sport']]) {
    assert.deepEqual(matchCircuit(tracks,name,layout),{track:venue,config:id});
  }
  assert.deepEqual(matchCircuit(tracks,'',''),{});
  assert.deepEqual(matchCircuit(tracks,'Pomposa K20',''),{});
  assert.deepEqual(matchCircuit(tracks,'Pomposa','K1'),{track:'pomposa',config:''});
  tracks[0].configurations.push({id:'pomposa-k1',name:'K1'});
  assert.deepEqual(matchCircuit(tracks,'Pomposa',''),{track:'pomposa',config:''});
  assert.deepEqual(matchCircuit(tracks,'Pomposa K1',''),{track:'pomposa',config:'pomposa-k1'});
  assert.deepEqual(matchCircuit([...tracks,{...tracks[0],id:'other'}],'Pomposa K1',''),{});
});
test('publish blocker leaves user-fixable steps actionable and orders them', () => {
  const {publishBlocker} = require('../web/community.js');
  const ready = {laps:3, auth:{configured:true, authenticated:true}, tracks:2, config:'c1', nick:'Pilot', count:1};
  assert.equal(publishBlocker(ready), '');
  assert.equal(publishBlocker({...ready, laps:0}), 'no_laps');
  assert.equal(publishBlocker({...ready, auth:{}}), 'auth_loading');
  assert.equal(publishBlocker({...ready, auth:{configured:false, authenticated:false}}), 'auth_unconfigured');
  assert.equal(publishBlocker({...ready, auth:{configured:true, authenticated:false}, config:'', nick:''}), 'login');
  assert.equal(publishBlocker({...ready, config:''}), 'circuit');
  assert.equal(publishBlocker({...ready, config:'', tracks:0}), 'no_catalog');
  assert.equal(publishBlocker({...ready, nick:''}), 'nick');
  assert.equal(publishBlocker({...ready, count:0}), 'laps');
});

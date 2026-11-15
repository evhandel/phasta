const test = require('node:test');
const assert = require('node:assert/strict');
const {sessionTitle, sessionDateLabel, matches, defaultComparisonLap} = require('../web/app.js');

test('session labels include recorded start time and preserve mixed source dates', () => {
  const session={track:'RIM sport',date:'09/18/2026',start_time:'12:34:06',created:1790000000};
  assert.equal(sessionTitle(session),'RIM sport · 12:34:06');
  assert.equal(sessionDateLabel(session),'18.09.2026 · 12:34:06');
  assert.equal(sessionDateLabel({...session,date:'27/08/2026',start_time:'00:45:01'}),'27.08.2026 · 00:45:01');
  assert.equal(sessionDateLabel({...session,date:'05/06/2026'}),'05/06/2026 · 12:34:06');
  assert.equal(sessionTitle({...session,start_time:''}),'RIM sport');
  assert.ok(matches(session,'12:34'));
  assert.equal(sessionTitle({...session,track_display:'Мой трек'}),'Мой трек · 12:34:06');
});

test('same-session default is second best, except it never selects A itself', () => {
  const laps=[
    {id:'slow',lap:4,duration_ms:62000,eligible:true},
    {id:'invalid-fast',lap:1,duration_ms:55000,eligible:false},
    {id:'best',lap:3,duration_ms:60000,eligible:true},
    {id:'second',lap:2,duration_ms:61000,eligible:true},
  ];
  assert.equal(defaultComparisonLap(laps,'best').id,'second');
  assert.equal(defaultComparisonLap(laps,'slow').id,'second');
  assert.equal(defaultComparisonLap(laps,'second').id,'best');
  assert.equal(defaultComparisonLap([laps[2]],'best'),undefined);
  assert.equal(defaultComparisonLap([],'missing'),undefined);
});


test('driver, vehicle and event metadata appear in labels and search including source fallbacks', () => {
  const {metadataLabel}=require('../web/app.js');
  const session={driver_display:'Original Driver',vehicle_display:'Original Kart',event_display:'Original Event',
    attributes:{driver_name:'Alex',vehicle_name:'Sodi',event_name:'Autumn Cup'}};
  assert.equal(metadataLabel(session),'Alex · Sodi · Autumn Cup');
  for(const query of ['alex','sodi','autumn'])assert.ok(matches(session,query));
  assert.equal(metadataLabel({...session,attributes:{}}),'Original Driver · Original Kart · Original Event');
  assert.ok(matches({...session,attributes:{}},'original driver'));
});

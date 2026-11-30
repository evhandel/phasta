const assert = require('node:assert/strict');
const test = require('node:test');
const {deviceFileInfo} = require('../web/app.js');

test('device rows only use outlines from a matching local circuit', () => {
  const outline = [[0,0],[1,1]];
  const library = [{track:'Pomposa K1', track_outline:outline}, {track:'Pomposa K2', track_display:'Kartodromo', track_outline:outline}];
  assert.equal(deviceFileInfo({track_name:' Pomposa K2 '}, library).outline, outline);
  assert.equal(deviceFileInfo({track_name:'kartodromo'}, library).outline, outline);
  for (const track_name of ['', 'Pomposa', 'Pomposa K3']) assert.equal(deviceFileInfo({track_name}, library).outline, undefined);
});

test('device downloads match the original name and byte count and respect conflicting listing metadata', () => {
  const row = {name:'a_1.xrz', size:'500', date:'25/10/2026', hour:'00:45:01', nlap:'08', best:'45000'};
  const local = {source_name:'a_1.xrz', source_size:500};
  assert.ok(deviceFileInfo(row, [local]).downloaded);
  assert.ok(deviceFileInfo(row, [{...local, source_name:'converted.xrk', source_size:1500, listing:{...row, nlap:8, best:45000.0}}]).downloaded);
  assert.ok(!deviceFileInfo(row, [{...local, source_size:501}]).downloaded);
  assert.ok(!deviceFileInfo(row, [{...local, listing:{...row,date:'26/10/2026'}}]).downloaded);
});

test('device list keeps a fixed square preview, shared columns and its own scroll area', () => {
  const css = require('node:fs').readFileSync(require('node:path').join(__dirname, '../web/app.css'), 'utf8');
  const rule = selector => {
    const start = css.indexOf(selector + ' {');
    assert.ok(start >= 0, selector);
    return css.slice(start, css.indexOf('}', start));
  };
  const thumb = rule('.device-choice>.track-thumb');
  assert.match(thumb, /width:(\d+)px; height:\1px/);
  assert.match(rule('#deviceSessions'), /overflow-y:auto/);
  assert.match(rule('#deviceSessions'), /grid-template-columns:17px (\d+)px minmax\(0,1fr\) auto auto/);
  assert.match(rule('.device-choice'), /grid-template-columns:subgrid/);
  assert.match(rule('#deviceRecords'), /max-height:/);
  // The old rule stretched any span in the row, including the outline preview.
  assert.doesNotMatch(css, /\.device-choice span\{flex:1/);
});
const {matches, viewerURL, trackKey, groupSessions, duration, lapProgress, dateLabel} = require('../web/app.js');

test('track groups keep configurations separate and order by latest recording, not import date', () => {
  const sessions = [
    {id:'old',track:'RIM',configuration:'full',created:10,date:'2026-10-31'},
    {id:'new',track:'RIM',configuration:'full',created:30,date:'2024-01-01',track_outline:[[0,0],[1,1]]},
    {id:'short',track:'RIM',configuration:'short',created:20},
    {id:'override',track:'Device Name',track_display:'Other',created:25},
  ];
  const groups = groupSessions(sessions);
  assert.deepEqual(groups.map(group=>[group.name,group.configuration]),[['RIM','full'],['RIM','short'],['Other','']]);
  assert.deepEqual(groups[0].sessions.map(session=>session.id),['old','new']);
  assert.deepEqual(groups[0].outline,[[0,0],[1,1]]);
  assert.equal(sessions[0].id,'old');
  assert.notEqual(trackKey(sessions[0]),trackKey(sessions[2]));
});

test('library searches renamed track, original name, configuration and local notes', () => {
  const session={track:'RUS_right',track_display:'Rustavi',configuration:'Clockwise',attributes:{notes:'Wet track',kart_number:'17'}};
  for (const query of [' RUSTAVI ','RUS_','clock','wet','17']) assert.ok(matches(session,query));
  assert.ok(!matches(session,'Pomposa'));
});

test('library sorts data columns in either direction and puts missing times last', () => {
  const {sortSessions} = require('../web/app.js');
  const catalogs = {karts:[{id:'r',name:'Rental 2'},{id:'s',name:'Rental 10'}]};
  const older = {id:'a', track:'Kart 9', date:'05/06/2026', listing:{date:'05/06/2026'}, recording_sort_key:'2026-06-05T12:00:00',
    lap_count:7, best_full_lap:{duration_ms:62000}, attributes:{kart_id:'s',driver_name:'Zoe'}, driver_display:'Aaron', created:400};
  const newer = {id:'b', track:'Kart 10', date:'06/06/2026', recording_sort_key:'2026-06-06T12:00:00', lap_count:12,
    best_full_lap:{duration_ms:59000}, attributes:{kart_id:'r'}, driver_display:'Alex', created:300};
  const rows = [newer, older];
  for (const [col, first] of Object.entries({track:'a',driver:'b',date:'a',best:'b',laps:'a',kart:'b',imported:'b'})) {
    assert.equal(sortSessions(rows, col, 1, catalogs)[0].id, first);
    assert.equal(sortSessions(rows, col, -1, catalogs)[1].id, first);
  }
  assert.equal(sortSessions([{}, newer], 'best', -1, catalogs)[0], newer);
  for(const direction of [1,-1]) assert.equal(sortSessions([{},newer], 'driver', direction, catalogs)[0],newer);
  assert.equal(rows[0], newer);
});

test('viewer links preserve explicit laps, single view and encoded IDs', () => {
  assert.equal(viewerURL(['one'],{view:'compare'}),'/viewer?session=one&scope=track&view=compare');
  assert.equal(viewerURL(['a&b','a&b'],{lapA:'a&b:2',view:'single'}),'/viewer?session=a%26b&lapA=a%26b%3A2&view=single');
  assert.equal(viewerURL(['one','two'],{lapA:'one:3',lapB:'two:7',view:'compare'}),'/viewer?session=one&session=two&lapA=one%3A3&lapB=two%3A7&view=compare');
});

test('lap progression uses the original lap numbers, including gaps and missing start times', () => {
  const points=lapProgress([
    {id:'a:1',lap:1,type:'out',start_ms:0,duration_ms:20000,eligible:false},
    {id:'a:2',lap:2,type:'full',start_ms:20000,duration_ms:60000,eligible:true},
    {id:'a:5',lap:5,type:'full',start_ms:null,duration_ms:59000,eligible:true},
    {id:'a:4',lap:4,start_ms:null,duration_ms:0,eligible:false},
  ]);
  assert.equal(points.length,2);
  assert.equal(points[0].eligible,true);
  assert.equal(points[0].x,2);
  assert.equal(points[1].x,5);
  assert.equal(points[1].y,59);
});

test('duration handles missing values and rounding across minute boundary', () => {
  assert.equal(duration(undefined),'—');
  assert.equal(duration(null),'—');
  assert.equal(duration(-1),'—');
  assert.equal(duration(59999.9),'1:00.000');
  assert.equal(duration(73516),'1:13.516');
  assert.equal(duration(0),'0:00.000');
});


test('mixed source dates format only when unambiguous', () => {
  assert.equal(dateLabel('27/08/2026'),'27.08.2026');
  assert.equal(dateLabel('09/18/2026'),'18.09.2026');
  assert.equal(dateLabel('10/24/2026'),'24.10.2026');
  assert.equal(dateLabel('05/06/2026'),'05/06/2026');
  assert.equal(dateLabel('2026-10-24T12:30'),'24.10.2026 12:30');
});
test('search resolves local kart and tire labels instead of opaque ids', () => {
  const session={attributes:{kart_id:'k1',tire_id:'t1'}};
  const catalogs={karts:[{id:'k1',name:'Sodi RT10'}],tires:[{id:'t1',name:'LeCont slick'}]};
  assert.ok(matches(session,'sodi',catalogs));
  assert.ok(matches(session,'slick',catalogs));
  assert.ok(!matches(session,'rental',catalogs));
});


test('recording sort uses canonical metadata, sorts same-day times and leaves unknowns last', () => {
  const {sortSessions,recordingDateKey}=require('../web/app.js');
  const rows=[{id:'unknown',recording_sort_key:null,created:9999,date:'2026-12-31'},
    {id:'old',recording_sort_key:'2026-10-31T09:30:00',created:300},
    {id:'new',recording_sort_key:'2026-10-31T15:02:00',created:100}];
  assert.deepEqual(sortSessions(rows,'date',-1).map(s=>s.id),['new','old','unknown']);
  assert.deepEqual(sortSessions(rows,'date',1).map(s=>s.id),['old','new','unknown']);
  assert.equal(recordingDateKey({date:'05/06/2026'}),null);
  assert.equal(recordingDateKey({date:'2026-06-05',start_time:'09:30:00'}),'2026-06-05T09:30:00');
});

test('session table hides only the opening out/crossing marker and preserves full lap 1 and trailing in lap', () => {
  const {visibleSessionLaps}=require('../web/app.js');
  const laps=[{lap:1,type:'out'},{lap:2,type:'full'},{lap:5,type:'full'},{lap:6,type:'in'}];
  assert.deepEqual(visibleSessionLaps(laps).map(l=>l.lap),[2,5,6]);
  assert.equal(laps.length,4);
  assert.deepEqual(visibleSessionLaps([{lap:1,type:'full'},...laps.slice(1)]).map(l=>l.lap),[1,2,5,6]);
  assert.deepEqual(visibleSessionLaps([{lap:0,type:'crossing'},...laps.slice(1)]).map(l=>l.lap),[2,5,6]);
});

test('lap timing colors interpolate at requested thresholds without coloring incomplete or invalid times', () => {
  const {lapTimeColor}=require('../web/app.js'), lap=duration_ms=>({type:'full',duration_ms});
  assert.equal(lapTimeColor(lap(60000),60000),'#baa7ff');
  assert.equal(lapTimeColor(lap(60250),60000),'rgb(177, 209, 117)');
  assert.equal(lapTimeColor(lap(60500),60000),'rgb(240, 210, 103)');
  assert.equal(lapTimeColor(lap(61250),60000),'rgb(242, 166, 106)');
  assert.equal(lapTimeColor(lap(62000),60000),'rgb(244, 121, 109)');
  assert.equal(lapTimeColor(lap(65000),60000),'rgb(244, 121, 109)');
  for(const invalid of [{type:'out',duration_ms:60000},{type:'in',duration_ms:60000},{...lap(0)},{...lap(NaN)},{...lap(60000),invalid:true}])assert.equal(lapTimeColor(invalid,60000),null);
  assert.equal(lapTimeColor({...lap(60000),eligible:false},60000),'#baa7ff'); // Missing GPS does not invalidate official time.
});

test('bulk metadata patch distinguishes selected blanks from omitted values', () => {
  const {metadataPatch}=require('../web/app.js');
  assert.deepEqual(metadataPatch([{key:'driver_name',apply:true,value:'  Alex  '},
    {key:'vehicle_name',apply:false,value:''},{key:'event_name',apply:true,value:'  '}]),{driver_name:'Alex',event_name:''});
  assert.deepEqual(metadataPatch([{key:'driver_name',apply:false,value:'Alex'}]),{});
});

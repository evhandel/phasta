const {LayoutElement, layoutContext} = require('./viewer-dom.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const c = require('../web/comparison.js');
const {applySelection, pairLoader, combine, trackSessions} = require('../web/viewer-loader.js');
const earth = 6371000, rad = Math.PI / 180, gravity = 9.80665;
function trajectory({duration = 10000, speed = 10, acceleration = 0, radius = null, direction = 1} = {}) {
  const n = 251, seconds = Array.from({length:n}, (_, i) => i * duration / (n - 1) / 1000);
  const distance = seconds.map(t => speed * t + acceleration * t * t / 2);
  const xy = distance.map(s => radius ? [radius * Math.sin(s / radius), direction * radius * (1 - Math.cos(s / radius))] : [s, 0]);
  return {time_ms:seconds.map(t => t * 1000), speed_kmh:seconds.map(t => (speed + acceleration * t) * 3.6),
    latitude_deg:xy.map(p => 44 + p[1] / earth / rad), longitude_deg:xy.map(p => 12 + p[0] / earth / rad / Math.cos(44 * rad)),
    length_m:distance.at(-1), duration_ms:duration};
}
test('GPS acceleration estimates: uniform straight, constant acceleration, and signed circular motion', () => {
  const straight = trajectory(), before = JSON.stringify(straight), still = c.estimateAcceleration(straight);
  for (let i = 10; i < 240; i++) {assert.ok(Math.abs(still.accel_long_g[i]) < 1e-9); assert.ok(Math.abs(still.accel_lat_g[i]) < 1e-9);}
  assert.equal(JSON.stringify(straight), before);
  const accelerating = c.estimateAcceleration(trajectory({acceleration:2}));
  for (let i = 10; i < 240; i++) assert.ok(Math.abs(accelerating.accel_long_g[i] - 2 / gravity) < 1e-9);
  for (const direction of [-1, 1]) {
    const turning = c.estimateAcceleration(trajectory({radius:30, direction}));
    for (let i = 10; i < 240; i++) assert.ok(Math.abs(turning.accel_lat_g[i] - direction * 100 / 30 / gravity) < .0001);
  }
});
test('GPS derivative guards preserve missing samples, clock gaps, slow motion and outliers as null', () => {
  const missing = trajectory(); missing.speed_kmh[125] = null;
  assert.equal(c.estimateAcceleration(missing).accel_long_g[125], null);
  assert.equal(c.estimateAcceleration(missing).accel_long_g[124], null);
  const clockGap = trajectory(); for (let i = 125; i < 251; i++) clockGap.time_ms[i] += 2000;
  assert.equal(c.estimateAcceleration(clockGap).accel_long_g[125], null);
  const spike = trajectory(); spike.speed_kmh[130] = 210;
  assert.equal(c.estimateAcceleration(spike).accel_long_g[125], null);
  const slow = c.estimateAcceleration(trajectory({speed:.5, radius:30}));
  assert.equal(slow.accel_lat_g[125], null);
  assert.equal(slow.accel_lat_g[0], null);
  assert.deepEqual(c.resampleSignal([0, null, 2, 3], [0, 2/3, 1]), [0, null, 3]);
});
test('A minus B delta uses same position on distance and time axes, and has no fabricated finish', () => {
  const a = trajectory(), b = trajectory({duration:11000, speed:100/11}), alignment = c.spatialAlignment(a,b);
  assert.equal(alignment.eligible,true);
  assert.ok(Math.abs(c.comparisonDelta(a,b,alignment,'analysis',.5) + .5) < 1e-8);
  assert.ok(Math.abs(c.comparisonDelta(a,b,alignment,'ghost',5/11) + .5) < 1e-8);
  assert.equal(c.comparisonDelta(a,b,alignment,'ghost',1),null, 'A has finished before the shared clock ends');
  assert.equal(c.comparisonDelta(a,b,{...alignment,eligible:false},'analysis',.5),null);
  const shifted = {...b, longitude_deg:b.longitude_deg.map(v=>v + .5/earth/rad/Math.cos(44*rad))};
  const edge = c.spatialAlignment(a,shifted);
  assert.equal(edge.eligible,true); assert.equal(c.comparisonDelta(a,shifted,edge,'analysis',0),null);
  const filtered = c.smoothSeries([c.estimateAcceleration(a), c.estimateAcceleration(b)], 4);
  assert.equal(filtered[0].time_ms,a.time_ms); assert.equal(filtered[0].latitude_deg,a.latitude_deg);
  assert.ok(Math.abs(c.comparisonDelta(a,b,alignment,'analysis',1) + 1) < 1e-8);
});
test('viewer entry selects requested lap, rejects unusable laps, and does not confuse equal lap numbers', () => {
  const data = {defaults:['one:1','two:1'], laps:[{id:'one:1',eligible:true,duration_ms:10}, {id:'one:2',eligible:true,duration_ms:12}, {id:'two:1',eligible:true,duration_ms:9}, {id:'one:3',eligible:false}]};
  const selected = applySelection(data,new URLSearchParams('lapA=one%3A2&lapB=two%3A1&view=compare'));
  assert.deepEqual(selected.defaults,['one:2','two:1']);
  assert.equal(selected.initial_axis,'analysis');
  assert.equal(applySelection(data,new URLSearchParams('view=single')).initial_view,'single');
  assert.throws(()=>applySelection(data,new URLSearchParams('lapA=one%3A3')),/недоступен/);
  assert.throws(()=>applySelection(data,new URLSearchParams('lapB=missing')),/недоступен/);
});
test('single lap loads only A, toggles comparison, and returns to the selected session', async () => {
  const frames=[], nodes=new Map(), compared=new Map();
  class Element extends LayoutElement {
    constructor(id='') { super(); this.id=id;this.value='';this.children=[];this.events={};this.clientWidth=600;this.clientHeight=300;}
    addEventListener(name,fn) {this.events[name]=fn;} append(child) {this.children.push(child);} replaceChildren() {this.children=[];}
    change(value) {this.value=value;this.events.change({target:this});}
    getBoundingClientRect() {return {width:600,height:300,left:0,top:0};}
    focus() {} setPointerCapture() {} releasePointerCapture() {}
    getContext() {return this.ctx ||= new Proxy({}, {get(target,name) {return target[name] || ((...args)=>{for(const v of args) if(typeof v==='number') assert.ok(Number.isFinite(v),name);});}});}
  }
  const get=id=>{if(!nodes.has(id))nodes.set(id,new Element(id));return nodes.get(id);};
  const samples={'s:1':trajectory(), 's:2':trajectory({duration:11000,speed:100/11}), 'peer:1':trajectory()};
  const data={track:'Test',sessions:[{session_id:'s',track:'Test',configuration:'Long',eligible_count:2,full_lap_count:2,gap_threshold_ms:200}],
    laps:[1,2].map(lap=>({id:'s:'+lap,session_id:'s',lap,eligible:true,type:'full',time:'0:10',length_m:100,duration_ms:samples['s:'+lap].duration_ms})),
    defaults:['s:2','s:1'],initial_view:'single',initial_axis:'analysis',eligible_count:2,full_lap_count:2,limits:{relative_length:.03,p95_m:20,max_m:50}};
  get('comparison-data').textContent=JSON.stringify(data);get('map-config').textContent='{}';
  class Satellite {setOffset() {}}
  const requests=[], loadPair=pairLoader(async path=>{requests.push(path);return samples[decodeURIComponent(path.split('/')[1])];});
  const peer={...data.sessions[0],session_id:'peer',eligible_count:1,full_lap_count:1,
    laps:[{...data.laps[0],session_id:'peer',id:'peer:1'}]};
  const metadataRequests=[];
  const loadTrack=async reference=>combine(await trackSessions(reference, async path=>{
    metadataRequests.push(path);
    if(path==='sessions') return {sessions:[
      {id:'s',track:'Test',configuration:'Long',status:'ready'},
      {id:'peer',track:'Legacy',track_display:' TEST ',configuration:'long',status:'ready'},
      {id:'short',track:'Test',configuration:'Short',status:'ready'},
      {id:'other',track:'Elsewhere',configuration:'Long',status:'ready'},
      {id:'pending',track:'Test',configuration:'Long',status:'analyzing'}]};
    assert.equal(path,'sessions/peer/laps');return peer;
  }));
  const context={URLSearchParams,document:{getElementById:get,createElement:()=>new Element(),querySelectorAll:selector=>selector==='.comparison-only'?[get('bControl')]:[]},
    LapScopeApp:{settings:{},loadPair,loadTrack},MyChronTiles:{Layer:Satellite,normalizeOffset:v=>v||{east:0,north:0}},addEventListener:()=>{},requestAnimationFrame:fn=>frames.push(fn)};
  vm.runInNewContext(fs.readFileSync(require.resolve('../web/comparison.js'),'utf8'),layoutContext(context));
  const settled=async()=>{await new Promise(resolve=>setImmediate(resolve));for(const fn of frames.splice(0))fn(0);}; await settled();
  assert.equal(requests.length,1); assert.match(requests[0],/s%3A2/);
  assert.equal(get('viewMode').value,'single'); assert.equal(get('deltaPanel').hidden,true);assert.equal(get('bControl').hidden,true);
  assert.equal(get('reference').value,'s:2');assert.equal(get('backLink').href,'/#session=s&lap=s%3A2');
  assert.equal(get('mapSpeedLegend').hidden,false);
  assert.deepEqual(metadataRequests,[]);
  get('viewMode').change('compare');await settled();
  assert.deepEqual(metadataRequests,['sessions','sessions/peer/laps']);
  assert.deepEqual(get('sessionB').children.map(node=>node.value),['s','peer']);
  for(const id of ['sessionA','sessionB']) assert.ok(get(id).children.every(option=>option.textContent.includes('Лучший круг 0:10.000')));
  assert.equal(requests.length,2);assert.equal(get('deltaPanel').hidden,false);assert.equal(get('bControl').hidden,false);
  assert.equal(get('reference').value,'s:2');assert.equal(get('comparison').value,'s:1');
  get('cursor').events.input({target:{value:'500'}});await settled();
  assert.equal(get('delta').textContent,'+0.500 с');
  get('sessionB').change('peer');await settled();
  assert.equal(get('reference').value,'s:2');assert.equal(get('comparison').value,'peer:1');
  const returnPath=new URLSearchParams(get('analysisSettings').href.split('#')[1]).get('return');
  const query=new URL(returnPath,'http://localhost').searchParams;
  assert.deepEqual(query.getAll('session'),['s']);assert.equal(query.get('scope'),'track');
  assert.equal(query.get('lapA'),'s:2');assert.equal(query.get('lapB'),'peer:1');
  get('viewMode').change('single');await settled(); assert.equal(requests.length,3);assert.equal(get('deltaPanel').hidden,true);
});

test('GPS driving zones detect sustained acceleration/deceleration and preserve source telemetry', () => {
  const accelerating=c.estimateAcceleration(trajectory({acceleration:2}));
  const braking=c.estimateAcceleration(trajectory({speed:40,acceleration:-2}));
  const before=JSON.stringify(accelerating);
  assert.deepEqual(c.drivingZones(c.estimateAcceleration(trajectory())),[]);
  assert.equal(c.drivingZones(accelerating).length,1);
  assert.equal(c.drivingZones(accelerating)[0].kind,'acceleration');
  assert.equal(c.drivingZones(braking)[0].kind,'deceleration');
  assert.equal(JSON.stringify(accelerating),before);
});
test('zone hysteresis rejects short chatter, gaps and slow motion without joining across missing data', () => {
  const lap={time_ms:Array.from({length:41},(_,i)=>i*50),speed_kmh:Array(41).fill(40),accel_long_g:Array(41).fill(0)};
  for(let i=1;i<20;i++)lap.accel_long_g[i]=i%2?.13:.07;
  assert.equal(c.drivingZones(lap).length,1,'hysteresis retains sustained near-threshold acceleration');
  lap.accel_long_g.fill(0); for(let i=1;i<5;i++)lap.accel_long_g[i]=-.2;
  assert.equal(c.drivingZones(lap).length,0,'150ms pulse is not a braking zone');
  lap.accel_long_g.fill(-.2);lap.accel_long_g[20]=null;
  const spans=c.drivingZones(lap);assert.equal(spans.length,2);assert.ok(spans[0].end<20&&spans[1].start>20);
  lap.speed_kmh.fill(5);assert.equal(c.drivingZones(lap).length,0);
});
test('display preferences are allowlisted and do not alter lap clocks or axis selection', () => {
  assert.deepEqual(c.displaySettings({smoothing:4,driving_zones:true,language:'en'}),{smoothing:4,drivingZones:true});
  assert.deepEqual(c.displaySettings({smoothing:'4',driving_zones:'true'}),{smoothing:1,drivingZones:false});
  const data={defaults:['a','b'],laps:[{id:'a',eligible:true,duration_ms:10},{id:'b',eligible:true,duration_ms:11}]};
  assert.equal(applySelection(data,new URLSearchParams('axis=ghost')).initial_axis,'ghost');
});
test('viewer English catalog uses motorsport terms with matching RU coverage', () => {
  const dictionary=require('../web/i18n-viewer.js');
  assert.deepEqual(Object.keys(dictionary.en),Object.keys(dictionary.ru));
  const entries=Object.values(dictionary.en);
  for(const phrase of ['Racing line','Reference lap','Cumulative time delta','Longitudinal acceleration','Lateral acceleration']) assert.ok(entries.includes(phrase),phrase);
  assert.ok(entries.every(text=>!/[А-Яа-яЁё]/.test(text)));
});

function eventLap(values, step=50) {
  return {time_ms:values.map((_,i)=>i*step), speed_kmh:values.map(()=>60), accel_long_g:values};
}
test('one marker at each confirmed transition, including pickup after coasting', () => {
  const run = value => Array(12).fill(value);
  const lap = eventLap([...run(.2), ...run(-.18), ...run(0), ...run(-.3), ...run(.2), ...run(0), ...run(.2)]);
  const events = c.drivingEvents(lap);
  assert.deepEqual(events.map(e => [e.kind, e.index]), [['braking',12], ['pickup',48], ['pickup',72]]);
  assert.deepEqual(c.drivingEvents(eventLap([...run(0), ...run(.2)])).map(e => e.kind), ['pickup']);
  assert.deepEqual(c.drivingEvents(eventLap([...run(0), ...run(-.2)])), []);
});
test('unconfirmed changes and recording boundaries do not create events', () => {
  const first = Array(12).fill(.2), second = Array(12).fill(-.3);
  assert.deepEqual(c.drivingEvents(eventLap([...first, ...second.slice(0,4), ...first])), []);
  assert.deepEqual(c.drivingEvents(eventLap([...first, null, ...second])), []);
  const gap = eventLap([...first, ...second]);
  gap.time_ms = gap.time_ms.map((t,i) => i >= 12 ? t + 1500 : t);
  assert.deepEqual(c.drivingEvents(gap), []);
  const slow = eventLap([...first, ...second]); slow.speed_kmh.fill(5);
  assert.deepEqual(c.drivingEvents(slow), []);
});
test('both laps paint in track order regardless of elapsed time or A/B draw order', () => {
  const lap = (id, transition, step) => ({id, ...eventLap(Array.from({length:60}, (_,i) =>
    i < transition ? .2 : i < transition + 12 ? -.3 : .2), step)});
  const a = lap('a', 15, 60), b = lap('b', 16, 50);
  const kinds = marks => marks.map(m => [m.kind, m.side]);
  const identity = a.time_ms.map((_,i) => i / 59);
  assert.deepEqual(kinds(c.mapEvents(a,b,identity)), [['braking','A'],['braking','B'],['pickup','A'],['pickup','B']]);
  const shifted = identity.map(u => u + 3 / 59);
  assert.deepEqual(kinds(c.mapEvents(a,b,shifted)), [['braking','B'],['braking','A'],['pickup','B'],['pickup','A']]);
  assert.deepEqual(kinds(c.mapEvents(a,a,identity)), [['braking','A'],['pickup','A']]);
});
test('comparison defaults use target-session best or same-session second best with self-comparison fallback', () => {
  const {combine,defaultComparison}=require('../web/viewer-loader.js');
  const laps=[
    {id:'a:4',session_id:'a',lap:4,duration_ms:120,eligible:true},
    {id:'a:1',session_id:'a',lap:1,duration_ms:100,eligible:true},
    {id:'a:2',session_id:'a',lap:2,duration_ms:110,eligible:true},
    {id:'a:3',session_id:'a',lap:3,duration_ms:1,eligible:false,type:'out'},
    {id:'b:1',session_id:'b',lap:1,duration_ms:130,eligible:true},
    {id:'b:2',session_id:'b',lap:2,duration_ms:125,eligible:true}];
  const data={laps};
  for(const [a,target,want] of [['a:1','a','a:2'],['a:4','a','a:2'],['a:2','a','a:1'],['a:4','b','b:2']]){
    assert.equal(c.defaultComparisonLap(data,a,target).id,want);
    assert.equal(defaultComparison(laps,laps.find(l=>l.id===a),target).id,want);
  }
  assert.equal(c.defaultComparisonLap({laps:[laps[1]]},'a:1','a').id,'a:1');
  const tied={laps:[{...laps[0],duration_ms:100},{...laps[1]},{...laps[2],duration_ms:100}]};
  assert.equal(c.defaultComparisonLap(tied,'a:1','a').id,'a:2');
  const combined=combine(['a','b'].map(session_id=>({session_id,laps:laps.filter(l=>l.session_id===session_id),full_lap_count:2})));
  assert.deepEqual(combined.defaults,['a:1','b:2']);
  assert.deepEqual(applySelection(combined,new URLSearchParams('lapA=a:4')).defaults,['a:4','b:2']);
  const single=combine([{session_id:'a',laps:laps.filter(l=>l.session_id==='a'),full_lap_count:3}]);
  assert.deepEqual(applySelection(single,new URLSearchParams('lapA=a:4')).defaults,['a:4','a:2']);
  assert.deepEqual(applySelection(single,new URLSearchParams('lapA=a:4&lapB=a:1')).defaults,['a:4','a:1'],'explicit B stays selected');
});

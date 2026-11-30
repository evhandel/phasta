const test = require('node:test');
const assert = require('node:assert/strict');
const cs = require('../web/common-start.js');
const comparison = require('../web/comparison.js');
const {sourceLoader, combine} = require('../web/viewer-loader.js');
const R = 6371000, rad = Math.PI/180;
function fixture() {
  const times = Array.from({length:321}, (_, i) => i*100), radius = 100;
  const angle = t => t <= 20000 ? t/10000*2*Math.PI : 4*Math.PI+(t-20000)/12000*2*Math.PI;
  const gps = {time_ms:times, speed_m_s:times.map(t=>radius*2*Math.PI/(t<=20000?10:12)),
    latitude_deg:times.map(t=>44+radius*(1-Math.cos(angle(t)))/R/rad),
    longitude_deg:times.map(t=>12+radius*Math.sin(angle(t))/R/rad/Math.cos(44*rad)), valid:times.map(()=>true)};
  const source = {version:1, gap_threshold_ms:200, gps,
    laps:[{lap:1,type:'full',start_ms:0,end_ms:10000},{lap:2,type:'full',start_ms:10000,end_ms:20000},{lap:3,type:'in',start_ms:20000,end_ms:32000}],
    channels:{rpm:{time_ms:times,values:times.map(t=>t/10),gap_threshold_ms:200},
      temperature_a:{time_ms:times,values:times.map(t=>40+t/10000),gap_threshold_ms:200}}};
  const lap = {id:'s:2',session_id:'s',lap:2,type:'full',start_ms:10000,end_ms:20000,duration_ms:10000,time:'0:10.000',eligible:true,
    sector_boundaries_ms:[0,5000,10000],sector_names:['S1','S2'],rpm:[-1,-1],temperatures:{temperature_a:[-1,-1]}};
  const line = angle => ({lat:44+radius*(1-Math.cos(angle))/R/rad,lon:12+radius*Math.sin(angle)/R/rad/Math.cos(44*rad),dx:Math.cos(angle),dy:Math.sin(angle)});
  return {source,lap,line};
}
const near = (actual,expected,tolerance=.2) => assert.ok(Math.abs(actual-expected)<tolerance, `${actual} != ${expected}`);
test('virtual lap borrows real next-lap samples and preserves official data and channel clocks', () => {
  const {source,lap,line} = fixture(), before=JSON.stringify({source,lap});
  const result = cs.virtualLap(source,lap,line(.2),1001);
  near(result.start_ms,10000+.2/(2*Math.PI)*10000);
  near(result.end_ms,20000+.2/(2*Math.PI)*12000);
  near(result.duration_ms,10000+.2/(2*Math.PI)*2000);
  assert.ok(result.duration_ms>lap.duration_ms+60, 'different next-lap pace changes virtual duration; it is not a wrapped original lap');
  assert.equal(result.official_duration_ms,10000);
  assert.equal(result.time_ms[0],0); assert.equal(result.time_ms.at(-1),result.duration_ms);
  assert.equal(result.rpm.at(-1),2030); assert.equal(result.temperatures.temperature_a.at(-1),42.03);
  assert.equal(result.sector_boundaries_ms,undefined); assert.equal(result.sector_names,undefined);
  assert.equal(JSON.stringify({source,lap}),before);
});
test('a line earlier in the lap borrows the previous lap, not a rotated current lap', () => {
  const {source,lap,line}=fixture(), result=cs.virtualLap(source,lap,line(-.2),1001);
  near(result.start_ms,10000-.2/(2*Math.PI)*10000);
  near(result.end_ms,20000-.2/(2*Math.PI)*10000);
  assert.ok(result.rpm[0]<1000);
});
test('exact first and last source samples on the gate need no data beyond them', () => {
  const {source,lap,line}=fixture();
  for(const key of Object.keys(source.gps)) source.gps[key]=source.gps[key].slice(100,201);
  source.laps=[source.laps[1]];
  const result=cs.virtualLap(source,lap,line(0),101);
  near(result.start_ms,10000,1e-5);near(result.end_ms,20000,1e-5);
});
test('missing neighbouring samples, source clocks, quality, stops and malformed shapes are rejected', () => {
  for(const change of ['missing','bad-boundary','bad-interior','gap','reverse-clock','null','stop','shape']) {
    const {source,lap,line}=fixture();
    if(change==='missing') for(const key of Object.keys(source.gps))source.gps[key]=source.gps[key].slice(0,201);
    if(change==='bad-boundary')source.gps.valid[103]=false;
    if(change==='bad-interior')source.gps.valid[160]=false;
    if(change==='gap')source.gps.time_ms[160]+=150;
    if(change==='reverse-clock')source.gps.time_ms[160]=source.gps.time_ms[159];
    if(change==='null')source.gps.latitude_deg[160]=null;
    if(change==='stop')source.gps.speed_m_s[150]=source.gps.speed_m_s[151]=0;
    if(change==='shape')source.gps.valid.pop();
    assert.throws(()=>cs.virtualLap(source,lap,line(.2),1001),undefined,change);
  }
});
test('reverse crossings and multiple crossings cannot silently choose another lap', () => {
  const {source,lap,line}=fixture();
  const reverse=structuredClone(source);
  reverse.gps.longitude_deg=reverse.gps.longitude_deg.map(lon=>24-lon);
  assert.throws(()=>cs.virtualLap(reverse,lap,line(.2),1001),e=>['crossing','direction'].includes(e.code));
  const repeated=structuredClone(source);
  // Pass the same nearby gate back and forth around the official boundary.
  repeated.gps.longitude_deg[105]=repeated.gps.longitude_deg[102];
  assert.throws(()=>cs.virtualLap(repeated,lap,line(.2),1001),e=>['crossing','direction'].includes(e.code));
});
test('native channel sampling never extrapolates, bridges bad records or hides skipped gaps', () => {
  const channel={time_ms:[0,10,20,30,40,50,100],values:[0,1,null,3,4,5,10],gap_threshold_ms:20};
  assert.deepEqual(cs.sampleChannel(channel,[-1,0,5,15,35,50,75,100,101]),[null,0,0,null,null,5,null,null,null]);
  assert.deepEqual(cs.sampleChannel({...channel,time_ms:[0,1,1]},[0,1]),[null,null]);
});
test('common measured endpoints give zero initial delta and full virtual duration difference', () => {
  const {source,lap,line}=fixture();
  const a=cs.virtualLap(source,lap,line(0),1001), b=cs.virtualLap(source,lap,line(0),1001);
  b.time_ms=b.time_ms.map(t=>t*1.02);b.duration_ms*=1.02;
  // Lateral offset on the common perpendicular gate, with matching lap geometry.
  b.latitude_deg=b.latitude_deg.map(lat=>lat+1/R/rad);
  const alignment=comparison.spatialAlignment(a,b);
  assert.equal(alignment.eligible,true);assert.equal(alignment.mapping[0],0);assert.equal(alignment.mapping.at(-1),1);
  near(comparison.modeReading(a,b,alignment,'analysis',0).delta,0,1e-8);
  near(comparison.modeReading(a,b,alignment,'analysis',1).delta,.2,1e-8);
});
test('length tolerance uses max(20 m, 3% of larger length), including legacy limits', () => {
  const a={length_m:100,latitude_deg:[44,44],longitude_deg:[12,12]}, limits={relative_length:.03,p95_m:20,max_m:50};
  for(const [x,y,ok] of [[100,120,true],[100,120.001,false],[970,1000,true],[969.999,1000,false],[647,667,true],[646.98,667,false]]) {
    assert.equal(comparison.metrics({...a,length_m:x},{...a,length_m:y},limits).eligible,ok,`${x}/${y}`);
    assert.equal(comparison.metrics({...a,length_m:y},{...a,length_m:x},{...limits,absolute_length_m:20}).eligible,ok);
  }
  const distant={...a,latitude_deg:[45,45]}; assert.equal(comparison.metrics(a,distant,limits).eligible,false);
});
test('source loading is on demand, cached per session, abortable and skips external laps', async () => {
  const {source}=fixture(), calls=[];
  const load=sourceLoader(async (url,options)=>{calls.push({url,signal:options.signal});return source;});
  const data={sessions:[{session_id:'s'},{session_id:'x',external:true}],laps:[{id:'s:1',session_id:'s'},{id:'s:2',session_id:'s'},{id:'x:1',session_id:'x'}]};
  await load(data,['s:1'],false);assert.equal(calls.length,0);
  await load(data,['s:1','s:2','x:1'],true);assert.equal(calls.length,1);
  await load(data,['s:2'],true);assert.equal(calls.length,1);assert.equal(calls[0].signal.aborted,true);
  const combined=combine([{session_id:'s',common_start_source:source,laps:[],full_lap_count:0}]);
  assert.equal(combined.common_start_source,undefined);assert.equal(combined.sessions[0].common_start_source,source);
});
test('old exports and external laps cannot fake missing neighbouring recording data', () => {
  const {source,lap,line}=fixture();
  const ready=cs.virtualLap(source,lap,line(0),1001);
  assert.throws(()=>cs.build([ready],[{session_id:'s'}]),e=>e.code==='source'&&e.lane==='A');
  assert.throws(()=>cs.build([{...ready,external:true}],[{session_id:'s',common_start_source:source}]),e=>e.code==='source');
});
test('start lines match within a few metres and the same direction; otherwise they differ', () => {
  // Due north from (44, 12): 1 m step, 1001 points; offset is the start shift in metres.
  const straight = (north = 0, east = 0, heading = 1) => ({
    latitude_deg:Array.from({length:1001}, (_, i) => 44 + (north + heading*i)/R/rad),
    longitude_deg:Array.from({length:1001}, () => 12 + east/R/rad/Math.cos(44*rad))});
  assert.equal(cs.sameStart([straight(), straight(3, 2)]), true, 'GPS jitter of a few metres');
  assert.equal(cs.sameStart([straight(), straight(-9, 15), straight(0, -19)]), true);
  assert.equal(cs.sameStart([straight(), straight(30)]), false, 'start 30 m further along');
  assert.equal(cs.sameStart([straight(), straight(0, 40)]), false, 'parallel line 40 m aside');
  assert.equal(cs.sameStart([straight(), straight(0, 0, -1)]), false, 'opposite direction');
  assert.equal(cs.sameStart([straight(), straight(), straight(50)]), false, 'any of B–D differs');
  assert.throws(() => cs.sameStart([{latitude_deg:[44, 44], longitude_deg:[12, 12]}, straight()]), e => e.code === 'gps');
});

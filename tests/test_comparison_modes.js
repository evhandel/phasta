const {LayoutElement, layoutContext, openChip} = require('./viewer-dom.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const c = require('../web/comparison.js');
const rad = Math.PI / 180, earth = 6371000;
function straight({warp = u => u, offset = 0, lateral = 0, duration = 100000, n = 501} = {}) {
  const progress = Array.from({length:n}, (_, i) => warp(i / (n - 1)));
  return {length_m:1000, duration_ms:duration,
    time_ms:progress.map(u => u * duration),
    speed_kmh:progress.map(() => 3600000 / duration),
    latitude_deg:progress.map(() => 44 + lateral / earth / rad),
    longitude_deg:progress.map(u => 12 + (u * 1000 + offset) / (earth * Math.cos(44 * rad)) / rad)};
}
test('spatial gates remove progress distortion and compare the same physical station', () => {
  const a = straight(), b = straight({warp:u=>u + .02 * Math.sin(Math.PI * u), lateral:3, duration:110000});
  const before = JSON.stringify([a,b]), aligned = c.spatialAlignment(a,b);
  assert.equal(aligned.eligible,true); assert.equal(aligned.coverage,1);
  for (const u of [.1,.25,.5,.8]) {
    const r = c.modeReading(a,b,aligned,'analysis',u);
    assert.ok(Math.abs(r.delta - 10 * u) < 1e-7);
    assert.ok(Math.abs(r.A.lon - r.B.lon) < 1e-10);
    assert.notEqual(r.A.lat,r.B.lat);
  }
  assert.ok(Math.abs(c.reading(a,b,.5).delta - 5) > 2, 'legacy normalization was measurably wrong');
  const reversed = c.spatialAlignment(b,a), at = c.modeReading(b,a,reversed,'analysis',.5);
  assert.ok(Math.abs(at.delta + 5.2) < 1e-6);
  assert.equal(JSON.stringify([a,b]),before);
});
test('missing boundary intersections remain null, never forced to official lap endpoints', () => {
  const a = straight(), b = straight({offset:5, duration:110000}), aligned = c.spatialAlignment(a,b);
  assert.equal(aligned.eligible,true); assert.ok(aligned.coverage<1);
  assert.equal(c.modeReading(a,b,aligned,'analysis',0).delta,null);
  const end = c.modeReading(a,b,aligned,'analysis',1);
  assert.ok(Math.abs(end.delta - 9.45)<1e-6);
  assert.equal((b.duration_ms-a.duration_ms)/1000,10);
  assert.equal(c.nullableSample([null,1],.5),null);
  assert.equal(c.nullableSample([1,null],0),1);
});
test('opposite direction, remote geometry and multiple forward crossings fail closed', () => {
  const a = straight();
  assert.equal(c.spatialAlignment(a,straight({warp:u=>1-u})).eligible,false);
  assert.equal(c.spatialAlignment(a,straight({lateral:30})).eligible,false);
  const ambiguous = c.spatialAlignment(a,straight({warp:u=>u+.025*Math.sin(80*Math.PI*u)}));
  assert.ok(ambiguous.ambiguous>0); assert.equal(ambiguous.eligible,false);
  assert.equal(c.modeReading(a,a,ambiguous,'analysis',.5).delta,null);
});
test('ghost positions use identical elapsed time, invert nonuniform clocks and stop at finish', () => {
  const a = straight(), b = straight({warp:u=>u+.02*Math.sin(Math.PI*u),duration:110000});
  const alignment = c.spatialAlignment(a,b);
  const mid = c.modeReading(a,b,alignment,'ghost',.5);
  assert.equal(mid.elapsed,55); assert.equal(mid.A.time,55); assert.equal(mid.B.time,55);
  assert.ok(mid.A.lon > mid.B.lon); assert.equal(mid.delta,null);
  const finish = c.modeReading(a,b,alignment,'ghost',1);
  assert.equal(finish.A.finished,true); assert.equal(finish.B.finished,true);
  assert.equal(finish.A.time,100); assert.equal(finish.B.time,110);
  assert.equal(finish.A.lon,a.longitude_deg.at(-1)); assert.equal(finish.A.speed,null);
  assert.equal(c.timeU(a,-1),null); assert.equal(c.timeU(a,100001),null);
  const [sa,sb] = c.modeSeries(a,b,alignment,'ghost');
  assert.equal(sa.speed_kmh.at(-1),null); assert.equal(sb.speed_kmh.at(-1),b.speed_kmh.at(-1));
});
test('spatial and time resampling preserve RPM absence and gaps', () => {
  assert.deepEqual(c.resampleRpm([1000,null,3000,4000],[0,1]),[1000,null]);
  const a = straight(), b = straight({offset:5});
  a.rpm = a.time_ms.map((_,i)=> i===250 ? null : 10000+i);
  const aligned = c.spatialAlignment(a,b);
  const r = c.modeReading(a,b,aligned,'ghost',.5);
  assert.equal(r.A.rpm,null); assert.equal(r.B.rpm,null);
  const [sa,sb] = c.modeSeries(a,b,aligned,'ghost');
  assert.equal(sa.rpm[250],null); assert.equal(sb.rpm,undefined);
});
// Real-session fixtures come from private recordings in the ignored analysis/ directory.
const localFixtures=['a_1270-77d8c01f8d','a_0201-0e289c8a4b','a_1252-e3052854d4'].every(folder=>fs.existsSync(`analysis/${folder}/compare.html`));
const needsLocalFixtures={skip: !localFixtures && 'needs local analysis/ fixtures, not in the repository'};
function payload(folder) {
  return JSON.parse(fs.readFileSync(`analysis/${folder}/compare.html`,'utf8').match(/<script id="comparison-data" type="application\/json">(.*?)<\/script>/s)[1]);
}
test('screenshot pair corrects ~0.205 s to ~0.038 s without altering recorded finish times', needsLocalFixtures, () => {
  const data = payload('a_1270-77d8c01f8d');
  const a = data.laps.find(l=>l.id.startsWith('8b40')&&l.lap===22), b = data.laps.find(l=>l.id.startsWith('77d8')&&l.lap===14);
  const alignment = c.spatialAlignment(a,b), u = 270.8/a.length_m;
  assert.equal(alignment.eligible,true);
  assert.ok(c.reading(a,b,u).delta>.20);
  const r = c.modeReading(a,b,alignment,'analysis',u);
  assert.ok(r.delta>.035 && r.delta<.042);
  assert.equal(a.duration_ms,73521); assert.equal(b.duration_ms,73642);
  const ghost = c.modeReading(a,b,alignment,'ghost',r.A.time*1000/Math.max(a.duration_ms,b.duration_ms));
  assert.ok(Math.abs(ghost.A.time-ghost.B.time)<1e-12);
});
test('real defaults align against every eligible lap at all three configured locations', needsLocalFixtures, () => {
  for (const folder of ['a_1270-77d8c01f8d','a_0201-0e289c8a4b','a_1252-e3052854d4']) {
    const data=payload(folder), a=data.laps.find(l=>l.id===data.defaults[0]);
    for(const b of data.laps.filter(l=>l.eligible)) {
      const alignment=c.spatialAlignment(a,b);
      assert.equal(alignment.eligible,true,`${folder} / ${b.id}`);
      let previous=-1;
      for(const u of alignment.mapping.filter(Number.isFinite)) {assert.ok(u>previous); previous=u;}
    }
  }
});
test('UI mode switch, playback, seeking, swap and finish update one shared cursor', () => {
  const frames=[];
  class Element extends LayoutElement {
    constructor(id='') { super(); this.id=id;this.value='';this.children=[];this.events={};this.clientWidth=600;this.clientHeight=300;}
    addEventListener(name,fn) {this.events[name]=fn;}
    append(child) {this.children.push(child);} replaceChildren() {this.children=[];}
    change(value) {this.value=value;this.events.change({target:this});}
    getBoundingClientRect() {return {width:600,height:300,left:0,top:0};}
    focus() {} setPointerCapture() {} releasePointerCapture() {}
    getContext() {return this.ctx ||= new Proxy({}, {get(target,name) {return target[name] || ((...args)=>{for(const v of args) if(typeof v==='number') assert.ok(Number.isFinite(v),name);});}});}
  }
  const nodes=new Map(),get=id=>{if(!nodes.has(id))nodes.set(id,new Element(id));return nodes.get(id);};
  const make=(id,duration)=>({...straight({duration}),speed_kmh:Array.from({length:501},(_,i)=>i===250?100:40),id,session_id:id,lap:1,eligible:true,time:'time',type:'full'});
  const data={track:'Test',sessions:['a','b'].map(session_id=>({session_id,eligible_count:1,gap_threshold_ms:200})),laps:[make('a',1000),make('b',2000)],defaults:['a','b'],eligible_count:2,full_lap_count:2,limits:{relative_length:.03,p95_m:20,max_m:50}};
  get('comparison-data').textContent=JSON.stringify(data);get('map-config').textContent='{}';get('playbackRate').value='1';
  class Satellite {setOffset(){} setPair(){}}
  const context={document:{getElementById:get,createElement:()=>new Element(),querySelectorAll:()=>[]},getComputedStyle:()=>({getPropertyValue:()=>''}),MyChronTiles:{Layer:Satellite,normalizeOffset:v=>v||{east:0,north:0}},localStorage:{getItem:()=>null},addEventListener:()=>{},requestAnimationFrame:fn=>frames.push(fn)};
  vm.runInNewContext(fs.readFileSync(require.resolve('../web/comparison.js'),'utf8'),layoutContext(context));
  const frame=t=>{for(const fn of frames.splice(0))fn(t);};frame(0);
  assert.equal(get('axisMetres').getAttribute('aria-pressed'),'true');
  assert.equal(get('axisLabel').textContent,'м · вдоль круга A');
  get('axisSeconds').events.click();frame(0);
  assert.equal(get('deltaPanel').hidden,false);assert.equal(get('playback').hidden,false);
  assert.equal(get('axisLabel').textContent,'с · от общего старта');assert.equal(get('cursorDeltaB').textContent,'+0.000');
  // Official lap time difference is in chip B (B − A); the unselected section row is hidden.
  assert.equal(get('chipDeltaB').textContent,'+1.000');assert.equal(get('section').hidden,true);assert.match(get('cursor').getAttribute('aria-valuetext'),/^0:00\.000 · B − A \+0\.000$/);
  get('play').events.click();frame(0);frame(200);frame(200);
  assert.equal(get('cursorPosition').textContent,'0:00.200');assert.equal(get('cursorPositionCell').title,'Время после общего старта');
  assert.equal(get('cursorTimeA').textContent,'0:00.200');assert.equal(get('cursorTimeB').textContent,'0:00.200');
  get('cursor').events.input({target:{value:'750'}});frame(300);
  assert.match(get('play').textContent,/Воспроизвести/);
  assert.equal(get('cursorSpeedA').textContent,'финиш');assert.equal(get('cursorTimeB').textContent,'0:01.500');
  get('play').events.click();frame(300);frame(550);frame(800);frame(800);
  assert.equal(get('cursorSpeedB').textContent,'финиш');assert.match(get('play').textContent,/Воспроизвести/);
  openChip(get,'B');get('lapPopoverReference').events.click();frame(900);assert.equal(get('cursorDeltaB').textContent,'+0.000');assert.equal(get('chipDeltaB').textContent,'−1.000');assert.equal(get('section').hidden,true);
  get('axisMetres').events.click();frame(1000);
  assert.equal(get('deltaPanel').hidden,false);assert.equal(get('playback').hidden,true);
  assert.equal(get('axisLabel').textContent,'м · вдоль круга A');assert.equal(get('cursor').value,0);
  get('cursor').events.input({target:{value:'500'}});frame(1100);
  // Default smoothing is 4 points: a peak of 100 among 40s gives (100 + 3·40) / 4; the delta is the same as without smoothing.
  assert.equal(get('smoothing').value,'4');assert.equal(get('cursorSpeedA').textContent,'55.0 км/ч');
  const defaultDelta=get('cursorDeltaB').textContent;
  get('smoothing').change('1');frame(1150);
  const rawReading=get('cursorSpeedA').textContent, rawDelta=get('cursorDeltaB').textContent;
  assert.equal(rawDelta,defaultDelta);
  assert.equal(rawReading,'100.0 км/ч');assert.equal(get('cursorPositionCell').title,'Дистанция вдоль A');
  get('smoothing').change('8');frame(1200);
  assert.equal(get('cursorSpeedA').textContent,'47.5 км/ч');
  assert.equal(get('cursorDeltaB').textContent,rawDelta);assert.equal(get('cursor').value,500);
  get('axisSeconds').events.click();frame(1300);
  assert.equal(get('smoothing').value,'8');
  get('axisMetres').events.click();frame(1400);
  get('cursor').events.input({target:{value:'500'}});frame(1500);
  get('smoothing').change('1');frame(1600);
  assert.equal(get('cursorSpeedA').textContent,rawReading);

});

test('smoothing suppresses spikes, preserves missing data and zeros, and is reversible', () => {
  const values=[10,10,100,10,10], copy=[...values];
  assert.equal(c.smoothValues(values,2)[2],55);
  assert.equal(c.smoothValues(values,3)[2],40);
  assert.equal(c.smoothValues(values,4)[2],32.5);
  const signal=[0,1,2,3,104,5,6,7,8];
  for (const window of [5,6,7,8]) {
    const left=4-Math.floor(window/2), around=signal.slice(left,left+window);
    assert.equal(c.smoothValues(signal,window)[4],around.reduce((a,b)=>a+b)/window);
    assert.deepEqual(c.smoothValues([0,0,null,100,100],window),[0,0,null,100,100]);
  }
  assert.deepEqual(c.smoothValues([0,0,null,100,100],4),[0,0,null,100,100]);
  assert.deepEqual(c.smoothValues([null,0,null],3),[null,0,null]);
  assert.equal(c.smoothValues(undefined,3),undefined);
  assert.equal(c.smoothValues(values,1),values);
  assert.deepEqual(values,copy);
});
test('smoothing only changes displayed speed and RPM, preserving clocks and geometry', () => {
  const a=straight(),b=straight({duration:110000});
  a.speed_kmh[250]=90; a.rpm=Array(501).fill(10000);a.rpm[250]=16000;
  const alignment=c.spatialAlignment(a,b),before=JSON.stringify([a,b]);
  for(const mode of ['analysis','ghost']) {
    const raw=c.modeSeries(a,b,alignment,mode), filtered=c.smoothSeries(raw,3);
    for(let i=0;i<2;i++) for(const key of ['time_ms','latitude_deg','longitude_deg','duration_ms','length_m'])
      assert.equal(filtered[i][key],raw[i][key],key);
    assert.equal(filtered[1].rpm,undefined);
  }
  const filtered=c.smoothSeries([a,b],3);
  assert.equal(filtered[0].rpm[250],12000);
  assert.equal(JSON.stringify([a,b]),before);
});
test('temperatures always use a 50-point window, independent of the chart smoothing level', () => {
  const id='temperature_'+'a'.repeat(16);
  const values=Array.from({length:120},(_,i)=>i%2?80:90); values[30]=null;
  const lap={time_ms:[0,1],speed_kmh:[1,1],accel_long_g:[0,0],accel_lat_g:[0,0],temperatures:{[id]:values}};
  for (const level of [1,5,8]) {
    const smoothed=c.smoothSeries([lap],level)[0].temperatures[id];
    assert.deepEqual(smoothed,c.smoothValues(values,50));
    assert.equal(smoothed[80],85,'50-point mean of alternating 80/90');
    assert.equal(smoothed[30],null,'gaps stay gaps');
  }
  assert.deepEqual(lap.temperatures[id],values.slice(0,30).concat([null],values.slice(31)),'raw values unchanged');
  assert.equal(c.smoothSeries([{...lap,temperatures:undefined}],3)[0].temperatures,undefined);
});

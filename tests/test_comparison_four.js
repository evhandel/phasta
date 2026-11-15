const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const c = require('../web/comparison.js');
const loader = require('../web/viewer-loader.js');
const {LayoutElement, layoutContext} = require('./viewer-dom.js');
const limits = {relative_length:.03,p95_m:20,max_m:50};
function lap(id, duration = 10000, lateral = 0) {
  const n=101;
  return {id,session_id:id.split(':')[0],lap:Number(id.split(':')[1]),type:'full',eligible:true,time:c.formatTime(duration/1000),duration_ms:duration,length_m:100,
    time_ms:Array.from({length:n},(_,i)=>i*duration/(n-1)),speed_kmh:Array(n).fill(360000/duration),
    latitude_deg:Array(n).fill(44+lateral/111195),longitude_deg:Array.from({length:n},(_,i)=>12+i/(n-1)*100/80000)};
}
test('four lanes independently validate pairs, share longest clock, and retain absent signals and RPM gaps', () => {
  const laps=[lap('one:1'),lap('two:1',11000),lap('three:1',12000,80),lap('four:1',14000)];
  laps[1].rpm=Array(101).fill(4000);laps[1].rpm[50]=null;
  const {lanes,duration}=c.comparisonLanes(laps,limits);
  assert.equal(duration,14000);
  assert.deepEqual(lanes.map(lane=>lane.alignment.eligible),[true,true,false,true]);
  for(const index of [1,3]) {
    const lane=lanes[index], at=c.comparisonDelta(laps[0],lane.lap,lane.alignment,'analysis',.5,duration);
    assert.ok(Math.abs(at-(10000-lane.lap.duration_ms)/2000)<1e-6);
    assert.ok(Math.abs(c.comparisonDelta(laps[0],lane.lap,lane.alignment,'ghost',5/14,duration)-at)<1e-6);
  }
  assert.equal(c.comparisonDelta(laps[0],laps[2],lanes[2].alignment,'analysis',.5,duration),null);
  const pair=c.modeSeries(laps[0],laps[1],lanes[1].alignment,'ghost',duration);
  assert.equal(pair[0].speed_kmh.at(-1),null);assert.equal(pair[1].speed_kmh.at(-1),null);
  assert.equal(pair[0].rpm,undefined);assert.ok(pair[1].rpm.some(v=>v===null));
  const ghost=c.modeReading(laps[0],laps[3],lanes[3].alignment,'ghost',.8,duration);
  assert.equal(ghost.A.finished,true);assert.equal(ghost.A.time,10);assert.ok(Math.abs(ghost.B.time-11.2)<1e-10);
  assert.equal(c.comparisonDelta(laps[0],laps[3],lanes[3].alignment,'ghost',.8,duration),null);
  const state={...c.createState({defaults:laps.map(l=>l.id)}),cursorU:.5};
  assert.deepEqual(c.selectedIds(c.swapReference(state,3)),['four:1','two:1','three:1','one:1']);
});
test('distance ticks are actual multiples of 100 with correct data positions; speed ramp interpolates stops and skips gaps',()=>{
  const ticks=c.axisTicks(823,[0,1]);assert.deepEqual(ticks.map(t=>t.value),[0,200,400,600,800]);
  assert.ok(ticks.every(t=>t.u===t.value/823));
  assert.deepEqual(c.axisTicks(823,[.25,.7]).map(t=>t.value),[300,400,500]);
  assert.equal(c.speedColor(0),'#71d083');assert.equal(c.speedColor(.5),'#f2d35e');assert.equal(c.speedColor(1),'#f06464');
  assert.notEqual(c.speedColor(.5001),c.speedColor(.6));assert.equal(c.speedColor(1,'#f59443'),'#f59443');
  const scale=c.mapSpeedScale([10,20,null,40,50]);assert.deepEqual(scale.runs.map(r=>[r.start,r.end]),[[0,1],[3,4]]);
});
test('legacy pair URL and C/D settings return selection preserve identity and reject unavailable extra laps',()=>{
  const laps=['one:1','two:1','three:1','four:1'].map(id=>lap(id));const data={defaults:['one:1','two:1'],laps};
  assert.deepEqual(loader.applySelection(data,new URLSearchParams('lapA=one:1&lapB=two:1')).defaults,['one:1','two:1']);
  const selected=loader.applySelection(data,new URLSearchParams('lapA=four:1&lapB=two:1&lapC=three:1&lapD=one:1&axis=ghost'));
  assert.deepEqual(selected.defaults,['four:1','two:1','three:1','one:1']);assert.equal(selected.initial_axis,'ghost');
  assert.throws(()=>loader.applySelection(data,new URLSearchParams('lapC=missing')),/недоступен/);
});
test('loader stale four-lap responses cannot replace newer pair samples or discard its signals',async()=>{
  const pending=new Map(),data={laps:['a:1','b:1','c:1','d:1'].map(id=>({id}))};
  const load=loader.pairLoader(path=>new Promise(resolve=>pending.set(decodeURIComponent(path.split('/')[1]),resolve)));
  const old=load(data,['a:1','b:1','c:1','d:1']);const first=new Map(pending);
  const fresh=load(data,['a:1','c:1']);
  pending.get('a:1')(lap('a:1',9000));pending.get('c:1')(lap('c:1',12000));await fresh;
  for(const [id,resolve] of first)resolve(lap(id,99000));await old;
  assert.equal(data.laps[0].time_ms.at(-1),9000);assert.equal(data.laps[2].time_ms.at(-1),12000);
  assert.equal(data.laps[1].time_ms,undefined);assert.equal(data.laps[3].time_ms,undefined);
});
function bootViewer({initialView='compare',appMode=true}={}) {
  const frames=[],nodes=new Map(),lines=[],saves=[],mapStrokes=[];
  class Element extends LayoutElement {
    constructor(id=''){super();this.id=id;this.value='';this.children=[];this.events={};this.clientWidth=600;this.clientHeight=300;this.checked=true;}
    addEventListener(name,fn){this.events[name]=fn;}append(child){this.children.push(child);}replaceChildren(){this.children=[];}
    change(value){this.value=value;this.events.change({target:this});}focus(){}setPointerCapture(){}releasePointerCapture(){}
    getBoundingClientRect(){return {width:600,height:300,left:0,top:0};}
    getContext(){const id=this.id;return this.ctx ||=new Proxy({}, {get(target,name){if(name in target)return target[name];return (...args)=>{
      args.forEach(v=>{if(typeof v==='number')assert.ok(Number.isFinite(v),id+'.'+String(name));});
      if(id==='mapCanvas'&&name==='clearRect')mapStrokes.length=0;
      if(id==='mapCanvas'&&name==='stroke')mapStrokes.push({color:target.strokeStyle,width:target.lineWidth});
      if(name==='lineTo')lines.push([id,target.strokeStyle,...args]);};}});}
  }
  const get=id=>{if(!nodes.has(id))nodes.set(id,new Element(id));return nodes.get(id);};
  const all=[lap('one:1'),lap('one:2',13000),lap('two:1',11000),lap('three:1',12000,80)];
  all[1].rpm=Array(101).fill(5000);all[1].rpm[50]=null;all[1].rpm_coverage=.99;
  const sessions=[{session_id:'one',date:'01/01/2026',recording_sort_key:'2026-01-01T10:00:00',attributes:{driver_name:'Alex'}},
    {session_id:'two',date:'02/01/2026',recording_sort_key:'2026-01-02T10:00:00',driver_display:'Bea'},
    {session_id:'three',date:'03/01/2026',recording_sort_key:'2026-01-03T10:00:00',attributes:{driver_name:'Cal'}}].map(s=>({...s,track:'Test',eligible_count:all.filter(l=>l.session_id===s.session_id).length,gap_threshold_ms:200}));
  const data={track:'Test',sessions,laps:appMode?all.map(({time_ms,speed_kmh,latitude_deg,longitude_deg,rpm,...rest})=>rest):all,
    defaults:['one:1','two:1'],initial_view:initialView,eligible_count:4,full_lap_count:4,limits};
  get('comparison-data').textContent=JSON.stringify(data);get('map-config').textContent='{}';

  class Satellite {setOffset(){}}
  const app={settings:{},loadPair:loader.pairLoader(async path=>all.find(l=>l.id===decodeURIComponent(path.split('/')[1]))),
    saveTrajectory:async patch=>{saves.push(patch);Object.assign(app.settings,patch);}};
  const document={getElementById:get,createElement:()=>new Element(),querySelectorAll:()=>[],documentElement:new Element()};
  const ctx={URLSearchParams,document,MyChronTiles:{Layer:Satellite,normalizeOffset:v=>v||{east:0,north:0}},
    addEventListener(){},requestAnimationFrame:fn=>frames.push(fn),localStorage:{getItem:()=>null,setItem(){}}};
  if(appMode)ctx.LapScopeApp=app;
  vm.runInNewContext(fs.readFileSync(require.resolve('../web/comparison.js'),'utf8'),layoutContext(ctx));
  const settle=async()=>{await new Promise(resolve=>setImmediate(resolve));for(let round=0;round<3;round++)for(const fn of frames.splice(0))fn(0);};
  return {get,settle,lines,saves,all,app,mapStrokes};
}
test('four-lap local viewer renders independent deltas, charts and colors; swaps, removes and returns every selected lap through Settings',async()=>{
  const ui=bootViewer(),{get,settle}=ui;await settle();
  assert.deepEqual(get('sessionA').children.map(o=>o.value),['three','two','one']);assert.match(get('sessionA').children[2].textContent,/^Alex · 01\/01\/2026 · Test/);
  get('addLap').events.click();await settle();get('addLap').events.click();await settle();
  assert.equal(get('choiceC').hidden,false);assert.equal(get('choiceD').hidden,false);assert.equal(get('addLap').hidden,true);
  for(const color of ['#71d083','#f07474','#6ca8ff','#f2d35e'])assert.ok(ui.mapStrokes.some(s=>s.color===color),color);
  get('cursor').events.input({target:{value:'500'}});await settle();
  assert.match(get('delta').textContent,/A − B  −0.500 с.*A − C  —.*A − D  −1.500 с/);
  assert.match(get('warning').textContent,/A − C/);assert.match(get('readingD').textContent,/км\/ч/);
  assert.ok(ui.lines.some(line=>line[0]==='speedPlot'&&line[1]==='#71d083'));
  assert.ok(ui.lines.some(line=>line[0]==='speedPlot'&&line[1]==='#f2d35e'));
  assert.ok(!ui.lines.some(line=>line[0]==='speedPlot'&&line[1]==='#6ca8ff'));
  get('chartAxis').change('ghost');await settle();assert.equal(get('comparisonMode').value,'ghost');
  get('cursor').events.input({target:{value:'500'}});await settle();assert.match(get('readingC').textContent,/км\/ч/);
  const before=[get('reference').value,get('comparisonC').value];get('swapC').events.click();await settle();
  assert.equal(get('reference').value,before[1]);assert.equal(get('comparisonC').value,before[0]);
  get('colorD').value='#123456';get('colorD').events.input({target:get('colorD')});get('colorD').events.change();
  get('trajectoryWidth').value='1.5';get('trajectoryWidth').events.input({target:get('trajectoryWidth')});get('trajectoryWidth').events.change();await settle();
  assert.deepEqual(Array.from(ui.saves.at(-1).trajectory_colors),['#71d083','#f07474','#6ca8ff','#123456']);assert.equal(ui.saves.at(-1).trajectory_width,1.5);
  assert.ok(ui.mapStrokes.some(stroke=>stroke.color==='#123456'&&stroke.width===1.5));
  const returnPath=new URLSearchParams(get('analysisSettings').href.split('#')[1]).get('return'),params=new URL(returnPath,'http://localhost').searchParams;
  assert.equal(params.get('lapC'),before[0]);assert.equal(params.get('lapD'),get('comparisonD').value);assert.equal(params.get('axis'),'ghost');
  get('removeC').events.click();await settle();assert.equal(get('choiceD').hidden,true);assert.equal(get('addLap').hidden,false);
  get('removeB').events.click();await settle();assert.ok(!ui.mapStrokes.some(stroke=>stroke.color==='#123456'||stroke.color==='#6ca8ff'));assert.equal(get('choiceC').hidden,true);
});
test('standalone viewer uses the same four lanes, preserves A through compare CTA and provides all Y values above common X',async()=>{
  const ui=bootViewer({initialView:'single',appMode:false}),{get,settle}=ui;await settle();
  assert.equal(get('compareCTA').hidden,false);const a=get('reference').value;get('compareCTA').events.click();await settle();assert.equal(get('reference').value,a);
  get('addLap').events.click();await settle();get('addLap').events.click();await settle();
  const plot=get('speedPlot');plot.events.pointermove({clientX:300,clientY:100,pointerType:'mouse'});await settle();
  assert.match(get('plotTooltip').textContent,/A .*\nB .*\nC .*\nD .*\nX /);assert.equal(get('choiceD').hidden,false);
  get('viewMode').change('single');await settle();assert.equal(get('viewMode').value,'single');
  assert.equal(get('mapSpeedLegend').hidden,false);assert.equal(get('choiceD').hidden,true);
});

test('viewer recording sorting preserves explicit unknown dates last and only validates legacy ISO dates',()=>{
  const sessions=[{session_id:'invalid',date:'31/02/2026',recording_sort_key:''},
    {session_id:'valid',date:'11/14/2026',recording_sort_key:'2026-11-14T12:00:00'},
    {session_id:'legacy',date:'2026-11-13',start_time:'15:22'},
    {session_id:'impossible',date:'2026-02-31'},
    {session_id:'ambiguous',date:'01/02/2026'},
    {session_id:'explicit-unknown-iso',date:'2026-12-01',recording_sort_key:''}];
  assert.deepEqual(c.sortViewerSessions(sessions).map(s=>s.session_id),['valid','legacy','invalid','impossible','ambiguous','explicit-unknown-iso']);
  assert.equal(c.recordingDateKey(sessions[0]),null);assert.equal(c.recordingDateKey(sessions[2]),'2026-11-13T15:22:00');
  assert.equal(c.recordingDateKey(sessions[3]),null);assert.equal(c.recordingDateKey(sessions[4]),null);assert.equal(c.recordingDateKey(sessions[5]),null);
});

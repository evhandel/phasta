const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const c = require('../web/comparison.js');
const loader = require('../web/viewer-loader.js');
const {LayoutElement, layoutContext, openChip, pickLap, pickSession, shownLaps} = require('./viewer-dom.js');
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
    assert.ok(Math.abs(at-(lane.lap.duration_ms-10000)/2000)<1e-6, 'X − A: slower lane is positive');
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
test('Y-axis ticks are round 1-2-5 steps, include zero where required and print without float noise',()=>{
  const labels=(min,max,options)=>c.niceTicks(min,max,options).ticks.map(t=>t.label);
  // Delta and accelerations: zero is a tick, the axis expands outward to the nearest ticks.
  const delta=c.niceTicks(-.52,.2,{zero:true});
  assert.equal(delta.step,.2);assert.deepEqual(labels(-.52,.2,{zero:true}),['-0.6','-0.4','-0.2','0.0','0.2']);
  assert.ok(delta.min<=-.52&&delta.max>=.2);
  assert.deepEqual(labels(-1.84,1.78,{zero:true}),['-2','-1','0','1','2']);
  assert.deepEqual(labels(-.73,.3,{zero:true}),['-1.0','-0.5','0.0','0.5']);
  assert.ok(labels(.05,.4,{zero:true}).includes('0.0'),'zero is added when the data stay on one side');
  // Speed: no forced zero, ticks at round values.
  assert.deepEqual(labels(31,81,{minSpan:3}),['20','40','60','80','100']);
  // RPM: step 2000, not 6000 / 8250 / 10500.
  const rpm=c.niceTicks(6000,15000,{minSpan:300});assert.equal(rpm.step,2000);assert.deepEqual(rpm.ticks.map(t=>t.value),[6000,8000,10000,12000,14000,16000]);
  // Flat and tiny ranges: minimal span around the value, no floating-point tails.
  assert.deepEqual(labels(0,0,{zero:true,minSpan:.03}),['-0.02','-0.01','0.00','0.01','0.02']);
  assert.deepEqual(labels(50,50,{minSpan:3}),['48','49','50','51','52']);
  assert.deepEqual(labels(7,7),['6.6','6.8','7.0','7.2','7.4']);
  assert.deepEqual(labels(.1,.7),['0.0','0.2','0.4','0.6','0.8']);
  assert.deepEqual(labels(.001,.0012),['0.00100','0.00105','0.00110','0.00115','0.00120']);
  for(const [min,max,options] of [[-.52,.2,{zero:true}],[31,81,{}],[-1.84,1.78,{zero:true}],[6000,15000,{}],[.001,.0012,{}],[-.3,.3,{zero:true}],[2.6,9.1,{}]]){
    const scale=c.niceTicks(min,max,options),{step,ticks}=scale;
    assert.ok(ticks.length>=3&&ticks.length<=6,`${min}..${max}: ${ticks.length} ticks`);
    assert.ok([1,2,5].includes(Math.round(step/10**Math.floor(Math.log10(step)+1e-9))),`${step} is 1-2-5`);
    assert.ok(ticks.every(t=>String(t.value).length<12&&t.label.split('.')[1]?.length===ticks[0].label.split('.')[1]?.length),'same decimals, no float noise');
    assert.ok(ticks.every(t=>Math.abs(t.value/step-Math.round(t.value/step))<1e-9),'ticks are multiples of the step');
    assert.ok(scale.min<=min&&scale.max>=max,'domain expands outward');
    if(options.zero)assert.ok(ticks.some(t=>t.value===0&&!t.label.startsWith('-')));
  }
  assert.equal(c.niceTicks(NaN,1),null);
});
test('legacy pair URL and C/D settings return selection preserve identity and reject unavailable extra laps',()=>{
  const laps=['one:1','two:1','three:1','four:1'].map(id=>lap(id));const data={defaults:['one:1','two:1'],laps};
  assert.deepEqual(loader.applySelection(data,new URLSearchParams('lapA=one:1&lapB=two:1')).defaults,['one:1','two:1']);
  const selected=loader.applySelection(data,new URLSearchParams('lapA=four:1&lapB=two:1&lapC=three:1&lapD=one:1&axis=ghost'));
  assert.deepEqual(selected.defaults,['four:1','two:1','three:1','one:1']);assert.equal(selected.initial_axis,'ghost');
  assert.throws(()=>loader.applySelection(data,new URLSearchParams('lapC=missing')),/недоступен/);
});
// Bug 29.11.2026: three sessions marked in the library opened only two laps — combine
// always returned an A/B pair, while C/D came only from the address's lapC/lapD, which the library does not have.
test('library comparison of selected sessions opens the best lap of each (up to four) and explains the rest',async()=>{
  const {viewerURL}=require('../web/app.js');
  const meta=(session_id,times,configuration='Kart')=>({session_id,track:'RIM',configuration,full_lap_count:times.length,
    laps:times.map((duration_ms,i)=>({lap:i+1,eligible:duration_ms!==null,duration_ms:duration_ms??0}))});
  const library={one:meta('one',[52000,51000]),two:meta('two',[50500]),three:meta('three',[53000,52500,52800]),
    empty:meta('empty',[null]),empty2:meta('empty2',[null,null]),four:meta('four',[54000]),five:meta('five',[55000])};
  const request=async path=>library[decodeURIComponent(path.split('/')[1])]||assert.fail('Unexpected request '+path);
  const open=async ids=>{
    const params=new URLSearchParams(viewerURL(ids,{view:'compare'}).split('?')[1]);
    return loader.applySelection(loader.combine(await loader.viewerSessions(params,request),{bestPerSession:true}),params);
  };
  // Three sessions, three laps: each one's best, by time (A is the fastest), not in selection order.
  const three=await open(['one','two','three']);
  assert.deepEqual(three.defaults,['two:1','one:2','three:2']);assert.equal(three.selection_notice,undefined);
  // Two sessions: a pair of best laps, the fast one is A for any selection order.
  assert.deepEqual((await open(['two','one'])).defaults,['two:1','one:2']);
  assert.deepEqual((await open(['one','two'])).defaults,['two:1','one:2']);
  // A session without a usable lap and a fifth session over the limit are not dropped silently.
  const I18n=require('../web/i18n.js');
  const many=await open(['one','empty','two','three','four','five']);
  assert.deepEqual(many.defaults,['two:1','one:2','three:2','four:1']);assert.equal(loader.MAX_LAPS,4);
  assert.equal(many.selection_notice,I18n.language==='en'
    ?'One selected session has no eligible complete lap and was left out of the comparison. Up to 4 laps can be compared: showing the best laps of the first 4 sessions, 1 more not shown.'
    :'В одной из выбранных сессий нет пригодного полного круга — она не попала в сравнение. Сравнить можно до 4 кругов: показаны лучшие круги первых 4 сессий, ещё 1 — нет.');
  const previous=I18n.language;I18n.setLanguage('ru');
  try{
    // Fewer than two sessions with laps: a pair from one session, but with an explanation.
    const lonely=await open(['empty','one']);
    assert.deepEqual(lonely.defaults,['one:2','one:1']);assert.match(lonely.selection_notice,/^В одной из выбранных сессий нет пригодного полного круга/);
    assert.match((await open(['empty','empty2','one','two'])).selection_notice,/^Сессий без пригодного полного круга: 2/);
  }finally{I18n.setLanguage(previous);}
  // An explicit laps address defines the whole selection; the whole track (scope=track) still opens a pair.
  const explicit=new URLSearchParams('session=one&session=two&session=three&lapA=three:1&lapB=one:1');
  assert.deepEqual(loader.applySelection(three,explicit).defaults,['three:1','one:1']);
  assert.deepEqual(loader.combine([library.one,library.two,library.three]).defaults,['one:2','two:1']);
  assert.match(fs.readFileSync(require.resolve('../web/viewer-loader.js'),'utf8'),/combine\(sessions, \{bestPerSession: !trackScope && !external\}\)/);
});
test('explicit sessions with different track names/configurations remain selectable; geometry still rejects each bad pair',async()=>{
  for (const appMode of [true,false]) {
    const ui=bootViewer({appMode,defaults:['one:1','two:1','three:1'],sessionPatch:{
      one:{track:'RIM Kart',configuration:'Kart'},two:{track:'RIM Sport',configuration:'Sport'},three:{track:'Other'}
    },selectionNotice:'Сессий без пригодного полного круга: 2 — они не попали в сравнение.'});
    const {get,settle}=ui;await settle();
    assert.deepEqual(shownLaps(get),['one:1','two:1','three:1']);
    assert.equal(get('lapNotice').textContent,'Сессий без пригодного полного круга: 2 — они не попали в сравнение.');
    assert.equal(get('lapNotice').hidden,false);
    get('cursor').events.input({target:{value:'500'}});await settle();
    assert.equal(get('cursorDeltaB').textContent,'+0.500','compatible geometry works despite different names');
    assert.equal(get('cursorDeltaC').textContent,'','incompatible geometry does not get a delta');
    assert.equal(get('cursorSpeedC').textContent,'—');
    assert.match(get('warning').textContent,/C − A: пространственная дельта недоступна/);
    assert.ok(ui.lines.some(line=>line[0]==='deltaPlot'&&line[1]==='#6fa8ff'));
    assert.ok(!ui.lines.some(line=>line[0]==='deltaPlot'&&line[1]==='#f0d267'));
    openChip(get,'B');
    assert.deepEqual(get('lapPopoverSession').children.map(o=>o.value),['three','two','one'],'all loaded sessions offered for B');
    pickSession(get,'A','two');await settle();
    assert.deepEqual(shownLaps(get),['two:1','one:1','three:1'],'changing A swaps laps, keeps other tracks');
    get('cursor').events.input({target:{value:'500'}});await settle();
    assert.equal(get('cursorDeltaB').textContent,'−0.500');
    assert.match(get('warning').textContent,/C − A: пространственная дельта недоступна/);
    // A session with another name can become reference via the chip action too.
    openChip(get,'B');get('lapPopoverReference').events.click();await settle();
    assert.deepEqual(shownLaps(get),['one:1','two:1','three:1']);
    let trackLoads=0;ui.app.loadTrack=async()=>{trackLoads++;throw Error('Explicit sessions must not be replaced');};
    get('removeC').events.click();await settle();get('removeB').events.click();await settle();
    assert.deepEqual(shownLaps(get),['one:1']);
    get('addLap').events.click();await settle();
    assert.equal(trackLoads,0);
    assert.deepEqual(shownLaps(get),['one:1','one:2']);
    assert.deepEqual(get('lapPopoverSession').children.map(o=>o.value),['three','two','one']);
    pickSession(get,'B','two');await settle();
    assert.deepEqual(shownLaps(get),['one:1','two:1'],'explicit other track still available after removing and adding');
    if(appMode){
      const returnPath=new URLSearchParams(get('analysisSettings').href.split('#')[1]).get('return');
      const params=new URL(returnPath,'http://localhost').searchParams;
      assert.deepEqual(params.getAll('session'),['one','two','three']);assert.equal(params.has('scope'),false);
    }
  }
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
function bootViewer({initialView='compare',appMode=true,defaults=['one:1','two:1'],sessionPatch={},selectionNotice=''}={}) {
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
    {session_id:'three',date:'03/01/2026',recording_sort_key:'2026-01-03T10:00:00',attributes:{driver_name:'Cal'}}].map(s=>({...s,track:'Test',eligible_count:all.filter(l=>l.session_id===s.session_id).length,gap_threshold_ms:200,...sessionPatch[s.session_id]}));
  const data={track:'Test',sessions,laps:appMode?all.map(({time_ms,speed_kmh,latitude_deg,longitude_deg,rpm,...rest})=>rest):all,
    defaults,initial_view:initialView,eligible_count:4,full_lap_count:4,limits,...(selectionNotice?{selection_notice:selectionNotice}:{})};
  get('comparison-data').textContent=JSON.stringify(data);get('map-config').textContent='{}';

  class Satellite {setOffset(){}}
  const app={settings:{},loadPair:loader.pairLoader(async path=>all.find(l=>l.id===decodeURIComponent(path.split('/')[1]))),
    saveTrajectory:async patch=>{saves.push(patch);Object.assign(app.settings,patch);}};
  const document={getElementById:get,createElement:()=>new Element(),querySelectorAll:()=>[],documentElement:new Element()};
  const ctx={URLSearchParams,document,getComputedStyle:()=>({getPropertyValue:()=>''}),MyChronTiles:{Layer:Satellite,normalizeOffset:v=>v||{east:0,north:0}},
    addEventListener(){},requestAnimationFrame:fn=>frames.push(fn),localStorage:{getItem:()=>null,setItem(){}}};
  if(appMode)ctx.LapScopeApp=app;
  vm.runInNewContext(fs.readFileSync(require.resolve('../web/comparison.js'),'utf8'),layoutContext(ctx));
  const settle=async()=>{await new Promise(resolve=>setImmediate(resolve));for(let round=0;round<3;round++)for(const fn of frames.splice(0))fn(0);};
  return {get,settle,lines,saves,all,app,mapStrokes};
}
test('four-lap local viewer renders independent deltas, charts and colors; chips add, swap, remove and return every selected lap through Settings',async()=>{
  const ui=bootViewer(),{get,settle}=ui;await settle();
  // Popover A: sessions by recording date, newest first; short label without track and file, full label in the tooltip.
  openChip(get,'A');
  assert.deepEqual(get('lapPopoverSession').children.map(o=>o.value),['three','two','one']);
  assert.match(get('lapPopoverSession').children[2].textContent,/^Alex · 1 янв\.( 2026 г\.)?, 10:00$/);
  assert.match(get('lapPopoverSession').children[2].title,/^Alex · 01\/01\/2026 · Test/);
  get('lapPopover').events.keydown({key:'Escape',preventDefault(){},stopPropagation(){}});
  assert.equal(get('lapPopover').hidden,true);assert.equal(get('lapChipA').getAttribute('aria-expanded'),'false');
  // Chip: pilot and date (laps of different sessions), «круг N», time and difference to A; A has no «✕».
  assert.match(get('chipLabelB').textContent,/^Bea · 2 янв\.( 2026 г\.)?, 10:00 · круг 1$/);
  assert.equal(get('chipTimeB').textContent,'0:11.000');assert.equal(get('chipDeltaB').textContent,'+1.000');
  assert.equal(get('removeB').getAttribute('aria-label'),'Убрать круг B');
  // «+ Круг» takes the best lap of session A not yet shown and opens the new chip's popover.
  get('addLap').events.click();await settle();
  assert.equal(get('chipC').hidden,false);assert.equal(get('lapPopover').hidden,false);assert.equal(get('lapPopover').dataset.lane,'c');
  assert.deepEqual(shownLaps(get),['one:1','two:1','one:2']);
  get('addLap').events.click();await settle();
  assert.equal(get('chipD').hidden,false);assert.equal(get('addLap').hidden,true);
  assert.deepEqual(shownLaps(get),['one:1','two:1','one:2','three:1'],'added laps are not repeats');
  assert.equal(get('chipDeltaD').textContent,'+2.000');
  for(const color of ['#71d083','#6fa8ff','#f0d267','#f06a5f'])assert.ok(ui.mapStrokes.some(s=>s.color===color),color);
  get('cursor').events.input({target:{value:'500'}});await settle();
  // Cursor row: Δ for each compared lap (X − A, «+» means X is slower than A, as in the chip), units only on A, accelerations in the tooltip.
  assert.equal(get('cursorDeltaB').textContent,'+0.500');assert.equal(get('cursorDeltaC').textContent,'+1.500');
  assert.match(get('cursorDeltaB').title,/^Δt = B − A \+0.500 с · − быстрее A · \+ медленнее A$/);
  assert.match(get('cursorSpeedA').textContent,/^\d+\.\d км\/ч$/);assert.match(get('cursorSpeedB').textContent,/^\d+\.\d$/);assert.match(get('cursorTimeB').textContent,/^0:\d\d\.\d{3}$/);
  assert.match(get('cursorLapB').title,/^прод\. [+−-]?\d\.\d\d g · попер\. /);
  assert.match(get('warning').textContent,/D − A/);assert.match(get('cursorSpeedC').textContent,/^\d+\.\d$/);
  // The cursor slider is read by VoiceOver as position and deltas, not 0…1000.
  assert.match(get('cursor').getAttribute('aria-valuetext'),/^[\d.]+ м · B − A \+0\.500 · C − A \+1\.500 · D − A /);
  // The section difference appears only with a selection and in the same X − A notation; resetting the zoom hides it.
  assert.equal(get('section').hidden,true);
  get('speedPlot').events.pointerdown({button:0,clientX:150,pointerId:1});get('speedPlot').events.pointerup({clientX:350,pointerId:1});await settle();
  assert.equal(get('section').hidden,false);
  assert.equal(get('section').textContent,'Участок 18–56 м · B − A +0.376 · C − A +1.128 · D − A —');
  assert.match(get('section').title,/^A 3\.759 с · B 4\.135 с · C 4\.887 с · D — · Δ = X − A на участке: «−» — X быстрее A, «\+» — медленнее\. «—»: /);
  get('reset').events.click();await settle();assert.equal(get('section').hidden,true);assert.equal(get('section').textContent,'');
  // The chip is the legend: charts draw compatible laps in their chip colour; the incompatible D is not drawn.
  assert.ok(ui.lines.some(line=>line[0]==='speedPlot'&&line[1]==='#71d083'));
  assert.ok(ui.lines.some(line=>line[0]==='speedPlot'&&line[1]==='#f0d267'));
  assert.ok(!ui.lines.some(line=>line[0]==='speedPlot'&&line[1]==='#f06a5f'));
  get('axisSeconds').events.click();await settle();assert.equal(get('axisSeconds').getAttribute('aria-pressed'),'true');assert.equal(get('axisMetres').getAttribute('aria-pressed'),'false');
  get('cursor').events.input({target:{value:'500'}});await settle();assert.match(get('cursorSpeedC').textContent,/^\d+\.\d$/);assert.match(get('cursorPosition').textContent,/^0:\d\d\.\d{3}$/);
  // «Сделать опорным (A)» on C swaps C and A.
  const before=shownLaps(get);openChip(get,'C');assert.equal(get('lapPopoverReference').hidden,false);
  get('lapPopoverReference').events.click();await settle();
  assert.deepEqual(shownLaps(get),[before[2],before[1],before[0],before[3]]);assert.equal(get('lapPopover').hidden,true);
  // Colour belongs to the letter D (trajectory_colors), thickness is shared; both are saved in settings.
  openChip(get,'D');assert.equal(get('lapAppearance').hidden,false);assert.equal(get('lapPopoverColor').value,'#f06a5f');
  get('lapPopoverColor').value='#123456';get('lapPopoverColor').events.input({target:get('lapPopoverColor')});get('lapPopoverColor').events.change();
  get('trajectoryWidth').value='1.5';get('trajectoryWidth').events.input({target:get('trajectoryWidth')});get('trajectoryWidth').events.change();await settle();
  assert.deepEqual(Array.from(ui.saves.at(-1).trajectory_colors),['#71d083','#6fa8ff','#f0d267','#123456']);assert.equal(ui.saves.at(-1).trajectory_width,1.5);
  assert.ok(ui.mapStrokes.some(stroke=>stroke.color==='#123456'&&stroke.width===1.5));
  assert.equal(get('analysisSettings').hidden,false);
  const returnPath=new URLSearchParams(get('analysisSettings').href.split('#')[1]).get('return'),params=new URL(returnPath,'http://localhost').searchParams;
  assert.equal(params.get('lapA'),before[2]);assert.equal(params.get('lapC'),before[0]);assert.equal(params.get('lapD'),shownLaps(get)[3]);
  assert.equal(params.get('axis'),'ghost');assert.equal(params.get('view'),'compare');
  get('removeC').events.click();await settle();assert.equal(get('chipD').hidden,true);assert.equal(get('addLap').hidden,false);
  get('removeB').events.click();await settle();assert.ok(!ui.mapStrokes.some(stroke=>stroke.color==='#123456'||stroke.color==='#f0d267'));assert.equal(get('chipC').hidden,true);
  // Two laps: colour and thickness in the popover, B has «✕».
  openChip(get,'B');assert.equal(get('lapAppearance').hidden,false);assert.equal(get('lapAppearanceSingle').hidden,true);
  assert.equal(get('chipB').hidden,false);
  // Remove B from the pair — single-lap analysis of A: the title, address and popover follow the lap count.
  const a=shownLaps(get)[0];get('removeB').events.click();await settle();
  assert.deepEqual(shownLaps(get),[a]);assert.equal(get('chipB').hidden,true);assert.equal(get('lapPopover').hidden,true);
  assert.equal(get('title').textContent,'Test · анализ круга');assert.equal(get('deltaPanel').hidden,true);
  assert.equal(new URL(new URLSearchParams(get('analysisSettings').href.split('#')[1]).get('return'),'http://localhost').searchParams.get('view'),'single');
  openChip(get,'A');assert.equal(get('lapAppearance').hidden,true);assert.equal(get('lapAppearanceSingle').hidden,false);assert.equal(get('lapPopoverReference').hidden,true);
});
test('standalone viewer uses the same four lanes, preserves A when adding laps and provides all Y values above common X',async()=>{
  const ui=bootViewer({initialView:'single',appMode:false}),{get,settle}=ui;await settle();
  assert.equal(get('chipB').hidden,true);assert.equal(get('addLap').hidden,false);assert.equal(get('title').textContent,'Test · анализ круга');
  const a=shownLaps(get)[0];get('addLap').events.click();await settle();assert.equal(shownLaps(get)[0],a);
  assert.equal(get('title').textContent,'Test · сравнение кругов');
  get('addLap').events.click();await settle();get('addLap').events.click();await settle();
  const plot=get('speedPlot');plot.events.pointermove({clientX:300,clientY:100,pointerType:'mouse'});await settle();
  assert.match(get('plotTooltip').textContent,/A .*\nB .*\nC .*\nD .*\nX /);assert.equal(get('chipD').hidden,false);
  for(const side of ['D','C','B']){get('remove'+side).events.click();await settle();}
  assert.equal(get('mapSpeedLegend').hidden,false);assert.equal(get('chipD').hidden,true);assert.deepEqual(shownLaps(get),[a]);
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
test('a newly added lap avoids laps already compared and repeats one only when all are in use', () => {
  const lapOf = (id, session_id, duration_ms, eligible = true) => ({id, session_id, duration_ms, lap: Number(id.split(':')[1]), eligible});
  const data = {laps: [lapOf('one:1','one',10000), lapOf('one:2','one',11000), lapOf('one:3','one',9000,false), lapOf('two:1','two',10500)]};
  assert.equal(c.freshLap(data, []).id, 'one:1');
  assert.equal(c.freshLap(data, ['one:1']).id, 'two:1', 'fastest lap not yet shown');
  assert.equal(c.freshLap(data, ['one:1','two:1']).id, 'one:2');
  assert.equal(c.freshLap(data, ['one:1','two:1','one:2']).id, 'one:1', 'every eligible lap shown: repeat the fastest');
  assert.equal(c.freshLap(data, ['one:1'], 'one').id, 'one:2', 'session choice skips laps already shown');
  assert.equal(c.freshLap(data, ['two:1'], 'two').id, 'two:1', 'single-lap session may repeat');
  assert.equal(c.freshLap(data, [], 'none'), undefined);
});
test('lap chip label: driver or short session label, lap number, time and signed difference from A', () => {
  const now = new Date('2026-11-26T12:00:00Z');
  const session = {session_id:'s', date:'10/25/2026', start_time:'00:45:01', recording_sort_key:'2026-10-25T00:45:01', attributes:{driver_name:'Eugene'}, track:'Pomposa', source_name:'a.xrz'};
  const a = {lap:3, duration_ms:74827}, b = {lap:7, duration_ms:74842}, fast = {lap:9, duration_ms:74000};
  assert.deepEqual(c.lapChipModel(a, session, null, 'ru', false, now), {name:'Eugene', lap:'круг 3', time:'1:14.827', delta:''});
  assert.deepEqual(c.lapChipModel(b, session, a, 'ru', false, now), {name:'Eugene', lap:'круг 7', time:'1:14.842', delta:'+0.015'});
  assert.equal(c.lapChipModel(fast, session, a, 'en', false, now).delta, '−0.827', 'real minus sign; + means slower than A');
  assert.equal(c.lapChipModel(b, session, a, 'en', false, now).lap, 'lap 7');
  assert.equal(c.lapChipModel(b, session, a, 'ru', true, now).name, 'Eugene · 25 окт., 00:45', 'laps of several sessions carry the date');
  const anonymous = {...session, attributes:{}};
  assert.equal(c.lapChipModel(a, anonymous, null, 'ru', false, now).name, '25 окт., 00:45', 'no driver: short session label');
  assert.equal(c.lapChipModel({lap:2, time:'1:20.000'}, session, a, 'ru', false, now).time, '1:20.000');
  assert.equal(c.lapChipModel({lap:2, time:'1:20.000'}, session, a, 'ru', false, now).delta, '');
});
test('short session label is localized, without seconds, track or file; year only when not current', () => {
  const now = new Date('2026-11-26T12:00:00Z');
  const session = {session_id:'s', date:'10/25/2026', start_time:'00:45:01', recording_sort_key:'2026-10-25T00:45:01', attributes:{driver_name:'Eugene'}, track:'Pomposa', source_name:'a.xrz'};
  assert.equal(c.shortSessionLabel(session, 'ru', now), 'Eugene · 25 окт., 00:45');
  assert.equal(c.shortSessionLabel(session, 'en', now), 'Eugene · 25 Oct, 00:45');
  assert.match(c.shortSessionLabel({...session, recording_sort_key:'2025-10-25T00:45:01'}, 'en', now), /^Eugene · 25 Oct 2025, 00:45$/);
  assert.equal(c.shortSessionLabel({...session, driver_display:'Bea', attributes:{}}, 'en', now), 'Bea · 25 Oct, 00:45');
  assert.equal(c.shortSessionLabel({session_id:'x', date:'2026-11-13', start_time:'15:22', attributes:{}}, 'en', now), '13 Nov, 15:22');
  assert.equal(c.shortSessionLabel({session_id:'x', recording_sort_key:'', date:'31/02/2026', start_time:'09:05:00'}, 'ru', now), '31/02/2026 09:05', 'unknown date stays as recorded');
  assert.equal(c.shortSessionLabel({session_id:'community-1', external:true, source_name:'speedy'}, 'ru', now), 'speedy');
});
test('default lap for “+ Lap”: A’s session first, then all explicitly loaded sessions regardless of track name', () => {
  const lapOf = (id, duration_ms, eligible = true) => ({id, session_id:id.split(':')[0], lap:Number(id.split(':')[1]), duration_ms, eligible});
  const data = {sessions:[{session_id:'one', track:'RIM Kart'}, {session_id:'two', track:'RIM Sport'}, {session_id:'web', external:true}],
    laps:[lapOf('one:1',10000), lapOf('one:2',11500), lapOf('one:3',9000,false), lapOf('two:1',10200), lapOf('web:1',9500)]};
  assert.equal(c.nextLap(data, ['one:1']).id, 'one:2', 'same session as A first, even if slower');
  assert.equal(c.nextLap(data, ['one:1','one:2']).id, 'web:1');
  assert.equal(c.nextLap(data, ['one:1','one:2','web:1']).id, 'two:1', 'another track name is available');
  assert.equal(c.nextLap(data, ['one:1','one:2','web:1','two:1']).id, 'one:1', 'all shown: repeat A’s best');
});
test('lap assignment and count-driven mode for the chips', () => {
  assert.deepEqual(c.assignLap(['x','y','z'], 1, 'q'), ['x','q','z']);
  assert.deepEqual(c.assignLap(['x','y','z'], 0, 'z'), ['z','y','x'], 'a lap shown under another letter swaps with it');
  let state = c.createState({defaults:['x','y']});
  state = c.withSelection(state, ['x','y','z']);
  assert.equal(state.viewMode, 'compare'); assert.deepEqual(c.selectedIds(state), ['x','y','z']);
  state = c.withSelection(state, ['z']);
  assert.equal(state.viewMode, 'single'); assert.deepEqual(c.selectedIds(state), ['z']);
});
test('viewer address follows the chips: lapA…lapD, view from the lap count, scope and external selection kept', () => {
  assert.equal(c.viewerSearch(['s:3'], {axis:'analysis', trackSession:'s'}), 'session=s&scope=track&lapA=s%3A3&view=single&axis=analysis');
  assert.equal(c.viewerSearch(['s:7','s:3','t:4'], {axis:'ghost', sessions:['s','t']}), 'session=s&session=t&lapA=s%3A7&lapB=s%3A3&lapC=t%3A4&view=compare&axis=ghost');
  const external = c.viewerSearch(['s:1','community-1:1'], {external:{localId:'s', publication:'p', lap:'1'}});
  assert.equal(new URLSearchParams(external).get('externalPublication'), 'p'); assert.equal(new URLSearchParams(external).get('lapB'), 'community-1:1');
});
test('lap colours: neutral defaults; saved custom colours apply, saved old defaults move to the new palette', () => {
  assert.deepEqual(c.trajectorySettings().colors, ['#71d083','#6fa8ff','#f0d267','#f06a5f']);
  assert.deepEqual(c.trajectorySettings({trajectory_colors:['#71d083','#f07474','#6ca8ff','#f2d35e']}).colors, ['#71d083','#6fa8ff','#f0d267','#f06a5f'],
    'the old defaults were stored with every settings save, not chosen');
  assert.deepEqual(c.trajectorySettings({trajectory_colors:['#71d083','#F07474','#6ca8ff','#123456']}).colors, ['#71d083','#6fa8ff','#f0d267','#123456']);
  assert.deepEqual(c.trajectorySettings({trajectory_colors:['#71d083','#6fa8ff','#f0d267','#F08FC0']}).colors, ['#71d083','#6fa8ff','#f0d267','#f06a5f'],
    'the pink D default (26–28.11.2026) moves to the reddish one');
  assert.deepEqual(c.trajectorySettings({trajectory_colors:['#112233','#6ca8ff','#f07474','#abcdef']}).colors, ['#112233','#6ca8ff','#f07474','#abcdef'],
    'an old default colour moved to another letter is a deliberate choice');
});
test('map wheel zoom follows the scroll amount and is capped per event', () => {
  assert.equal(c.wheelZoomStep(0), 0);
  assert.ok(c.wheelZoomStep(-4) > 0 && c.wheelZoomStep(-4) < .01, 'a small trackpad step zooms in a little');
  assert.equal(c.wheelZoomStep(-1000), .12);
  assert.equal(c.wheelZoomStep(1000), -.12);
  assert.ok(Math.abs(c.wheelZoomStep(3, 1) + .072) < 1e-9, 'line mode counts 16 px per line');
  assert.equal(c.wheelZoomStep(NaN), 0);
});
test('chart line width accepts 0.5–5 px in half-pixel steps and falls back to 1 px', () => {
  for (const ok of [.5, 1, 2, 2.5, 5]) assert.equal(c.chartLineWidth(ok), ok);
  for (const bad of [0, .25, 1.2, 5.5, NaN, '2', null, undefined, {}]) assert.equal(c.chartLineWidth(bad), 1);
});
test('charts toolbar keeps one X-axis toggle, exclusive Charts…/help panels, text actions for map and icon toggle for follow, and a quiet unmatched readout',async()=>{
  const ui=bootViewer(),{get,settle}=ui;
  ui.app.saveFollowCursor=async enabled=>{ui.saves.push({follow_cursor:enabled});};ui.app.saveChartLayout=async()=>{};
  for(const id of ['chartOptions','analysisHelp'])get(id).hidden=true;
  await settle();
  assert.equal(get('title').textContent,'Test · сравнение кругов');assert.equal(get('backLink').textContent,'← Сессия');
  // «Графики…» and «?» open one panel at a time; the layout reset lives inside «Графики…».
  get('analysisHelpToggle').events.click();
  assert.equal(get('analysisHelp').hidden,false);assert.equal(get('analysisHelpToggle').getAttribute('aria-expanded'),'true');assert.equal(get('chartOptions').hidden,true);
  assert.match(get('method').textContent,/Анализ/);assert.match(get('smoothingStatus').textContent,/сглаживания/);assert.equal(get('analysisSettings').hidden,false);
  get('chartLayoutToggle').events.click();
  assert.equal(get('chartOptions').hidden,false);assert.equal(get('analysisHelp').hidden,true);assert.equal(get('analysisHelpToggle').getAttribute('aria-expanded'),'false');
  get('chartLayoutToggle').events.click();assert.equal(get('chartOptions').hidden,true);assert.equal(get('chartLayoutToggle').getAttribute('aria-expanded'),'false');
  // Hiding is in the map header; restoring is at the chart axis. Focus follows the action.
  let focused;
  for(const id of ['hideMap','showMap'])get(id).focus=()=>{focused=id;};
  assert.equal(get('hideMap').textContent,'Скрыть карту');assert.equal(get('showMap').hidden,true);
  get('hideMap').events.click();
  assert.equal(get('mapPanel').hidden,true);assert.equal(get('showMap').textContent,'Показать карту');assert.equal(get('showMap').hidden,false);assert.equal(focused,'showMap');
  get('showMap').events.click();assert.equal(get('mapPanel').hidden,false);assert.equal(get('showMap').hidden,true);assert.equal(focused,'hideMap');
  // Cursor following is an icon with aria-pressed, the setting is saved.
  assert.equal(get('followCursor').getAttribute('aria-pressed'),'true');
  get('followCursor').events.click();assert.equal(get('followCursor').getAttribute('aria-pressed'),'false');assert.deepEqual(ui.saves.at(-1),{follow_cursor:false});
  // X axis: pressing the active segment again resets nothing.
  get('cursor').events.input({target:{value:'300'}});await settle();
  get('axisMetres').events.click();await settle();assert.equal(get('cursor').value,300);
  // D (three:1) is incompatible: a dash instead of a phrase, the explanation is in the tooltip.
  get('addLap').events.click();await settle();get('addLap').events.click();await settle();
  get('cursor').events.input({target:{value:'500'}});await settle();
  assert.equal(get('cursorSpeedD').textContent,'—');assert.equal(get('cursorTimeD').textContent,'');assert.equal(get('cursorDeltaD').textContent,'');
  assert.equal(get('cursorLapD').title,'Нет совпадающей точки трассы');assert.equal(get('cursorLapD').dataset.unmatched,'');
  assert.match(get('cursorLapC').title,/^прод\. .* g · попер\. .* g$/);assert.equal(get('cursorLapC').dataset.unmatched,undefined);
  // RPM is not fully covered (99%) only on C: the caption is visible, the text is duplicated in the title tooltip.
  assert.equal(get('rpmStatus').hidden,false);assert.match(get('rpmTitle').title,/99.0%/);
  get('removeC').events.click();await settle();
  // Without C no lap has RPM: the chart is hidden, the caption remains as an explanation.
  assert.equal(get('rpmPanel').hidden,true);
});
// The A–D order is set on opening (from the session list, by lap time); a lap added already
// in the viewer goes to the end even if it is faster than A, and does not change the other letters.
test('a lap added inside the viewer goes last even when faster than A; A–D order is kept',async()=>{
  const {get,settle}=bootViewer({defaults:['two:1','three:1']});await settle();
  assert.deepEqual(shownLaps(get),['two:1','three:1']);
  get('addLap').events.click();await settle();
  const shown=shownLaps(get);
  assert.deepEqual(shown.slice(0,2),['two:1','three:1']);assert.equal(shown.length,3);
  pickSession(get,'C','one');await settle();
  assert.deepEqual(shownLaps(get),['two:1','three:1','one:1'],'one:1 (0:10.000) is faster than A but stays C');
  assert.equal(get('chipDeltaC').textContent,'−1.000');
});

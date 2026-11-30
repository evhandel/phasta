const {LayoutElement, layoutContext, openChip, pickLap, pickSession, shownLaps} = require('./viewer-dom.js');
/* DOM-free regression tests for the exact functions embedded in compare.html. */
const assert = require('node:assert/strict');
const test = require('node:test');
const c = require('../web/comparison.js');
function lap(duration = 10000, length = 100) {
  return {length_m: length, time_ms: [0, duration / 2, duration], speed_kmh: [36, 36, 36],
    latitude_deg: [44, 44.0001, 44], longitude_deg: [12, 12.0001, 12]};
}
test('analytic delta, endpoint, self comparison, swap and selected section', () => {
  const a = lap(), b = lap(11000, 101);
  assert.equal(c.reading(a, b, 0).delta, 0);
  assert.equal(c.reading(a, b, 1).delta, 1);
  assert.equal(c.reading(a, b, .5).delta, .5);
  for (const u of [0, .1, .4, .8, 1]) {
    assert.equal(c.reading(a, a, u).delta, 0);
    assert.ok(Math.abs(c.reading(a, b, u).delta + c.reading(b, a, u).delta) < 1e-12);
  }
  assert.equal(c.reading(a, b, 1).distance, 100);
  assert.equal(c.reading(b, a, 1).distance, 101);
  assert.deepEqual(c.section(a, b, [.2, .7]), {A: 5, B: 5.5, delta: .5});
});
test('pair selection, swap, viewport clamp/reset, cursor sample', () => {
  let state = c.createState({defaults: [3, 5]});
  assert.equal(state.mapMode, 'tracks');
  assert.equal(state.comparisonMode, 'analysis');
  assert.equal(c.createState({defaults: [3, 5], initial_axis: 'ghost'}).comparisonMode, 'ghost');
  state = {...state, cursorU: .4, viewportU: [.2, .6]};
  assert.deepEqual(c.swapPair(c.swapPair(state)), state);
  assert.deepEqual(c.resetView(state).viewportU, [0, 1]);
  assert.deepEqual(c.selectPair(state, 5, 5), {...state, reference: 5, comparison: 5, cursorU: 0, viewportU: [0, 1]});
  assert.deepEqual(c.viewport(1.2, -.1), [0, 1]);
  assert.deepEqual(c.viewport(.7, .2), [.2, .7]);
  assert.equal(c.viewport(.5, .5001), null);
  assert.equal(c.sample([0, 10, 20], .25), 5);
  assert.equal(c.sample([0, 10], 2), 10);
});
test('quality rejects different lengths/locations, same pair passes', () => {
  const limits = {relative_length: .03, p95_m: 20, max_m: 50};
  assert.equal(c.metrics(lap(), lap(), limits).eligible, true);
  assert.equal(c.metrics(lap(), lap(10000, 121), limits).eligible, false);
  const b = lap(); b.latitude_deg = b.latitude_deg.map(v => v + .01);
  assert.equal(c.metrics(lap(), b, limits).eligible, false);
});
test('map and graphs use the same interpolated position/time', () => {
  const a = lap(), b = lap(11000), u = .25, r = c.reading(a, b, u);
  assert.equal(r.A.lat, 44.00005); assert.equal(r.A.time, 2.5);
  const camera = {x: c.mercator(r.A.lat, r.A.lon)[0], y: c.mercator(r.A.lat, r.A.lon)[1], zoom: 16};
  assert.deepEqual(c.screenPoint(r.A.lat, r.A.lon, camera, 600, 400), [300, 200]);
  const near = c.nearestU([[0, 0], [10, 0], [20, 0]], 5, 2);
  assert.equal(near.u, .25); assert.equal(near.pixels, 2);
});
test('time readout carries rounded seconds into next minute', () => {
  assert.equal(c.formatTime(59.9999), '1:00.000');
  assert.equal(c.formatTime(74.827), '1:14.827');
});

test('cross-session identity, filtering and swapping equal lap numbers', () => {
  const data = {sessions: [{session_id:'one'}, {session_id:'two'}], defaults:['one:1','two:1'], laps: [
    {...lap(), id:'one:1', session_id:'one', lap:1, eligible:true, duration_ms:10000},
    {...lap(11000), id:'two:1', session_id:'two', lap:1, eligible:true, duration_ms:11000},
    {...lap(9000), id:'two:2', session_id:'two', lap:2, eligible:false, duration_ms:9000}]};
  assert.equal(c.normalizeData(data), data);
  assert.deepEqual(c.sessionLaps(data,'one').map(l=>l.id), ['one:1']);
  assert.equal(c.bestInSession(data,'two').id, 'two:1');
  const state = c.swapPair(c.createState(data));
  assert.equal(state.reference, 'two:1'); assert.equal(state.comparison, 'one:1');
  assert.equal(c.reading(data.laps[1], data.laps[0], 1).delta, -1);
  const legacy = c.normalizeData({session_id:'legacy', laps:[{lap:1}], defaults:[1,1]});
  assert.equal(legacy.laps[0].id, legacy.defaults[0]);
});
test('session dropdowns, lap choices, swap and reference imagery offset are wired together', () => {
  const vm = require('node:vm'), fs = require('node:fs');
  class Element extends LayoutElement {
    constructor() { super();  this.value=''; this.children=[]; this.events={}; this.clientWidth=600; this.clientHeight=450; }
    addEventListener(name, fn) { this.events[name]=fn; }
    append(child) { this.children.push(child); }
    replaceChildren() { this.children=[]; }
    change(value) { this.value=value; this.events.change({target:this}); }
  }
  const nodes = new Map(), get = id => { if (!nodes.has(id)) nodes.set(id,new Element()); return nodes.get(id); };
  const makeLap = (session_id, n, duration_ms, eligible=true) => ({...lap(duration_ms), session_id, id:`${session_id}:${n}`, lap:n, duration_ms, eligible, time:String(duration_ms), type:'full'});
  const data = {track:'Test', sessions:['one','two','bad'].map(session_id=>({session_id,date:'today',source_name:session_id,eligible_count:session_id==='bad'?0:2,gap_threshold_ms:200})),
    laps:[makeLap('one',1,10000), makeLap('one',2,12000), makeLap('two',1,11000), makeLap('two',2,13000),
      {...makeLap('one',3,8400,false),type:'out'}, makeLap('one',4,9543,false), {...makeLap('bad',1,9000,false),type:'in'}],
    defaults:['one:1','two:1'], eligible_count:4, full_lap_count:5, limits:{relative_length:.03,p95_m:20,max_m:50}};
  get('comparison-data').textContent=JSON.stringify(data); get('map-config').textContent='{}';
  const calls={}, storedKeys=[];
  class Satellite { constructor() {} setOffset(offset,lat) {calls.offset=offset;} setPair(a,b) {calls.pair=[a.id,b.id];} }
  const context={document:{getElementById:get,createElement:()=>new Element(),querySelectorAll:()=>[]},
    getComputedStyle:()=>({getPropertyValue:()=>''}),MyChronTiles:{Layer:Satellite,normalizeOffset:value=>value||{east:0,north:0}},
    localStorage:{getItem:key=>{storedKeys.push(key); return JSON.stringify({east:key.endsWith('two')?2:1,north:0});}},
    addEventListener:()=>{}, requestAnimationFrame:()=>{}};
  vm.runInNewContext(fs.readFileSync(require.resolve('../web/comparison.js'),'utf8'),layoutContext(context));
  assert.deepEqual(shownLaps(get),['one:1','two:1']);
  // Chip popover: short session labels (no track or file), full label in the tooltip.
  openChip(get,'A');
  assert.equal(get('lapPopover').hidden,false);assert.equal(get('lapChipA').getAttribute('aria-expanded'),'true');
  assert.deepEqual(get('lapPopoverSession').children.map(option=>option.textContent),['today','today','today']);
  assert.deepEqual(get('lapPopoverSession').children.map(option=>option.title),[
    'today · Test · Лучший круг 0:09.543 · one', 'today · Test · Лучший круг 0:11.000 · two', 'today · Test · Лучший круг — · bad']);
  assert.equal(get('lapPopoverSession').children[2].disabled,true);
  assert.equal(get('lapPopoverReference').hidden,true,'A has no make-reference action');
  pickSession(get,'A','two');
  // Session two's best lap is already shown as B, so the laps swap places without repeating.
  assert.deepEqual(shownLaps(get),['two:1','one:1']);
  assert.deepEqual(get('lapPopoverLaps').children.map(o=>o.dataset.lap),['two:1','two:2']);
  assert.equal(calls.offset.east,2);
  pickLap(get,'A','two:2');
  pickSession(get,'B','one');assert.deepEqual(shownLaps(get),['two:2','one:1']);
  get('lapPopoverReference').events.click();
  assert.deepEqual(shownLaps(get),['one:1','two:2']);assert.equal(get('lapPopover').hidden,true);
  assert.deepEqual(storedKeys,['lapscope.viewer.followCursor','lapscope.viewer.trajectory','lapscope.viewer.chartLayout','lapscope.viewer.chartLayout.map','lapscope.viewer.chartLayout.lineWidth','lapscope.viewer.markers','phasta.arcgis.alignment.v1:one','phasta.arcgis.alignment.v1:two','phasta.arcgis.alignment.v1:one']);
});
test('RPM sampling preserves zero, gaps and recorded steps without inventing a signal', () => {
  assert.equal(c.sampleRpm(undefined, .5), null);
  assert.equal(c.sampleRpm([0, 1000, 2000], 0), 0);
  assert.equal(c.sampleRpm([0, 1000, 2000], .25), 0);
  assert.equal(c.sampleRpm([1000, null, 3000], .25), null);
  assert.equal(c.sampleRpm([1000, null, 3000], 1), 3000);
  assert.equal(c.reading({...lap(), rpm:[1000,2000,3000]}, lap(), .5).A.rpm, 2000);
  assert.equal(c.reading({...lap(), rpm:[1000,2000,3000]}, lap(), .5).B.rpm, null);
});
test('RPM plot renders gaps and a single available sensor, shares cursor and zoom, hides when absent', () => {
  const vm = require('node:vm'), fs = require('node:fs');
  let frame;
  const paths=[], mapColors=new Set();
  class Element extends LayoutElement {
    constructor(id='') { super();  this.id=id; this.value=''; this.children=[]; this.events={}; this.clientWidth=600; this.clientHeight=300; }
    addEventListener(name, fn) { this.events[name]=fn; }
    append(child) { this.children.push(child); }
    replaceChildren() { this.children=[]; }
    change(value) { this.value=value; this.events.change({target:this}); }
    getBoundingClientRect() { return {width:600,height:300,left:0,top:0}; }
    focus() {} setPointerCapture() {} releasePointerCapture() {}
    getContext() {
      const node=this;
      return this.ctx ||= new Proxy({}, {get(target, name) {
        if (name in target) return target[name];
        return (...args) => {
          for (const arg of args) if (typeof arg === 'number') assert.ok(Number.isFinite(arg), `${node.id}.${name} received ${arg}`);
          if (node.id==='rpmPlot') paths.push([name, target.strokeStyle, ...args]);
          if (node.id==='mapCanvas' && name==='lineTo' && [2,3].includes(target.lineWidth)) mapColors.add(target.strokeStyle);
        };
      }});
    }
  }
  const nodes=new Map(), get=id=>{if(!nodes.has(id)) nodes.set(id,new Element(id)); return nodes.get(id);};
  const make=(session_id,n,rpm)=>({...lap(),session_id,id:`${session_id}:${n}`,lap:n,duration_ms:10000,eligible:true,time:'0:10',type:'full',...(rpm?{rpm,rpm_coverage:2/3}:{})});
  const data={track:'Test',sessions:[{session_id:'with',eligible_count:2,rpm:{available:true,nominal_hz:20},gap_threshold_ms:200}, {session_id:'without',eligible_count:1,rpm:{available:false,reason:'Датчик не подключён'},gap_threshold_ms:200}],
    laps:[make('with',1,[1000,null,3000]),make('with',2,[1000,2000,3000]),make('without',1)],defaults:['with:1','without:1'],eligible_count:3,full_lap_count:3,limits:{relative_length:.03,p95_m:20,max_m:50}};
  get('comparison-data').textContent=JSON.stringify(data);get('map-config').textContent='{}';
  class Satellite {setOffset() {} setPair() {}}
  const context={document:{getElementById:get,createElement:()=>new Element(),querySelectorAll:()=>[]},getComputedStyle:()=>({getPropertyValue:()=>''}),MyChronTiles:{Layer:Satellite,normalizeOffset:v=>v||{east:0,north:0}},localStorage:{getItem:()=>null},addEventListener:()=>{},requestAnimationFrame:fn=>{frame=fn;}};
  vm.runInNewContext(fs.readFileSync(require.resolve('../web/comparison.js'),'utf8'),layoutContext(context));
  const draw=()=>{const fn=frame;frame=null;fn();};
  draw();
  assert.equal(get('axisMetres').getAttribute('aria-pressed'),'true');assert.equal(get('axisSeconds').getAttribute('aria-pressed'),'false');
  assert.equal(get('rpmPanel').hidden,false);
  // RPM Y-axis ticks are round (step 500), labels without fractional tails.
  assert.deepEqual([...new Set(paths.filter(p=>p[0]==='fillText'&&p[3]===44).map(p=>p[2]))],['1000','1500','2000','2500','3000']);
  // Partial coverage keeps the caption visible; the chart title carries the same text as a tooltip.
  assert.equal(get('rpmStatus').hidden,false);assert.match(get('rpmTitle').title,/A: RPM · 20 Гц · покрытие круга 66.7%/);
  // In the cursor row the RPM unit appears only on A; a lap without RPM shows a dash, explained in the tooltip.
  assert.match(get('cursorRpmA').textContent,/^\d[\d\s\u00a0\u202f]* об\/мин$/);
  assert.equal(get('cursorRpmB').textContent,'—');assert.equal(get('cursorRpmB').title,'RPM — нет данных');
  assert.ok(paths.some(p=>p[0]==='moveTo' && p[1]==='#71d083'));
  assert.ok(!paths.some(p=>p[0]==='lineTo' && ['#71d083','#6fa8ff'].includes(p[1])),'No line bridges null and no missing B curve at zero');
  get('cursor').events.input({target:{value:'500'}});draw();
  assert.equal(get('cursorRpmA').textContent,'— об/мин');assert.equal(get('cursorRpmA').title,'RPM — нет данных');
  assert.equal(get('reset').hidden,true);
  const plot=get('rpmPlot');
  plot.events.pointerdown({button:0,clientX:150,pointerId:1});
  plot.events.pointerup({clientX:350,pointerId:1});draw();
  assert.match(get('section').textContent,/Участок 18–56 м/);
  assert.equal(get('reset').hidden,false);
  get('rpmVisible').checked=false;
  get('rpmVisible').events.change({target:get('rpmVisible')});draw();
  assert.equal(get('rpmPanel').hidden,true);
  assert.equal(get('cursorRpmA').hidden,false);
  get('rpmVisible').checked=true;
  get('rpmVisible').events.change({target:get('rpmVisible')});draw();
  assert.equal(get('rpmPanel').hidden,false);
  get('rpmUp').events.click();draw();
  assert.match(get('section').textContent,/Участок 18–56 м/);
  assert.equal(get('reset').hidden,false);
  get('reset').events.click();draw();
  assert.equal(get('reset').hidden,true);
  assert.equal(get('section').hidden,true);
  pickLap(get,'A','with:2');draw();
  assert.ok(paths.some(p=>p[0]==='lineTo' && p[1]==='#71d083'));
  // Session without's best lap is already shown as B: A and B swap places, RPM stays with B.
  pickSession(get,'A','without');draw();
  assert.deepEqual(shownLaps(get),['without:1','with:2']);assert.equal(get('rpmPanel').hidden,false);
  // A and B coincide in the last session. Their comparison lines still use A/B colours.
  pickSession(get,'B','without');mapColors.clear();draw();
  assert.deepEqual(shownLaps(get),['without:1','without:1']);
  assert.equal(get('rpmPanel').hidden,true);assert.equal(get('cursorRpmA').hidden,true);
  assert.ok(mapColors.has('#71d083') && mapColors.has('#6fa8ff'));
  // Remove B for single-lap analysis: the line is coloured by speed; «+ Круг» brings the comparison back.
  get('removeB').events.click();mapColors.clear();draw();
  assert.ok(mapColors.has(c.mapSpeedScale([36,36]).runs[0].color));
  assert.ok(!mapColors.has('#6fa8ff'));
  assert.equal(get('mapSpeedLegend').hidden,false);
  get('addLap').events.click();mapColors.clear();draw();
  assert.ok(mapColors.has('#71d083') && mapColors.has('#6fa8ff'));
  assert.equal(get('mapSpeedLegend').hidden,true);
});

test('camera follows the selected lap within the map without changing zoom', () => {
  const camera = {x:.5, y:.5, zoom:16}, scale = 256 * 2 ** camera.zoom;
  const point = x => ({lat:0, lon:x * 360 / scale});
  const follow = (a, b) => c.followCamera(camera, 400, 300, point(a), point(b));
  assert.equal(follow(0, 30), camera);
  const next = follow(220, 250);
  assert.equal(next.zoom, camera.zoom);
  assert.ok(Math.abs((next.x - camera.x) * scale - 114) < 1e-7);
  assert.ok(follow(150,150).x>camera.x, '50 px from the edge is already inside the follow margin');
  assert.equal(follow(0, -600), camera, 'prioritize A when both cannot fit');
  assert.ok(follow(-300, -295).x < camera.x);
});
test('default chart order: delta, speed, RPM, temperatures, then acceleration', () => {
  const ids = rows => rows.map(row => row.id);
  const order = ['delta', 'speed', 'rpm', 'longitudinal', 'lateral'];
  assert.deepEqual(ids(c.chartPreferences(undefined)), order);
  // A layout saved in the previous default order moves to the new one, keeping preferences.
  const previous = c.chartPreferences([{id:'delta',visible:true},{id:'speed',visible:true,height:300},
    {id:'longitudinal',visible:false},{id:'lateral',visible:true},{id:'rpm',visible:true,height:150}]);
  assert.deepEqual(ids(previous), order);
  assert.equal(previous.find(row => row.id === 'speed').height, 300);
  assert.equal(previous.find(row => row.id === 'longitudinal').visible, false);
  // A user's own order stays as it was.
  const custom = ['rpm', 'lateral', 'speed', 'delta', 'longitudinal'];
  assert.deepEqual(ids(c.chartPreferences(custom.map(id => ({id, visible:true})))), custom);
  const t1 = 'temperature_' + 'a'.repeat(16), t2 = 'temperature_' + 'b'.repeat(16);
  assert.deepEqual(ids(c.defaultChartOrder(['lateral', t1, 'rpm', 'longitudinal', 'speed', 'delta'].map(id => ({id})))),
    ['delta', 'speed', 'rpm', t1, 'longitudinal', 'lateral']);
  // A temperature appearing later lands after RPM and earlier temperatures, before acceleration.
  const rows = order.map(id => ({id}));
  c.insertChartRow(rows, {id:t1}); c.insertChartRow(rows, {id:t2});
  assert.deepEqual(ids(rows), ['delta', 'speed', 'rpm', t1, t2, 'longitudinal', 'lateral']);
});

test('sector chart positions use reference crossing times on distance and shared-time axes',()=>{
  const lap={duration_ms:10000,time_ms:[0,2000,10000],sector_boundaries_ms:[0,1000,6000,10000],sector_names:['S1','S2','S3']};
  assert.deepEqual(c.sectorSpans(lap,'analysis',12000),[
    {name:'S1',start:0,end:.25},{name:'S2',start:.25,end:.75},{name:'S3',start:.75,end:1}]);
  assert.deepEqual(c.sectorSpans(lap,'ghost',20000),[
    {name:'S1',start:0,end:.05},{name:'S2',start:.05,end:.3},{name:'S3',start:.3,end:.5}]);
  for(const patch of [{sector_boundaries_ms:undefined},{sector_boundaries_ms:[0,6000,1000,10000]},
    {sector_boundaries_ms:[0,1000,6000,9999]},{sector_names:['S1']}])
    assert.deepEqual(c.sectorSpans({...lap,...patch},'analysis',12000),[]);
});
test('start line marker follows the first visible movement of lap A', () => {
  assert.deepEqual(c.startDirection([[10,10],[10,10],[11,10],[10,14]]), [0,1]);
  assert.deepEqual(c.startDirection([[0,0],[0,0]]), [1,0]);
  assert.equal(c.startDirection([]), null);
  assert.equal(c.startDirection([[NaN,0],[1,1]]), null);
});
test('common start toggle is shown only for laps whose start lines differ, and is not applied hidden', () => {
  const vm = require('node:vm'), fs = require('node:fs');
  class Element extends LayoutElement {
    constructor() { super(); this.value=''; this.children=[]; this.events={}; this.clientWidth=600; this.clientHeight=450; }
    addEventListener(name, fn) { this.events[name]=fn; }
    append(child) { this.children.push(child); }
    replaceChildren() { this.children=[]; }
    change(value) { this.value=value; this.events.change({target:this}); }
  }
  const nodes = new Map(), get = id => { if (!nodes.has(id)) nodes.set(id,new Element()); return nodes.get(id); };
  const shifted = (value, north) => ({...value, latitude_deg:value.latitude_deg.map(lat => lat + north)});
  const makeLap = (session_id, n, duration_ms, north=0) => ({...shifted(lap(duration_ms), north), session_id, id:`${session_id}:${n}`, lap:n, duration_ms, eligible:true, time:String(duration_ms), type:'full'});
  const data = {track:'Test', sessions:['one','two'].map(session_id=>({session_id,date:'today',source_name:session_id,eligible_count:2,gap_threshold_ms:200})),
    laps:[makeLap('one',1,10000), makeLap('one',2,12000), makeLap('two',1,11000,.001), makeLap('two',2,13000,.001)],
    defaults:['one:1','two:1'], eligible_count:4, full_lap_count:4, limits:{relative_length:.03,p95_m:20,max_m:50}, initial_common_start:true};
  get('comparison-data').textContent=JSON.stringify(data); get('map-config').textContent='{}';
  class Satellite { setOffset() {} setPair() {} }
  const context={document:{getElementById:get,createElement:()=>new Element(),querySelectorAll:()=>[]},
    getComputedStyle:()=>({getPropertyValue:()=>''}),MyChronTiles:{Layer:Satellite,normalizeOffset:value=>value||{east:0,north:0}},
    localStorage:{getItem:()=>null}, addEventListener:()=>{}, requestAnimationFrame:()=>{},
    PhastaCommonStart:require('../web/common-start.js')};
  vm.runInNewContext(fs.readFileSync(require.resolve('../web/comparison.js'),'utf8'),layoutContext(context));
  // B starts ~110 m further along: the lines differ, the toggle is visible and on.
  assert.equal(get('commonStartControls').hidden,false);
  assert.equal(get('commonStart').checked,true);
  pickSession(get,'B','one');
  assert.deepEqual(shownLaps(get),['one:1','one:2']);
  // Same start line: the block is hidden, the saved flag is not applied (official laps, no error).
  assert.equal(get('commonStartControls').hidden,true);
  assert.equal(get('commonStartTimes').hidden,true);
  assert.doesNotMatch(get('warning').textContent || '', /Общая линия старта недоступна/);
});

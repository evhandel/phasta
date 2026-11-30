const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const I=require('../web/i18n.js');
const catalog=require('../web/i18n-shell.js');
const {lapProgress,progressionBounds,progressionRange,progressionTicks,progressionScaleForSession,progressionOutsideCount,progressionCaption}=require('../web/app.js');
const lap=(lap,duration_ms,extra={})=>({id:'test:'+lap,lap,type:'full',duration_ms,eligible:true,start_ms:lap*1000,...extra});

test('focus scale isolates two-second pace differences despite a full-lap outlier and keeps original source data',()=>{
  const source=[lap(0,200000,{type:'out'}),lap(1,60000),lap(3,60250),lap(4,61500),lap(7,900000),lap(8,200000,{type:'in'})];
  const snapshot=JSON.stringify(source),points=lapProgress(source),range=progressionRange(points);
  assert.deepEqual(range,{low:60,high:62});
  assert.deepEqual(points.map(point=>point.x),[1,3,4,7]);
  assert.deepEqual(points.filter(point=>point.y>=range.low&&point.y<=range.high).map(point=>point.lap),[1,3,4]);
  assert.equal(points.at(-1).duration_ms,900000);
  const all=progressionRange(points,{mode:'all'});
  assert.ok(points.every(point=>point.y>all.low&&point.y<all.high));
  assert.equal(JSON.stringify(source),snapshot);
});

test('official times without usable GPS determine bounds while incomplete/invalid clocks do not',()=>{
  const points=lapProgress([lap(1,58000,{eligible:false,reason:'GPS unavailable'}),lap(2,60000),lap(3,1000,{invalid:true}),lap(4,0),lap(5,NaN),lap(6,20000,{type:'out'})]);
  assert.deepEqual(progressionRange(points),{low:58,high:60});
  assert.equal(points[0].eligible,false);
  assert.equal(points.length,2);
});

test('identical or single lap times have a nonzero focus and all-lap scale',()=>{
  for(const points of [lapProgress([lap(1,60000)]),lapProgress([lap(1,60000),lap(2,60000)])]){
    assert.deepEqual(progressionRange(points),{low:60,high:62});
    const all=progressionRange(points,{mode:'all'});
    assert.ok(all.low<60&&all.high>60);
  }
  assert.equal(progressionRange([]),null);
});

test('manual bounds accept millisecond precision and reject empty, reversed, negative and nonfinite ranges',()=>{
  assert.deepEqual(progressionBounds(' 59.125 ','62.001'),{low:59.125,high:62.001});
  assert.deepEqual(progressionBounds('0','0.001'),{low:0,high:0.001});
  for(const pair of [['','62'],['59',''],['oops','62'],['Infinity','62'],['59','Infinity'],['NaN','62'],['62','59'],['60','60'],['-1','62'],['60','60.0001']])assert.equal(progressionBounds(...pair),null);
  const bounds=progressionBounds('59.125','62.001');
  assert.deepEqual(progressionRange(lapProgress([lap(1,60000)]),{mode:'manual',bounds}),bounds);
});

test('nice ticks distinguish subsecond pace and use actual time coordinates',()=>{
  assert.deepEqual(progressionTicks(60,62),[60,60.5,61,61.5,62]);
  assert.deepEqual(progressionTicks(59.125,59.875),[59.2,59.4,59.6,59.8]);
  for(const [low,high] of [[0,0.001],[60,62],[600,2000]]){
    const ticks=progressionTicks(low,high);
    assert.ok(ticks.length>0&&ticks.length<=12);
    assert.ok(ticks.every(value=>value>=low&&value<=high));
  }
});

test('manual and all ranges persist within one session and reset on session change',()=>{
  const manual={sessionId:'one',mode:'manual',bounds:{low:59,high:63}};
  assert.equal(progressionScaleForSession(manual,'one'),manual);
  assert.deepEqual(progressionScaleForSession(manual,'two'),{sessionId:'two',mode:'focus',bounds:null});
  assert.deepEqual(progressionScaleForSession({sessionId:'one',mode:'all',bounds:null},'two'),{sessionId:'two',mode:'focus',bounds:null});
  assert.deepEqual(progressionScaleForSession(null,'one'),{sessionId:'one',mode:'focus',bounds:null});
});

test('only laps outside the visible scale are counted, so the note appears only when something is hidden',()=>{
  const points=lapProgress([lap(1,60000),lap(2,61000),lap(3,62000),lap(4,70000)]);
  assert.equal(progressionOutsideCount(points,progressionRange(points)),1);
  assert.equal(progressionOutsideCount(points,progressionRange(points,{mode:'all'})),0);
  assert.equal(progressionOutsideCount(points,{low:60.5,high:61.5}),3);
  assert.equal(progressionOutsideCount([],null),0);
  I.setLanguage('en');assert.equal(I.t('Вне диапазона: {count}',{count:2}),'Outside range: 2');
  I.setLanguage('ru');assert.equal(I.t('Вне диапазона: {count}',{count:2}),'Вне диапазона: 2');
});

test('a hollow lap without analysis says so in the chart tooltip, keeping its number and time',()=>{
  const [ready,blocked]=lapProgress([lap(2,74827),lap(3,75123,{eligible:false})]);
  I.setLanguage('en');
  assert.equal(progressionCaption(ready),'Lap 2 · 1:14.827');
  assert.equal(progressionCaption(blocked),'Lap 3 · 1:15.123 · Analysis is not available for this lap');
  I.setLanguage('ru');
  assert.equal(progressionCaption(ready),'Круг 2 · 1:14.827');
  assert.equal(progressionCaption(blocked),'Круг 3 · 1:15.123 · Для этого круга анализ недоступен');
});

test('the lap-time panel is a short title with a three-way range switch; custom fields stay hidden by default',()=>{
  const html=fs.readFileSync(require.resolve('../web/app.html'),'utf8');
  const panel=html.slice(html.indexOf('<div class="panel progression-panel">'),html.indexOf('<div id="progression"></div>'));
  assert.ok(panel.length>0);
  assert.match(panel,/<h2><span data-i18n="Время кругов">Время кругов<\/span><\/h2>/);
  const modes=[...panel.matchAll(/<button id="(progression\w+)" type="button" aria-pressed="(true|false)"[^>]*>([^<]+)</g)].map(m=>[m[1],m[2],m[3]]);
  assert.deepEqual(modes,[['progressionFocus','true','Лучший + 2 с'],['progressionAll','false','Все круги'],['progressionCustom','false','Свой']]);
  assert.match(panel,/id="progressionModes" class="segmented" role="group"/);
  assert.match(panel,/<form id="progressionControls"[^>]* hidden /);
  for(const removed of ['Время полных кругов по ходу сессии','Первая выездная метка','Доступен анализ','Нет GPS','Бест + 2 с','Все полные круги','за пределами:']){
    assert.ok(!panel.includes(removed),removed);
    assert.ok(!Object.keys(catalog.en).some(key=>key.includes(removed)),removed);
  }
  I.setLanguage('en');
  assert.deepEqual(['Время кругов','Лучший + 2 с','Все круги','Свой','Свой диапазон'].map(key=>I.t(key)),['Lap times','Best + 2 s','All laps','Custom','Custom range']);
  I.setLanguage('ru');
});

test('manually excluded laps leave the progression and its automatic bounds without changing source laps',()=>{
  const laps=[lap(1,58000),lap(2,60000),lap(3,90000)],before=JSON.stringify(laps);
  const points=lapProgress(laps,['test:1','test:3']);
  assert.deepEqual(points.map(p=>p.lap),[2]);
  assert.deepEqual(progressionRange(points),{low:60,high:62});
  assert.deepEqual(lapProgress(laps,laps.map(l=>l.id)),[]);
  assert.equal(lapProgress(laps,[]).length,3);
  assert.equal(JSON.stringify(laps),before);
});

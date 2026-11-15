const test=require('node:test');
const assert=require('node:assert/strict');
const {lapProgress,progressionBounds,progressionRange,progressionTicks,progressionScaleForSession}=require('../web/app.js');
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

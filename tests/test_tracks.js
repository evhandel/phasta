const assert=require('node:assert/strict');
const test=require('node:test');
const {pointAt,gateGeometry,nearestPosition,defaultGates,sectorCells}=require('../web/tracks.js');
const reference={points:[[0,0],[100,0],[100,100],[0,100],[0,0]],progress_m:[0,100,200,300,400],length_m:400,start:[0,0],finish:[0,0]};
const close=(a,b)=>assert.ok(Math.abs(a-b)<1e-8,`${a} != ${b}`);
test('editor uses persisted reference metres for gate placement and keeps source immutable',()=>{
 const before=JSON.stringify(reference),gates=defaultGates(reference,3);
 close(gates[0].position_m,400/3);assert.equal(gates[0].width_m,24);
 assert.equal(defaultGates(reference,2).length,1);assert.equal(defaultGates(reference,6).length,5);
 assert.equal(nearestPosition(reference,[110,70]),170);
 assert.deepEqual(pointAt(reference,125).center,[100,25]);
 assert.equal(JSON.stringify(reference),before);
});
test('gate preview matches the backend six-metre chord at a vertex and its rotated finite width',()=>{
 const gate=gateGeometry(reference,{position_m:100,width_m:24,angle_deg:0});
 close(gate.tangent[0],Math.SQRT1_2);close(gate.tangent[1],Math.SQRT1_2);
 close(gate.a[0],100-12*Math.SQRT1_2);close(gate.a[1],12*Math.SQRT1_2);
 close(Math.hypot(gate.b[0]-gate.a[0],gate.b[1]-gate.a[1]),24);
 const rotated=gateGeometry(reference,{position_m:50,width_m:40,angle_deg:60});
 close(rotated.a[0],50-20*Math.sin(Math.PI/3));close(rotated.a[1],10);
});
test('sector cells follow Python cohort and tie sources; excluded or invalid laps never highlight',()=>{
 const result={version:{sector_names:['S1','S2']},laps:[{lap_id:'s:2',eligible:true,sector_ms:[100,200]},{lap_id:'s:3',eligible:true,sector_ms:[100,150]},{lap_id:'s:4',eligible:false,sector_ms:[],reason_code:'gps_gap'}],summary:{active_lap_ids:['s:2','s:3'],sources:[{lap_ids:['s:2','s:3']},{lap_ids:['s:3']}]}};
 assert.deepEqual(sectorCells(result,'s:2').map(cell=>cell.best),[true,false]);
 assert.deepEqual(sectorCells(result,'s:3').map(cell=>cell.best),[true,true]);
 result.summary.active_lap_ids=['s:2'];
 assert.deepEqual(sectorCells(result,'s:3').map(cell=>cell.best),[false,false]);
 assert.deepEqual(sectorCells(result,'s:4').map(cell=>[cell.ms,cell.best,cell.reason]),[[null,false,'gps_gap'],[null,false,'gps_gap']]);
 assert.deepEqual(sectorCells({version:null},'s:2'),[]);
});
test('zero and one active lap use server sources without browser timing or fallback minima',()=>{
 const result={version:{sector_names:['S1','S2']},laps:[{lap_id:'s:2',sector_ms:[100,200]}],summary:{active_lap_ids:[],sources:[]}};
 assert.deepEqual(sectorCells(result,'s:2').map(cell=>cell.best),[false,false]);
 result.summary={active_lap_ids:['s:2'],sources:[{lap_ids:['s:2']},{lap_ids:['s:2']}]};
 assert.deepEqual(sectorCells(result,'s:2').map(cell=>cell.best),[true,true]);
});

test('startup suggestion uses latest recording, never import time or an older unconfigured track',()=>{
 const {latestSectorSetupSession}=require('../web/tracks.js');
 const old={id:'old',status:'ready',full_lap_count:4,recording_sort_key:'2026-11-01T10:00',created:999};
 const latest={id:'new',status:'ready',full_lap_count:4,recording_sort_key:'2026-11-02T10:00',created:1};
 assert.equal(latestSectorSetupSession([old,latest]),latest);
 assert.equal(latestSectorSetupSession([old,{...latest,sector_binding:{configuration_id:'configured'}}]),null);
 assert.equal(latestSectorSetupSession([old,{...latest,status:'analyzing'}]),null);
 assert.equal(latestSectorSetupSession([old,{...latest,full_lap_count:0}]),null);
 assert.equal(latestSectorSetupSession([]),null);
 assert.equal(latestSectorSetupSession([{...old,recording_sort_key:''},latest]),latest);
});

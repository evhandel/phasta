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

test('new layout preselects the existing same-named track and flags duplicate tracks',()=>{
 const {trackForName,duplicateTrackIds}=require('../web/tracks.js');
 const tracks=[{id:'a',name:'RIM Kart'},{id:'b',name:' rim   kart '},{id:'c',name:'Pomposa K2'}];
 assert.equal(trackForName(tracks,'Rim  KART').id,'a');
 assert.equal(trackForName(tracks,'Unknown'),null);
 assert.equal(trackForName(tracks,'  '),null);
 assert.deepEqual([...duplicateTrackIds(tracks)].sort(),['a','b']);
 assert.equal(duplicateTrackIds([tracks[0],tracks[2]]).size,0);
});
test('track list shows every library circuit, with or without layouts, newest sessions first',()=>{
 const {trackCards}=require('../web/tracks.js');
 const outline=[[0,0],[1,1]];
 const sessions=[
  {id:'a',track:'Pomposa K2',recording_sort_key:'2026-10-25',status:'ready',track_outline:outline},
  {id:'b',track:'RUS_right',recording_sort_key:'2026-11-20',status:'ready'},
  {id:'c',track:'  pomposa   k2 ',recording_sort_key:'2026-10-20',status:'ready'},
 ];
 const tracks=[
  {id:'t1',name:'Pomposa K2',configurations:[{id:'c1'}]},
  {id:'t2',name:'Old circuit',configurations:[{id:'c2'}]},
  {id:'t3',name:'pomposa k2',configurations:[{id:'c3'}]},
 ];
 const cards=trackCards(tracks,sessions);
 assert.deepEqual(cards.map(card=>card.name),['RUS_right','Pomposa K2','Old circuit','pomposa k2']);
 const [rus,pomposa,old,twin]=cards;
 assert.deepEqual(rus.configurations,[]);assert.equal(rus.track,null);assert.deepEqual(rus.outline,[]);
 assert.deepEqual(pomposa.sessions.map(s=>s.id),['a','c']);assert.equal(pomposa.track.id,'t1');assert.deepEqual(pomposa.outline,outline);
 // A track without sessions stays in the list with its configurations; a namesake has no sessions — the first one has them.
 assert.deepEqual([old.sessions.length,old.configurations[0].id],[0,'c2']);
 assert.deepEqual([twin.track.id,twin.sessions.length],['t3',0]);
});
test('recalculation toast sums finished and running jobs; failures keep it open',()=>{
 const {recalcToastModel}=require('../web/tracks.js');
 const running=recalcToastModel(['a','b','c','d'],[{id:'a',status:'completed'},{id:'b',status:'running',progress:.5},{id:'c',status:'queued'}]);
 // d is no longer in the queue — considered finished.
 assert.deepEqual([running.state,running.done,running.total,running.fraction],['running',2,4,2.5/4]);
 const failed=recalcToastModel(['a','b'],[{id:'a',status:'completed'},{id:'b',status:'failed',session_id:'s'}]);
 assert.deepEqual([failed.state,failed.done,failed.failed.map(job=>job.session_id),failed.fraction],['warning',1,['s'],1]);
 assert.equal(recalcToastModel(['a'],[{id:'a',status:'completed'}]).state,'done');
});

// «Отмена» in the layout editor — a VM run of web/tracks.js with a minimal DOM (no browser).
// Previously «Отмена» redrew the same editor: for a saved configuration without edits nothing
// changed, and the address (`configuration=…`, `setup=1`) stayed the same.
test('sector layout Cancel always leaves the editor to a different address',()=>{
 const {cancelEditorHash,createTrackHash}=require('../web/tracks.js');
 // Both a saved configuration and an unsaved draft: back to the session we came from, otherwise to the track list with no selection.
 assert.equal(cancelEditorHash({hash:'#tracks&source=s1&configuration=c1',sourceId:'s1',now:5}),'#session=s1');
 assert.equal(cancelEditorHash({hash:'#tracks&configuration=c1',now:5}),'#tracks');
 assert.equal(cancelEditorHash({hash:'#tracks&source=s1&setup=1',sourceId:'s1',now:7}),'#session=s1');
 assert.equal(cancelEditorHash({hash:'#tracks&new=3&track=RIM%20Kart',now:7}),'#tracks');
 // Already on `#tracks` a different address is needed, otherwise there is no hashchange; `new` without a track is an overview, not a new draft.
 assert.equal(cancelEditorHash({hash:'#tracks',now:5}),'#tracks&new=5');
 assert.equal(createTrackHash('A B','s 1',3),'#tracks&new=3&track=A%20B&source=s%201');
});

test('draft defaults: reference session and a configuration name that does not repeat the track ones',()=>{
 const {draftReferenceSession,uniqueConfigurationName}=require('../web/tracks.js');
 const sessions=[
  {id:'old',status:'ready',track:'RIM Kart',full_lap_count:4,recording_sort_key:'2026-10-01'},
  {id:'new',status:'ready',track_display:'rim  kart',full_lap_count:3,recording_sort_key:'2026-11-01'},
  {id:'nolaps',status:'ready',track:'RIM Kart',full_lap_count:0,recording_sort_key:'2026-11-20'},
  {id:'busy',status:'analyzing',track:'RIM Kart',full_lap_count:5,recording_sort_key:'2026-11-25'},
  {id:'other',status:'ready',track:'Other',full_lap_count:5,recording_sort_key:'2026-11-26'}];
 // The track's source session is the reference; otherwise the track's latest ready session with full laps.
 assert.equal(draftReferenceSession(sessions,'RIM Kart','old'),'old');
 assert.equal(draftReferenceSession(sessions,'RIM Kart',''),'new');
 assert.equal(draftReferenceSession(sessions,'RIM Kart','other'),'new','source of another track is not the reference');
 assert.equal(draftReferenceSession(sessions,'RIM Kart','busy'),'new','analysing source is skipped');
 assert.equal(draftReferenceSession(sessions,'Nowhere',''),'');
 assert.equal(draftReferenceSession([sessions[2]],'RIM Kart',''),'','no full laps — nothing to substitute');
 assert.equal(uniqueConfigurationName('Основная конфигурация',[]),'Основная конфигурация');
 assert.equal(uniqueConfigurationName('Основная конфигурация',['основная  конфигурация','Основная конфигурация 2']),'Основная конфигурация 3');
});

const fs=require('node:fs'),vm=require('node:vm');
function tracksHarness({referenceError='',sessions:rows=null}={}){
 const html=fs.readFileSync(require.resolve('../web/app.html'),'utf8'), staticIds=new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m=>m[1]));
 class El {
  constructor(tag){this.tagName=String(tag).toUpperCase();this.children=[];this.attributes=new Map();this.dataset={};this.style={};this.textContent='';this.className='';this.value='';this.id='';
   this.classList={add:()=>{},remove:()=>{},toggle:()=>{},contains:()=>false};}
  get options(){return this.children;}
  append(...nodes){for(const n of nodes)if(n&&typeof n==='object'){n.parentElement=this;this.children.push(n);}}
  replaceChildren(...nodes){this.children=[];this.append(...nodes);}
  setAttribute(k,v){this.attributes.set(k,String(v));} getAttribute(k){return this.attributes.get(k)??null;} removeAttribute(k){this.attributes.delete(k);}
  contains(){return false;} focus(){} remove(){} after(){} close(){this.open=false;} showModal(){this.open=true;}
  querySelectorAll(){return [];} checkValidity(){return true;}
  click(){this.onclick?.();}
  get innerText(){return [this.textContent,...this.children.map(c=>c.innerText)].filter(Boolean).join('\n');}
 }
 const roots=new Map();
 const find=(el,id)=>{if(el.id===id)return el;for(const c of el.children){const f=find(c,id);if(f)return f;}return null;};
 const document={createElement:tag=>new El(tag),createElementNS:(_,tag)=>new El(tag),body:new El('body'),activeElement:null,
  getElementById(id){for(const root of roots.values()){const f=find(root,id);if(f)return f;}if(!staticIds.has(id))return null;const el=new El('div');el.id=id;roots.set(id,el);return el;}};
 const reference={origin:[0,0],points:[[0,0],[100,0],[100,100],[0,100],[0,0]],progress_m:[0,100,200,300,400],length_m:400,start:[0,0],finish:[0,0]};
 const version={id:'v1',number:1,reference,gates:[{position_m:130,width_m:24,angle_deg:0},{position_m:260,width_m:24,angle_deg:0}],sector_names:['S1','S2','S3']};
 const config={id:'c1',track_id:'t1',name:'Demo',direction:'as_recorded',track_name:'RIM Kart',version_number:1,bound_session_count:1,following_session_count:1,preview:null};
 const sessions=rows||[{id:'s1',status:'ready',track:'RIM Kart',full_lap_count:3,recording_sort_key:'2026-11-15',date:'2026-11-15',start_time:'14:03'}];
 const calls=[],bodies=[];
 const api=async(path,body)=>{calls.push(path);if(body)bodies.push({path,body});
  if(path==='tracks')return {tracks:[{id:'t1',name:'RIM Kart',configurations:[config]}]};
  if(path==='track-configurations/c1')return {configuration:config,version:structuredClone(version),versions:[version]};
  if(path==='sessions/s1/sectors')return {status:'unconfigured',configuration:null};
  if(path==='sessions/s1/sector-reference'){if(referenceError)throw new Error(referenceError);return {reference,gates:structuredClone(version.gates),sector_names:['S1','S2','S3'],source_lap_id:'s1:5'};}
  if(path==='track-configurations')return {configuration:{...config,id:'c2',name:body.name},version:structuredClone(version)};
  if(path==='tracks/braking-markers')return {lap:null,markers:[]};
  throw new Error('unexpected '+path);};
 const location={hash:'',navigations:[],replace(value){this.hash=value;this.navigations.push(value);}};
 const context={document,location,structuredClone,setTimeout:()=>0,clearTimeout:()=>{},console};
 vm.createContext(context);vm.runInContext(fs.readFileSync(require.resolve('../web/tracks.js'),'utf8'),context);
 const t=(text,values={})=>String(text).replace(/\{(\w+)\}/g,(_,k)=>values[k]);
 const errors=[], ui=context.PhastaTracks.create({api,t,duration:String,getSessions:()=>sessions,onResults:()=>{},report:error=>errors.push(error)});
 // The app.js router opens «Трассы» by address; here the same is done by hand.
 const go=async hash=>{location.hash=hash;await ui.open(new URLSearchParams(hash.slice(1)));};
 const $=id=>document.getElementById(id);
 return {ui,go,$,location,errors,calls,bodies};
}
const settle=()=>new Promise(resolve=>setImmediate(resolve));

test('Cancel on a saved layout without edits leaves the editor (it used to redraw the same one)',async()=>{
 const {ui,go,$,location,errors}=tracksHarness();
 await go('#tracks&configuration=c1');
 assert.ok($('trackCancelDraft'),'editor is open');assert.equal(ui.dirty,false);
 $('trackCancelDraft').click();await settle();
 assert.deepEqual(location.navigations,['#tracks']);
 await go(location.hash);
 assert.equal($('trackCancelDraft'),null,'editor closed');assert.match($('trackEditor').innerText,/Выбери конфигурацию слева/);
 // The same configuration opens again via a list link: the address changed.
 await go('#tracks&configuration=c1');assert.ok($('trackCancelDraft'));
 assert.deepEqual(errors,[]);
});

test('Cancel discards edits of a layout opened from a session and returns to that session',async()=>{
 const {ui,go,$,location,errors}=tracksHarness();
 await go('#tracks&source=s1&configuration=c1');
 const position=$('sectorGate-position_m');position.value='150';position.oninput();
 assert.equal(ui.dirty,true);
 $('trackCancelDraft').click();await settle();
 assert.equal(ui.dirty,false,'no unsaved-changes dialog after Cancel');
 assert.deepEqual(location.navigations,['#session=s1']);
 // The edit did not reach the layout: on reopening — the saved position.
 await go('#tracks&source=s1&configuration=c1');assert.equal($('sectorGate-position_m').value,130);
 assert.deepEqual(errors,[]);
});

test('Cancel of a first, never saved draft opened straight from the startup prompt returns to the session',async()=>{
 const {ui,go,$,location,errors,calls}=tracksHarness();
 // The draft opens at once (setup=1): the user never saw the creation form, there is no saved layout.
 await go('#tracks&source=s1&setup=1');
 assert.ok($('sectorMap'),'draft editor is open');assert.equal($('trackCreateDraft'),null,'no settings form');
 assert.equal(ui.dirty,false,'an untouched draft is not an unsaved edit');
 $('trackCancelDraft').click();await settle();
 assert.equal(ui.dirty,false);
 // The «no layout» form is gone: cancel leads back to where we came from and does not create a draft again.
 assert.deepEqual(location.navigations,['#session=s1']);
 assert.equal(calls.filter(path=>path.endsWith('/sector-reference')).length,1);
 assert.deepEqual(errors,[]);
});

test('Set up sectors from a session opens a filled draft at once and binds that session on save',async()=>{
 const {ui,go,$,location,errors,calls,bodies}=tracksHarness();
 await go('#tracks&source=s1');
 assert.deepEqual(calls.slice(0,3),['tracks','sessions/s1/sectors','sessions/s1/sector-reference']);
 assert.ok($('sectorMap'));assert.equal($('trackCreateDraft'),null);
 assert.equal($('trackDraftTrack').textContent,'RIM Kart');
 assert.match($('trackEditor').innerText,/круг 5, сессия 2026-11-15 14:03/);
 // Default name, it can be changed right in the editor; the track is an existing one with the same name.
 assert.equal($('trackDraftConfiguration').value,'Основная конфигурация');
 assert.equal($('trackSourceSession').value,'s1');
 // The track already has a «Demo» layout: the link applies it to this session instead of a new one.
 assert.equal($('trackDraftExisting').children[1].href,'#tracks&source=s1&configuration=c1');
 $('trackDraftConfiguration').value='Короткая';$('trackDraftConfiguration').oninput();assert.equal(ui.dirty,true);
 await $('saveTrackSectors').onclick();
 const saved=bodies.find(item=>item.path==='track-configurations').body;
 assert.deepEqual([saved.name,saved.track_id,saved.session_id,saved.direction],['Короткая','t1','s1','as_recorded']);
 // After saving, «Отмена» goes to the session.
 $('trackCancelDraft').click();assert.equal(location.navigations.at(-1),'#session=s1');
 assert.deepEqual(errors,[]);
});

test('«Create layout» from a track card opens a draft for the latest session of that track; Cancel goes to the list',async()=>{
 const {go,$,location,errors,calls}=tracksHarness();
 await go('#tracks&new=3&track=RIM%20Kart');
 assert.ok($('sectorMap'));assert.ok(calls.includes('sessions/s1/sector-reference'));
 assert.equal($('trackDraftExisting').children[1].href,'#tracks&configuration=c1');
 $('trackCancelDraft').click();
 assert.deepEqual(location.navigations,['#tracks']);
 await go(location.hash);
 assert.equal($('sectorMap'),null);assert.match($('trackEditor').innerText,/Выбери конфигурацию слева/);
 assert.deepEqual(errors,[]);
});

test('without a usable reference the draft falls back to the source choice with a clear reason',async()=>{
 // No suitable session of the track: the selection form, no draft is requested.
 let harness=tracksHarness();
 await harness.go('#tracks&new=3&track=Nowhere');
 assert.ok(harness.$('trackCreateDraft'));assert.equal(harness.$('sectorMap'),null);
 assert.equal(harness.$('tracksStatus').textContent,'Для разметки нужна готовая сессия этой трассы с полным кругом.');
 assert.equal(harness.calls.filter(path=>path.endsWith('/sector-reference')).length,0);
 // The reference lap cannot be built (bad GPS): the same form and the reason from the backend.
 harness=tracksHarness({referenceError:'Нет полного круга с пригодной GPS-траекторией для разметки'});
 await harness.go('#tracks&source=s1');
 assert.ok(harness.$('trackCreateDraft'));assert.equal(harness.$('sectorMap'),null);
 assert.equal(harness.$('tracksStatus').textContent,'Нет полного круга с пригодной GPS-траекторией для разметки');
 assert.deepEqual(harness.errors,[]);
});

test('after deleting a configuration the address with `new` and no track shows the overview, not a new draft',async()=>{
 const {go,$,calls}=tracksHarness();
 await go('#tracks&source=s1&new=9');
 assert.equal($('sectorMap'),null);assert.equal($('trackCreateDraft'),null);
 assert.match($('trackEditor').innerText,/Выбери конфигурацию слева/);
 assert.equal(calls.filter(path=>path.endsWith('/sector-reference')).length,0);
});

test('«Create layout» on a track card changes the address, so the previous layout link still works',async()=>{
 const {go,$,location}=tracksHarness();
 await go('#tracks&configuration=c1');
 const add=$('trackConfigurationList').children[0].children.find(child=>child.className==='track-add-configuration');
 add.onclick();
 // Previously the form was drawn without changing the address: `configuration=c1` stayed and the link to c1 did not work.
 assert.match(location.hash,/^#tracks&new=\d+&track=RIM%20Kart$/);
});

// Native WKWebView acceptance. Writes only to an explicitly isolated QA library.
const $=id=>document.getElementById(id), I=window.LapScopeI18n;
const screenshotMode=new URLSearchParams(location.search).get('snapshot')||'session';
const waitFor=async(test,label)=>{const deadline=Date.now()+30000;while(!test()){if(Date.now()>deadline)throw Error('Timed out: '+label+'; '+$('message')?.textContent+'; '+$('tracksStatus')?.textContent+'; '+$('trackEditorStatus')?.textContent);await new Promise(resolve=>setTimeout(resolve,80));}};
const api=async(path,body,method)=>{const response=await fetch('/api/v1/'+path,{method:method||(body?'POST':'GET'),headers:body?{'Content-Type':'application/json'}:{},body:body?JSON.stringify(body):undefined});const data=await response.json();if(!response.ok)throw Error(path+': '+JSON.stringify(data));return data;};
const require=(ok,message)=>{if(!ok)throw Error(message);};
const input=(id,value,event='input')=>{$(id).value=String(value);$(id).dispatchEvent(new Event(event,{bubbles:true}));};
const clickText=(root,key)=>{const control=[...root.querySelectorAll('button,a')].find(el=>el.textContent===I.t(key));require(control,'Missing '+key);control.click();};
// Best and theoretical best are in the session header stats row; the sectors block does not repeat them.
const statValue=kind=>$('sessionStats').querySelector('.session-stat-'+kind+' .session-stat-value');
// Sectors are columns S1…Sn of the laps table; actions are the "Sectors ⚙" menu in the "Laps" block header.
const sectorColumns=()=>[...$('sessionLapTable').tHead.rows[0].cells].filter(cell=>/^S\d+$/.test(cell.textContent.trim())).length;
const sectorsShown=()=>!$('sectorMenuAnchor').hidden&&!$('recalculateSectors');
const menuAction=async key=>{if($('sectorMenu').hidden)$('sectorMenuButton').click();await waitFor(()=>!$('sectorMenu').hidden,'sector menu');clickText($('sectorMenu'),key);require($('sectorMenu').hidden,'Menu stays open after '+key);};
const compared=()=>[...$('sessionLaps').querySelectorAll('input.lap-compare:checked')].map(check=>check.dataset.lapId).join();
const fmt=ms=>{const r=Math.round(ms),s=Math.floor(r/1000);return Math.floor(s/60)+':'+String(s%60).padStart(2,'0')+'.'+String(r%1000).padStart(3,'0');};
const errors=[];window.addEventListener('error',event=>errors.push(event.message));
await waitFor(()=>$('sessions').children.length,'library');
const session=(await api('sessions')).sessions.find(item=>item.status==='ready'&&item.full_lap_count>=3);
require(session,'Need a ready real session');const sid=session.id;
const initialTracks=(await api('tracks')).tracks,initialCount=initialTracks.reduce((n,track)=>n+track.configurations.length,0);
await api('sessions/'+sid+'/sectors',{configuration_id:null,version_id:null,excluded_lap_ids:[]},'PUT');
location.hash='session='+sid;
await waitFor(()=>!$('sessionScreen').hidden&&!$('lapContent').hidden&&!$('sectorSetup').hidden&&$('sectorMenuAnchor').hidden&&$('sessionLaps').children.length&&sectorColumns()===0,'unconfigured session');
require(!statValue('theoretical')&&!$('sectorTheoreticalMissing'),'Unconfigured session invented a theoretical result');
// "Set up sectors" opens a draft right away: there is no settings form before it.
$('sectorSetup').click();
await waitFor(()=>!$('tracksScreen').hidden&&$('sectorMap')?.querySelector('svg'),'draft');
require(!$('trackCreateDraft')&&$('trackSourceSession').value===sid,'Draft must open at once from this session');
require(Number($('sectorCount').value)===3,'Draft must start with three sectors');
require((await api('sessions/'+sid+'/sectors')).status==='unconfigured','Draft changed results');
// Cancel keeps SQLite untouched and returns to the session, then prepare the actual six-sector layout.
$('trackCancelDraft').click();await waitFor(()=>!$('sessionScreen').hidden&&location.hash==='#session='+sid&&!$('sectorSetup').hidden,'cancelled draft');
require((await api('tracks')).tracks.reduce((n,track)=>n+track.configurations.length,0)===initialCount,'Cancel persisted a layout');
$('sectorSetup').click();await waitFor(()=>!$('tracksScreen').hidden&&$('sectorMap')?.querySelector('svg'),'second draft');
input('trackDraftName','Native QA '+Date.now());input('trackDraftConfiguration','Six sectors');
input('sectorCount',2,'change');require($('sectorMap').querySelectorAll('[data-gate]').length===1,'Two-sector preview incorrect');
input('sectorCount',6,'change');require($('sectorMap').querySelectorAll('[data-gate]').length===5,'Six-sector preview incorrect');
input('sectorGate-position_m',Number($('sectorGate-position_m').value)+2);
input('sectorGate-width_m',24);input('sectorGate-angle_deg',5);
// Leaving a dirty draft must offer to retain it.
location.hash='library';await waitFor(()=>$('unsavedDialog').open,'dirty draft dialog');$('keepEditing').click();
require(!$('tracksScreen').hidden&&Number($('sectorCount').value)===6,'Keep editing lost sector draft');
$('saveTrackSectors').click();await waitFor(()=>$('trackBindSession')&&!$('saveTrackSectors').disabled,'saved layout');
let result=await api('sessions/'+sid+'/sectors');require(result.status==='pending'&&result.version.sector_names.length===6,'Saved layout must await explicit calculation');
const configurationId=result.configuration.id,firstVersion=result.version.id;
const calculate=async()=>{
  await waitFor(()=>!$('sessionScreen').hidden&&$('recalculateSectors')&&!$('recalculateSectors').disabled,'recalculate action');
  require(!statValue('theoretical'),'Pending version displayed an old theoretical time');
  $('recalculateSectors').click();
  require($('recalculateSectors').disabled&&$('sectorCalculationProgress'),'Progress and duplicate-submit guard missing');
  await waitFor(()=>statValue('theoretical')&&sectorsShown(),'background calculation finished');
  const fresh=await api('sessions/'+sid+'/sectors');require(fresh.status==='ready','Calculation did not publish results');return fresh;
};
$('tracksReturn').click();result=await calculate();
require(result.summary.active_count>1,'Expected several valid laps');await waitFor(()=>!$('sessionScreen').hidden&&!$('lapContent').hidden&&sectorsShown()&&sectorColumns()===6,'six-sector session');
require($('sessionLaps').querySelectorAll('td.sector-best').length>=6,'Sector minima missing');
const actual=statValue('best'),theoretical=statValue('theoretical');
require(actual&&actual.compareDocumentPosition(theoretical)&Node.DOCUMENT_POSITION_FOLLOWING,'Actual best must precede theoretical');
require(getComputedStyle(actual).color==='rgb(186, 167, 255)','Header best colour differs from requested design');
require(actual.textContent===session.best_full_lap.time,'Actual best must use official session timing');
require(theoretical.textContent===fmt(result.summary.theoretical_best_ms),'Header theoretical differs from calculation');
require(!$('sessionSectors').querySelector('.sector-best-pair')&&!$('sessionSectors').textContent.includes(theoretical.textContent)&&!$('sessionSectors').textContent.includes(actual.textContent),'Sector panel duplicates header best/theoretical');
require(!$('sessionSectors').querySelector('h3,details')&&!$('sessionSectors').textContent.includes(I.t('Сумма лучших секторов — не реально проеханный круг и не обещание достижимого времени.')),'Separate sector panel is back');
require(statValue('theoretical').closest('.session-stat').title===I.t('Сумма лучших секторов — не реально проеханный круг и не обещание достижимого времени.'),'Theoretical tooltip lost the disclaimer');
$('sectorMenuButton').click();await waitFor(()=>!$('sectorMenu').hidden,'sector menu');
require($('sectorMenuInfo')?.textContent.includes(I.t('Версия {number}',{number:result.version.number})),'Menu does not name the layout version');
require(document.activeElement?.getAttribute('role')==='menuitem','Menu did not focus its first item');
$('sectorMenu').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));require($('sectorMenu').hidden&&document.activeElement===$('sectorMenuButton'),'Escape did not close the sector menu');
for(const lap of result.laps.filter(row=>row.eligible))require(lap.sector_ms.reduce((a,b)=>a+b,0)===lap.duration_ms,'Official duration changed');
// Exclusions change minima and visible chart points, but not comparison selection.
const selectedBefore=compared();
await menuAction('Круги для расчёта…');await waitFor(()=>$('sectorSelectionDialog').open,'selection dialog');
const bestEligible=result.laps.filter(lap=>lap.eligible).sort((a,b)=>a.duration_ms-b.duration_ms)[0].lap_id;
const first=$('sectorSelectionList').querySelector('input[data-lap-id="'+CSS.escape(bestEligible)+'"]');const excluded=first.dataset.lapId;first.checked=false;
$('sectorSaveLaps').click();await waitFor(()=>!$('sectorSelectionDialog').open,'save exclusion');
result=await api('sessions/'+sid+'/sectors');require(!result.summary.active_lap_ids.includes(excluded)&&result.excluded_lap_ids.includes(excluded),'Exclusion did not persist');
require(statValue('theoretical')?.textContent===fmt(result.summary.theoretical_best_ms),'Header theoretical not refreshed after exclusion');
require(compared()===selectedBefore,'Exclusion changed the laps selected for comparison');
const excludedRow=$('sessionLaps').querySelector('tr[data-lap-id="'+CSS.escape(excluded)+'"]');
require(excludedRow.classList.contains('lap-excluded')&&excludedRow.title===I.t('Исключён из расчёта секторов'),'Excluded row is not marked');
require(getComputedStyle(excludedRow.querySelector('.lap-time')).color===getComputedStyle(excludedRow.querySelector('.lap-gap')).color,'Excluded row retains the pace colour');
require(!$('progression').querySelector('[data-lap-id="'+CSS.escape(excluded)+'"]'),'Excluded lap remains on the chart');
require($('sessionSectors').textContent.includes(I.t('Ручной выбор кругов')),'Manual exclusion is not mentioned');
const cohortSnapshot=JSON.stringify(result.summary);$('progressionAll').click();
require(JSON.stringify((await api('sessions/'+sid+'/sectors')).summary)===cohortSnapshot,'Chart range changed sector cohort');
// Check empty and single-lap states using the independent selector.
await menuAction('Круги для расчёта…');await waitFor(()=>$('sectorSelectionDialog').open,'empty selection');
for(const checkbox of $('sectorSelectionList').querySelectorAll('input:not(:disabled)'))checkbox.checked=false;
$('sectorSaveLaps').click();await waitFor(()=>!$('sectorSelectionDialog').open,'zero result');
require((await api('sessions/'+sid+'/sectors')).summary.theoretical_best_ms===null,'Zero selection has fake time');
require($('sectorTheoreticalMissing')?.textContent===I.t('Теоретический лучший: недостаточно данных')&&!statValue('theoretical'),'Zero UI label missing');
await menuAction('Круги для расчёта…');await waitFor(()=>$('sectorSelectionDialog').open,'single selection');
$('sectorSelectionList').querySelector('input:not(:disabled)').checked=true;
$('sectorSaveLaps').click();await waitFor(()=>!$('sectorSelectionDialog').open,'single result');
result=await api('sessions/'+sid+'/sectors');require(result.summary.active_count===1&&result.summary.theoretical_best_ms===result.summary.best_lap_ms,'Single lap invariant failed');
require(statValue('theoretical')?.textContent===fmt(result.summary.theoretical_best_ms)&&!$('sectorTheoreticalMissing'),'Header theoretical not restored for single lap');
await menuAction('Круги для расчёта…');await waitFor(()=>$('sectorSelectionDialog').open,'restore selection');$('sectorAllLaps').click();$('sectorSaveLaps').click();await waitFor(()=>!$('sectorSelectionDialog').open,'restore all');
require(!$('sessionLaps').querySelector('.lap-excluded'),'Restored laps remain grey');
require($('progression').querySelector('[data-lap-id="'+CSS.escape(excluded)+'"]'),'Restored lap is missing from the chart');
// A new immutable version updates every row; an explicit pin restores the old version.
await menuAction('Разметка секторов…');await waitFor(()=>$('sectorGate-position_m')&&!$('tracksScreen').hidden,'edit saved version');
input('sectorGate-position_m',Number($('sectorGate-position_m').value)+3);$('saveTrackSectors').click();
await waitFor(()=>!$('saveTrackSectors').disabled,'save second version');
result=await api('sessions/'+sid+'/sectors');require(result.version.id!==firstVersion&&result.version.number===2,'Edit mutated old version');
const secondVersion=result.version.id;require(result.status==='pending','New version calculated without user action');
$('tracksReturn').click();result=await calculate();await waitFor(()=>!$('sessionScreen').hidden&&!$('lapContent').hidden&&sectorsShown()&&sectorColumns()===6,'version two session');
await menuAction('Выбрать версию разметки…');await waitFor(()=>$('sectorVersionDialog').open,'version selector');
input('sectorVersionChoice',firstVersion,'change');$('sectorApplyVersion').click();await waitFor(()=>!$('sectorVersionDialog').open,'pinned version');
require((await api('sessions/'+sid+'/sectors')).version.id===firstVersion,'Pin ignored');
await waitFor(()=>sectorsShown()&&$('sectorMenuInfo')?.textContent.includes(I.t('Версия {number}',{number:1})),'pinned version displayed');
await menuAction('Выбрать версию разметки…');await waitFor(()=>$('sectorVersionDialog').open,'follow version selector');
input('sectorVersionChoice','','change');$('sectorApplyVersion').click();await waitFor(()=>!$('sectorVersionDialog').open,'follow current');
result=await api('sessions/'+sid+'/sectors');require(result.version.id===secondVersion,'Following current version failed');
// Explicitly bind an existing configuration through its own action.
await api('sessions/'+sid+'/sectors',{configuration_id:null,version_id:null},'PUT');
location.hash='tracks&source='+sid+'&configuration='+configurationId;
await waitFor(()=>!$('tracksScreen').hidden&&$('trackBindSession'),'existing configuration binding');
$('trackBindSession').click();
await waitFor(()=>!$('sessionScreen').hidden&&!$('lapContent').hidden&&sectorsShown()&&sectorColumns()===6,'bound existing configuration');
require((await api('sessions/'+sid+'/sectors')).configuration_id===configurationId,'Existing binding failed');
require($('sessionLapTable').parentElement.classList.contains('table-scroll'),'Lap table has no scroll container');
require(['auto','scroll'].includes(getComputedStyle($('sessionLapTable').parentElement).overflowX),'Horizontal scrolling unavailable');
if(innerWidth<=700)require($('sessionLapTable').scrollWidth>$('sessionLapTable').parentElement.clientWidth,'Six-sector narrow table should scroll');
if(I.language==='en')require(!(document.querySelector('.lap-panel').textContent+$('sectorMenu').textContent).match(/[А-Яа-яЁё]/),'Laps block contains untranslated Russian');
await waitFor(()=>sectorsShown()&&!$('lapContent').hidden,'final results displayed');
if(screenshotMode==='editor'){
  await menuAction('Разметка секторов…');await waitFor(()=>!$('tracksScreen').hidden&&$('sectorMap')?.querySelector('svg'),'editor snapshot');window.scrollTo(0,0);
}else{
  document.querySelector('.lap-panel').scrollIntoView({block:'start'});
}
await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
// WKWebView paints newly exposed scroll tiles asynchronously after layout.
await new Promise(resolve=>setTimeout(resolve,300));
require(errors.length===0,errors.join('; '));
return {ok:true,kind:'track-sectors',language:I.language,width:innerWidth,session:sid,configuration:configurationId,rawGPS:true,draftCancel:true,unsavedGuard:true,sectors2to6:true,exclusions:true,zeroAndOne:true,sourceMinima:true,independentChart:true,immutableVersions:true,pinning:true,existingBinding:true,explicitRecalculation:true,realProgress:true,bestOrderColour:true,headerStats:true,horizontalScroll:true,screenshotMode};

// Native WKWebView acceptance. Writes only to an explicitly isolated QA library.
const $=id=>document.getElementById(id), I=window.LapScopeI18n;
const screenshotMode=new URLSearchParams(location.search).get('snapshot')||'session';
const waitFor=async(test,label)=>{const deadline=Date.now()+30000;while(!test()){if(Date.now()>deadline)throw Error('Timed out: '+label+'; '+$('message')?.textContent+'; '+$('tracksStatus')?.textContent+'; '+$('trackEditorStatus')?.textContent);await new Promise(resolve=>setTimeout(resolve,80));}};
const api=async(path,body,method)=>{const response=await fetch('/api/v1/'+path,{method:method||(body?'POST':'GET'),headers:body?{'Content-Type':'application/json'}:{},body:body?JSON.stringify(body):undefined});const data=await response.json();if(!response.ok)throw Error(path+': '+JSON.stringify(data));return data;};
const require=(ok,message)=>{if(!ok)throw Error(message);};
const input=(id,value,event='input')=>{$(id).value=String(value);$(id).dispatchEvent(new Event(event,{bubbles:true}));};
const clickText=(root,key)=>{const control=[...root.querySelectorAll('button,a')].find(el=>el.textContent===I.t(key));require(control,'Missing '+key);control.click();};
const errors=[];window.addEventListener('error',event=>errors.push(event.message));
await waitFor(()=>$('sessions').children.length,'library');
const session=(await api('sessions')).sessions.find(item=>item.status==='ready'&&item.full_lap_count>=3);
require(session,'Need a ready real session');const sid=session.id;
const initialTracks=(await api('tracks')).tracks,initialCount=initialTracks.reduce((n,track)=>n+track.configurations.length,0);
await api('sessions/'+sid+'/sectors',{configuration_id:null,version_id:null,excluded_lap_ids:[]},'PUT');
location.hash='session='+sid;
await waitFor(()=>!$('sessionScreen').hidden&&$('sessionSectors').querySelector('a')&&$('sessionLapTable').querySelectorAll('th').length===4,'unconfigured session');
require(!$('sessionSectors').querySelector('.sector-theoretical'),'Unconfigured session invented a theoretical result');
clickText($('sessionSectors'),'Настроить сектора');
await waitFor(()=>!$('tracksScreen').hidden&&$('trackCreateDraft'),'create entry');
$('trackCreateDraft').click();await waitFor(()=>$('sectorMap')?.querySelector('svg'),'draft');
require(Number($('sectorCount').value)===3,'Draft must start with three sectors');
require((await api('sessions/'+sid+'/sectors')).status==='unconfigured','Draft changed results');
// Cancel keeps SQLite untouched, then prepare the actual six-sector layout.
$('trackCancelDraft').click();await waitFor(()=>$('trackCreateDraft'),'cancelled draft');
require((await api('tracks')).tracks.reduce((n,track)=>n+track.configurations.length,0)===initialCount,'Cancel persisted a layout');
$('trackCreateDraft').click();await waitFor(()=>$('sectorMap')?.querySelector('svg'),'second draft');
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
  require(!$('sessionSectors').querySelector('.sector-theoretical'),'Pending version displayed an old theoretical time');
  $('recalculateSectors').click();
  require($('recalculateSectors').disabled&&$('sectorCalculationProgress'),'Progress and duplicate-submit guard missing');
  await waitFor(()=>$('sessionSectors').querySelector('.sector-theoretical')&&!$('recalculateSectors').disabled,'background calculation finished');
  const fresh=await api('sessions/'+sid+'/sectors');require(fresh.status==='ready','Calculation did not publish results');return fresh;
};
$('tracksReturn').click();result=await calculate();
require(result.summary.active_count>1,'Expected several valid laps');await waitFor(()=>!$('sessionScreen').hidden&&!$('lapContent').hidden&&$('sessionSectors').querySelector('details')&&$('sessionLapTable').querySelectorAll('th').length===10,'six-sector session');
require($('sessionLaps').querySelectorAll('td.sector-best').length>=6,'Sector minima missing');
const actual=$('sessionSectors').querySelector('.sector-actual'),theoretical=$('sessionSectors').querySelector('.sector-theoretical');
require(actual&&actual.compareDocumentPosition(theoretical)&Node.DOCUMENT_POSITION_FOLLOWING,'Actual best must precede theoretical');
require(getComputedStyle(actual).fontSize===getComputedStyle(theoretical).fontSize,'Best times differ in size');
require(getComputedStyle(actual).color==='rgb(186, 167, 255)'&&getComputedStyle(theoretical).color==='rgb(238, 238, 240)','Best-time colours differ from requested design');
require(actual.textContent===session.best_full_lap.time,'Actual best must use official session timing');
for(const lap of result.laps.filter(row=>row.eligible))require(lap.sector_ms.reduce((a,b)=>a+b,0)===lap.duration_ms,'Official duration changed');
// Independent set selection changes minima, never analysis selection or chart scale.
const selectedBefore=$('sessionLaps').querySelector('[aria-selected=true]')?.getAttribute('aria-label');
clickText($('sessionSectors'),'Круги для расчёта');await waitFor(()=>$('sectorSelectionDialog').open,'selection dialog');
const first=$('sectorSelectionList').querySelector('input:not(:disabled)');const excluded=first.dataset.lapId;first.checked=false;
$('sectorSaveLaps').click();await waitFor(()=>!$('sectorSelectionDialog').open,'save exclusion');
result=await api('sessions/'+sid+'/sectors');require(!result.summary.active_lap_ids.includes(excluded)&&result.excluded_lap_ids.includes(excluded),'Exclusion did not persist');
require($('sessionLaps').querySelector('[aria-selected=true]')?.getAttribute('aria-label')===selectedBefore,'Exclusion changed analysis lap');
const cohortSnapshot=JSON.stringify(result.summary);$('progressionAll').click();
require(JSON.stringify((await api('sessions/'+sid+'/sectors')).summary)===cohortSnapshot,'Chart range changed sector cohort');
// Check empty and single-lap states using the independent selector.
clickText($('sessionSectors'),'Круги для расчёта');await waitFor(()=>$('sectorSelectionDialog').open,'empty selection');
for(const checkbox of $('sectorSelectionList').querySelectorAll('input:not(:disabled)'))checkbox.checked=false;
$('sectorSaveLaps').click();await waitFor(()=>!$('sectorSelectionDialog').open,'zero result');
require((await api('sessions/'+sid+'/sectors')).summary.theoretical_best_ms===null,'Zero selection has fake time');
require($('sessionSectors').querySelector('.sector-theoretical').textContent===I.t('Недостаточно данных'),'Zero UI label missing');
clickText($('sessionSectors'),'Круги для расчёта');await waitFor(()=>$('sectorSelectionDialog').open,'single selection');
$('sectorSelectionList').querySelector('input:not(:disabled)').checked=true;
$('sectorSaveLaps').click();await waitFor(()=>!$('sectorSelectionDialog').open,'single result');
result=await api('sessions/'+sid+'/sectors');require(result.summary.active_count===1&&result.summary.theoretical_best_ms===result.summary.best_lap_ms,'Single lap invariant failed');
clickText($('sessionSectors'),'Круги для расчёта');await waitFor(()=>$('sectorSelectionDialog').open,'restore selection');$('sectorAllLaps').click();$('sectorSaveLaps').click();await waitFor(()=>!$('sectorSelectionDialog').open,'restore all');
// A new immutable version updates every row; an explicit pin restores the old version.
clickText($('sessionSectors'),'Секторы трассы');await waitFor(()=>$('sectorGate-position_m')&&!$('tracksScreen').hidden,'edit saved version');
input('sectorGate-position_m',Number($('sectorGate-position_m').value)+3);$('saveTrackSectors').click();
await waitFor(()=>!$('saveTrackSectors').disabled,'save second version');
result=await api('sessions/'+sid+'/sectors');require(result.version.id!==firstVersion&&result.version.number===2,'Edit mutated old version');
const secondVersion=result.version.id;require(result.status==='pending','New version calculated without user action');
$('tracksReturn').click();result=await calculate();await waitFor(()=>!$('sessionScreen').hidden&&!$('lapContent').hidden&&$('sessionSectors').querySelector('details')&&$('sessionLapTable').querySelectorAll('th').length===10,'version two session');
$('sessionSectors').querySelector('details').open=true;clickText($('sessionSectors'),'Выбрать версию разметки');await waitFor(()=>$('sectorVersionDialog').open,'version selector');
input('sectorVersionChoice',firstVersion,'change');$('sectorApplyVersion').click();await waitFor(()=>!$('sectorVersionDialog').open,'pinned version');
require((await api('sessions/'+sid+'/sectors')).version.id===firstVersion,'Pin ignored');
await waitFor(()=>$('sessionSectors').querySelector('details'),'pinned version displayed');
$('sessionSectors').querySelector('details').open=true;clickText($('sessionSectors'),'Выбрать версию разметки');await waitFor(()=>$('sectorVersionDialog').open,'follow version selector');
input('sectorVersionChoice','','change');$('sectorApplyVersion').click();await waitFor(()=>!$('sectorVersionDialog').open,'follow current');
result=await api('sessions/'+sid+'/sectors');require(result.version.id===secondVersion,'Following current version failed');
// Explicitly bind an existing configuration through its own action.
await api('sessions/'+sid+'/sectors',{configuration_id:null,version_id:null},'PUT');
location.hash='tracks&source='+sid+'&configuration='+configurationId;
await waitFor(()=>!$('tracksScreen').hidden&&$('trackBindSession'),'existing configuration binding');
$('trackBindSession').click();
await waitFor(()=>!$('sessionScreen').hidden&&!$('lapContent').hidden&&$('sessionSectors').querySelector('details')&&$('sessionLapTable').querySelectorAll('th').length===10,'bound existing configuration');
require((await api('sessions/'+sid+'/sectors')).configuration_id===configurationId,'Existing binding failed');
require($('sessionLapTable').parentElement.classList.contains('table-scroll'),'Lap table has no scroll container');
require(['auto','scroll'].includes(getComputedStyle($('sessionLapTable').parentElement).overflowX),'Horizontal scrolling unavailable');
if(innerWidth<=700)require($('sessionLapTable').scrollWidth>$('sessionLapTable').parentElement.clientWidth,'Six-sector narrow table should scroll');
if(I.language==='en')require(!$('sessionSectors').textContent.match(/[А-Яа-яЁё]/),'Sector UI contains untranslated Russian');
await waitFor(()=>$('sessionSectors').querySelector('details')&&!$('lapContent').hidden,'final results displayed');
if(screenshotMode==='editor'){
  clickText($('sessionSectors'),'Секторы трассы');await waitFor(()=>!$('tracksScreen').hidden&&$('sectorMap')?.querySelector('svg'),'editor snapshot');window.scrollTo(0,0);
}else{
  $('sessionSectors').querySelector('details').open=true;$('sessionSectors').scrollIntoView({block:'start'});
}
await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
// WKWebView paints newly exposed scroll tiles asynchronously after layout.
await new Promise(resolve=>setTimeout(resolve,300));
require(errors.length===0,errors.join('; '));
return {ok:true,kind:'track-sectors',language:I.language,width:innerWidth,session:sid,configuration:configurationId,rawGPS:true,draftCancel:true,unsavedGuard:true,sectors2to6:true,exclusions:true,zeroAndOne:true,sourceMinima:true,independentChart:true,immutableVersions:true,pinning:true,existingBinding:true,explicitRecalculation:true,realProgress:true,bestOrderSizeColours:true,horizontalScroll:true,screenshotMode};

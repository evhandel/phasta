// Offline acceptance in a real WKWebView (MAS checklist, stage 4): local analysis
// without an account or internet, telemetry viewing without satellite imagery.
//
// Inside the page fetch, XMLHttpRequest, Image/src, WebSocket, EventSource and sendBeacon
// are replaced so that any request not to the local backend (127.0.0.1:<port>) fails
// immediately; the host is recorded in blocked (without the query, which holds the ArcGIS token). Resources already
// loaded before the scenario started are checked via performance resource timing.
// The backend network is cut by a `.invalid` community address in the test library's
// community.json: no public account, catalog/publications/policy unavailable.
// The Mac network settings are not changed.
//
// Two passes of one scenario; the mode is chosen by location.pathname:
//   "/"        — library, session, sectors (layout creation and calculation), account and
//                "Community sessions" without network; returns viewerPath for the second pass;
//   "/viewer"  — lap analysis and comparison of two laps: charts, map without imagery,
//                ArcGIS failure with retry, cursor.
// Preparation (only copies of recordings from runs/, runs/ itself is not changed; the library
// is filled by the packaged backend through the same protocol as scripts/verify-macos.py):
//
//   dir=$(mktemp -d) && mkdir "$dir/rec"
//   cp runs/20261027T172251.449685Z/downloads/a_0252.xrz \
//      runs/20261027T172300.815993Z/downloads/a_0251.xrz "$dir/rec/"
//   .venv/bin/python - "$dir/lib" "$dir"/rec/*.xrz <<'PY'
//   import importlib.util, json, pathlib, sys
//   root = pathlib.Path.cwd()
//   spec = importlib.util.spec_from_file_location('verify', root / 'scripts/verify-macos.py')
//   verify = importlib.util.module_from_spec(spec); spec.loader.exec_module(verify)
//   lib = pathlib.Path(sys.argv[1]); lib.mkdir(parents=True)
//   (lib / 'community.json').write_text(json.dumps({'api_url': 'https://phasta-offline.invalid',
//       'domain': 'phasta-offline.invalid', 'client_id': 'offline-smoke'}))
//   backend = verify.Backend((root / 'dist/Phasta.app/Contents/MacOS/phasta-backend').resolve(), lib)
//   try: print(backend.wait_job(backend.import_files(sys.argv[2:]))['status'])
//   finally: backend.stop()
//   PY
//   LAPSCOPE_DATA_DIR="$dir/lib" dist/Phasta.app/Contents/MacOS/Phasta \
//     --ui-smoke-script "$PWD/scripts/ui-smoke-offline.js" --ui-smoke-output "$dir/out"
//   viewer=$(.venv/bin/python -c 'import json,sys; print(json.load(open(sys.argv[1]))["viewerPath"])' "$dir/out.checks.json")
//   LAPSCOPE_DATA_DIR="$dir/lib" dist/Phasta.app/Contents/MacOS/Phasta \
//     --ui-smoke-script "$PWD/scripts/ui-smoke-offline.js" --ui-smoke-path "$viewer" --ui-smoke-output "$dir/viewer"
//
// Results: "$dir/out.checks.json" and "$dir/viewer.checks.json" (+ .page.json, .png).
// The first pass creates a test sector layout — only in the isolated library.
const $=id=>document.getElementById(id), sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const frame=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
const require=(ok,message)=>{if(!ok)throw Error(message);};
const errors=[];
window.addEventListener('error',event=>errors.push(event.message));
window.addEventListener('unhandledrejection',event=>errors.push('unhandled: '+(event.reason?.message||event.reason)));
const started=performance.now(), seconds=()=>Math.round(performance.now()-started)/1000;
async function waitFor(test,label,limit=30000){
  const deadline=Date.now()+limit;
  while(!(await test())){
    if(Date.now()>deadline)throw Error('Timed out: '+label+'; '+($('message')||$('warning'))?.textContent);
    await sleep(80);
  }
}

// --- Page network replacement -----------------------------------------------
const blocked=[];
const isLocal=value=>{
  try{const url=new URL(String(value),location.href);return url.origin===location.origin||['data:','blob:','about:'].includes(url.protocol);}
  catch(_){return true;} // The browser will reject an invalid address itself.
};
const note=(kind,value)=>{const url=new URL(String(value),location.href);blocked.push(kind+' '+url.host+url.pathname);};
const offlineError=()=>new TypeError('Offline smoke: network unavailable');
const originalFetch=window.fetch;
window.fetch=function(input,init){
  const url=input instanceof Request?input.url:input;
  if(!isLocal(url)){note('fetch',url);return Promise.reject(offlineError());}
  return originalFetch.call(this,input,init);
};
const xhrOpen=XMLHttpRequest.prototype.open, xhrSend=XMLHttpRequest.prototype.send;
XMLHttpRequest.prototype.open=function(method,url,...rest){this.__offlineURL=url;return xhrOpen.call(this,method,url,...rest);};
XMLHttpRequest.prototype.send=function(body){
  if(this.__offlineURL&&!isLocal(this.__offlineURL)){note('xhr',this.__offlineURL);queueMicrotask(()=>this.dispatchEvent(new ProgressEvent('error')));return;}
  return xhrSend.call(this,body);
};
const imageSrc=Object.getOwnPropertyDescriptor(HTMLImageElement.prototype,'src');
Object.defineProperty(HTMLImageElement.prototype,'src',{configurable:true,get:imageSrc.get,set(value){
  if(!isLocal(value)){note('img',value);queueMicrotask(()=>this.dispatchEvent(new Event('error')));return;}
  imageSrc.set.call(this,value);
}});
const setAttribute=Element.prototype.setAttribute;
Element.prototype.setAttribute=function(name,value){
  if(this instanceof HTMLImageElement&&/^src(set)?$/i.test(name)&&!isLocal(String(value).split(/\s/)[0])){note('img',String(value).split(/\s/)[0]);queueMicrotask(()=>this.dispatchEvent(new Event('error')));return;}
  return setAttribute.call(this,name,value);
};
for(const name of ['WebSocket','EventSource'])if(window[name]){
  const Original=window[name];
  window[name]=function(url,...rest){if(!isLocal(url)){note(name,url);throw new DOMException('Offline smoke','NetworkError');}return new Original(url,...rest);};
}
if(navigator.sendBeacon){const beacon=navigator.sendBeacon.bind(navigator);navigator.sendBeacon=(url,data)=>{if(!isLocal(url)){note('beacon',url);return false;}return beacon(url,data);};}
// Everything the page loaded before the scenario started: only the local backend.
const remoteResources=()=>performance.getEntriesByType('resource').map(entry=>new URL(entry.name))
  .filter(url=>url.origin!==location.origin&&!['data:','blob:'].includes(url.protocol)).map(url=>url.host+url.pathname);
const api=async path=>{const response=await originalFetch('/api/v1/'+path,{credentials:'same-origin'});const data=await response.json();if(!response.ok)throw Error(path+': '+JSON.stringify(data));return data;};
// Bright pixels of the canvas (not the #232225 grid and not the background): a trajectory or chart line.
function brightPixels(canvas){
  require(canvas.width>=100&&canvas.height>=50,canvas.id+' not sized');
  const data=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;let count=0;
  for(let i=0;i<data.length;i+=4)if(data[i+3]>200&&Math.max(data[i],data[i+1],data[i+2])>120)count++;
  return count;
}

if(location.pathname.startsWith('/viewer')){
  // --- Lap analysis and comparison --------------------------------------------
  const ready=async()=>{await waitFor(()=>window.LapScopeApp&&!$('workspace').hidden&&/км\/ч|km\/h/.test($('cursorLapA').textContent),'viewer ready');await frame();};
  const change=(id,value)=>{$(id).value=value;$(id).dispatchEvent(new Event('change',{bubbles:true}));};
  const cursor=value=>{$('cursor').value=String(value);$('cursor').dispatchEvent(new Event('input',{bubbles:true}));};
  // Lap chips: laps on screen are the chips' data-lap, "+ Lap" adds a lap, "✕" removes it.
  const shown=()=>['A','B','C','D'].map(s=>$('lapChip'+s).dataset.lap).filter(Boolean);
  const addLap=async()=>{$('addLap').click();await ready();if(!$('lapPopover').hidden)$('lapPopoverClose').click();};
  await ready();
  require(!$('warning').textContent.trim(),'Viewer warning: '+$('warning').textContent);
  const loadedRemote=remoteResources();
  require(!loadedRemote.length,'Viewer loaded remote resources: '+loadedRemote.join(', '));
  require($('mapMode').value==='tracks'&&$('mapTiles').hidden&&!$('mapTiles').children.length,'Imagery requested before the user chose satellite');
  require($('mapRetry').hidden&&!$('mapStatus').classList.contains('warning'),'Offline racing-line map shows an error');
  const plots=['speedPlot','deltaPlot','longitudinalPlot','lateralPlot'];
  const plotCheck=()=>Object.fromEntries(plots.filter(id=>!$(id.replace('Plot','Panel'))?.hidden).map(id=>[id,brightPixels($(id))]));
  // Comparison of two laps.
  if(shown().length<2)await addLap();
  require(shown().length===2&&shown()[0]!==shown()[1],'Two distinct laps are not selected');
  cursor(500);await frame();
  require(/\d/.test($('cursorDeltaB').textContent),'Comparison delta unavailable: '+$('cursorDeltaB').textContent);
  require(/^\d+\.\d$/.test($('cursorSpeedB').textContent),'Lap B reading unavailable');
  const comparePlots=plotCheck();
  for(const [id,count] of Object.entries(comparePlots))require(count>20,id+' blank');
  require(comparePlots.speedPlot>20,'Speed chart hidden or blank');
  const trackPixels=brightPixels($('mapCanvas'));
  require(trackPixels>50,'Racing lines missing on the offline map');
  // Analysis of one lap.
  $('removeB').click();await ready();
  require($('deltaPanel').hidden&&shown().length===1,'Single lap shows delta');
  const singlePlots=plotCheck();require(singlePlots.speedPlot>20,'Single-lap speed chart blank');
  await addLap();
  // Satellite without network: an ArcGIS failure does not affect telemetry.
  const satelliteStarted=performance.now();
  change('mapMode','satellite');
  await waitFor(()=>!$('mapRetry').hidden,'satellite failure shown',25000);
  const satelliteFailureSeconds=Math.round(performance.now()-satelliteStarted)/1000;
  await frame();
  require($('mapMode').value==='satellite'&&$('mapStatus').classList.contains('warning'),'Satellite failure not explained');
  require($('mapAttribution').hidden&&![...$('mapTiles').querySelectorAll('img')].some(img=>img.complete&&img.naturalWidth),'Imagery appeared offline');
  require(!$('mapCanvas').hidden&&brightPixels($('mapCanvas'))>50,'Racing lines disappeared with satellite failure');
  const satelliteStatus=$('mapStatus').textContent;
  const mapBackground=getComputedStyle($('map')).backgroundColor;
  cursor(300);await frame();
  require(/км\/ч|km\/h/.test($('cursorLapA').textContent)&&/\d/.test($('cursorDeltaB').textContent),'Cursor readings broke after imagery failure');
  require(plotCheck().speedPlot>20,'Charts broke after imagery failure');
  $('mapRetry').click();
  await waitFor(()=>!$('mapRetry').hidden,'retry failure shown',25000);
  change('mapMode','tracks');await frame();
  require($('mapRetry').hidden&&!$('mapStatus').classList.contains('warning')&&$('mapTiles').hidden,'Racing-line map did not recover');
  require(!$('warning').textContent.trim(),'Viewer warning: '+$('warning').textContent);
  // The snapshot is left in the imagery-failure state: trajectories and charts on a neutral background.
  change('mapMode','satellite');
  await waitFor(()=>!$('mapRetry').hidden,'satellite failure for snapshot',25000);
  $('map').scrollIntoView({block:'center'});await frame();await sleep(300);
  require(!errors.length,errors.join('; '));
  return {ok:true,mode:'viewer',seconds:seconds(),remoteResources:loadedRemote,blocked:[...new Set(blocked)],
    arcgisKey:blocked.some(item=>item.includes('arcgis')),satelliteFailureSeconds,satelliteStatus,mapBackground,
    trackPixels,comparePlots,singlePlots,laps:shown(),retry:true,recovered:true};
}

// --- Library, session, sectors, community -----------------------------------
const I=window.LapScopeI18n, t=key=>I?.t?I.t(key):key;
const clickText=(root,key)=>{const control=[...root.querySelectorAll('button,a')].find(el=>el.textContent===t(key));require(control,'Missing '+key);control.click();};
const input=(id,value,event='input')=>{$(id).value=String(value);$(id).dispatchEvent(new Event(event,{bubbles:true}));};
await waitFor(()=>$('libraryLoading')?.hidden&&$('sessions').querySelector('tr'),'library');
require(!$('message').textContent.trim(),'Library message: '+$('message').textContent);
const health=await api('health');
const sessions=(await api('sessions')).sessions.filter(item=>item.status==='ready'&&item.track_outline?.length);
require(sessions.length,'Prepare the isolated library with GPS recordings');
const session=[...sessions].sort((a,b)=>b.full_lap_count-a.full_lap_count)[0];
require(session.full_lap_count>=3,'Need a session with at least three full laps');
const loadedRemote=remoteResources();
require(!loadedRemote.length,'App loaded remote resources: '+loadedRemote.join(', '));

// Account: without sign-in and network — a clear status, no hanging.
const auth=await api('community/auth');
require(!auth.authenticated,'Smoke must run without a signed-in account');
let mark=performance.now();
$('communityAccountEntry').click();
await waitFor(()=>$('communityDialog').open&&$('communityAccount').textContent.trim()&&$('communityAccount').textContent!==t('Проверка входа…')&&$('communitySupport').textContent.trim(),'account status',15000);
const account={seconds:Math.round(performance.now()-mark)/1000,status:$('communityAccount').textContent,support:$('communitySupport').textContent};
require(!$('communityApple').hidden,'Sign-in action missing');
$('communityClose').click();
require(!$('communityDialog').open,'Account dialog does not close');

// Session and laps.
location.hash='session='+session.id;
await waitFor(()=>!$('sessionScreen').hidden&&$('sessionLaps').children.length&&!$('lapContent').hidden,'session');
require($('progression').querySelector('svg'),'Lap progression missing');
require($('sessionLaps').querySelector('tr.lap-analysable a.lap-open-link')&&!$('compareLaps').disabled,'Lap analysis/comparison disabled');

// "Community sessions" without network: the app's catalog and an unavailability message.
mark=performance.now();
$('communityBrowse').click();
await waitFor(()=>$('communityDialog').open&&$('communityCircuitStatus').textContent.trim()&&$('communityCircuitStatus').textContent!==t('Загрузка трасс…'),'community catalog',20000);
await waitFor(()=>$('communityStatus').textContent!==t('Загрузка сессий сообщества…'),'community publications',40000);
const catalog=await api('community/tracks');
const community={seconds:Math.round(performance.now()-mark)/1000,catalogSource:catalog.source,circuit:$('communityCircuitStatus').textContent,
  status:$('communityStatus').textContent,retryVisible:!!$('communityRetryTracks').getClientRects().length,configuration:$('communityConfig').value};
require(['bundled','cached'].includes(catalog.source)&&catalog.warning,'Community service is reachable: the backend is not offline (check community.json)');
require(community.retryVisible,'Offline catalog has no retry');
if(community.configuration)require(community.status.trim(),'Publication failure not explained');
$('communityClose').click();
require(!$('communityDialog').open&&!$('sessionScreen').hidden&&$('sessionLaps').children.length,'Community failure affected the session screen');

// Sectors: layout and calculation from the original GPS without network.
let sectors=await api('sessions/'+session.id+'/sectors');
if(sectors.status==='unconfigured'){
  await waitFor(()=>!$('sectorSetup').hidden,'sector entry');
  $('sectorSetup').click();
  await waitFor(()=>!$('tracksScreen').hidden&&$('trackCreateDraft'),'track editor');
  $('trackCreateDraft').click();
  await waitFor(()=>$('sectorMap')?.querySelector('svg'),'sector draft');
  input('trackDraftName','Offline QA '+Date.now());input('trackDraftConfiguration','Offline');
  $('saveTrackSectors').click();
  await waitFor(()=>$('trackBindSession')&&!$('saveTrackSectors').disabled,'saved layout');
  $('tracksReturn').click();
}
await waitFor(()=>!$('sessionScreen').hidden&&$('recalculateSectors')&&!$('recalculateSectors').disabled||$('sessionStats').querySelector('.session-stat-theoretical'),'sector action');
let sectorSeconds=null; // null: results were already computed by a previous run.
if(!$('sessionStats').querySelector('.session-stat-theoretical')){
  mark=performance.now();
  $('recalculateSectors').click();
  // Ready sectors no longer offer recalculation: the notification with a button disappears.
  await waitFor(()=>$('sessionStats').querySelector('.session-stat-theoretical')&&!$('recalculateSectors'),'sector calculation',120000);
  sectorSeconds=Math.round(performance.now()-mark)/1000;
}
sectors=await api('sessions/'+session.id+'/sectors');
require(sectors.status==='ready','Sectors not ready: '+sectors.status);
for(const lap of sectors.laps.filter(row=>row.eligible))require(lap.sector_ms.reduce((a,b)=>a+b,0)===lap.duration_ms,'Sector sum differs from lap time');
await waitFor(()=>!$('lapContent').hidden&&$('sessionStats').querySelector('.session-stat-theoretical'),'sector results shown');

// The comparison URL for the second pass — the same one the "Compare" button opens.
const metadata=await api('sessions/'+session.id+'/laps');
const lapId=lap=>lap&&(lap.id||session.id+':'+lap.lap);
const lapA=lapId(metadata.laps.find(lap=>lap.eligible&&lap.lap===session.best_full_lap?.lap)||metadata.laps.find(lap=>lap.eligible));
const offered=new URL($('compareLaps').dataset.href||'/',location.href).searchParams,lapB=offered.get('lapB');
require(lapA&&lapB&&lapA!==lapB&&offered.get('lapA')===lapA,'No pair of laps offered for comparison');
const viewerPath='/viewer?'+new URLSearchParams({session:session.id,scope:'track',lapA,lapB,view:'compare'});
require(!$('message').textContent.trim(),'Library message: '+$('message').textContent);
require(!remoteResources().length,'Remote resources loaded: '+remoteResources().join(', '));
require(!errors.length,errors.join('; '));
return {ok:true,mode:'library',seconds:seconds(),version:health.version,build:health.build,sessions:sessions.length,session:session.id,
  fullLaps:session.full_lap_count,signedIn:false,account,community,blocked:[...new Set(blocked)],remoteResources:loadedRemote,
  sectors:{status:sectors.status,count:sectors.version?.sector_names?.length,theoretical:sectors.summary?.theoretical_best_ms,seconds:sectorSeconds},
  viewerPath};

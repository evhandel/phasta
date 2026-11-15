// Real WKWebView UI; mocked ArcGIS responses, no paid tile requests.
const $=id=>document.getElementById(id),assert=(ok,message)=>{if(!ok)throw Error(message);};
const wait=async(f,label)=>{const end=Date.now()+20000;while(!f()){if(Date.now()>end)throw Error(label);await new Promise(r=>setTimeout(r,50));}};
await wait(()=>window.LapScopeApp&&!$('workspace').hidden&&$('reference').value,'viewer ready');
const change=value=>{$('mapMode').value=value;$('mapMode').dispatchEvent(new Event('change'));};
const frame=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
assert(document.body.classList.contains('native-app'),'App selection scope missing');
assert(getComputedStyle($('title')).webkitUserSelect==='none','Heading is selectable');
assert(getComputedStyle($('offsetEast')).webkitUserSelect==='text','Editable field selection disabled');
assert(!$('mapTiles').children.length,'Tiles requested before selection');
assert([...$('mapMode').options].map(o=>o.value).join(',')==='tracks,satellite','Unexpected providers');
assert(!$('mapsKey')&&!$('googleMap')&&!$('mapSetup'),'Legacy provider controls');
const originalFetch=window.fetch,originalSrc=Object.getOwnPropertyDescriptor(HTMLImageElement.prototype,'src');
let fail=false,serviceFail=false,requested=0,resolveMetadata;
window.fetch=(url,options)=>String(url).startsWith('https://ibasemaps-api.arcgis.com/')
  ?serviceFail?Promise.reject(Error('network')):resolveMetadata?new Promise(resolve=>{resolveMetadata=resolve;}):Promise.resolve(new Response(JSON.stringify({copyrightText:'Source: Esri, test provider',tileInfo:{rows:256}})))
  :originalFetch(url,options);
Object.defineProperty(HTMLImageElement.prototype,'src',{configurable:true,get:originalSrc.get,set(value){
  if(value.startsWith('https://ibasemaps-api.arcgis.com/')){
    requested++;queueMicrotask(()=>this.dispatchEvent(new Event(fail?'error':'load')));
  }else originalSrc.set.call(this,value);
}});
try {
  change('satellite');await wait(()=>$('mapStatus').textContent.includes('ArcGIS Satellite')&&!$('mapAttribution').hidden&&$('mapTiles').children.length,'ArcGIS loaded');await frame();
  assert(requested>0&&requested<30,'Unexpected tile coverage');
  assert(!$('mapCanvas').hidden&&!$('mapTiles').hidden&&!$('mapAttribution').hidden,'Overlay or attribution hidden');
  assert($('mapCredits').textContent.includes('Esri'),'Attribution absent');
  const initialTileCount=requested;
  $('cursor').value='100';$('cursor').dispatchEvent(new Event('input'));await frame();
  assert($('mapMode').value==='satellite','Cursor changed map layer');
  const before=$('mapTiles').firstElementChild.style.left;
  $('offsetEast').value='4';$('offsetEast').dispatchEvent(new Event('change'));await frame();
  assert($('mapTiles').firstElementChild.style.left!==before,'Imagery offset did not move tiles');
  $('offsetEast').value='0';$('offsetEast').dispatchEvent(new Event('change'));await frame();
  change('tracks');await frame();assert($('mapTiles').hidden&&$('mapAttribution').hidden,'Offline retained imagery');
  serviceFail=true;change('satellite');await wait(()=>!$('mapRetry').hidden,'metadata failure');
  assert($('mapMode').value==='satellite'&&!$('mapCanvas').hidden,'Failure removed telemetry or changed selection');
  serviceFail=false;fail=true;$('mapRetry').click();await frame();await wait(()=>!$('mapRetry').hidden,'tile failure');
  fail=false;$('mapRetry').click();await wait(()=>$('mapRetry').hidden&&!$('mapAttribution').hidden,'retry');await frame();
  resolveMetadata=true;change('satellite');change('tracks');resolveMetadata(new Response(JSON.stringify({copyrightText:'Stale',tileInfo:{rows:256}})));await frame();
  assert($('mapTiles').hidden&&$('mapAttribution').hidden,'Late response restored hidden map');
  return {ok:true,appSelection:true,editableFields:true,arcgisOnly:true,overlay:true,attribution:true,offset:true,serviceFailure:true,tileFailure:true,retry:true,staleResponse:true,initialTileCount};
} finally {window.fetch=originalFetch;Object.defineProperty(HTMLImageElement.prototype,'src',originalSrc);}

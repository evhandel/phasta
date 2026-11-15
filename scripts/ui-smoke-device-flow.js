// WKWebView acceptance with mocked Wi-Fi/device responses. Never scans or connects.
const $=id=>document.getElementById(id);
Object.defineProperty(document,'hidden',{configurable:true,value:false});
const wait=async(test,label)=>{const until=Date.now()+15000;while(!test()){if(Date.now()>until)throw Error(label+'; hidden='+document.hidden+'; step='+$('deviceStep').textContent+'; calls='+wifiCalls+'; errors='+errors.join(',')+'; bridge='+typeof window.webkit?.messageHandlers?.native?.postMessage+'; screenHidden='+$('deviceScreen').hidden);await new Promise(r=>setTimeout(r,40));}};
const assert=(condition,message)=>{if(!condition)throw Error(message);};
const errors=[];window.addEventListener('error',e=>errors.push(e.message));window.addEventListener('unhandledrejection',e=>errors.push(String(e.reason)));
let wifi={powered:true,ssid:'Office',interface:'en0'},wifiCalls=0,setupCalls=0;
await wait(()=>$('libraryLoading').hidden,'library loaded');
// Keep the native wrapper alive; WebKit can recreate an unreferenced wrapper.

const bridgeHandlers=window.webkit.messageHandlers;
const mockHandler={postMessage(message){
  if(message.command==='wifiStatus'){wifiCalls++;queueMicrotask(()=>window.dispatchEvent(new CustomEvent('lapscope-wifi-status',{detail:{...wifi,requestID:message.requestID}})));}
  else if(message.command==='wifiSetup')setupCalls++;
}};
Object.defineProperty(bridgeHandlers,'native',{configurable:true,value:mockHandler});
const originalFetch=window.fetch.bind(window),queue=[],requests=[];
let discoveryDevices=[{host:'192.168.0.1',status:'aim_hello'}],holdDiscovery=false,failList=false;
const respond=value=>Promise.resolve(new Response(JSON.stringify(value),{headers:{'Content-Type':'application/json'}}));
window.fetch=(url,options={})=>{
  const path=new URL(url,location.href).pathname;
  if(path==='/api/v1/network')return respond({interface:'en0',address:'192.168.0.2',network:'192.168.0.0/24'});
  if(path==='/api/v1/jobs')return respond({jobs:queue});
  if(path==='/api/v1/discovery'||path==='/api/v1/devices/list'){
    requests.push({path,body:JSON.parse(options.body)});
    const discovery=path.endsWith('/discovery');
    const job={id:'qa-'+requests.length,kind:discovery?'discovery':'list',status:discovery&&holdDiscovery?'running':!discovery&&failList?'failed':'succeeded',message:''};
    if(discovery)job.result={devices:discoveryDevices};
    else if(failList)job.error={message:'QA connection failed'};
    else job.result={sessions:[{name:'QA_session.xrz',track:'QA circuit',size:100,date:'2026-11-14'}]};
    queue.unshift(job);return respond({job});
  }
  if(path.startsWith('/api/v1/devices')||path==='/api/v1/downloads')throw Error('Unexpected hardware request');
  return originalFetch(url,options);
};
const step=expected=>{
  const shown=['wifiSetup','discover','listDevice'].filter(id=>!$(id).hidden);
  assert(JSON.stringify(shown)===JSON.stringify(expected?[expected]:[]),'Wrong next actions: '+shown);
};
const network=async next=>{wifi=next;Object.defineProperty(bridgeHandlers,'native',{configurable:true,value:mockHandler});const before=wifiCalls;window.dispatchEvent(new Event('focus'));await wait(()=>wifiCalls>before,'Wi-Fi refresh '+JSON.stringify(next)+' after '+before);await new Promise(r=>requestAnimationFrame(r));};
const done=()=>wait(()=>!$('retryDiscovery').disabled,'device work finished');
location.hash='device';await wait(()=>!$('deviceScreen').hidden&&wifiCalls>0,'device screen');
step('wifiSetup');assert(!$('deviceAdvanced').open&&$('deviceRecords').hidden,'Future controls exposed');
$('wifiSetup').click();assert(setupCalls===1,'Setup did not open native flow');
assert(requests.length===0,'Device searched without user action');
await network({powered:true,ssid:'aIm_6_123',interface:'en0'});step('discover');
$('discover').click();await wait(()=>!$('listDevice').hidden&&!$('listDevice').disabled,'discovery result');
step('listDevice');assert($('foundDevice').value==='192.168.0.1','Discovered host missing');
failList=true;$('listDevice').click();await done();
assert($('deviceRecords').hidden&&$('deviceStatus').textContent.includes('QA connection failed'),'Failed connect shown as success');
failList=false;$('listDevice').click();await wait(()=>!$('deviceRecords').hidden,'recordings');step(null);
assert($('deviceSessions').children.length===1,'Recordings missing');
await network({powered:true,ssid:'AIM_other',interface:'en0'});step('discover');
assert($('deviceRecords').hidden&&!$('foundDevice').value,'Old device survived network change');
holdDiscovery=true;$('discover').click();await wait(()=>queue[0]?.status==='running','pending discovery');
await network({powered:true,ssid:'Office',interface:'en0'});step('wifiSetup');
queue[0].status='succeeded';await done();step('wifiSetup');assert(!$('foundDevice').value,'Late result restored stale device');
holdDiscovery=false;
await network({powered:true,ssid:null,interface:'en0'});step('wifiSetup');
$('deviceAdvanced').open=true;discoveryDevices=[];$('retryDiscovery').click();await done();
assert(!$('deviceStatus').hidden&&$('deviceStatus').textContent,'Empty discovery has no recovery message');
$('host').value='192.168.0.7';$('host').dispatchEvent(new Event('input'));$('manualConnect').click();
await wait(()=>!$('deviceRecords').hidden,'manual IP fallback');assert(requests.at(-1).body.host==='192.168.0.7','Manual IP ignored');
await network({powered:false,ssid:null,interface:'en0'});step('wifiSetup');assert($('deviceRecords').hidden,'Radio off retained records');
$('deviceAdvanced').open=false;
assert(!errors.length,errors.join('; '));
return {ok:true,nextSteps:true,caseInsensitiveAIM:true,failedConnect:true,networkChange:true,lateDiscoveryIgnored:true,emptyDiscovery:true,hiddenSSIDManualFallback:true,radioOff:true,requests:requests.length};

// WKWebView acceptance with mocked Wi-Fi/device responses. Never scans or connects.
const $=id=>document.getElementById(id);
Object.defineProperty(document,'hidden',{configurable:true,value:false});
const wait=async(test,label)=>{const until=Date.now()+15000;while(!test()){if(Date.now()>until)throw Error(label+'; hidden='+document.hidden+'; step='+$('deviceStep').textContent+'; calls='+wifiCalls+'; errors='+errors.join(',')+'; bridge='+typeof window.webkit?.messageHandlers?.native?.postMessage+'; screenHidden='+$('deviceScreen').hidden);await new Promise(r=>setTimeout(r,40));}};
const assert=(condition,message)=>{if(!condition)throw Error(message);};
const errors=[];window.addEventListener('error',e=>errors.push(e.message));window.addEventListener('unhandledrejection',e=>errors.push(String(e.reason)));
let wifi={powered:true,ssid:'Office',interface:'en0'},wifiCalls=0,setupCalls=0;
// wifiConnects — следующий «Настроить Wi-Fi» имитирует успешное подключение в нативном окне
// (реального окна, сканирования и подключения нет); netAddress — адрес DHCP (null — ещё не выдан).
let wifiConnects=false,netAddress='192.168.0.2';
await wait(()=>$('libraryLoading').hidden,'library loaded');
// Keep the native wrapper alive; WebKit can recreate an unreferenced wrapper.

const bridgeHandlers=window.webkit.messageHandlers;
// Проба «Локальной сети» замокана: по умолчанию сразу granted; probeAuto=null — состояние задаёт сценарий.
const probes=[];let probeAuto='granted',probeCancels=0,settingsCalls=0;
const emitProbe=state=>window.dispatchEvent(new CustomEvent('lapscope-local-network',{detail:{requestID:probes.at(-1),state}}));
const mockHandler={postMessage(message){
  if(message.command==='wifiStatus'){wifiCalls++;queueMicrotask(()=>window.dispatchEvent(new CustomEvent('lapscope-wifi-status',{detail:{...wifi,requestID:message.requestID}})));}
  else if(message.command==='wifiSetup'){setupCalls++;if(wifiConnects){wifiConnects=false;wifi={powered:true,ssid:'AiM_AUTO',interface:'en0'};setTimeout(()=>window.dispatchEvent(new CustomEvent('lapscope-wifi-connected')),50);}}
  else if(message.command==='localNetworkProbe'){probes.push(message.requestID);const state=typeof probeAuto==='function'?probeAuto():probeAuto;if(state)queueMicrotask(()=>emitProbe(state));}
  else if(message.command==='localNetworkProbeCancel')probeCancels++;
  else if(message.command==='openLocalNetworkSettings')settingsCalls++;
}};
Object.defineProperty(bridgeHandlers,'native',{configurable:true,value:mockHandler});
const originalFetch=window.fetch.bind(window),queue=[],requests=[];
let discoveryDevices=[{host:'192.168.0.1',status:'aim_hello'}],holdDiscovery=false,failList=false,denyDiscovery=false;
const respond=value=>Promise.resolve(new Response(JSON.stringify(value),{headers:{'Content-Type':'application/json'}}));
window.fetch=(url,options={})=>{
  const path=new URL(url,location.href).pathname;
  if(path==='/api/v1/network')return netAddress?respond({interface:'en0',address:netAddress,network:netAddress.replace(/\.\d+$/,'.0/24')}):Promise.resolve(new Response(JSON.stringify({error:{message:'QA: no IPv4 yet'}}),{status:500,headers:{'Content-Type':'application/json'}}));
  if(path==='/api/v1/jobs')return respond({jobs:queue});
  if(path==='/api/v1/discovery'||path==='/api/v1/devices/list'){
    requests.push({path,body:JSON.parse(options.body)});
    const discovery=path.endsWith('/discovery');
    const job={id:'qa-'+requests.length,kind:discovery?'discovery':'list',status:discovery&&holdDiscovery?'running':!discovery&&failList?'failed':'succeeded',message:''};
    if(discovery)job.result={devices:discoveryDevices,...(denyDiscovery?{local_network_denied:true}:{})};
    else if(failList)job.error={message:'QA connection failed'};
    // Ручной IP отдаёт длинный список, чтобы проверить раскладку и собственную прокрутку списка.
    else if(requests.at(-1).body.host==='192.168.0.7')job.result={sessions:Array.from({length:40},(_,i)=>({name:'QA_long_'+i+'.xrz',track:'QA circuit',size:i%5?100+i:0,date:'2026-11-'+String(1+i%28).padStart(2,'0'),...(i%2?{nlap:10+i,best:55000+i,nbest:3}:{})}))};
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
// Первое действие: сначала предупреждение о разрешениях macOS в стиле приложения, окно Wi-Fi — после «Понятно».
$('wifiSetup').click();assert($('permissionsDialog').open&&setupCalls===0,'Permissions notice missing before the first Wi-Fi setup');
$('permissionsContinue').click();assert(!$('permissionsDialog').open&&setupCalls===1,'Setup did not open native flow');
assert(requests.length===0,'Device searched without user action');
const lists=()=>requests.filter(r=>r.path.endsWith('/devices/list')).length;
// Экран уже в сети AIM: поиск и подключение — сами (в сети AiM один прибор). Ошибка подключения видна,
// повтор — «Подключить»; повторного автопоиска в той же сети нет.
failList=true;
await network({powered:true,ssid:'aIm_6_123',interface:'en0'});
await wait(()=>lists()===1&&!$('listDevice').hidden&&!$('listDevice').disabled,'automatic search and connect on an AIM network');
step('listDevice');assert($('foundDevice').value==='192.168.0.1'&&requests.at(-1).body.host==='192.168.0.1','Discovered host missing');
assert($('deviceProgress').hidden&&$('deviceRecords').hidden&&$('deviceStatus').textContent.includes('QA connection failed'),'Failed connect shown as success');
assert(requests.filter(r=>r.path.endsWith('/discovery')).length===1,'AIM network searched more than once');
failList=false;$('listDevice').click();await wait(()=>!$('deviceRecords').hidden,'recordings');step(null);
assert($('deviceSessions').children.length===1&&$('deviceProgress').hidden,'Recordings missing');
// Другая сеть AIM: прежний прибор забыт, поиск идёт сам под лоадером; поздний результат после смены сети не применяется.
holdDiscovery=true;
await network({powered:true,ssid:'AIM_other',interface:'en0'});
await wait(()=>queue[0]?.kind==='discovery'&&queue[0].status==='running','automatic search on another AIM network');
assert($('deviceRecords').hidden&&!$('foundDevice').value,'Old device survived network change');
assert(!$('deviceProgress').hidden&&$('deviceNext').hidden&&$('deviceProgress').querySelector('[data-step="device"]').dataset.state==='active','Search runs without the loader');
await network({powered:true,ssid:'Office',interface:'en0'});step('wifiSetup');
assert($('deviceProgress').hidden,'Loader survived the network change');
queue[0].status='succeeded';await done();step('wifiSetup');assert(!$('foundDevice').value,'Late result restored stale device');
holdDiscovery=false;
await network({powered:true,ssid:null,interface:'en0'});step('wifiSetup');
$('deviceAdvanced').open=true;
// Несколько приборов — без автоподключения: выбор в «Найденный прибор».
discoveryDevices=[{host:'192.168.0.1',status:'aim_hello'},{host:'192.168.0.3',status:'aim_hello'}];const listsBefore=lists();
$('retryDiscovery').click();await done();step('listDevice');
assert($('foundDevice').children.length===2&&lists()===listsBefore&&$('deviceProgress').hidden,'Several devices connected without a choice');
discoveryDevices=[];$('retryDiscovery').click();await done();
assert(!$('deviceStatus').hidden&&$('deviceStatus').textContent,'Empty discovery has no recovery message');
$('host').value='192.168.0.7';$('host').dispatchEvent(new Event('input'));$('manualConnect').click();
await wait(()=>!$('deviceRecords').hidden,'manual IP fallback');assert(requests.at(-1).body.host==='192.168.0.7','Manual IP ignored');
// Раскладка длинного списка: одинаковое квадратное превью и столбцы, прокрутка внутри списка, кнопки видны.
await new Promise(r=>requestAnimationFrame(r));
const deviceRows=[...$('deviceSessions').children],box=node=>node.getBoundingClientRect();
assert(deviceRows.length===40,'Long device list missing');
const thumbs=new Set(deviceRows.map(row=>{const b=box(row.querySelector('.track-thumb'));return Math.round(b.width)+'x'+Math.round(b.height)+'@'+Math.round(b.left);}));
assert(thumbs.size===1&&[...thumbs][0].split('@')[0].split('x').every((v,_,a)=>v===a[0]&&Number(v)>0),'Device previews differ or are not square: '+[...thumbs]);
for(const selector of ['.device-choice-name','.device-choice-size'])assert(new Set(deviceRows.map(row=>Math.round(box(row.querySelector(selector))[selector.endsWith('size')?'right':'left']))).size===1,'Device column misaligned: '+selector);
const deviceList=$('deviceSessions');assert(deviceList.scrollHeight>deviceList.clientHeight+10,'Long device list does not scroll by itself');
$('deviceRecords').scrollIntoView({block:'start'});await new Promise(r=>requestAnimationFrame(r));
assert(box($('deviceRecords')).height<=Math.max(340,innerHeight)+1,'Device panel taller than window');
for(const id of ['download','deviceSelectAllLabel']){const b=box($(id));assert(!$(id).hidden&&b.top>=0&&b.bottom<=innerHeight,id+' not visible with long list');}
deviceList.scrollTop=deviceList.scrollHeight;await new Promise(r=>requestAnimationFrame(r));
assert(box($('download')).bottom<=innerHeight&&box($('download')).top>=0,'Download button scrolled away with the list');
// Итог скачивания с ошибкой висит до ×: плашка стоит в потоке под заголовком и не закрывает «Выбрать все» и первую строку.
deviceList.scrollTop=0;
const toast=document.createElement('div');toast.className='download-toast failed';
toast.innerHTML='<div class="download-toast-head"><strong>QA failed</strong><button class="download-toast-close">×</button></div><p class="download-toast-error small">QA error with a long explanation that wraps onto several lines in a narrow window</p>';
$('download').after(toast);await new Promise(r=>requestAnimationFrame(r));
const overlap=(a,b)=>a.left<b.right&&b.left<a.right&&a.top<b.bottom&&b.top<a.bottom;
assert(getComputedStyle(toast).position==='static','Failed download toast is not in flow');
for(const node of [$('deviceSelectAllLabel'),deviceRows[0]])assert(!overlap(box(toast),box(node)),'Failed download toast covers '+(node.id||'first row'));
toast.remove();
scrollTo(0,0);
// «Локальная сеть» (реального системного запроса нет — состояние пробы задаёт мок):
// 1) запрос на экране → «ждём разрешения», поиск не стартует и «не найдено» не пишется; «Разрешить» → поиск сам.
const T=key=>window.LapScopeI18n.t(key),discoveries=()=>requests.filter(r=>r.path.endsWith('/discovery')).length;
const notFound=T('Прибор не найден. Проверь, что MyChron включён, а Mac подключён к его сети Wi-Fi, затем повтори поиск или укажи IP прибора в «Дополнительно».');
discoveryDevices=[{host:'192.168.0.1',status:'aim_hello'}];probeAuto=null;
let searches=discoveries();const probes1=probes.length;
await network({powered:true,ssid:'AiM_LN_1',interface:'en0'});await wait(()=>probes.length>probes1,'local network probe requested automatically');
emitProbe('waiting');await new Promise(r=>requestAnimationFrame(r));
assert($('deviceProgress').hidden,'Loader hides the macOS prompt hint');
const pendingText=T('Ждём разрешения macOS на доступ к локальной сети. Нажми «Разрешить» в системном запросе — поиск продолжится сам.');
assert(discoveries()===searches,'Searched before macOS answered');
assert(!$('deviceStatus').hidden&&$('deviceStatus').textContent===pendingText,'Pending prompt not explained: '+$('deviceStatus').textContent);
assert($('openLocalNetworkSettings').hidden,'Settings button shown while the prompt is pending');
emitProbe('granted');await wait(()=>!$('deviceRecords').hidden,'automatic search and connect after Allow');
assert(discoveries()===searches+1&&$('foundDevice').value==='192.168.0.1','Granted access did not retry the search');
// 2) ответа нет дольше паузы (или отказ) → подсказка с путём в настройках и кнопкой; доступ включён → поиск сам.
searches=discoveries();const probesBefore=probes.length;
await network({powered:true,ssid:'AiM_LN_2',interface:'en0'});await wait(()=>probes.length>probesBefore,'second probe');
emitProbe('waiting');
await wait(()=>!$('openLocalNetworkSettings').hidden,'denied hint after grace period');
const deniedText=$('deviceStatus').textContent;
assert(deniedText.includes(T('Поиск продолжится сам.'))&&deniedText!==notFound&&discoveries()===searches,'Denied state not explained: '+deniedText);
$('openLocalNetworkSettings').click();assert(settingsCalls===1,'Settings button did not ask the shell');
emitProbe('granted');await wait(()=>!$('deviceRecords').hidden,'search after enabling access');
assert($('openLocalNetworkSettings').hidden&&discoveries()===searches+1,'Hint survived granted access');
// 3) поиск Python получил отказ macOS (EHOSTUNREACH на всех адресах) → подсказка сразу, не «не найдено».
let autoGrants=0;probeAuto=()=>autoGrants++===0?'granted':null;denyDiscovery=true;discoveryDevices=[];searches=discoveries();const probes3=probes.length;
await network({powered:true,ssid:'AiM_LN_3',interface:'en0'});await wait(()=>probes.length===probes3+2,'probe re-armed after denied search');
assert(discoveries()===searches+1&&$('deviceStatus').textContent!==notFound,'Policy denial shown as no device');
emitProbe('waiting');await new Promise(r=>requestAnimationFrame(r));
assert(!$('openLocalNetworkSettings').hidden&&$('deviceStatus').textContent.includes(T('Поиск продолжится сам.')),'Denied discovery lacks settings hint');
denyDiscovery=false;discoveryDevices=[{host:'192.168.0.1',status:'aim_hello'}];
emitProbe('granted');await wait(()=>!$('deviceRecords').hidden,'retry after denied discovery');
assert(discoveries()===searches+2,'Denied discovery not retried once');
// Смена сети во время ожидания отменяет пробу.
probeAuto=null;const cancelsBefore=probeCancels,probes4=probes.length;
await network({powered:true,ssid:'AiM_LN_4',interface:'en0'});await wait(()=>probes.length>probes4&&$('deviceStatus').textContent===T('Проверяем доступ к локальной сети…'),'checking state');
await network({powered:true,ssid:'Office',interface:'en0'});
assert(probeCancels>cancelsBefore&&$('openLocalNetworkSettings').hidden,'Network change kept the local network probe');
probeAuto='granted';
await network({powered:false,ssid:null,interface:'en0'});step('wifiSetup');assert($('deviceRecords').hidden,'Radio off retained records');
// Успешное подключение в окне Wi-Fi → поиск прибора сам: после свежего SSID и нового адреса DHCP,
// тем же путём, что «Найти прибор» (через пробу «Локальной сети»); до адреса поиска нет.
const waitingAddress=T('Wi-Fi подключён. Ждём IP-адрес в сети прибора…'),searchesAuto=discoveries(),probesAuto=probes.length;
wifiConnects=true;netAddress=null;$('wifiSetup').click();assert(setupCalls===2,'Setup did not reopen native flow');
await wait(()=>$('deviceStatus').textContent===waitingAddress&&wifiCalls&&$('deviceNetworkName').textContent==='AiM_AUTO','waiting for DHCP address');
assert(!$('deviceProgress').hidden&&$('deviceNext').hidden&&$('deviceProgressTitle').textContent===T('Подключаемся к сети прибора…'),'No loader while waiting for the address');
await new Promise(r=>setTimeout(r,900));
assert(discoveries()===searchesAuto&&probes.length===probesAuto,'Searched before the device network had an address');
assert($('discover').disabled&&$('deviceStatus').textContent===waitingAddress,'Device actions not paused while waiting for the address');
netAddress='10.0.0.2';
// После адреса — поиск, затем подключение к единственному прибору и список записей, без нажатий.
await wait(()=>!$('deviceRecords').hidden,'automatic discovery and connection after Wi-Fi connection');
assert(discoveries()===searchesAuto+1&&probes.length===probesAuto+1&&$('foundDevice').value==='192.168.0.1','Wi-Fi connection did not run the Find device path once');
assert(requests.filter(r=>r.path.endsWith('/discovery')).at(-1).body.full===false,'Automatic search is not the regular Find device search');
assert(requests.at(-1).path.endsWith('/devices/list')&&requests.at(-1).body.host==='192.168.0.1'&&$('deviceProgress').hidden,'Wi-Fi connection did not end with the session list');
netAddress='192.168.0.2';
$('deviceAdvanced').open=false;
assert(!errors.length,errors.join('; '));
const noticeSaved=(await(await originalFetch('/api/v1/settings')).json()).device_permissions_notice;
assert(noticeSaved===true,'Permissions notice not remembered');
const setupsBefore=setupCalls;$('changeWifi').click();assert(!$('permissionsDialog').open&&setupCalls===setupsBefore+1,'Permissions notice shown twice');
return {ok:true,permissionsNoticeOnce:true,autoConnect:true,deviceLoader:true,severalDevicesManual:true,nextSteps:true,caseInsensitiveAIM:true,failedConnect:true,networkChange:true,lateDiscoveryIgnored:true,emptyDiscovery:true,hiddenSSIDManualFallback:true,failedToastInFlow:true,localNetworkPendingRetry:true,localNetworkDeniedHint:true,localNetworkDeniedDiscovery:true,radioOff:true,wifiConnectedAutoDiscovery:true,requests:requests.length};

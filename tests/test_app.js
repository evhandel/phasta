const assert = require('node:assert/strict');
const test = require('node:test');
const {pairLoader,combine} = require('../web/viewer-loader.js');
const {matches,viewerURL} = require('../web/app.js');
const lap = (id,duration_ms=10000,eligible=true) => ({id,lap:Number(id.split(':')[1]),duration_ms,eligible});
test('library searches track, date and original filename and encodes selected IDs', () => {
  const session = {track:'Rustavi',date:'2026-10-29',source_name:'My Chron.xrk'};
  assert.ok(matches(session,' RUSTAVI ')); assert.ok(matches(session,'10-29')); assert.ok(matches(session,'my chron'));
  assert.ok(!matches(session,'Lilo'));
  assert.equal(viewerURL(['abc:1','a&b']),'/viewer?session=abc%3A1&session=a%26b');
});
test('metadata combines selected sessions with best eligible defaults without sample arrays', () => {
  const data=combine([{session_id:'one',full_lap_count:2,laps:[lap('one:1',10000),lap('one:2',9000,false)]},
    {session_id:'two',full_lap_count:1,laps:[lap('two:1',11000)]}]);
  assert.deepEqual(data.defaults,['one:1','two:1']);assert.equal(data.full_lap_count,3);assert.equal(data.eligible_count,2);
  assert.equal(data.sessions[0].laps,undefined);assert.ok(!data.laps[0].time_ms);
});
test('dynamic loader requests only the pair, reuses cached pair, releases other arrays', async () => {
  const calls=[]; const load=pairLoader(async path => {calls.push(path);return {time_ms:[0,100],latitude_deg:[1,2],rpm:[1000,2000]};});
  const data={laps:[lap('one:1'),lap('one:2'),lap('one:3')]};
  await load(data,['one:1','one:1']);assert.equal(calls.length,1);
  await load(data,['one:1','one:2']);assert.equal(calls.length,2);
  await load(data,['one:2','one:3']);assert.equal(calls.length,3);
  assert.equal(data.laps[0].time_ms,undefined);assert.equal(data.laps[0].rpm,undefined);
  assert.deepEqual(data.laps[2].time_ms,[0,100]);
});
test('late responses cannot overwrite a newer pair even if transport ignores abort', async () => {
  const pending=[];const load=pairLoader((path,{signal})=>new Promise(resolve=>pending.push({path,signal,resolve})));
  const data={laps:[lap('one:1'),lap('one:2')]};
  const old=load(data,['one:1','one:1']);const current=load(data,['one:2','one:2']);
  assert.ok(pending[0].signal.aborted);
  pending[1].resolve({time_ms:[0,200]});await current;
  pending[0].resolve({time_ms:[0,100]});await old;
  assert.equal(data.laps[0].time_ms,undefined);assert.deepEqual(data.laps[1].time_ms,[0,200]);
});
test('failed pair load preserves existing cached data and rejects for UI error reporting', async () => {
  const load=pairLoader(async()=>{throw new Error('Offline');});
  const data={laps:[{...lap('one:1'),time_ms:[0,100]},lap('one:2')]};
  await assert.rejects(load(data,['one:1','one:2']),/Offline/);
  assert.deepEqual(data.laps[0].time_ms,[0,100]);assert.equal(data.laps[1].time_ms,undefined);
});
test('settings draft reports only changed fields and nothing before settings are loaded', () => {
  const {changedSettings}=require('../web/app.js');
  const saved={language:'ru',smoothing:1,driving_zones:false};
  assert.deepEqual(changedSettings(saved,{...saved}),{});
  assert.deepEqual(changedSettings(saved,{...saved,smoothing:3,driving_zones:true}),{smoothing:3,driving_zones:true});
  assert.deepEqual(changedSettings(null,{language:'en',smoothing:2,driving_zones:true}),{});
});
test('download toast shows the current recording, bytes and percent until the job finishes', () => {
  const I=require('../web/i18n.js');require('../web/i18n-shell.js');
  const {downloadToastModel}=require('../web/app.js');
  I.setLanguage('ru');
  try {
    const waiting=downloadToastModel(null,2);
    assert.equal(waiting.state,'running');assert.equal(waiting.count,'Скачано 0 из 2');assert.equal(waiting.detail,'Подключение к прибору…');
    const job={status:'running',kind:'download',downloaded:0,total:2,current:'a_0225.xrz',current_bytes:1048576,current_size:4194304,progress:.125,message:'Скачивание заездов'};
    const live=downloadToastModel(job,2);
    assert.equal(live.file,'Запись 1 из 2: a_0225.xrz');assert.equal(live.bytes,'1.0 из 4.0 МБ · 25%');assert.equal(live.fraction,.25);
    const analysing=downloadToastModel({...job,downloaded:2,current_bytes:4194304,message:'Анализ: a_0225.xrz',progress:.8},2,message=>'['+message+']');
    assert.equal(analysing.file,'');assert.equal(analysing.detail,'[Анализ: a_0225.xrz]');assert.equal(analysing.fraction,.8);
    const done=downloadToastModel({...job,status:'completed',downloaded:2,result:{sessions:[{}],errors:[]}});
    assert.equal(done.state,'done');assert.equal(done.detail,'Сессии доступны в библиотеке.');
    const partial=downloadToastModel({...job,status:'completed',downloaded:2,result:{errors:[{source_name:'a_1.hrz',message:'Ошибка анализа'}]}});
    assert.equal(partial.state,'warning');assert.deepEqual(partial.errors,['Не удалось обработать a_1.hrz: Ошибка анализа']);
    const failed=downloadToastModel({...job,status:'failed',error:{message:'MyChronError: Истёк таймаут получения кадра'}});
    assert.equal(failed.state,'failed');assert.deepEqual(failed.errors,['Истёк таймаут получения кадра']);assert.equal(failed.fraction,null);
    I.setLanguage('en');
    const english=downloadToastModel(job,2);
    for(const line of [english.title,english.count,english.file,english.bytes,downloadToastModel(null,1).detail,
      downloadToastModel({...job,downloaded:2}).detail,downloadToastModel({...job,status:'completed',downloaded:2}).title,downloadToastModel({...job,status:'completed',downloaded:2}).detail,downloadToastModel({...job,status:'cancelled'}).title,downloadToastModel({...job,status:'failed'}).title])
      assert.doesNotMatch(line,/[А-Яа-яЁё]/,line);
    assert.equal(english.bytes,'1.0 of 4.0 MB · 25%');
  } finally { I.setLanguage('en'); }
});
test('local network access: waiting for the macOS prompt, then settings help; granted searches', () => {
  const I=require('../web/i18n.js');const catalog=require('../web/i18n-shell.js');
  const {localNetworkModel,LOCAL_NETWORK_GRACE_MS}=require('../web/app.js');
  I.setLanguage('ru');
  try {
    assert.equal(localNetworkModel(null),null);
    const started=1000;
    for(const state of ['granted','unavailable'])assert.deepEqual(localNetworkModel({state,started},started),{phase:'search',message:'',settings:false,auto:false});
    const checking=localNetworkModel({state:'checking',started},started);
    assert.equal(checking.phase,'checking');assert.equal(checking.settings,false);
    // Request on screen: not "not found" but waiting for permission with automatic retry.
    for(const state of ['pending','waiting']){
      const waiting=localNetworkModel({state,started},started+LOCAL_NETWORK_GRACE_MS-1);
      assert.equal(waiting.phase,'pending');assert.equal(waiting.auto,true);assert.equal(waiting.settings,false);
      assert.match(waiting.message,/Разрешить/);assert.doesNotMatch(waiting.message,/не найден/);
    }
    // No answer for longer than the pause: some macOS versions keep the probe waiting without a prompt
    // although access works, so one real search is tried; a real denial comes back from the search itself.
    for(const state of ['pending','waiting']){
      const late=localNetworkModel({state,started},started+LOCAL_NETWORK_GRACE_MS);
      assert.deepEqual(late,{phase:'fallback',message:'',settings:false,auto:true});
    }
    // The search already got a macOS denial: hint immediately, no pause.
    assert.equal(localNetworkModel({state:'waiting',started,deniedByDiscovery:true},started).phase,'denied');
    for(const state of ['timeout','denied']){
      const final=localNetworkModel({state,started},started);
      assert.equal(final.phase,'denied');assert.equal(final.auto,false);assert.match(final.message,/снова нажми «Найти прибор»/);
    }
    I.setLanguage('en');
    for(const probe of [{state:'checking',started},{state:'waiting',started},{state:'waiting',started,deniedByDiscovery:true},{state:'timeout',started}])
      assert.doesNotMatch(localNetworkModel(probe,started).message,/[А-Яа-яЁё]/);
    assert.match(localNetworkModel({state:'timeout',started},started).message,/Privacy & Security → Local Network/);
    assert.ok(Object.hasOwn(catalog.en,'Открыть настройки «Локальная сеть»'));
  } finally { I.setLanguage('en'); }
});
test('device screen waits for the local network probe before searching and retries after access is granted', () => {
  const source=require('node:fs').readFileSync(require.resolve('../web/app.js'),'utf8');
  // The search buttons go through the shell probe, and a Python search denial is not shown as "not found".
  assert.match(source,/function findDevice\(full\)\{cancelWifiAutoDiscovery\(\);discoveryDenials=0;[^\n]*Promise\.resolve\(requestDiscovery\(full\)\)/);
  assert.match(source,/\['fullDiscovery',true\]\]\)\$\(id\)\.addEventListener\('click',\(\)=>withPermissionsNotice\(\(\)=>findDevice\(full\)\)\);/);
  assert.match(source,/job\.result\?\.local_network_denied\)discoveryDenied\(/);
  assert.match(source,/if\(state==='granted'\|\|state==='unavailable'\)\{\n\s+const \{full\}=localNetwork;[^\n]*\n\s+startDiscovery\(full\)\.catch\(report\);return;/);
  // No probe answer within the pause: the probe is dropped and one real search runs.
  assert.match(source,/if\(model\.phase==='fallback'\)\{const \{full\}=localNetwork;cancelLocalNetwork\(\);startDiscovery\(full\)\.catch\(report\);return;\}/);
});
test('after a successful Wi-Fi connection the device search waits for fresh Wi-Fi status and a DHCP address', () => {
  const {wifiAutoDiscoveryStep,WIFI_AUTO_DISCOVERY_WAIT_MS,WIFI_SAME_ADDRESS_MS}=require('../web/app.js');
  const fresh={wifiFresh:true,previous:'192.168.1.20',elapsed:0};
  assert.equal(wifiAutoDiscoveryStep(null),'wait');
  // Wi-Fi status is still old: an SSID change would otherwise cancel an already started search.
  assert.equal(wifiAutoDiscoveryStep({...fresh,wifiFresh:false,address:'10.0.0.2'}),'wait');
  // DHCP has not assigned an address yet.
  assert.equal(wifiAutoDiscoveryStep({...fresh,address:null}),'wait');
  assert.equal(wifiAutoDiscoveryStep({...fresh,address:'10.0.0.2'}),'search');
  // The previous address may be left over from an old network, so accept it only after a pause.
  assert.equal(wifiAutoDiscoveryStep({...fresh,address:'192.168.1.20',elapsed:WIFI_SAME_ADDRESS_MS-1}),'wait');
  assert.equal(wifiAutoDiscoveryStep({...fresh,address:'192.168.1.20',elapsed:WIFI_SAME_ADDRESS_MS}),'search');
  assert.equal(wifiAutoDiscoveryStep({previous:null,wifiFresh:true,address:'10.0.0.2',elapsed:0}),'search');
  // With no address and no status the search still starts and explains the reason itself.
  assert.equal(wifiAutoDiscoveryStep({wifiFresh:false,address:null,previous:null,elapsed:WIFI_AUTO_DISCOVERY_WAIT_MS}),'search');
  assert.ok(WIFI_SAME_ADDRESS_MS<WIFI_AUTO_DISCOVERY_WAIT_MS);
});
test('the Wi-Fi connection path never starts a second search while one is already running', () => {
  // 01.12.2026, MyChron 6: the periodic Wi-Fi refresh started a search before the window reported the connection,
  // the connection path started another 0.35 s later, and the list cancelled it mid-exchange with the device.
  const {wifiAutoDiscoveryStep,WIFI_AUTO_DISCOVERY_WAIT_MS}=require('../web/app.js');
  const ready={wifiFresh:true,previous:'192.168.1.20',address:'10.0.0.2',elapsed:0};
  assert.equal(wifiAutoDiscoveryStep({...ready,deviceBusy:true}),'wait');
  // Even the 20 s limit does not start a parallel search.
  assert.equal(wifiAutoDiscoveryStep({wifiFresh:false,address:null,elapsed:WIFI_AUTO_DISCOVERY_WAIT_MS,deviceBusy:true}),'wait');
  // The running search reached the device on this network: done, no new search.
  assert.equal(wifiAutoDiscoveryStep({...ready,deviceFound:true}),'done');
  assert.equal(wifiAutoDiscoveryStep({...ready,deviceBusy:false,deviceFound:false}),'search');
  const source=require('node:fs').readFileSync(require.resolve('../web/app.js'),'utf8');
  const tick=source.slice(source.indexOf('async function wifiAutoDiscoveryTick'));
  const body=tick.slice(0,tick.indexOf('\n  }\n'));
  assert.match(body,/const deviceBusy=pendingDeviceRequests>0\|\|deviceJobs\.size>0\|\|localNetwork!==null;/);
  assert.match(body,/deviceBusy,deviceFound:!!\(listedHost\|\|knownDevices\.length\)\}\);/);
  assert.match(body,/if\(next==='done'\)\{cancelWifiAutoDiscovery\(\);return;\}/);
});
test('a single device found in the AiM network is connected automatically; several stay a user choice', () => {
  const {autoConnectHost}=require('../web/app.js');
  assert.equal(autoConnectHost([{host:'192.168.0.1',status:'aim_hello'}]),'192.168.0.1');
  assert.equal(autoConnectHost([{host:'10.0.0.5',status:'open_port'}]),'10.0.0.5','the only candidate is used even when unconfirmed');
  assert.equal(autoConnectHost([{host:'10.0.0.5',status:'open_port'},{host:'10.0.0.6',status:'aim_hello'}]),'10.0.0.6','the one confirmed MyChron wins');
  assert.equal(autoConnectHost([{host:'10.0.0.5',status:'aim_hello'},{host:'10.0.0.6',status:'aim_hello'}]),'');
  assert.equal(autoConnectHost([{host:'10.0.0.5'},{host:'10.0.0.6'}]),'');
  for(const empty of [[],null,undefined,[{host:''}],[{}]])assert.equal(autoConnectHost(empty),'');
  const source=require('node:fs').readFileSync(require.resolve('../web/app.js'),'utf8');
  // End of search → discoveryFinished: one device connects right away, otherwise a hint and a choice.
  assert.match(source,/else if\(job\.kind==='discovery'\)discoveryFinished\(\);/);
  assert.match(source,/const host=autoConnectHost\(knownDevices\);\n\s+if\(host\)\{\$\('foundDevice'\)\.value=host;connect\(host\)\.catch\(report\);return;\}/);
  // Screen already on the AIM network: search by itself, once per network.
  assert.match(source,/function findDevice\(full\)\{[^\n]*autoFoundEpoch=deviceEpoch;/);
  assert.match(source,/if\(!permissionsNoticeSeen\|\|screen!=='device'\|\|document\.hidden\|\|autoFoundEpoch===deviceEpoch/);
});
test('macOS permissions are announced once, in an app dialog, before the first Wi-Fi or device action', () => {
  const fs=require('node:fs');const catalog=require('../web/i18n-shell.js');
  const html=fs.readFileSync(require.resolve('../web/app.html'),'utf8'),source=fs.readFileSync(require.resolve('../web/app.js'),'utf8');
  assert.match(html,/<dialog id="permissionsDialog" class="permissions-dialog"[^>]*>/);
  for(const id of ['permissionsContinue','permissionsCancel'])assert.ok(html.includes('id="'+id+'"'),id);
  // Generic text: the exact set of prompts depends on the macOS version and its settings.
  for(const key of ['macOS может спросить разрешения','Локальная сеть','чтобы найти MyChron («находить устройства в локальных сетях»).','Геолокация','чтобы показать имена сетей Wi-Fi. Координаты Phasta не получает.',
    'чтобы подключиться к сети MyChron (управление Wi-Fi, иногда пароль администратора).','Число запросов зависит от macOS — в каждом нажми «Разрешить».','Понятно'])
    assert.ok(Object.hasOwn(catalog.en,key)&&html.includes('data-i18n="'+key+'"'),key);
  for(const key of ['macOS попросит два разрешения','В обоих запросах нажми «Разрешить».'])assert.ok(!Object.hasOwn(catalog.en,key),key);
  assert.equal((html.match(/<ul class="permissions-list">[\s\S]*?<\/ul>/)[0].match(/<li>/g)||[]).length,3);
  // Every action after which macOS asks for permissions goes through the warning; «Понятно» is remembered in the library.
  assert.match(source,/\['wifiSetup','changeWifi'\]\)\$\(id\)\.addEventListener\('click',\(\)=>\{cancelWifiAutoDiscovery\(\);withPermissionsNotice\(/);
  assert.match(source,/\$\('listDevice'\)\.addEventListener\('click',\(\)=>withPermissionsNotice\(/);
  assert.match(source,/withPermissionsNotice\(\(\)=>connect\(\$\('host'\)\.value\)/);
  assert.match(source,/api\('settings',\{device_permissions_notice:true\},'PUT'\)/);
  assert.match(source,/permissionsNoticeSeen=settings\.device_permissions_notice===true/);
});
test('device loader walks network → device → session list and hides while macOS waits for the user', () => {
  const {deviceProgressModel,DEVICE_FLOW_STEPS}=require('../web/app.js');
  assert.deepEqual(DEVICE_FLOW_STEPS,['network','device','sessions']);
  for(const flow of [null,undefined,'connected','other'])assert.equal(deviceProgressModel(flow),null);
  assert.deepEqual(deviceProgressModel('network').steps.map(s=>s.state),['active','pending','pending']);
  assert.deepEqual(deviceProgressModel('device').steps.map(s=>s.state),['done','active','pending']);
  assert.deepEqual(deviceProgressModel('sessions').steps.map(s=>s.state),['done','done','active']);
  assert.ok(deviceProgressModel('device').title);
  // Waiting for «Разрешить» or System Settings is needed: an explanation with status instead of the loader.
  assert.equal(deviceProgressModel('device','pending'),null);
  assert.equal(deviceProgressModel('device','denied'),null);
  assert.ok(deviceProgressModel('device','checking'));
  const I=require('../web/i18n.js');const catalog=require('../web/i18n-shell.js');
  for(const key of ['Сеть прибора','Прибор','Список сессий','Подключаемся к сети прибора…','Ищем прибор…','Читаем список сессий…'])assert.ok(Object.hasOwn(catalog.en,key),key);
  assert.ok(I);
});
test('successful Wi-Fi connection starts the same device search as the Find device button', () => {
  const source=require('node:fs').readFileSync(require.resolve('../web/app.js'),'utf8');
  // Shell event after connecting → wait for an address → findDevice(false), like the «Найти прибор» button.
  assert.match(source,/global\.addEventListener\('lapscope-wifi-connected',\(\)=>\{/);
  const tick=source.slice(source.indexOf('async function wifiAutoDiscoveryTick'));
  assert.match(tick.slice(0,tick.indexOf('\n  }\n')),/const next=wifiAutoDiscoveryStep\([\s\S]*?if\(next==='wait'\)[\s\S]*findDevice\(false\);$/);
  assert.match(source,/\['discover',false\],\['retryDiscovery',false\],\['fullDiscovery',true\]\]\)\$\(id\)\.addEventListener\('click',\(\)=>withPermissionsNotice\(\(\)=>findDevice\(full\)\)\)/);
  // While waiting for an address the device buttons are locked; reopening the Wi-Fi window cancels the wait.
  assert.match(source,/localNetwork\?\.state === 'checking' \|\| wifiAutoDiscovery !== null/);
  assert.match(source,/\['wifiSetup','changeWifi'\]\)\$\(id\)\.addEventListener\('click',\(\)=>\{cancelWifiAutoDiscovery\(\);/);
  const native=require('node:fs').readFileSync(require.resolve('../macos/Phasta/App.swift'),'utf8');
  assert.match(native,/onConnected = \{ \[weak self\] in self\?\.notifyWiFiConnected\(\) \}/);
  assert.match(native,/CustomEvent\('lapscope-wifi-connected'\)/);
});
test('analysis stage from the job is shown next to the message in Russian and English', () => {
  const I=require('../web/i18n.js');require('../web/i18n-shell.js');
  const {downloadToastModel,analysisStageLabel,withAnalysisStage}=require('../web/app.js');
  I.setLanguage('ru');
  try {
    assert.equal(withAnalysisStage('Анализ: a_1.xrz','preview'),'Анализ: a_1.xrz · Схема трассы');
    assert.equal(withAnalysisStage('Анализ: a_1.xrz',null),'Анализ: a_1.xrz');
    assert.equal(withAnalysisStage('Анализ: a_1.xrz','unknown'),'Анализ: a_1.xrz');
    assert.equal(analysisStageLabel('toString'),'');
    const job={status:'running',kind:'download',downloaded:2,total:2,current:'a_1.xrz',current_bytes:10,current_size:10,
      progress:.8,message:'Анализ: a_1.xrz',stage:'read'};
    const toast=downloadToastModel(job,2,message=>message);
    assert.equal(toast.detail,'Анализ: a_1.xrz · Разбор записи');assert.equal(toast.fraction,.8);
    const stages=['copy','start','fonts','read','channels','export','preview','laps','save'];
    for(const stage of stages)assert.match(analysisStageLabel(stage),/[А-Яа-яЁё]/,stage);
    I.setLanguage('en');
    for(const stage of stages){const label=analysisStageLabel(stage);assert.ok(label,stage);assert.doesNotMatch(label,/[А-Яа-яЁё]/,label);}
    assert.equal(analysisStageLabel('fonts'),'Preparing fonts (one-time)');
  } finally { I.setLanguage('en'); }
});
test('every analysis stage key from the backend has a label', () => {
  const fs=require('node:fs');const {analysisStageLabel}=require('../web/app.js');
  const source=fs.readFileSync(require.resolve('../app_core/analysis_progress.py'),'utf8');
  const keys=[...source.match(/^STAGES = \(([^)]*)\)/m)[1].matchAll(/'(\w+)'/g)].map(m=>m[1]);
  assert.ok(keys.length>=9);
  for(const key of keys)assert.ok(analysisStageLabel(key),key);
});
test('empty library explains a failed import and the next step; device errors say what to do next', () => {
  const I=require('../web/i18n.js');const catalog=require('../web/i18n-shell.js');
  const fs=require('node:fs');const {importFailureMessage,downloadToastModel}=require('../web/app.js');
  I.setLanguage('ru');
  try {
    const failed={kind:'import',status:'failed',created:2,error:{message:'notes.txt: Поддерживаются существующие файлы XRZ, HRZ, XRK'}};
    // Shown only for an empty library and only for the last import.
    assert.equal(importFailureMessage([failed],1),'');
    assert.equal(importFailureMessage([failed,{kind:'import',status:'completed',created:3}],0),'');
    assert.equal(importFailureMessage([{kind:'download',status:'failed',created:5},{kind:'import',status:'cancelled',created:1}],0),'');
    const ru=importFailureMessage([{kind:'import',status:'completed',created:1},failed],0);
    assert.match(ru,/^Последний импорт не удался: notes\.txt: Поддерживаются существующие файлы XRZ, HRZ, XRK/);
    assert.match(ru,/Выбери записи XRZ, HRZ или XRK/);
    const folder={kind:'import',status:'failed',created:1,message:'Выбранная папка не содержит XRZ, HRZ или XRK'};
    I.setLanguage('en');
    const en=importFailureMessage([failed],0,I.t);
    assert.equal(en,'The last import failed: notes.txt: Select existing XRZ, HRZ or XRK files. Choose XRZ, HRZ or XRK recordings (or a folder containing them), or download them from the device over Wi-Fi.');
    assert.doesNotMatch(importFailureMessage([folder],0,I.t),/[А-Яа-яЁё]/);
    const toast=downloadToastModel({status:'failed',error:{message:'MyChronError: timeout'}},1);
    assert.match(toast.detail,/Download selected again/);assert.doesNotMatch(toast.detail,/[А-Яа-яЁё]/);
  } finally { I.setLanguage('en'); }
  // All new step hints from app.js are translated.
  const source=fs.readFileSync(require.resolve('../web/app.js'),'utf8');
  for(const key of ['Прибор не найден. Проверь, что MyChron включён, а Mac подключён к его сети Wi-Fi, затем повтори поиск или укажи IP прибора в «Дополнительно».',
    'Wi-Fi на этом Mac выключен или недоступен. Включи Wi-Fi в строке меню или в Системных настройках, затем нажми «Настроить Wi-Fi».',
    'Попробуй «Пересчитать» в разделе «Повторный анализ записи» ниже. Если ошибка повторится, файл может быть повреждён: скачай запись с прибора заново или сообщи о проблеме (Справка → Сообщить о проблеме…).']){
    assert.ok(source.includes("t('"+key+"')"),key);assert.ok(Object.hasOwn(catalog.en,key),key);
  }
  // Empty library: demo, device card and compact import; the device button leads to the «Устройство» screen, import goes through the shell file picker.
  const html=fs.readFileSync(require.resolve('../web/app.html'),'utf8');
  const empty=html.slice(html.indexOf('<div id="libraryEmpty"'),html.indexOf('<div class="table-scroll">'));
  assert.match(empty,/<a id="emptyDevice" class="button primary" href="#device">/);
  // One accent: only «Подключить прибор» is green; «Выбрать файлы…» and «Открыть демо» are regular buttons.
  assert.match(empty,/<button id="emptyImport" type="button">/);
  assert.equal((empty.match(/class="[^"]*\bprimary\b/g)||[]).length,1);
  assert.match(empty,/XRZ, HRZ или XRK/);assert.doesNotMatch(empty,/DRK/i);
  // The empty screen title is an h1 without a subtitle (the «Библиотека сессий» title is hidden in an empty library).
  assert.match(empty,/<h1 id="libraryEmptyTitle"><span data-i18n="Первая сессия — начало анализа">Первая сессия — начало анализа<\/span><\/h1><section class="start-demo"/);
  assert.ok(!Object.hasOwn(catalog.en,'Выбери, откуда взять первую запись.'));
  // Order: demo row → device card → compact import; there is exactly one card.
  const order=['class="start-demo"','class="start-path"','class="start-import"'].map(marker=>empty.indexOf(marker));
  assert.ok(order.every(index=>index>=0)&&order[0]<order[1]&&order[1]<order[2],order.join());
  assert.equal((empty.match(/class="start-path"/g)||[]).length,1);
  assert.doesNotMatch(empty,/start-paths/);
  assert.match(empty,/<strong id="startDemoTitle"/);
  assert.match(empty,/<button id="emptyDemo" type="button">/);
  assert.match(source,/api\('demo',\{\}\);catalogs=await api\('catalogs'\)/);
  // Demo track outline: the thumbnail slot and caption are hidden until GET /api/v1/demo returns the outline.
  assert.match(empty,/<span id="emptyDemoTrack" class="start-demo-track" hidden><\/span>/);
  assert.match(empty,/<p id="emptyDemoCaption" class="start-demo-caption" hidden><\/p>/);
  assert.match(source,/demoPreview=api\('demo'\)\.then\(info=>\{demoInfo=info;paintDemoPreview\(\);\}\)\.catch\(\(\)=>\{\}\)/);
  assert.match(source,/replaceChildren\(thumbnail\(info\.outline,info\.track_name\|\|''\)\)/);
  assert.match(source,/if\(!\$\('libraryEmpty'\)\.hidden\)renderDemoPreview\(\);/);
  assert.match(source,/I\.setLanguage\(language\);I\.apply\(\);paintDemoPreview\(\);/);
  // Import is one row: «Есть файл записи?», formats, an ⓘ hint (focusable, aria-describedby) and a secondary button.
  const importRow=empty.slice(empty.indexOf('class="start-import"'),empty.indexOf('<p id="emptyImportError"'));
  assert.match(importRow,/<strong id="startImportTitle" data-i18n="Есть файл записи\?">/);
  assert.match(importRow,/tabindex="0"[^>]*aria-describedby="startImportInfo"/);
  assert.match(importRow,/<span id="startImportInfo" class="info-tip-text" role="tooltip" data-i18n="Оригиналы копируются в библиотеку\. Можно выбрать папку с записями или перетащить файлы в окно Phasta\.">/);
  const css=fs.readFileSync(require.resolve('../web/app.css'),'utf8');
  assert.match(css,/\.info-tip:hover \.info-tip-text,\.info-tip:focus-within \.info-tip-text\{visibility:visible/);
  // In the library header the accent is on downloading from the device; import is a regular button.
  assert.match(html,/<a class="button primary" href="#device">/);
  assert.match(html,/<button id="import" type="button">/);
  assert.match(source,/if\(screen==='library'\)openSession\(sessionId\(result\.session\)\)/);
  for(const key of ['Нет записи под рукой?','Открой демо-сессию.','Открыть демо','Не удалось открыть демо-сессию: {reason}','{track} · кругов: {count} · лучший {best}',
    'Есть файл записи?','XRZ, HRZ или XRK','Подробнее об импорте','Оригиналы копируются в библиотеку. Можно выбрать папку с записями или перетащить файлы в окно Phasta.'])assert.ok(Object.hasOwn(catalog.en,key),key);
  for(const key of ['Посмотреть демо-сессию','Посмотри демо-сессию — настоящий заезд на картодроме Pomposa.','Импортировать файл','Файлы можно перетащить в окно Phasta.'])assert.ok(!Object.hasOwn(catalog.en,key),key);
  // macOS permissions are not mentioned on the empty screen; the «Устройство» screen explains them.
  const shortPermissions='macOS попросит доступ к геолокации и локальной сети — зачем, объясним на следующем шаге.';
  const fullPermissions='macOS может попросить два разрешения: геолокацию — чтобы показать список сетей Wi-Fi (координаты не запрашиваются), и локальную сеть — чтобы найти прибор.';
  assert.ok(!empty.includes(shortPermissions));assert.ok(!empty.includes(fullPermissions));assert.doesNotMatch(empty,/геолокац/);
  assert.ok(!Object.hasOwn(catalog.en,shortPermissions));
  // Since 29.11.2026 the permissions paragraph on the «Устройство» screen is replaced by a one-time dialog before the first action.
  assert.ok(!html.includes('id="devicePermissions"')&&!html.includes(fullPermissions)&&!Object.hasOwn(catalog.en,fullPermissions));
  assert.match(source,/for\(const id of \['import','emptyImport'\]\)\$\(id\)\.addEventListener\('click',\(\)=>\{try\{clearReport\(\);native\('import'\);/);
});
test('empty library hides the library chrome; the first session brings it back', () => {
  const fs=require('node:fs');const {libraryChromeState}=require('../web/app.js');
  // Loading: neither the empty screen nor the normal view, only «Загрузка библиотеки…».
  assert.deepEqual(libraryChromeState(false,0,0),{'library-pending':true,'library-empty':false,'jobs-none':true});
  assert.deepEqual(libraryChromeState(true,0,0),{'library-pending':false,'library-empty':true,'jobs-none':true});
  // A running or failed import in an empty library keeps «Задания» visible.
  assert.deepEqual(libraryChromeState(true,0,1),{'library-pending':false,'library-empty':true,'jobs-none':false});
  // With sessions the screen is as before, even without jobs.
  assert.deepEqual(libraryChromeState(true,3,0),{'library-pending':false,'library-empty':false,'jobs-none':true});
  const source=fs.readFileSync(require.resolve('../web/app.js'),'utf8');
  // Classes are set from the same places that decide whether to show the empty screen and jobs.
  assert.match(source,/\$\('libraryEmpty'\)\.hidden=!loaded\|\|sessions\.length>0; syncLibraryChrome\(\);/);
  assert.match(source,/function renderJobs\(\) \{\n    renderImportFailure\(\);syncLibraryChrome\(\);/);
  assert.match(source,/libraryChromeState\(loaded,sessions\.length,jobs\.length\)/);
  assert.match(source,/main\.classList\.toggle\(name,on\)/);
  const html=fs.readFileSync(require.resolve('../web/app.html'),'utf8');
  assert.match(html,/<main id="main" class="library library-pending" tabindex="-1">/);
  const css=fs.readFileSync(require.resolve('../web/app.css'),'utf8');
  const hiddenRule=css.match(/([^}]*)\{display:none\}/g).find(rule=>rule.includes('.library-empty #libraryScreen>.app-header'));
  assert.ok(hiddenRule,'empty library hide rule');
  for(const selector of ['.library-empty #libraryScreen>.app-header','.library-empty .track-panel','.library-empty .sessions-panel>.panel-head','.library-empty .selection-bar','.library-empty.jobs-none .jobs-panel','.library-pending .selection-bar'])
    assert.ok(hiddenRule.includes(selector),selector);
  assert.match(css,/\.library-empty \.library-layout\{grid-template-columns:minmax\(0,1fr\)\}/);
  // The demo row, device card and import row have the same width, centred; the two-column grid is gone.
  assert.match(css,/\.start-demo,\.start-path,\.start-import\{max-width:800px;margin-left:auto;margin-right:auto/);
  assert.doesNotMatch(css,/\.start-paths/);
  assert.doesNotMatch(css,/auto-fit,minmax\(240px/);
});
test('the masthead has no "On this Mac" indicator and a quiet Account button', () => {
  const fs=require('node:fs');const catalog=require('../web/i18n-shell.js');
  for(const file of ['../web/app.html','../web/app.css','../web/depot.css']){
    const text=fs.readFileSync(require.resolve(file),'utf8');
    assert.doesNotMatch(text,/local-indicator|local-dot|На этом Mac/,file);
  }
  assert.ok(!Object.hasOwn(catalog.en,'На этом Mac'));
  assert.ok(!Object.hasOwn(catalog.en,'НА ЭТОМ MAC'));
  const depot=fs.readFileSync(require.resolve('../web/depot.css'),'utf8');
  assert.match(depot,/#communityAccountEntry \{\n  margin-left: auto;[^}]*border-color: transparent; background: transparent;/);
});

test('the analysis page reuses the app masthead and its Account button opens the account window', () => {
  const fs=require('node:fs');
  assert.ok(!fs.existsSync(require.resolve('../web/app.html').replace('app.html','viewer-header.html')),'no separate viewer header');
  const loader=fs.readFileSync(require.resolve('../web/viewer-loader.js'),'utf8'),app=fs.readFileSync(require.resolve('../web/app.js'),'utf8');
  assert.match(loader,/getElementById\('communityAccountEntry'\)\?\.addEventListener\('click', \(\) => \{ location\.href = '\/#account'; \}\)/);
  assert.match(app,/if\(hash==='#account'\)\{history\.replaceState\(null,'','#library'\);previousHash='#library';community\.open\('account'\);\}/);
});

test('the Settings screen stays lean: no eyebrow, subtitle or imagery card; short help lines', () => {
  const fs=require('node:fs');const catalog=require('../web/i18n-shell.js');
  const html=fs.readFileSync(require.resolve('../web/app.html'),'utf8');
  const screen=html.slice(html.indexOf('<section id="settingsScreen"'),html.indexOf('<section class="panel jobs-panel">'));
  assert.ok(screen.length>0);
  // Braking/acceleration markers are toggled by the A–D flags on the analysis map (since 29.11.2026), not in settings.
  for(const removed of ['НА ЭТОМ MAC','Язык интерфейса и настройки анализа','Спутниковая подложка','ArcGIS Satellite','Скользящее среднее','закрашенные треугольники','Перед сохранением отчёт можно просмотреть','id="drivingZones"','Показывать маркеры торможения','Красный — начало торможения, зелёный — начало разгона']){
    assert.ok(!screen.includes(removed),removed);
    assert.ok(!Object.keys(catalog.en).some(key=>key.includes(removed)),removed);
  }
  for(const kept of ['Сглаживает скорость, обороты и ускорение. GPS, времена кругов и дельта не меняются.','Если что-то не работает, сохраните отчёт и приложите его к письму. Phasta сама ничего не отправляет.','Phasta — независимое приложение.','id="settingsReturn"','id="saveSettings"','id="reportProblem"','id="supportContact"']){
    assert.ok(screen.includes(kept),kept);
  }
});
test('first launch: «Start New Library» shows a loader at once, errors replace it', () => {
  const fs=require('node:fs');
  const native=fs.readFileSync(require.resolve('../macos/Phasta/App.swift'),'utf8');
  // The loader is set in the button handler before the service starts, not after the port responds.
  const choice=native.slice(native.indexOf('if response == .alertFirstButtonReturn {'));
  assert.match(choice.slice(0,choice.indexOf('self.startBackend()')),/showStatus\(self\.l\("Создаём библиотеку…", "Creating Your Library…"\)[\s\S]*busy: true\)\s*$/);
  // The spinner is drawn only when busy; error pages are called without it.
  assert.match(native,/func showStatus\(_ title: String, _ detail: String, busy: Bool = false\)/);
  assert.match(native,/\\\(busy \? "<div class=\\"busy\\" role=\\"status\\"/);
  for(const title of ['Ошибка запуска','Не удалось запустить сервис','Обработка остановилась','Не удалось открыть библиотеку']){
    const call=native.slice(native.indexOf('l("'+title+'"'));
    assert.ok(call.length<native.length,title);
    assert.doesNotMatch(call.slice(0,call.indexOf('\n')),/busy: true/,title);
  }
  // First library page load failure: an error instead of an endless loader.
  const shell=fs.readFileSync(require.resolve('../macos/Phasta/Diagnostics.swift'),'utf8');
  assert.match(shell,/didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error\) \{ recordNavigation\(webView, error\); startupNavigationFailed\(navigation, error\) \}/);
  assert.match(native,/self\.startupNavigation = navigation; self\.smokeNavigation = navigation/);
  // The web part continues the same loader until the library screen appears.
  const html=fs.readFileSync(require.resolve('../web/app.html'),'utf8');
  assert.match(html,/<p id="libraryLoading" class="empty-state library-loading" role="status" aria-live="polite"><span class="device-spinner" aria-hidden="true"><\/span>/);
});

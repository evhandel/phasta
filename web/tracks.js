/* SPDX-License-Identifier: GPL-3.0-or-later */
(function (global) {
  'use strict';
  // Geometry here only draws the saved metre-space reference. Timing is computed in Python.
  function pointAt(reference, position) {
    const points=reference.points, progress=reference.progress_m;
    let index=0; while(index<progress.length-2 && progress[index+1]<position)index++;
    const ratio=Math.max(0,Math.min(1,(position-progress[index])/(progress[index+1]-progress[index]||1)));
    const a=points[index], b=points[index+1], length=Math.hypot(b[0]-a[0],b[1]-a[1])||1;
    return {center:[a[0]+(b[0]-a[0])*ratio,a[1]+(b[1]-a[1])*ratio],tangent:[(b[0]-a[0])/length,(b[1]-a[1])/length]};
  }
  function gateGeometry(reference, gate) {
    const {center}=pointAt(reference,gate.position_m), before=pointAt(reference,Math.max(0,gate.position_m-3)).center, after=pointAt(reference,Math.min(reference.length_m,gate.position_m+3)).center;
    const length=Math.hypot(after[0]-before[0],after[1]-before[1])||1, tangent=[(after[0]-before[0])/length,(after[1]-before[1])/length], angle=gate.angle_deg*Math.PI/180;
    const normal=[-tangent[1]*Math.cos(angle)-tangent[0]*Math.sin(angle),tangent[0]*Math.cos(angle)-tangent[1]*Math.sin(angle)];
    return {center,tangent,a:center.map((v,i)=>v+normal[i]*gate.width_m/2),b:center.map((v,i)=>v-normal[i]*gate.width_m/2)};
  }
  function nearestPosition(reference, point) {
    let best=Infinity, position=0;
    for(let i=0;i<reference.points.length-1;i++) {
      const a=reference.points[i], b=reference.points[i+1], dx=b[0]-a[0],dy=b[1]-a[1];
      const ratio=Math.max(0,Math.min(1,((point[0]-a[0])*dx+(point[1]-a[1])*dy)/(dx*dx+dy*dy||1)));
      const distance=(point[0]-a[0]-dx*ratio)**2+(point[1]-a[1]-dy*ratio)**2;
      if(distance<best){best=distance;position=reference.progress_m[i]+ratio*(reference.progress_m[i+1]-reference.progress_m[i]);}
    }
    return position;
  }
  function defaultGates(reference, count, width=24) {
    return Array.from({length:count-1},(_,index)=>({position_m:reference.length_m*(index+1)/count,width_m:width,angle_deg:0}));
  }
  function sectorCells(result, lapId) {
    if(!result?.version)return [];
    const lap=result.laps.find(row=>row.lap_id===lapId), active=result.summary?.active_lap_ids?.includes(lapId);
    return result.version.sector_names.map((name,index)=>({name,ms:lap?.sector_ms?.[index]??null,
      best:!!(active&&result.summary?.sources?.[index]?.lap_ids?.includes(lapId)),reason:lap?.reason_code||lap?.reason||''}));
  }
  function latestSectorSetupSession(sessions) {
    const latest=[...sessions].sort((a,b)=>(b.recording_sort_key||'').localeCompare(a.recording_sort_key||''))[0];
    return latest?.status==='ready'&&latest.full_lap_count>0&&!latest.sector_binding?.configuration_id?latest:null;
  }
  const helpers={pointAt,gateGeometry,nearestPosition,defaultGates,sectorCells,latestSectorSetupSession};
  if(typeof module!=='undefined'&&module.exports)module.exports=helpers;
  if(typeof document==='undefined')return;
  function create({api,t,duration,getSessions,onResults,report}) {
    const $=id=>document.getElementById(id), node=(tag,value='',cls='')=>{const el=document.createElement(tag);el.textContent=value;if(cls)el.className=cls;return el;};
    const button=(label,handler,cls='')=>{const el=node('button',t(label),cls);el.type='button';el.onclick=handler;return el;};
    const svg=(tag,attrs={},content)=>{const el=document.createElementNS('http://www.w3.org/2000/svg',tag);for(const [key,value] of Object.entries(attrs))el.setAttribute(key,value);if(content!==undefined)el.textContent=content;return el;};
    const link=(label,href,cls='')=>{const el=node('a',t(label),cls);el.href=href;return el;};
    const field=(label,input)=>{const el=node('label','','field');el.append(node('span',t(label)),input);return el;};
    const option=(label,value)=>{const el=node('option',label);el.value=value;return el;};
    const directionName=value=>t(({clockwise:'По часовой стрелке',counterclockwise:'Против часовой стрелки',as_recorded:'По опорной записи',unknown:'По опорной записи'})[value]||value);
    const configName=config=>[config.track_name,config.name,directionName(config.direction)].filter(Boolean).join(' · ');
    const startupKey='phasta-sector-startup-checked';
    let startupChecked=false, startupSession=null, startupTimer=null;
    try{startupChecked=global.sessionStorage.getItem(startupKey)==='yes';}catch(_){}
    function dismissStartupPrompt(){clearTimeout(startupTimer);startupSession=null;$('sectorStartupPrompt').hidden=true;}
    function armStartupTimer(){clearTimeout(startupTimer);startupTimer=setTimeout(dismissStartupPrompt,45000);}
    function renderStartupPrompt(){
      if(!startupSession)return;
      const host=$('sectorStartupPrompt'), copy=node('div','','sector-startup-copy');host.replaceChildren();
      copy.append(node('strong',t('Настроить сектора последней сессии?')));
      const track=startupSession.track_display||startupSession.track||t('Без названия трека');
      copy.append(node('p',t('Для трассы «{track}» в последней сессии ещё не выбрана разметка секторов.',{track}),'small muted'));
      const actions=node('div','','button-row'), setup=link('Настроить сектора',configureURL(startupSession.id||startupSession.session_id)+'&setup=1','button primary');setup.id='sectorStartupSetup';setup.onclick=dismissStartupPrompt;
      const later=button('Позже',dismissStartupPrompt);later.id='sectorStartupDismiss';actions.append(setup,later);host.append(copy,actions);host.hidden=false;
      host.onpointerenter=()=>clearTimeout(startupTimer);host.onpointerleave=armStartupTimer;
      host.onfocusin=()=>clearTimeout(startupTimer);host.onfocusout=()=>{if(!host.contains(document.activeElement))armStartupTimer();};
    }
    function checkStartup(sessions){
      if(startupSession&&!sessions.some(row=>(row.id||row.session_id)===(startupSession.id||startupSession.session_id)&&!row.sector_binding?.configuration_id))dismissStartupPrompt();
      if(startupChecked)return;startupChecked=true;
      try{global.sessionStorage.setItem(startupKey,'yes');}catch(_){}
      if(location.hash.startsWith('#tracks'))return;
      startupSession=latestSectorSetupSession(sessions);
      if(startupSession){renderStartupPrompt();armStartupTimer();}
    }
    let calculationJobs=[], calculationSignature='', starting=new Set(), handledJobs=new Set(), calculationErrors=new Map();
    let sessionId='', result=null, sessionEpoch=0, editorEpoch=0, tracks=[], draft=null, configuration=null, dirty=false, sourceId='', activeGate=0, busy=false;
    const reasonKeys={raw_gps_unavailable:'Исходные GPS-данные недоступны. Повтори анализ записи.',partial_lap:'Неполный круг',invalid_boundaries:'Некорректные официальные границы круга',missing_boundary:'Нет достоверных соседних GPS-отсчётов на границе круга',invalid_gps:'Недостоверный GPS-отсчёт внутри круга или у его границы',gps_time:'Дубликат или обратный ход времени GPS',gps_gap:'Разрыв GPS превышает допустимый интервал записи',gps_jump:'Скачок GPS: скорость перемещения превышает допустимую',start_mismatch:'Официальный старт/финиш несовместим с разметкой',geometry_mismatch:'Траектория несовместима с конфигурацией трассы',reverse_direction:'Обратное направление движения',missing_gate:'Нет пересечения границы в нужном участке трассы',ambiguous_gate:'Неоднозначное или повторное пересечение границы',reverse_gate:'Пересечение границы против направления движения',gate_order:'Нарушен порядок прохождения границ'};
    function reason(value) {return t(reasonKeys[value]||value||'Недостаточно данных');}
    function configureURL(id, configId=''){return '#tracks&source='+encodeURIComponent(id)+(configId?'&configuration='+encodeURIComponent(configId):'');}
    function resetSession(id) {sessionId=id;sessionEpoch++;result=null;$('sessionSectors').replaceChildren(node('p',t('Загрузка секторов…'),'small muted'));return sessionEpoch;}
    async function loadSession(id) {
      const token=resetSession(id);
      try {const data=await api('sessions/'+id+'/sectors');if(token!==sessionEpoch)return;result=data;renderSession();onResults();}
      catch(error){if(token!==sessionEpoch)return;$('sessionSectors').replaceChildren(node('p',error.message,'warning'),link('Настроить сектора',configureURL(id),'button'));}
    }
    async function updateSession(patch) {
      const id=sessionId, token=++sessionEpoch;
      $('sectorSelectionStatus')?.replaceChildren(node('span',t('Пересчёт…')));
      const data=await api('sessions/'+id+'/sectors',patch,'PUT');
      if(token!==sessionEpoch||sessionId!==id)return;
      result=data;renderSession();onResults();
    }
    const jobActive=job=>job&&['queued','running','cancelling'].includes(job.status);
    function currentJob() {return calculationJobs.filter(job=>job.kind==='sectors'&&job.session_id===sessionId).sort((a,b)=>b.created-a.created)[0];}
    async function startCalculation() {
      const id=sessionId;if(starting.has(id)||jobActive(currentJob()))return;
      starting.add(id);calculationErrors.delete(id);renderSession();
      try {
        const data=await api('sessions/'+id+'/sectors/recalculate',{});
        calculationJobs=[...calculationJobs.filter(job=>job.id!==data.job.id),data.job];
      }catch(error){calculationErrors.set(id,error.message);}
      finally{starting.delete(id);if(id===sessionId)renderSession();}
    }
    async function syncJobs(jobs) {
      const next=jobs.filter(job=>job.kind==='sectors'),signature=JSON.stringify(next);
      if(signature===calculationSignature)return;
      calculationSignature=signature;calculationJobs=next;
      const job=currentJob();
      if(job&&!jobActive(job)&&!handledJobs.has(job.id)) {
        handledJobs.add(job.id);
        if(job.status==='completed'&&result) {await loadSession(sessionId);return;}
      }
      if(result)renderSession();
    }
    function renderCalculation(host,actions) {
      const job=currentJob(), running=starting.has(sessionId)||jobActive(job);
      const recalculate=button('Пересчитать сектора',startCalculation,'primary');
      recalculate.id='recalculateSectors';recalculate.disabled=!!running;actions.append(recalculate);
      const progress=node('div','','sector-calculation');progress.id='sectorCalculationStatus';progress.setAttribute('role','status');
      if(running) {
        const fraction=Math.max(0,Math.min(1,job?.progress||0)),bar=node('progress');bar.max=1;bar.value=fraction;bar.id='sectorCalculationProgress';bar.setAttribute('aria-label',t('Ход пересчёта секторов'));
        const message=starting.has(sessionId)||job?.status==='queued'?t('Пересчёт в очереди…'):t('Пересчёт секторов: {percent}%',{percent:Math.round(fraction*100)});
        progress.append(node('p',message,'small'),bar);
        if(job?.total_laps)progress.append(node('p',t('Обработано кругов: {done} из {total}',{done:job.completed_laps,total:job.total_laps}),'small muted'));
      }else if(calculationErrors.has(sessionId))progress.append(node('p',calculationErrors.get(sessionId),'warning'));
      else if(job&&['failed','cancelled','interrupted'].includes(job.status)) {
        progress.append(node('p',t(job.status==='failed'?'Не удалось пересчитать сектора. Повтори попытку.':'Пересчёт прерван. Можно запустить снова.'),'warning'));
        if(job.error?.message)progress.append(node('p',t(job.error.message),'small muted'));
      }else if(job?.status==='completed'&&result.status==='ready'&&job.result?.version_id===result.version.id)progress.append(node('p',t('Пересчёт завершён'),'small muted'));
      host.append(progress);return running;
    }
    function renderSession() {
      const host=$('sessionSectors');host.replaceChildren();
      if(!result)return;
      const actions=node('div','','button-row'), head=node('div','','panel-head');
      actions.append(link(result.version?'Секторы трассы':'Настроить сектора',configureURL(sessionId,result.configuration?.id),'button'));
      if(!result.version) {head.append(node('h3',t('Секторы трассы')),actions);host.append(head,node('p',t('Разметка не выбрана. Создай её или привяжи существующую конфигурацию.'),'small muted'));return;}
      const running=renderCalculation(host,actions);
      if(result.status!=='ready') {
        head.append(node('h3',t(running?'Пересчёт секторов':'Нужен пересчёт секторов')),actions);host.prepend(head);
        host.append(node('p',configName(result.configuration)+' · '+t('Версия {number}',{number:result.version.number}),'small muted'),node('p',t(running?'Результаты появятся после завершения расчёта.':'Конфигурация или разметка изменена. Нажми «Пересчитать сектора», чтобы обновить времена.'),'small muted'));
        if(result.status==='unavailable')host.append(node('p',reason(result.reason),'warning'));
        host.append(button('Выбрать версию разметки',openVersions));
        return;
      }
      const selection=button('Круги для расчёта',openSelection);selection.disabled=!!running;actions.append(selection);
      const summary=result.summary||{}, copy=node('div','','sector-best-pair'),actual=node('div'),theoretical=node('div');
      actual.append(node('span',t('Лучший круг сессии'),'small muted'),node('strong',duration(summary.official_best_ms),'sector-actual sector-best-time'));
      theoretical.append(node('span',t('Теоретический лучший'),'small muted'),node('strong',summary.theoretical_best_ms==null?t('Недостаточно данных'):duration(summary.theoretical_best_ms),'sector-theoretical sector-best-time'));
      copy.append(actual,theoretical);
      head.append(copy,actions);host.prepend(head);
      if(summary.best_lap_ms!=null)host.append(node('p',t(summary.best_lap_ms===summary.official_best_ms?'Разница: {gap} с':'Лучший круг в расчёте: {time} · Разница: {gap} с',{time:duration(summary.best_lap_ms),gap:(summary.gap_ms/1000).toFixed(3)}),'small'));
      host.append(node('p',t('По {active} из {full} полных кругов этой сессии',{active:summary.active_count||0,full:summary.full_count||0})+' · '+t(result.excluded_lap_ids?.length?'Ручной выбор кругов':'Все пригодные круги'),'small muted'));
      if(summary.active_count===1)host.append(node('p',t('Один пригодный круг: теоретический лучший равен его времени.'),'small muted'));
      if(summary.official_best_lap_ids?.length&&!summary.official_best_lap_ids.some(id=>summary.active_lap_ids?.includes(id)))host.append(node('p',t('Официальный лучший круг сессии {time} не входит в расчёт.',{time:duration(summary.official_best_ms)}),'small sector-caution'));
      if(result.status==='unavailable')host.append(node('p',reason(result.reason),'warning'));
      const details=node('details','','sector-details');details.append(node('summary',t('Источники секторов и разметка')));
      for(const source of summary.sources||[])details.append(node('p',source.name+' — '+duration(source.sector_ms)+' · '+t('Круги')+' '+source.laps.join(', '),'small num'));
      details.append(node('p',configName(result.configuration)+' · '+t('Версия {number}',{number:result.version.number}),'small muted'));
      details.append(button('Выбрать версию разметки',openVersions));
      host.append(details,node('p',t('Сумма лучших секторов — не реально проеханный круг и не обещание достижимого времени.'),'small muted sector-explanation'));
    }
    function openSelection() {
      const dialog=$('sectorSelectionDialog'), list=$('sectorSelectionList'), excluded=new Set(result.excluded_lap_ids||[]);list.replaceChildren();
      for(const lap of result.laps) {
        const line=node('label','','sector-lap-choice'), check=node('input');check.type='checkbox';check.checked=lap.eligible&&!excluded.has(lap.lap_id);check.disabled=!lap.eligible;check.dataset.lapId=lap.lap_id;
        const copy=node('span');copy.append(node('span',t('Круг {number} · {time}',{number:lap.lap,time:duration(lap.duration_ms)})));
        if(!lap.eligible)copy.append(node('small',reason(lap.reason_code||lap.reason),'muted'));
        line.append(check,copy);list.append(line);
      }
      $('sectorSelectionStatus').textContent='';
      $('sectorAllLaps').onclick=()=>{for(const input of list.querySelectorAll('input:not(:disabled)'))input.checked=true;};
      $('sectorSaveLaps').onclick=async()=>{
        const patch=new Set(excluded);
        for(const input of list.querySelectorAll('input:not(:disabled)')){if(input.checked)patch.delete(input.dataset.lapId);else patch.add(input.dataset.lapId);}
        $('sectorSaveLaps').disabled=true;
        try{await updateSession({excluded_lap_ids:[...patch]});dialog.close();}catch(error){$('sectorSelectionStatus').textContent=error.message;}finally{$('sectorSaveLaps').disabled=false;}
      };
      dialog.showModal();
    }
    async function openVersions() {
      const id=sessionId, configId=result.configuration.id;
      try {
        const data=await api('track-configurations/'+configId);if(id!==sessionId)return;
        const dialog=$('sectorVersionDialog'), select=$('sectorVersionChoice');select.replaceChildren(option(t('Текущая локальная версия'),''));
        for(const version of data.versions)select.append(option(t('Версия {number}',{number:version.number}),version.id));select.value=result.version_id||'';
        $('sectorVersionStatus').textContent='';$('sectorApplyVersion').onclick=async()=>{ $('sectorApplyVersion').disabled=true;try{await updateSession({version_id:select.value||null});dialog.close();}catch(error){$('sectorVersionStatus').textContent=error.message;}finally{$('sectorApplyVersion').disabled=false;} };dialog.showModal();
      }catch(error){report(error);}
    }
    function headers() {return result?.status==='ready'?result.version.sector_names:[];}
    function cells(id){return sectorCells(result?.status==='ready'?result:null,id).map(cell=>({...cell,reason:reason(cell.reason)}));}
    function setEditorBusy(value) {busy=value;$('trackEditor').inert=value;$('trackEditor').setAttribute('aria-busy',String(value));}
    function returnLink() {return sourceId?'#session='+encodeURIComponent(sourceId):'#library';}
    async function open(params) {
      dismissStartupPrompt();
      const token=++editorEpoch;sourceId=params.get('source')||'';draft=null;configuration=null;dirty=false;setEditorBusy(false);
      $('tracksReturn').href=returnLink();$('tracksReturn').textContent=t(sourceId?'← К сессии':'← К сессиям');$('tracksStatus').textContent=t('Загрузка…');$('trackEditor').replaceChildren();
      try {
        const data=await api('tracks');if(token!==editorEpoch)return;tracks=data.tracks;renderCatalog();
        let configId=params.get('configuration')||'';
        if(!configId&&sourceId&&!params.has('new')){const sectors=await api('sessions/'+sourceId+'/sectors');if(token!==editorEpoch)return;configId=sectors.configuration?.id||'';}
        if(configId)await selectConfiguration(configId,token);else showCreate(token);
        if(token===editorEpoch)$('tracksStatus').textContent='';
        if(!configId&&sourceId&&params.get('setup')==='1')await loadReference(sourceId,token);
      }catch(error){if(token===editorEpoch)$('tracksStatus').textContent=error.message;}
    }
    function renderCatalog() {
      const host=$('trackConfigurationList');host.replaceChildren();
      for(const track of tracks) {
        const group=node('section','','track-config-group');group.append(node('h3',track.name));
        for(const config of track.configurations){const item=link('', '#tracks'+(sourceId?'&source='+encodeURIComponent(sourceId):'')+'&configuration='+config.id,'track-config-link');item.append(node('strong',config.name),node('small',directionName(config.direction)+' · '+t('Версия {number}',{number:config.version_number}),'muted'));if(configuration?.id===config.id)item.setAttribute('aria-current','true');group.append(item);}host.append(group);
      }
      if(!tracks.length)host.append(node('p',t('Локальных конфигураций пока нет.'),'small muted'));
      host.append(button('Новая конфигурация',()=>{if(dirty){location.hash='#tracks&new='+Date.now()+(sourceId?'&source='+encodeURIComponent(sourceId):'');return;}configuration=null;showCreate(editorEpoch);},'track-new-configuration'));
    }
    function sourceChoice(selectedId) {
      const select=node('select');select.id='trackSourceSession';select.append(option(t('Выбери опорную сессию'),''));
      for(const session of getSessions().filter(item=>item.status==='ready'))select.append(option([session.track_display||session.track,session.configuration,session.date,session.start_time,session.source_name].filter(Boolean).join(' · '),session.id||session.session_id));
      select.value=selectedId;return select;
    }
    function refreshSources() {const select=$('trackSourceSession');if(!select||select.disabled)return;const value=select.value||sourceId, fresh=sourceChoice(value);select.replaceChildren(...fresh.children);select.value=value;if($('trackCreateDraft'))$('trackCreateDraft').disabled=!select.value;}
    function showCreate(token) {
      const host=$('trackEditor');host.replaceChildren();configuration=null;draft=null;dirty=false;renderCatalog();
      host.append(node('h2',t('Новая конфигурация')),node('p',t('Выбери запись с полным кругом и достоверным GPS. Название само по себе не подтверждает совпадение трассы.'),'small muted'));
      if(sourceId&&tracks.some(track=>track.configurations.length)) {
        const select=node('select');select.id='trackBindConfiguration';select.append(option(t('Выбрать существующую конфигурацию'),''));
        for(const track of tracks)for(const config of track.configurations)select.append(option(configName(config),config.id));
        host.append(field('Существующая конфигурация',select));select.onchange=()=>{if(select.value)location.hash=configureURL(sourceId,select.value);};
      }
      const source=sourceChoice(sourceId), start=button('Создать черновик',()=>loadReference(source.value,token),'primary');start.id='trackCreateDraft';start.disabled=!source.value;source.onchange=()=>{start.disabled=!source.value;};host.append(field('Опорная сессия',source),start);
    }
    async function loadReference(id,token) {
      if(!id)return;
      if($('trackCreateDraft'))$('trackCreateDraft').disabled=true;
      if($('trackSourceSession'))$('trackSourceSession').disabled=true;
      $('tracksStatus').textContent=t('Подготовка опорного круга…');
      try {const data=await api('sessions/'+id+'/sector-reference');if(token!==editorEpoch)return;
        const session=getSessions().find(row=>(row.id||row.session_id)===id);
        draft={...data,track_name:session?.track_display||session?.track||'',track_id:'',name:session?.configuration||t('Основная конфигурация'),direction:'as_recorded'};activeGate=0;dirty=true;renderEditor();$('tracksStatus').textContent='';
      }catch(error){if(token===editorEpoch){$('tracksStatus').textContent=error.message;if($('trackCreateDraft'))$('trackCreateDraft').disabled=false;if($('trackSourceSession'))$('trackSourceSession').disabled=false;}}
    }
    async function selectConfiguration(id,token) {
      const data=await api('track-configurations/'+id);if(token!==editorEpoch)return;
      configuration=data.configuration;draft={...structuredClone(data.version),track_name:configuration.track_name,name:configuration.name,direction:configuration.direction};dirty=false;activeGate=0;renderCatalog();renderEditor();
    }
    function renderEditor() {
      if(!draft)return;
      const host=$('trackEditor');host.replaceChildren();
      const title=node('div','','panel-head');title.append(node('h2',configuration?configName(configuration):t('Новая конфигурация')),node('span',configuration?t('Версия {number}',{number:draft.number}):t('Несохранённый черновик'),'small muted'));host.append(title);
      if(!configuration) {
        const fields=node('div','','track-config-fields'), track=node('input'), name=node('input'), direction=node('select'), chooseTrack=node('select');
        track.id='trackDraftName';track.maxLength=160;track.value=draft.track_name;name.id='trackDraftConfiguration';name.maxLength=160;name.value=draft.name;
        chooseTrack.append(option(t('Новая трасса'),''));for(const item of tracks)chooseTrack.append(option(item.name,item.id));chooseTrack.value=draft.track_id||'';track.disabled=!!chooseTrack.value;
        chooseTrack.onchange=()=>{draft.track_id=chooseTrack.value;track.disabled=!!chooseTrack.value;if(chooseTrack.value){draft.track_name=tracks.find(row=>row.id===chooseTrack.value).name;track.value=draft.track_name;}dirty=true;};
        track.oninput=()=>{draft.track_name=track.value;dirty=true;};name.oninput=()=>{draft.name=name.value;dirty=true;};
        for(const value of ['as_recorded','clockwise','counterclockwise'])direction.append(option(directionName(value),value));direction.value=draft.direction;direction.onchange=()=>{draft.direction=direction.value;dirty=true;};
        fields.append(field('Трасса',chooseTrack),field('Название трассы',track),field('Название конфигурации',name),field('Направление',direction));host.append(fields);
      }
      host.append(node('p',t('Старт/финиш зафиксирован по записи. Перетащи границы по траектории или используй точные настройки ниже.'),'small muted'));
      const layout=node('div','','track-editor-layout'), map=node('div','','sector-map');map.id='sectorMap';const tools=node('div','','sector-gate-tools');tools.id='sectorGateTools';layout.append(map,tools);host.append(layout);
      const count=node('select');count.id='sectorCount';for(let number=2;number<=6;number++)count.append(option(String(number),number));count.value=draft.gates.length+1;
      count.onchange=()=>{draft.gates=defaultGates(draft.reference,Number(count.value),draft.gates[0]?.width_m||24);draft.sector_names=Array.from({length:Number(count.value)},(_,i)=>'S'+(i+1));activeGate=0;dirty=true;renderMap();renderGateTools();};
      host.append(field('Количество секторов',count));
      const scope=configuration?t('Новая версия потребует пересчёта в {count} привязанных сессиях. Закреплённые версии сохранятся.',{count:configuration.following_session_count??configuration.bound_session_count??0}):t(sourceId?'После сохранения разметка будет применена к этой сессии.':'Разметка сохранится локально. Сессии можно привязать позже.');
      host.append(node('p',scope,'small muted'),node('p',t('Равные части — только предложение. Результаты изменятся после сохранения.'),'small muted'));
      const actions=node('div','','button-row'), save=button('Сохранить разметку',saveDraft,'primary');save.id='saveTrackSectors';save.disabled=busy;
      const cancel=button('Отмена',()=>{dirty=false;if(configuration)selectConfiguration(configuration.id,++editorEpoch).catch(report);else showCreate(++editorEpoch);});cancel.id='trackCancelDraft';actions.append(save,cancel);
      if(sourceId&&configuration){const bind=button('Применить к этой сессии',bindConfiguration);bind.id='trackBindSession';actions.append(bind);}if(sourceId&&configuration)actions.append(link('К сессии и пересчёту',returnLink(),'button'));host.append(actions);
      const status=node('p','','warning');status.id='trackEditorStatus';status.setAttribute('role','status');host.append(status);renderMap();renderGateTools();
    }
    function renderGateTools() {
      const host=$('sectorGateTools');host.replaceChildren();
      const choice=node('select');choice.id='sectorGateChoice';draft.gates.forEach((gate,index)=>choice.append(option('S'+(index+1)+' → S'+(index+2),index)));choice.value=activeGate;choice.onchange=()=>{activeGate=Number(choice.value);renderMap();renderGateTools();};host.append(field('Граница секторов',choice));
      const gate=draft.gates[activeGate];
      for(const [label,key,min,max,step] of [['Положение, м','position_m',20,draft.reference.length_m-20,.1],['Ширина ворот, м','width_m',4,80,1],['Поворот ворот, °','angle_deg',-60,60,1]]) {
        const input=node('input');input.type='number';input.min=min;input.max=max;input.step='any';input.required=true;input.value=Number(gate[key].toFixed(2));input.id='sectorGate-'+key;
        input.oninput=()=>{const value=Number(input.value);if(input.value!==''&&Number.isFinite(value)&&value>=min&&value<=max){gate[key]=value;dirty=true;renderMap();}};host.append(field(label,input));
      }
      host.append(node('p',t('Границы должны идти по порядку и оставаться достаточно далеко друг от друга. Проверка выполняется при сохранении.'),'small muted'));
      const legend=node('div','','sector-map-legend');draft.sector_names.forEach((name,index)=>{const label=node('span',name);label.style.color=colors[index];legend.append(label);});host.append(legend,node('p',t('GPS-траектория · работает офлайн'),'small muted'));
    }
    const colors=['#71d083','#91b8ed','#baa7ff','#efb778','#ea9aa4','#d7dc7f'];
    function renderMap() {
      const host=$('sectorMap'), reference=draft.reference, all=reference.points;
      const xs=all.map(p=>p[0]),ys=all.map(p=>p[1]),minX=Math.min(...xs),maxX=Math.max(...xs),minY=Math.min(...ys),maxY=Math.max(...ys),size=Math.max(maxX-minX,maxY-minY,1),scale=440/size,cx=(minX+maxX)/2,cy=(minY+maxY)/2;
      const project=p=>[300+(p[0]-cx)*scale,260-(p[1]-cy)*scale], line=points=>points.map(p=>project(p).join(',')).join(' ');
      const drawing=svg('svg',{viewBox:'0 0 600 520',role:'img','aria-label':t('Карта секторов и направление движения')});
      drawing.append(svg('polyline',{points:line(all),fill:'none',stroke:'#383c39','stroke-width':9,'stroke-linecap':'round','stroke-linejoin':'round'}));
      const boundaries=[0,...draft.gates.map(gate=>gate.position_m),reference.length_m];
      for(let i=0;i<boundaries.length-1;i++) {
        const start=boundaries[i],end=boundaries[i+1],points=[pointAt(reference,start).center,...all.filter((point,j)=>reference.progress_m[j]>start&&reference.progress_m[j]<end),pointAt(reference,end).center];
        drawing.append(svg('polyline',{points:line(points),fill:'none',stroke:colors[i],'stroke-width':4,'stroke-linecap':'round','stroke-linejoin':'round'}));
        const {center,tangent}=pointAt(reference,(start+end)/2),p=project(center),dx=tangent[0],dy=-tangent[1];
        drawing.append(svg('path',{d:`M ${p[0]-dx*8-dy*5} ${p[1]-dy*8+dx*5} L ${p[0]} ${p[1]} L ${p[0]-dx*8+dy*5} ${p[1]-dy*8-dx*5}`,fill:'none',stroke:colors[i],'stroke-width':2}));
        drawing.append(svg('text',{x:p[0]-dy*18,y:p[1]+dx*18,fill:colors[i],'text-anchor':'middle'},draft.sector_names[i]));
      }
      const start=project(reference.start);drawing.append(svg('circle',{cx:start[0],cy:start[1],r:6,fill:'#fff',stroke:'#121113','stroke-width':2}),svg('text',{x:start[0]+11,y:start[1]-11,fill:'#eee'},t('Старт/финиш')));
      draft.gates.forEach((gate,index)=>{
        const g=gateGeometry(reference,gate),a=project(g.a),b=project(g.b),center=project(g.center),group=svg('g',{'data-gate':index,tabindex:0,role:'button','aria-label':t('Граница {number}',{number:index+1})});
        group.append(svg('line',{x1:a[0],y1:a[1],x2:b[0],y2:b[1],stroke:index===activeGate?'#fff':'#c2c9c4','stroke-width':index===activeGate?4:2}),svg('circle',{cx:center[0],cy:center[1],r:9,fill:'#121113',stroke:'#fff','stroke-width':2}),svg('text',{x:center[0],y:center[1]+3.5,fill:'#fff','text-anchor':'middle','font-size':10},index+1));
        group.onpointerdown=event=>{event.preventDefault();activeGate=index;renderGateTools();group.setPointerCapture(event.pointerId);};
        group.onpointermove=event=>{if(!group.hasPointerCapture(event.pointerId))return;const point=drawing.createSVGPoint();point.x=event.clientX;point.y=event.clientY;const local=point.matrixTransform(drawing.getScreenCTM().inverse());gate.position_m=Math.max(20,Math.min(reference.length_m-20,nearestPosition(reference,[(local.x-300)/scale+cx,cy-(local.y-260)/scale])));dirty=true;$('sectorGate-position_m').value=gate.position_m.toFixed(1);const shape=gateGeometry(reference,gate),pa=project(shape.a),pb=project(shape.b),pc=project(shape.center);const children=group.children;for(const [key,val] of Object.entries({x1:pa[0],y1:pa[1],x2:pb[0],y2:pb[1]}))children[0].setAttribute(key,val);children[1].setAttribute('cx',pc[0]);children[1].setAttribute('cy',pc[1]);children[2].setAttribute('x',pc[0]);children[2].setAttribute('y',pc[1]+3.5);};
        group.onpointerup=()=>renderMap();group.onpointercancel=()=>renderMap();
        group.onkeydown=event=>{if(event.key==='Enter'||event.key===' '){event.preventDefault();activeGate=index;renderGateTools();renderMap();$('sectorGate-position_m').focus();}};drawing.append(group);
      });host.replaceChildren(drawing);
    }
    async function saveDraft() {
      if(busy)return;
      const invalid=[...$('trackEditor').querySelectorAll('input')].find(input=>!input.checkValidity());if(invalid){invalid.reportValidity();return;}
      setEditorBusy(true);$('saveTrackSectors').disabled=true;$('trackEditorStatus').textContent=t('Сохранение разметки…');
      const token=editorEpoch, body={reference:draft.reference,gates:draft.gates.map(({position_m,width_m,angle_deg})=>({position_m,width_m,angle_deg})),sector_names:draft.sector_names};
      try {
        let data;
        if(configuration)data=await api('track-configurations/'+configuration.id+'/versions',{...body,base_version_id:draft.id});
        else data=await api('track-configurations',{...body,...(draft.track_id?{track_id:draft.track_id}:{track_name:draft.track_name}),name:draft.name,direction:draft.direction,...(sourceId?{session_id:sourceId}:{})});
        if(token!==editorEpoch)return;
        dirty=false;configuration=data.configuration;draft={...structuredClone(data.version),track_name:configuration.track_name,name:configuration.name,direction:configuration.direction};
        tracks=(await api('tracks')).tracks;if(token!==editorEpoch)return;renderCatalog();renderEditor();$('trackEditorStatus').textContent=t('Разметка сохранена. Запусти пересчёт на странице сессии.');
      }catch(error){if(token===editorEpoch)$('trackEditorStatus').textContent=error.message;}finally{if(token===editorEpoch){setEditorBusy(false);$('saveTrackSectors').disabled=false;}}
    }
    async function bindConfiguration() {
      if(dirty){$('trackEditorStatus').textContent=t('Сначала сохрани или отмени изменения разметки.');return;}
      if(busy)return;setEditorBusy(true);const token=editorEpoch;
      try{await api('sessions/'+sourceId+'/sectors',{configuration_id:configuration.id,version_id:null},'PUT');if(token!==editorEpoch)return;location.hash=returnLink();}catch(error){if(token===editorEpoch)$('trackEditorStatus').textContent=error.message;}finally{if(token===editorEpoch)setEditorBusy(false);}
    }
    for(const [buttonId,dialogId] of [['sectorCancelLaps','sectorSelectionDialog'],['sectorCancelVersion','sectorVersionDialog']])$(buttonId).onclick=()=>$(dialogId).close();
    return {open,refreshSources,loadSession,syncJobs,checkStartup,resetSession,renderSession,headers,cells,configureURL,get dirty(){return dirty;},get busy(){return busy;},discard(){dirty=false;editorEpoch++;},refreshLanguage(){renderStartupPrompt();renderSession();if(draft){renderCatalog();renderEditor();}},reason};
  }
  global.PhastaTracks={...helpers,create};
})(typeof window!=='undefined'?window:globalThis);

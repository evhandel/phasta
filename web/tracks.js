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
  // Matches the server-side uniqueness check: case and extra spaces do not matter.
  const trackKey=name=>String(name||'').trim().split(/\s+/).join(' ').toLocaleLowerCase();
  function trackForName(tracks, name) {const key=trackKey(name);return key?tracks.find(track=>trackKey(track.name)===key)||null:null;}
  function duplicateTrackIds(tracks) {
    const seen=new Map(), result=new Set();
    for(const track of tracks){const key=trackKey(track.name);if(seen.has(key)){result.add(seen.get(key));result.add(track.id);}else seen.set(key,track.id);}
    return result;
  }
  function latestSectorSetupSession(sessions) {
    const latest=[...sessions].sort((a,b)=>(b.recording_sort_key||'').localeCompare(a.recording_sort_key||''))[0];
    return latest?.status==='ready'&&latest.full_lap_count>0&&!latest.sector_binding?.configuration_id?latest:null;
  }
  // Cards of the "Tracks" list: each track from the library sessions (by name, ignoring case and
  // extra spaces) and each local track with configurations, even without sessions. First the tracks
  // with the freshest sessions, then tracks without sessions by name. For namesakes in local_tracks the
  // sessions go to the first of them.
  function trackCards(tracks, sessions) {
    const sessionName=session=>session.track_display||session.track||'';
    const cards=new Map(), byRecent=[...sessions].sort((a,b)=>(b.recording_sort_key||'').localeCompare(a.recording_sort_key||''));
    for(const session of byRecent) {
      const key=trackKey(sessionName(session));
      if(!cards.has(key))cards.set(key,{key,name:sessionName(session),track:null,configurations:[],sessions:[],outline:[]});
      const card=cards.get(key);card.sessions.push(session);
      if(!card.outline.length&&Array.isArray(session.track_outline)&&session.track_outline.length>=2)card.outline=session.track_outline;
    }
    const result=[...cards.values()], extra=[];
    // The API order (name, id) is stable: sessions always go to the same one of the namesakes.
    for(const track of tracks) {
      const card=cards.get(trackKey(track.name));
      if(card&&!card.track){card.track=track;card.name=track.name;card.configurations=track.configurations;continue;}
      extra.push({key:'track:'+track.id,name:track.name,track,configurations:track.configurations,sessions:[],outline:[]});
    }
    return [...result,...extra.sort((a,b)=>String(a.name).localeCompare(String(b.name))||a.key.localeCompare(b.key))];
  }
  // Configuration session recalculation badge: the fraction is finished jobs plus the progress of running ones; a job
  // no longer in the queue counts as finished. Errors are listed; a badge with them does not hide by itself.
  function recalcToastModel(ids, jobs) {
    const byId=new Map(jobs.map(job=>[job.id,job])), total=ids.length;
    const rows=ids.map(id=>byId.get(id)||{id,status:'completed',progress:1});
    const active=rows.filter(job=>['queued','running','cancelling'].includes(job.status));
    const failed=rows.filter(job=>['failed','interrupted','cancelled'].includes(job.status));
    const done=rows.length-active.length-failed.length;
    const fraction=total?(done+failed.length+active.reduce((sum,job)=>sum+Math.max(0,Math.min(1,Number(job.progress)||0)),0))/total:1;
    return {state:active.length?'running':failed.length?'warning':'done',total,done,failed,fraction};
  }
  // URL of a new track layout (a draft right away). A unique `new` guarantees hashchange even if the draft is already open.
  function createTrackHash(name, sourceId, now) {
    return '#tracks&new='+now+(name!=null?'&track='+encodeURIComponent(name):'')+(sourceId?'&source='+encodeURIComponent(sourceId):'');
  }
  // Where the editor's "Cancel" goes: edits are discarded, the editor is closed. For both a saved
  // configuration and an unsaved draft — back to the session we came from, otherwise to the track list
  // without a selection. The draft opens right away, without an intermediate form, so cancel cannot
  // lead to the creation URL: it would open the draft again. The URL always differs from the current one:
  // "Cancel" used to redraw the same editor, and with an unchanged configuration nothing happened.
  function cancelEditorHash({hash='', sourceId='', now=Date.now()}={}) {
    const target=sourceId?'#session='+encodeURIComponent(sourceId):'#tracks';
    return target===hash?'#tracks&new='+now:target;
  }
  const sessionKey=session=>session.id||session.session_id;
  const sessionTrack=session=>session?.track_display||session?.track||'';
  // Reference session of a new draft: the source session if it is ready and belongs to this track
  // (or no track is set), otherwise the track's latest ready session with full laps. An empty
  // string means there is nothing to substitute, so the selection form with an explanation is shown.
  function draftReferenceSession(sessions, trackName, sourceId='') {
    const ready=sessions.filter(session=>session.status==='ready'&&(trackName==null||trackKey(sessionTrack(session))===trackKey(trackName)))
      .sort((a,b)=>(b.recording_sort_key||'').localeCompare(a.recording_sort_key||''));
    const own=sourceId&&ready.find(session=>sessionKey(session)===sourceId);
    if(own)return sourceId;
    const latest=ready.find(session=>session.full_lap_count>0);
    return latest?sessionKey(latest):'';
  }
  // The default name of a new configuration does not repeat existing ones of the track: "Основная конфигурация 2", etc.
  function uniqueConfigurationName(base, names=[]) {
    const taken=new Set(names.map(trackKey));
    if(!taken.has(trackKey(base)))return base;
    let number=2;while(taken.has(trackKey(base+' '+number)))number++;
    return base+' '+number;
  }
  const helpers={pointAt,gateGeometry,nearestPosition,defaultGates,sectorCells,latestSectorSetupSession,trackForName,duplicateTrackIds,trackCards,recalcToastModel,createTrackHash,cancelEditorHash,draftReferenceSession,uniqueConfigurationName};
  if(typeof module!=='undefined'&&module.exports)module.exports=helpers;
  if(typeof document==='undefined')return;
  function create({api,t,duration,getSessions,onResults,report,nudge}) {
    nudge=nudge||((target,message,status)=>{if(status)status.textContent=message;target?.focus();});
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
    const brakingKey='phasta-sector-braking';
    try{showBraking=global.localStorage.getItem(brakingKey)!=='off';}catch(_){}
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
    let recalcBatch=null, recalcHideTimer=0, braking={key:'',data:null}, showBraking=true, createTrack=null, notice='', sessionId='', result=null, sessionEpoch=0, editorEpoch=0, tracks=[], draft=null, configuration=null, dirty=false, sourceId='', activeGate=0, busy=false, fetchedSessions=[], draftMoreOpen=false;
    // The app session list; if "Tracks" is opened by URL before the first library poll — its own request.
    const allSessions=()=>{const rows=getSessions();return rows.length?rows:fetchedSessions;};
    const reasonKeys={raw_gps_unavailable:'Исходные GPS-данные недоступны. Повтори анализ записи.',partial_lap:'Неполный круг',invalid_boundaries:'Некорректные официальные границы круга',missing_boundary:'Нет достоверных соседних GPS-отсчётов на границе круга',invalid_gps:'Недостоверный GPS-отсчёт внутри круга или у его границы',gps_time:'Дубликат или обратный ход времени GPS',gps_gap:'Разрыв GPS превышает допустимый интервал записи',gps_jump:'Скачок GPS: скорость перемещения превышает допустимую',start_mismatch:'Официальный старт/финиш несовместим с разметкой',geometry_mismatch:'Траектория несовместима с конфигурацией трассы',reverse_direction:'Обратное направление движения',missing_gate:'Нет пересечения границы в нужном участке трассы',ambiguous_gate:'Неоднозначное или повторное пересечение границы',reverse_gate:'Пересечение границы против направления движения',gate_order:'Нарушен порядок прохождения границ'};
    function reason(value) {return t(reasonKeys[value]||value||'Недостаточно данных');}
    function configureURL(id, configId=''){return '#tracks&source='+encodeURIComponent(id)+(configId?'&configuration='+encodeURIComponent(configId):'');}
    // While sectors are loading there are no actions or notices for them: reading is fast and does not start a calculation.
    function resetSession(id) {sessionId=id;sessionEpoch++;result=null;$('sessionSectors').replaceChildren();renderActions('none');return sessionEpoch;}
    async function loadSession(id) {
      const token=resetSession(id);
      try {const data=await api('sessions/'+id+'/sectors');if(token!==sessionEpoch)return;result=data;renderSession();onResults();}
      catch(error){if(token!==sessionEpoch)return;$('sessionSectors').replaceChildren(node('p',error.message,'warning'));renderActions('setup');onResults();}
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
      if(recalcBatch)renderRecalcToast(jobs);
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
    function renderCalculation(host,offer) {
      const job=currentJob(), running=starting.has(sessionId)||jobActive(job);
      const progress=node('div','','sector-calculation');progress.id='sectorCalculationStatus';progress.setAttribute('role','status');
      // Recalculation is offered only when sectors are not ready: a compact notice above the table, not a green button.
      if(offer||running) {
        const fraction=Math.max(0,Math.min(1,job?.progress||0));
        const line=node('p','','sector-notice'), recalculate=button('Пересчитать сектора',startCalculation,'sector-notice-action');
        recalculate.id='recalculateSectors';recalculate.disabled=!!running;
        const message=!running?t('Разметка или запись изменились'):starting.has(sessionId)||job?.status==='queued'?t('Пересчёт в очереди…'):t('Пересчёт секторов: {percent}%',{percent:Math.round(fraction*100)});
        line.append(node('span',message),recalculate);progress.append(line);
        if(running) {
          const bar=node('progress');bar.max=1;bar.value=fraction;bar.id='sectorCalculationProgress';bar.setAttribute('aria-label',t('Ход пересчёта секторов'));progress.append(bar);
          if(job?.total_laps)progress.append(node('p',t('Обработано кругов: {done} из {total}',{done:job.completed_laps,total:job.total_laps}),'small muted'));
        }
      }
      if(!running&&calculationErrors.has(sessionId))progress.append(node('p',calculationErrors.get(sessionId),'warning'));
      else if(!running&&job&&['failed','cancelled','interrupted'].includes(job.status)) {
        progress.append(node('p',t(job.status==='failed'?'Не удалось пересчитать сектора. Повтори попытку.':'Пересчёт прерван. Можно запустить снова.'),'warning'));
        if(job.error?.message)progress.append(node('p',t(job.error.message),'small muted'));
      }
      if(progress.childNodes.length)host.append(progress);
      return running;
    }
    function menuItem(label,handler,disabled=false) {const el=button(label,handler);el.setAttribute('role','menuitem');el.tabIndex=-1;el.disabled=disabled;return el;}
    function menuLink(label,href) {const el=link(label,href);el.setAttribute('role','menuitem');el.tabIndex=-1;return el;}
    let menuSignature='';
    // Sector actions are in the header of the "Laps" block: without a layout — a quiet "Set up sectors" link,
    // with a layout — the "Sectors ⚙" menu. The menu is redrawn only when its content changes, so as not to lose focus.
    function renderActions(mode,running=false) {
      const setup=$('sectorSetup'), anchor=$('sectorMenuAnchor'), menu=$('sectorMenu');
      setup.hidden=mode!=='setup';anchor.hidden=mode!=='menu';
      if(mode==='setup'){setup.href=configureURL(sessionId);setup.title=result&&!result.version?t('Разметка не выбрана. Создай её или привяжи существующую конфигурацию.'):'';}
      const ready=result?.status==='ready', signature=JSON.stringify([mode,sessionId,ready,running,result?.configuration?.id,result?.version?.id,result?.version?.number,global.LapScopeI18n?.language]);
      if(signature===menuSignature)return;
      menuSignature=signature;
      if(mode!=='menu'){menu.hidden=true;menu.replaceChildren();return;}
      const info=node('div',configName(result.configuration)+' · '+t('Версия {number}',{number:result.version.number}),'action-menu-info');
      info.id='sectorMenuInfo';info.setAttribute('role','none');menu.setAttribute('aria-describedby',info.id);
      const items=[menuLink('Разметка секторов…',configureURL(sessionId,result.configuration?.id))];
      if(ready)items.push(menuItem('Круги для расчёта…',openSelection,running));
      items.push(menuItem('Выбрать версию разметки…',openVersions));
      menu.replaceChildren(...items,info);
    }
    function renderSession() {
      const host=$('sessionSectors');host.replaceChildren();
      if(!result)return;
      if(!result.version){renderActions('setup');return;}
      // Best, theoretical best (with a caveat about the sum of best sectors in a tooltip) and the difference are
      // in the metrics row of the session header (web/app.js); the sources are visible from the purple table cells.
      // Here — only calculation notices and caveats, when applicable.
      const running=renderCalculation(host,result.status!=='ready');
      renderActions('menu',running);
      if(result.status==='unavailable')host.append(node('p',reason(result.reason),'warning'));
      if(result.status!=='ready')return;
      const summary=result.summary||{};
      if(summary.theoretical_best_ms==null){const missing=node('p',t('Теоретический лучший: недостаточно данных'),'small muted');missing.id='sectorTheoreticalMissing';host.append(missing);}
      if(summary.best_lap_ms!=null&&summary.best_lap_ms!==summary.official_best_ms)host.append(node('p',t('Лучший круг в расчёте: {time} · Разница: {gap} с',{time:duration(summary.best_lap_ms),gap:(summary.gap_ms/1000).toFixed(3)}),'small'));
      if(result.excluded_lap_ids?.length)host.append(node('p',t('По {active} из {full} полных кругов этой сессии',{active:summary.active_count||0,full:summary.full_count||0})+' · '+t('Ручной выбор кругов'),'small muted'));
      if(summary.active_count===1)host.append(node('p',t('Один пригодный круг: теоретический лучший равен его времени.'),'small muted'));
      if(summary.official_best_lap_ids?.length&&!summary.official_best_lap_ids.some(id=>summary.active_lap_ids?.includes(id)))host.append(node('p',t('Официальный лучший круг сессии {time} не входит в расчёт.',{time:duration(summary.official_best_ms)}),'small sector-caution'));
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
        const message=notice;notice='';
        // Without a layout — a draft right away: from a session ("Set up sectors", including `setup=1` from the hint
        // at startup) and from a track card (`track`). `new` without a track (after deletion, after cancel) — the overview.
        if(configId){await selectConfiguration(configId,token);if(token===editorEpoch)$('tracksStatus').textContent=message;}
        else if(params.has('track')||(sourceId&&!params.has('new'))){$('tracksStatus').textContent=message;await startDraft(token,params.has('track')?params.get('track'):undefined);}
        else{showOverview();$('tracksStatus').textContent=message;}
      }catch(error){if(token===editorEpoch)$('tracksStatus').textContent=error.message;}
    }
    // A new draft without a settings form: the track is from the source session or card, the reference session is
    // the source or the track's latest suitable session, the reference lap is the best usable one (chosen by the backend),
    // the configuration name is the default. If there is nothing to substitute or the reference lap cannot be built —
    // the reference session selection form with a clear reason.
    async function startDraft(token, trackName) {
      if(!getSessions().length){fetchedSessions=(await api('sessions')).sessions||[];if(token!==editorEpoch)return;}
      if(trackName===undefined&&sourceId){const session=allSessions().find(row=>sessionKey(row)===sourceId);trackName=session?sessionTrack(session):undefined;}
      createTrack=trackName??null;draftMoreOpen=false;
      // A source session missing from the list is still tried: the backend will say itself if there is no lap.
      const id=trackName===undefined?sourceId:draftReferenceSession(allSessions(),trackName,sourceId);
      if(!id){showCreate(token,trackName);$('tracksStatus').textContent=t('Для разметки нужна готовая сессия этой трассы с полным кругом.');return;}
      $('trackEditor').replaceChildren(node('p',t('Подготовка опорного круга…'),'small muted'));renderCatalog();
      const error=await loadReference(id,token);
      if(error&&token===editorEpoch){showCreate(token,trackName);$('tracksStatus').textContent=error;}
    }
    const svgBox=(cls,label)=>svg('svg',{viewBox:'0 0 100 100',class:cls,role:'img','aria-label':label});
    const scaled=points=>points.map(([x,y])=>`${6+x*88},${6+y*88}`).join(' ');
    // Track mini map: the session's best lap line (Library.track_outline) or the layout reference line.
    function trackThumb(card) {
      const box=node('span','','track-card-thumb'), points=card.outline.length>=2?card.outline:(card.configurations.find(config=>config.preview)?.preview.sectors.flat()||[]);
      if(points.length<2)return box;
      const drawing=svgBox('',t('Схема трассы {track}',{track:card.name||t('Без названия трека')}));
      drawing.append(svg('polyline',{points:scaled(points),fill:'none',stroke:'currentColor','stroke-width':4,'stroke-linecap':'round','stroke-linejoin':'round'}));
      drawing.append(svg('circle',{cx:6+points[0][0]*88,cy:6+points[0][1]*88,r:5,fill:'var(--a)'}));box.append(drawing);return box;
    }
    // Configuration mini map: the same sector colors as on the large map, and boundary points.
    function layoutThumb(config) {
      const box=node('span','','track-config-thumb'), preview=config.preview;
      if(!preview?.sectors?.length)return box;
      const drawing=svgBox('',t('Секторы конфигурации {name}',{name:config.name}));
      preview.sectors.forEach((points,index)=>drawing.append(svg('polyline',{points:scaled(points),fill:'none',stroke:colors[index%colors.length],'stroke-width':6,'stroke-linecap':'round','stroke-linejoin':'round'})));
      preview.sectors.slice(1).forEach(points=>drawing.append(svg('circle',{cx:6+points[0][0]*88,cy:6+points[0][1]*88,r:6,fill:'#fff',stroke:'#121113','stroke-width':2})));
      box.append(drawing);return box;
    }
    function renderCatalog() {
      const host=$('trackConfigurationList'), duplicates=duplicateTrackIds(tracks), cards=trackCards(tracks,allSessions());host.replaceChildren();
      if(!cards.length){host.append(node('p',t('Трасс пока нет. Импортируй запись или скачай её с прибора.'),'small muted'));return;}
      for(const card of cards) {
        const ready=card.sessions.filter(session=>session.status==='ready'), name=card.name||t('Без названия трека');
        const group=node('section','','track-card');if(createTrack!==null&&!configuration&&trackKey(createTrack)===trackKey(card.name)&&!card.key.startsWith('track:'))group.classList.add('active');
        const head=node('div','','track-card-head'), copy=node('div','','track-card-copy');
        copy.append(node('h3',name),node('small',[t('сессий: {count}',{count:card.sessions.length}),card.configurations.length?t('конфигураций: {count}',{count:card.configurations.length}):''].filter(Boolean).join(' · '),'muted'));
        head.append(trackThumb(card),copy);group.append(head);
        if(card.track&&duplicates.has(card.track.id))group.append(node('p',t('Есть другая трасса с таким же названием.'),'small sector-caution track-duplicate'));
        for(const config of card.configurations) {
          const item=link('','#tracks'+(sourceId?'&source='+encodeURIComponent(sourceId):'')+'&configuration='+config.id,'track-config-link'), text=node('span','','track-config-copy');
          text.append(node('strong',config.name),node('small',[directionName(config.direction),t('Версия {number}',{number:config.version_number}),t('сессий: {count}',{count:config.bound_session_count||0})].join(' · '),'muted'));
          item.append(layoutThumb(config),text);if(configuration?.id===config.id)item.setAttribute('aria-current','true');group.append(item);
        }
        if(!card.configurations.length)group.append(node('p',t('Разметки секторов пока нет.'),'small muted track-card-empty'));
        // A new layout from a track card: the reference recording is chosen only among sessions of this track.
        if(ready.length&&!card.key.startsWith('track:')) {
          const add=button(card.configurations.length?'+ Конфигурация':'Создать разметку',()=>{location.hash=createTrackHash(card.name,sourceId,Date.now());},'track-add-configuration');
          add.dataset.track=card.name;group.append(add);
        }
        host.append(group);
      }
    }
    function sourceChoice(selectedId, trackName) {
      const select=node('select');select.id='trackSourceSession';
      const ready=allSessions().filter(item=>item.status==='ready'&&(trackName==null||trackKey(item.track_display||item.track)===trackKey(trackName)))
        .sort((a,b)=>(b.recording_sort_key||'').localeCompare(a.recording_sort_key||''));
      // For its own track the reference is the latest session with full laps; the general list (without a track) starts with a hint.
      // A source session of another track (a form from another track's card) is not selected: it is not in the list.
      const own=ready.length&&!ready.some(item=>(item.id||item.session_id)===selectedId)?'':selectedId;
      const latest=ready.find(item=>item.full_lap_count>0)||ready[0], preferred=own||(trackName!=null&&latest?latest.id||latest.session_id:'');
      if(!preferred)select.append(option(t('Выбери опорную сессию'),''));
      for(const session of ready)select.append(option([trackName==null?session.track_display||session.track:'',session.configuration,session.date,session.start_time,session.source_name].filter(Boolean).join(' · '),session.id||session.session_id));
      select.value=preferred;return select;
    }
    function refreshSources() {if(!$('tracksScreen').hidden&&!busy)renderCatalog();const select=$('trackSourceSession');if(!select||select.disabled)return;const value=select.value||sourceId, fresh=sourceChoice(value,createTrack??undefined);select.replaceChildren(...fresh.children);select.value=value;if($('trackSourceEmpty'))$('trackSourceEmpty').hidden=!!select.value||select.options.length>1;}
    // Without a selected configuration there is a short hint on the right, not a form with a choice from all sessions.
    function showOverview() {
      const host=$('trackEditor');host.replaceChildren();configuration=null;draft=null;dirty=false;createTrack=null;renderCatalog();
      host.append(node('h2',t('Секторы трасс'),'track-create-title'),node('p',t('Выбери конфигурацию слева, чтобы изменить разметку, или создай разметку в карточке трассы.'),'small muted track-create-hint'));
    }
    function showCreate(token, trackName) {
      const host=$('trackEditor');host.replaceChildren();configuration=null;draft=null;dirty=false;
      if(trackName===undefined&&sourceId){const session=allSessions().find(row=>(row.id||row.session_id)===sourceId);trackName=session?session.track_display||session.track||'':undefined;}
      createTrack=trackName??null;renderCatalog();
      host.append(node('h2',t('Новая конфигурация'),'track-create-title'));
      if(trackName!=null)host.append(node('p',trackName||t('Без названия трека'),'track-create-track'));
      host.append(node('p',t(trackName!=null?'Опорная линия строится по лучшему полному кругу выбранной записи. Нужны полный круг и достоверный GPS.':'Выбери запись с полным кругом и достоверным GPS. Название само по себе не подтверждает совпадение трассы.'),'small muted track-create-hint'));
      // The creation form is a narrow column: the select does not stretch over the whole panel, the button and link are on one line.
      const form=node('div','','track-create');host.append(form);
      if(sourceId&&tracks.some(track=>track.configurations.length)) {
        const select=node('select');select.id='trackBindConfiguration';select.append(option(t('Выбрать существующую конфигурацию'),''));
        for(const track of tracks)for(const config of track.configurations)select.append(option(configName(config),config.id));
        form.append(field('Существующая конфигурация',select));select.onchange=()=>{if(select.value)location.hash=configureURL(sourceId,select.value);};
      }
      // Without a reference session the button leads to the selection; if there are no ready sessions, it suggests adding a recording first.
      const source=sourceChoice(sourceId,trackName), start=button('Создать черновик',()=>{
        if(source.value){loadReference(source.value,token);return;}
        if(source.options.length>1)nudge(source,t('Сначала выбери опорную сессию.'),$('tracksStatus'));
        else nudge(empty,t('Для разметки нужна сессия с готовым анализом. Импортируй запись или скачай её с прибора.'),$('tracksStatus'));
      },'primary');start.id='trackCreateDraft';
      const empty=link('Перейти к импорту записей','#library','small');empty.id='trackSourceEmpty';empty.hidden=!!source.value||source.options.length>1;
      const actions=node('div','','button-row track-create-actions');actions.append(start,empty);
      form.append(field('Опорная сессия',source),actions);
    }
    // Session reference lap → draft. `keep` — track, name and direction that stay when the
    // reference session is changed in the editor itself. Returns an error text or an empty string.
    async function loadReference(id,token,keep=null) {
      if(!id)return '';
      if($('trackCreateDraft'))$('trackCreateDraft').disabled=true;
      if($('trackSourceSession'))$('trackSourceSession').disabled=true;
      $('tracksStatus').textContent=t('Подготовка опорного круга…');
      try {const data=await api('sessions/'+id+'/sector-reference');if(token!==editorEpoch)return '';
        const session=allSessions().find(row=>sessionKey(row)===id), trackName=sessionTrack(session), existing=trackForName(tracks,trackName);
        if(createTrack===null&&session)createTrack=trackName;
        // A track with the same name is selected right away: a new one — only by explicit choice.
        const defaults={track_name:existing?.name||trackName,track_id:existing?.id||'',direction:'as_recorded',
          name:uniqueConfigurationName(session?.configuration||t('Основная конфигурация'),(existing?.configurations||[]).map(config=>config.name))};
        // An untouched draft is not counted as an unsaved edit: it can be opened again with the same action.
        draft={...data,...(keep||defaults),session_id:id};activeGate=0;dirty=!!keep;renderEditor();$('tracksStatus').textContent='';return '';
      }catch(error){
        if(token!==editorEpoch)return '';
        $('tracksStatus').textContent=error.message;if($('trackCreateDraft'))$('trackCreateDraft').disabled=false;
        const select=$('trackSourceSession');if(select){select.disabled=false;if(draft?.session_id)select.value=draft.session_id;}
        return error.message;
      }
    }
    async function selectConfiguration(id,token) {
      const data=await api('track-configurations/'+id);if(token!==editorEpoch)return;
      configuration=data.configuration;createTrack=null;draft={...structuredClone(data.version),track_name:configuration.track_name,name:configuration.name,direction:configuration.direction};dirty=false;activeGate=0;renderCatalog();renderEditor();
    }
    function renderEditor() {
      if(!draft)return;
      const host=$('trackEditor');host.replaceChildren();
      const title=node('div','','panel-head');title.append(node('h2',configuration?configName(configuration):t('Новая конфигурация')),node('span',configuration?t('Версия {number}',{number:draft.number}):t('Несохранённый черновик'),'small muted'));host.append(title);
      if(!configuration) {
        // The draft opens right away, without a settings form: everything is filled in. In view — the track, reference lap and
        // configuration name; the track choice, direction and reference session are in the collapsed block below.
        const session=allSessions().find(row=>sessionKey(row)===draft.session_id), trackLabel=node('p',draft.track_name||t('Без названия трека'),'track-create-track');
        trackLabel.id='trackDraftTrack';host.append(trackLabel);
        const lap=String(draft.source_lap_id||'').split(':').pop(), when=session?[session.date,session.start_time].filter(Boolean).join(' ')||session.source_name||'':'';
        if(lap)host.append(node('p',t(when?'Опорный круг — лучший пригодный: круг {lap}, сессия {session}.':'Опорный круг — лучший пригодный: круг {lap}.',{lap,session:when}),'small muted track-draft-reference'));
        const name=node('input');name.id='trackDraftConfiguration';name.maxLength=160;name.required=true;name.value=draft.name;name.oninput=()=>{draft.name=name.value;dirty=true;};
        const nameField=field('Название конфигурации',name);nameField.classList.add('track-draft-name');host.append(nameField);
        // The track already has a layout — links to it: from a session it can be applied instead of creating a new one.
        const known=tracks.find(item=>item.id===draft.track_id)||trackForName(tracks,draft.track_name);
        if(known?.configurations?.length) {
          const hint=node('p','','small muted track-draft-existing');hint.id='trackDraftExisting';
          hint.append(node('span',t(sourceId?'Вместо новой разметки можно применить к этой сессии существующую:':'У этой трассы уже есть разметка:')+' '));
          known.configurations.forEach((config,index)=>{const item=node('a',config.name);item.href=sourceId?configureURL(sourceId,config.id):'#tracks&configuration='+config.id;if(index)hint.append(node('span',', '));hint.append(item);});
          host.append(hint);
        }
        const more=node('details','','track-draft-more');more.open=draftMoreOpen;more.ontoggle=()=>{draftMoreOpen=more.open;};
        more.append(node('summary',t('Трасса, направление и опорная сессия')));
        const fields=node('div','','track-config-fields'), track=node('input'), direction=node('select'), chooseTrack=node('select');
        track.id='trackDraftName';track.maxLength=160;track.value=draft.track_name;
        chooseTrack.append(option(t('Новая трасса'),''));for(const item of tracks)chooseTrack.append(option(item.name,item.id));chooseTrack.value=draft.track_id||'';track.disabled=!!chooseTrack.value;
        chooseTrack.onchange=()=>{draft.track_id=chooseTrack.value;track.disabled=!!chooseTrack.value;if(chooseTrack.value){draft.track_name=tracks.find(row=>row.id===chooseTrack.value).name;track.value=draft.track_name;}trackLabel.textContent=draft.track_name||t('Без названия трека');dirty=true;};
        track.oninput=()=>{draft.track_name=track.value;trackLabel.textContent=draft.track_name||t('Без названия трека');dirty=true;};
        for(const value of ['as_recorded','clockwise','counterclockwise'])direction.append(option(directionName(value),value));direction.value=draft.direction;direction.onchange=()=>{draft.direction=direction.value;dirty=true;};
        const source=sourceChoice(draft.session_id,createTrack??undefined);
        source.onchange=()=>{if(source.value&&source.value!==draft.session_id)loadReference(source.value,editorEpoch,{track_name:draft.track_name,track_id:draft.track_id,name:draft.name,direction:draft.direction});};
        fields.append(field('Трасса',chooseTrack),field('Название трассы',track),field('Направление',direction),field('Опорная сессия',source));
        more.append(fields,node('p',t('Другая опорная сессия заменит линию трассы и вернёт границы к равным частям.'),'small muted'));host.append(more);
      }
      host.append(node('p',t('Старт/финиш зафиксирован по записи. Перетащи границы по траектории или используй точные настройки ниже.'),'small muted'));
      const layout=node('div','','track-editor-layout'), map=node('div','','sector-map');map.id='sectorMap';const tools=node('div','','sector-gate-tools');tools.id='sectorGateTools';layout.append(map,tools);host.append(layout);
      const count=node('select');count.id='sectorCount';for(let number=2;number<=6;number++)count.append(option(String(number),number));count.value=draft.gates.length+1;
      count.onchange=()=>{draft.gates=defaultGates(draft.reference,Number(count.value),draft.gates[0]?.width_m||24);draft.sector_names=Array.from({length:Number(count.value)},(_,i)=>'S'+(i+1));activeGate=0;dirty=true;renderMap();renderGateTools();};
      host.append(field('Количество секторов',count));
      const scope=configuration?t('Новая версия потребует пересчёта в {count} привязанных сессиях. Закреплённые версии сохранятся.',{count:configuration.following_session_count??configuration.bound_session_count??0}):t(bindsSource()?'После сохранения разметка будет применена к этой сессии.':'Разметка сохранится локально. Сессии можно привязать позже.');
      host.append(node('p',scope,'small muted'),node('p',t('Равные части — только предложение. Результаты изменятся после сохранения.'),'small muted'));
      const actions=node('div','','button-row'), save=button('Сохранить разметку',saveDraft,'primary');save.id='saveTrackSectors';save.disabled=busy;
      const cancel=button('Отмена',cancelEditor);cancel.id='trackCancelDraft';actions.append(save,cancel);
      if(sourceId&&configuration){const bind=button('Применить к этой сессии',bindConfiguration);bind.id='trackBindSession';actions.append(bind);}if(sourceId&&configuration)actions.append(link('К сессии и пересчёту',returnLink(),'button'));host.append(actions);
      if(configuration) {
        // Moving to another track and merging configurations are removed from the UI (the API remains): only deletion here.
        const manage=node('details','','track-manage'), row=node('div','','button-row');manage.append(node('summary',t('Управление конфигурацией')));
        const remove=button('Удалить конфигурацию',openDelete);remove.id='trackDeleteConfiguration';
        row.append(remove);manage.append(row);host.append(manage);
      }
      const status=node('p','','warning');status.id='trackEditorStatus';status.setAttribute('role','status');host.append(status);renderMap();renderGateTools();loadBraking();
    }
    // "Cancel" leaves the editor via a URL (see cancelEditorHash): the router opens the right screen,
    // and replace leaves no cancelled draft URL in history (on "Back" it would open again).
    function cancelEditor() {
      if(busy)return;
      dirty=false;editorEpoch++;
      location.replace(cancelEditorHash({hash:location.hash,sourceId,now:Date.now()}));
    }
    // A new layout is bound to the source session only if it belongs to the draft's track
    // (a card of another track, opened from a session, does not touch it).
    function bindsSource() {
      if(!sourceId||configuration)return false;
      const session=allSessions().find(row=>sessionKey(row)===sourceId);
      return !session||createTrack==null||trackKey(sessionTrack(session))===trackKey(createTrack);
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
      const toggle=node('div');toggle.id='sectorBrakingToggle';host.append(toggle);renderBrakingToggle();
    }
    // Braking markers of the track's best lap are only landmarks for boundaries: they are not saved and do not affect times.
    async function loadBraking() {
      const reference=draft?.reference;if(!reference)return;
      const key=JSON.stringify([trackKey(draft.track_name),reference.origin,reference.points.length,reference.length_m]);
      if(braking.key===key)return;
      braking={key,data:null};renderBrakingToggle();
      try {
        const data=await api('tracks/braking-markers',{track_name:draft.track_name||'',reference:{origin:reference.origin,points:reference.points}});
        if(braking.key!==key||!draft)return;
        braking.data=data;renderMap();renderBrakingToggle();
      }catch(_){if(braking.key===key){braking.data={lap:null,markers:[]};renderBrakingToggle();}}
    }
    function renderBrakingToggle() {
      const host=$('sectorBrakingToggle');if(!host)return;host.replaceChildren();host.className='sector-braking';
      const data=braking.data;
      if(!data){host.append(node('p',t('Ищем торможения лучшего круга…'),'small muted'));return;}
      if(!data.lap){host.append(node('p',t('Нет круга этой трассы, совпадающего с опорной линией, — маркеров торможения нет.'),'small muted'));return;}
      const label=node('label','','check-label'), check=node('input'), copy=node('span');check.type='checkbox';check.id='sectorBrakingMarkers';check.checked=showBraking;
      check.onchange=()=>{showBraking=check.checked;try{global.localStorage.setItem(brakingKey,showBraking?'on':'off');}catch(_){}renderMap();};
      const mark=node('span','','sector-braking-mark');mark.setAttribute('aria-hidden','true');
      copy.append(node('span',t('Торможения лучшего круга')),node('small',[data.lap.time,t('круг {number}',{number:data.lap.lap}),[data.lap.date,data.lap.start_time].filter(Boolean).join(' ')].filter(Boolean).join(' · '),'muted'));
      label.append(check,mark,copy);host.append(label);
      if(!data.markers.length)host.append(node('p',t('На этом круге торможений не найдено.'),'small muted'));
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
      if(showBraking&&braking.data?.markers?.length) {
        const marks=svg('g',{class:'sector-braking-markers','aria-hidden':'true'});
        for(const marker of braking.data.markers) {
          // Like the lap A marker in the analysis: a triangle on the left along the direction of travel, its apex touches the edge of the colored
          // sector line (half-width 2 + stroke), the base is away from the line. In SVG the Y axis points down: the left normal is (dy, −dx).
          const {center,tangent}=pointAt(reference,marker.position_m),p=project(center),dx=tangent[0],dy=-tangent[1],nx=dy,ny=-dx;
          const tip=[p[0]+3*nx,p[1]+3*ny],base=[tip[0]+11*nx,tip[1]+11*ny];
          marks.append(svg('path',{d:`M ${tip[0]} ${tip[1]} L ${base[0]+5.5*dx} ${base[1]+5.5*dy} L ${base[0]-5.5*dx} ${base[1]-5.5*dy} Z`,fill:'#ff747c',stroke:'#121113','stroke-width':2,'stroke-linejoin':'round'}));
        }
        drawing.append(marks);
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
    // Editor status line: errors and warnings in red (`warning`), progress and success neutral.
    function editorStatus(message,kind) {
      const status=$('trackEditorStatus');if(!status)return;
      status.className=kind==='success'?'editor-status success':kind==='progress'?'editor-status muted':'warning';status.textContent=message;
    }
    async function saveDraft() {
      if(busy)return;
      const invalid=[...$('trackEditor').querySelectorAll('input')].find(input=>!input.checkValidity());if(invalid){invalid.reportValidity();return;}
      setEditorBusy(true);$('saveTrackSectors').disabled=true;editorStatus(t('Сохранение разметки…'),'progress');
      const token=editorEpoch, existing=!!configuration, body={reference:draft.reference,gates:draft.gates.map(({position_m,width_m,angle_deg})=>({position_m,width_m,angle_deg})),sector_names:draft.sector_names};
      try {
        let data;
        if(configuration)data=await api('track-configurations/'+configuration.id+'/versions',{...body,base_version_id:draft.id});
        else data=await api('track-configurations',{...body,...(draft.track_id?{track_id:draft.track_id}:{track_name:draft.track_name}),name:draft.name,direction:draft.direction,...(bindsSource()?{session_id:sourceId}:{})});
        if(token!==editorEpoch)return;
        dirty=false;configuration=data.configuration;draft={...structuredClone(data.version),track_name:configuration.track_name,name:configuration.name,direction:configuration.direction};
        tracks=(await api('tracks')).tracks;if(token!==editorEpoch)return;renderCatalog();renderEditor();
        // A new version of an existing configuration: immediately ask about recalculating the sessions that follow the current version.
        if(existing&&configuration.following_session_count>0)renderRecalcPrompt(configuration,draft.number);
        else editorStatus(t(existing?'Разметка сохранена.':'Разметка сохранена. Запусти пересчёт на странице сессии.'),'success');
      }catch(error){if(token===editorEpoch)editorStatus(error.message);}finally{if(token===editorEpoch){setEditorBusy(false);$('saveTrackSectors').disabled=false;}}
    }
    // A badge at the bottom right over any screen: the progress of recalculating all of the configuration's sessions from the polled jobs.
    function startRecalcToast(config,jobs) {
      clearTimeout(recalcHideTimer);
      recalcBatch={ids:jobs.map(job=>job.id),name:configName(config),finished:false};
      if(!recalcBatch.ids.length){hideRecalcToast();return;}
      renderRecalcToast(jobs);
    }
    function hideRecalcToast(){clearTimeout(recalcHideTimer);recalcBatch=null;const toast=$('sectorRecalcToast');if(toast)toast.hidden=true;}
    function renderRecalcToast(jobs) {
      let toast=$('sectorRecalcToast');
      if(!toast){toast=node('div','','recalc-toast');toast.id='sectorRecalcToast';toast.setAttribute('role','status');document.body.append(toast);}
      const model=recalcToastModel(recalcBatch.ids,jobs), finished=model.state!=='running';
      toast.className='recalc-toast '+model.state;
      const head=node('div','','download-toast-head');
      head.append(node('strong',t(model.state==='running'?'Пересчёт секторов в сессиях':model.state==='done'?'Секторы пересчитаны':'Пересчёт завершён с ошибками')));
      if(finished){const close=button('×',hideRecalcToast,'download-toast-close');close.setAttribute('aria-label',t('Закрыть'));close.id='sectorRecalcToastClose';head.append(close);}
      const parts=[head,node('p',recalcBatch.name,'small muted'),node('p',t('Сессий: {done} из {total}',{done:model.done,total:model.total}))];
      if(!finished){const bar=node('progress');bar.max=1;bar.value=model.fraction;bar.setAttribute('aria-label',t('Ход пересчёта секторов'));parts.push(bar);}
      for(const job of model.failed) {
        const session=getSessions().find(row=>(row.id||row.session_id)===job.session_id), label=session?[session.track_display||session.track,session.date,session.start_time].filter(Boolean).join(' · '):job.session_id;
        parts.push(node('p',t('Не удалось: {session}',{session:label})+(job.error?.message?' — '+t(job.error.message):''),'download-toast-error small'));
      }
      toast.replaceChildren(...parts);toast.hidden=false;
      if(finished&&!recalcBatch.finished){recalcBatch.finished=true;if(model.state==='done')recalcHideTimer=setTimeout(hideRecalcToast,8000);}
    }
    function renderRecalcPrompt(config,number) {
      const following=config.following_session_count||0, pinned=Math.max(0,(config.bound_session_count||0)-following);
      const prompt=node('div','','sector-notice track-recalc-prompt');prompt.id='trackRecalcPrompt';prompt.setAttribute('role','status');
      const recalc=button('Пересчитать сессии',async()=>{
        recalc.disabled=later.disabled=true;
        try{const data=await api('track-configurations/'+config.id+'/recalculate',{});
          prompt.remove();startRecalcToast(config,data.jobs);}
        catch(error){prompt.replaceChildren(node('span',error.message));}
      },'primary'), later=button('Позже',()=>prompt.replaceChildren(node('span',t('Разметка сохранена. Пересчёт можно запустить позже на странице сессии.'))));
      recalc.id='trackRecalcAll';later.id='trackRecalcLater';
      const copy=node('span');copy.append(node('span',t('Версия {number} сохранена. Пересчитать секторы в сессиях этой конфигурации: {count}?',{number,count:following})));
      if(pinned)copy.append(node('small',t('Сессии с закреплённой версией ({count}) не меняются.',{count:pinned}),'muted'));
      prompt.append(copy,recalc,later);editorStatus('');$('saveTrackSectors').parentElement.after(prompt);
    }
    async function bindConfiguration() {
      if(dirty){editorStatus(t('Сначала сохрани или отмени изменения разметки.'));return;}
      if(busy)return;setEditorBusy(true);const token=editorEpoch;
      try{await api('sessions/'+sourceId+'/sectors',{configuration_id:configuration.id,version_id:null},'PUT');if(token!==editorEpoch)return;location.hash=returnLink();}catch(error){if(token===editorEpoch)editorStatus(error.message);}finally{if(token===editorEpoch)setEditorBusy(false);}
    }
    function sourceHash(){return '#tracks'+(sourceId?'&source='+encodeURIComponent(sourceId):'');}
    function openDelete() {
      if(dirty){editorStatus(t('Сначала сохрани или отмени изменения разметки.'));return;}
      if(busy||!configuration)return;
      const current=configuration, bound=current.bound_session_count||0, dialog=$('trackManageDialog'), confirm=$('trackManageConfirm');
      $('trackManageChoice').replaceChildren();$('trackManageStatus').textContent='';$('trackManageField').hidden=true;
      $('trackManageTitle').textContent=t('Удалить конфигурацию?');$('trackManageLabel').textContent='';
      $('trackManageText').textContent=t(bound?'Конфигурация «{name}» и все её версии будут удалены без возможности восстановления. Сессии ({count}) будут отвязаны: секторы в них пропадут до выбора другой разметки.':'Конфигурация «{name}» и все её версии будут удалены без возможности восстановления.',{name:configName(current),count:bound});
      confirm.textContent=t('Удалить');confirm.disabled=false;
      confirm.onclick=async()=>{
        confirm.disabled=true;$('trackManageStatus').textContent='';
        try{await api('track-configurations/'+current.id,{unbind_sessions:bound>0},'DELETE');}
        catch(error){$('trackManageStatus').textContent=error.message;confirm.disabled=false;return;}
        dialog.close();notice=t('Конфигурация удалена.');location.hash=sourceHash()+'&new='+Date.now();confirm.disabled=false;
      };
      dialog.showModal();
    }
    for(const [buttonId,dialogId] of [['sectorCancelLaps','sectorSelectionDialog'],['sectorCancelVersion','sectorVersionDialog'],['trackManageCancel','trackManageDialog']])$(buttonId).onclick=()=>$(dialogId).close();
    // The last sector API response of the current session — for the session page header (theoretical best); reading does not start a calculation.
    const sectors=()=>result?{sessionId,status:result.status,summary:result.summary||null,excludedLapIds:result.excluded_lap_ids||[],configurationId:result.configuration?.id||''}:null;
    return {open,refreshSources,loadSession,syncJobs,checkStartup,resetSession,renderSession,headers,cells,configureURL,get sectors(){return sectors();},get dirty(){return dirty;},get busy(){return busy;},discard(){dirty=false;editorEpoch++;},refreshLanguage(){renderStartupPrompt();renderSession();if(draft){renderCatalog();renderEditor();}},reason};
  }
  global.PhastaTracks={...helpers,create};
})(typeof window!=='undefined'?window:globalThis);

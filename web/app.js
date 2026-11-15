/* SPDX-License-Identifier: GPL-3.0-or-later */
(function (global) {
  'use strict';
  const I = global.LapScopeI18n || (typeof require !== 'undefined' ? require('./i18n.js') : null);
  const t = (key, params) => I.t(key,params), tr = I.tag;
  const sessionId = session => session.id || session.session_id;
  const trackName = session => session.track_display || session.track || t('Без названия трека');
  const sessionTitle = session => [trackName(session), session.start_time].filter(Boolean).join(' · ');
  const sessionDateLabel = session => [dateLabel(session.date), session.start_time].filter(Boolean).join(' · ');
  function matches(session, query, catalogs = {}) {
    return [session.track, session.track_display, session.configuration, session.date, session.start_time, session.source_name, metadataLabel(session),
      ...Object.values(session.attributes || {}),
      catalogs.karts?.find(entry=>entry.id===session.attributes?.kart_id)?.name,
      catalogs.tires?.find(entry=>entry.id===session.attributes?.tire_id)?.name].join(' ').toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
  }
  function viewerURL(ids, options = {}) {
    const parts = [...new Set(ids)].map(id => 'session=' + encodeURIComponent(id));
    if (parts.length === 1 && options.view === 'compare' && !options.externalPublication) parts.push('scope=track');
    for (const key of ['lapA','lapB','view','externalPublication','externalLap']) if (options[key]) parts.push(key + '=' + encodeURIComponent(options[key]));
    return '/viewer?' + parts.join('&');
  }
  function trackKey(session) { return JSON.stringify([trackName(session), session.configuration || '']); }
  function kartLabel(session, catalogs) {
    const a = session.attributes || {}, kart = catalogs.karts.find(entry => entry.id === a.kart_id);
    const model = kart?.name || ({rental:t('Прокатный'), sport:t('Спортивный')}[a.kart_type] || t('Не указан'));
    return [model, a.kart_number ? '№ ' + a.kart_number : ''].filter(Boolean).join(' · ');
  }
  function recordingDateKey(session) {
    if (Object.hasOwn(session, 'recording_sort_key')) return session.recording_sort_key || null;
    // Legacy metadata may contain ISO dates; ambiguous slash dates stay unknown.
    return /^\d{4}-\d{2}-\d{2}$/.test(session.date || '')
      ? session.date + 'T' + (session.start_time || session.hour || '00:00:00') : null;
  }
  function visibleSessionLaps(laps) {
    // Only the opening crossing/out lap is hidden. Keep full lap 1 and the final in lap.
    return laps.filter((lap, index) => index !== 0 || !['out', 'crossing'].includes(lap.type));
  }
  function timedFullLap(lap) {
    return lap.type === 'full' && lap.invalid !== true && Number.isFinite(lap.duration_ms) && lap.duration_ms > 0;
  }
  function lapTimeColor(lap, best) {
    if (!timedFullLap(lap) || !Number.isFinite(best)) return null;
    const delta = Math.max(0, lap.duration_ms - best);
    if (delta === 0) return '#baa7ff';
    const green = [113,208,131], yellow = [240,210,103], red = [244,121,109];
    const [from, to, ratio] = delta <= 500 ? [green,yellow,delta/500] : [yellow,red,Math.min(1,(delta-500)/1500)];
    return 'rgb(' + from.map((value,index) => Math.round(value+(to[index]-value)*ratio)).join(', ') + ')';
  }
  function metadataLabel(session) {
    const a = session.attributes || {};
    return [a.driver_name || session.driver_display, a.vehicle_name || session.vehicle_display, a.event_name || session.event_display].filter(Boolean).join(' · ');
  }
  function metadataPatch(rows) {
    return Object.fromEntries(rows.filter(row => row.apply).map(row => [row.key, row.value.trim()]));
  }
  function sortSessions(rows, column, direction, catalogs) {
    const values = {
      track: s => [trackName(s), s.configuration || ''].join(' · '),
      driver: s => s.attributes?.driver_name || s.driver_display || null,
      date: recordingDateKey,
      best: s => s.best_full_lap?.duration_ms,
      laps: s => s.lap_count ?? s.full_lap_count,
      kart: s => kartLabel(s, catalogs),
      imported: s => s.imported_at ?? s.created,
    };
    const collator = new Intl.Collator(I.locale, {numeric:true, sensitivity:'base'});
    const value = values[column];
    return [...rows].sort((a, b) => {
      const x = value(a), y = value(b);
      if (x == null || y == null) return Number(x == null) - Number(y == null);
      return direction * (typeof x === 'number' ? x - y : collator.compare(x, y));
    });
  }
  function groupSessions(sessions) {
    const groups = new Map();
    for (const session of sortSessions(sessions, 'date', -1)) {
      const key = trackKey(session);
      if (!groups.has(key)) groups.set(key, {key, name:trackName(session), configuration:session.configuration || '', outline:session.track_outline || [], sessions:[]});
      const group = groups.get(key); group.sessions.push(session);
      if (!group.outline.length && session.track_outline?.length) group.outline = session.track_outline;
    }
    return [...groups.values()];
  }
  function deviceFileInfo(row, library) {
    const track = (row.track_name || row.track || '').trim().toLowerCase();
    const match = track && library.find(session =>
      [session.track, session.track_display, session.listing?.track_name].some(name => name?.trim().toLowerCase() === track)
      && outlinePoints(session.track_outline).length >= 2);
    const downloaded = library.some(session => {
      if (!(session.source_size > 0)) return false;
      const info = session.listing || {};
      if ((info.name || session.source_name) !== row.name || Number(info.size || session.source_size) !== Number(row.size)) return false;
      const comparable = (data, key) => data[key] != null && data[key] !== '';
      return ['date', 'hour', 'track_name', 'nlap', 'best'].every(key => {
        if (!comparable(info, key) || !comparable(row, key)) return true;
        if (key === 'nlap' || key === 'best') return Number(info[key]) === Number(row[key]);
        return String(info[key]).trim().toLowerCase() === String(row[key]).trim().toLowerCase();
      });
    });
    return {downloaded, outline: match?.track_outline};
  }
  function minutesSeconds(seconds) {
    return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2,'0');
  }
  function duration(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '—';
    const rounded = Math.round(ms), seconds = Math.floor(rounded / 1000);
    return minutesSeconds(seconds) + '.' + String(rounded % 1000).padStart(3,'0');
  }
  function lapProgress(laps) {
    return laps.filter(lap => timedFullLap(lap) && Number.isInteger(lap.lap))
      .map(lap => ({id:lap.id, lap:lap.lap, x:lap.lap, y:lap.duration_ms / 1000, duration_ms:lap.duration_ms, eligible:!!lap.eligible}))
      .sort((a,b) => a.x - b.x);
  }
  function progressionBounds(low, high) {
    if (String(low).trim()==='' || String(high).trim()==='') return null;
    const lower=Number(low), upper=Number(high);
    return Number.isFinite(lower) && Number.isFinite(upper) && lower>=0 && upper>lower && upper-lower>=0.000999999
      ? {low:lower, high:upper} : null;
  }
  function progressionScaleForSession(previous, sessionId) {
    return previous?.sessionId===sessionId ? previous : {sessionId,mode:'focus',bounds:null};
  }
  function progressionRange(points, scale={mode:'focus'}) {
    if (!points.length) return null;
    const times=points.map(point=>point.y), min=Math.min(...times), max=Math.max(...times);
    if(scale.mode==='manual' && scale.bounds) return {...scale.bounds};
    if(scale.mode==='all') {
      const pad=Math.max(0.1,(max-min)*0.05);
      return {low:Math.max(0,min-pad),high:max+pad};
    }
    return {low:min,high:min+2};
  }
  function progressionTicks(low, high) {
    const rough=(high-low)/4, power=10**Math.floor(Math.log10(rough));
    const step=[1,2,5,10].map(factor=>factor*power).find(value=>value>=rough);
    const ticks=[];
    for(let index=Math.ceil(low/step);index*step<=high+step*1e-9 && ticks.length<12;index++)ticks.push(Number((index*step).toPrecision(12)));
    return ticks;
  }
  function defaultComparisonLap(laps, referenceId) {
    const ranked = laps.filter(lap => lap.eligible && Number.isFinite(lap.duration_ms) && lap.duration_ms > 0)
      .sort((a,b) => a.duration_ms - b.duration_ms || a.lap - b.lap);
    const second = ranked[1];
    return second && second.id !== referenceId ? second : ranked.find(lap => lap.id !== referenceId);
  }
  function dateLabel(value) {
    if (!value) return '—';
    const raw=String(value), slash=raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(.*)$/), iso=raw.match(/^(\d{4})-(\d{2})-(\d{2})(.*)$/);
    if (slash) {
      const first=Number(slash[1]),second=Number(slash[2]);
      if(first>12&&second<=12)return `${slash[1].padStart(2,'0')}.${slash[2].padStart(2,'0')}.${slash[3]}${slash[4]}`;
      if(second>12&&first<=12)return `${slash[2].padStart(2,'0')}.${slash[1].padStart(2,'0')}.${slash[3]}${slash[4]}`;
      return raw; // Device and imported files use different slash-date conventions.
    }
    if (iso) return `${iso[3]}.${iso[2]}.${iso[1]}${iso[4].replace('T',' ').replace(/Z$/,'')}`;
    return raw;
  }
  function deviceConnectionStep(wifi, knownHost, connectedHost) {
    if (connectedHost) return 'connected';
    if (knownHost) return 'connect'; // An explicit discovery/manual path also works when macOS hides SSID.
    return wifi?.powered && /^aim/i.test(wifi.ssid || '') ? 'discover' : 'wifi';
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = {deviceConnectionStep, deviceFileInfo, matches, viewerURL, trackKey, sortSessions, groupSessions, duration, lapProgress, dateLabel, sessionTitle, sessionDateLabel, defaultComparisonLap, recordingDateKey, visibleSessionLaps, lapTimeColor, metadataLabel, metadataPatch, progressionBounds, progressionScaleForSession, progressionRange, progressionTicks};
  if (typeof document === 'undefined') return;
  const $ = id => document.getElementById(id), selected = new Set();
  const stateKey = 'lapscope-library-ui-v1';
  let saved = {};
  try { saved = JSON.parse(sessionStorage.getItem(stateKey) || '{}'); } catch (_) { /* Storage is optional. */ }
  let sessions = [], jobs = [], catalogs = {karts:[],tires:[]}, deviceFiles = [], listedHost = '', polling = false;
  let sessionSignature = '', jobSignature = '', screen = 'library', currentId = '', detail = null, currentLap = '', filter = saved.filter || '';
  let progressionScale={sessionId:'',mode:'focus',bounds:null}, progressionDraft=false;
  let wifiState = null, wifiRequest = null, networkRefreshing = false, deviceEpoch = 0, knownDevices = [];
  let bSelectionExplicit = false, bSelectionSession = '';
  let sortColumn = 'date', sortDirection = -1, deleteId = '';
  let generation = 0, detailSignature = '', editorDirty = false, catalogKind = '', loaded = false, deviceBusy = false, pendingDeviceRequests = 0;
  let libraryScroll = Number(saved.libraryScroll) || 0, previousHash = '#library', requestedLap = '', hasRouted = false, restoreLibraryScroll = true, catalogGeneration = 0, pendingDestination = '', networkData = null, networkError = null;
  const labels = {queued:t('В очереди'),running:t('Выполняется'),completed:t('Готово'),succeeded:t('Готово'),failed:t('Ошибка'),cancelled:t('Отменено'),cancelling:t('Отмена…'),interrupted:t('Прервано')};
  const statuses = {ready:t('Готово к анализу'),analyzing:t('Анализируется…'),failed:t('Ошибка анализа'),imported:t('Ожидает анализа'),interrupted:t('Анализ прерван')};
  const active = job => ['queued','running','pending','cancelling'].includes(job.status);
  const text = (tag, value, className) => { const node = document.createElement(tag); node.textContent = value; if (className) node.className = className; return node; };
  const button = (value, handler, className) => { const node = text('button', value, className); node.type='button'; node.addEventListener('click',handler); return node; };
  const svg = (tag, attrs = {}, content) => { const node = document.createElementNS('http://www.w3.org/2000/svg',tag); for (const [key,value] of Object.entries(attrs)) node.setAttribute(key,String(value)); if (content !== undefined) node.textContent=content; return node; };
  function diagnostic(value) {
    const message=value?.message || String(value || '');
    if(I.language!=='en' || !/[А-Яа-яЁё]/.test(message)) return message;
    const normalized=message.replace(/^'(.*)'$/, '$1'), translated=t(normalized);
    if(translated!==normalized)return translated;
    for(const prefix of ['Копирование: ','Анализ: ','Повторный анализ: ','Некорректное значение атрибута: ','Заезд отсутствует в свежем списке: ','SHA-256 не совпадает с манифестом '])if(message.startsWith(prefix))return t(prefix)+message.slice(prefix.length);
    if(message.startsWith('Неполный круг: '))return message.endsWith('out')?'Out lap':message.endsWith('in')?'In lap':'Incomplete lap';
    return 'Analysis or device operation unavailable. Original diagnostic: '+message;
  }
  function report(error) { $('message').textContent = diagnostic(error); }
  function clearReport() { $('message').textContent=''; }
  function remember() { try { sessionStorage.setItem(stateKey,JSON.stringify({filter,search:$('search').value,libraryScroll,currentId,currentLap})); } catch (_) { /* The app remains usable without web storage. */ } }
  function importedLabel(session) { const value=session.imported_at ?? session.created; return Number.isFinite(value) ? new Date(value*1000).toLocaleString(I.locale,{day:'2-digit',month:'2-digit',year:'2-digit',hour:'2-digit',minute:'2-digit'}) : '—'; }
  async function api(path, body, method) {
    const response = await fetch('/api/v1/' + path, {credentials:'same-origin', method:method || (body ? 'POST' : 'GET'), ...(body ? {headers:{'Content-Type':'application/json'},body:JSON.stringify(body)} : {})});
    const result = await response.json();
    if (!response.ok) throw new Error(diagnostic(result.error?.message || result.message || t('Ошибка ') + response.status));
    return result;
  }
  const tracksUI=global.PhastaTracks.create({api,t,duration,getSessions:()=>sessions,onResults:()=>{if(screen==='session'&&detail)renderLaps();},report});
  function native(command, extra = {}) {
    if (!global.webkit?.messageHandlers?.native) throw new Error(t('Для импорта и экспорта открой Phasta.app.'));
    global.webkit.messageHandlers.native.postMessage({command,...extra});
  }
  function outlinePoints(outline) {
    return Array.isArray(outline) ? outline.filter(p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite)) : [];
  }
  function thumbnail(outline, name) {
    const node=text('span','','track-thumb');
    const points=outlinePoints(outline);
    if (points.length < 2) { node.append(text('span',t('Схема недоступна'),'no-outline')); return node; }
    const drawing=svg('svg',{viewBox:'0 0 100 100',role:'img','aria-label':t('Схема конфигурации: ')+name});
    drawing.append(svg('polyline',{points:points.map(([x,y])=>`${5+x*90},${5+y*90}`).join(' '),fill:'none',stroke:'currentColor','stroke-width':3,'stroke-linecap':'round','stroke-linejoin':'round'}));
    drawing.append(svg('circle',{cx:5+points[0][0]*90,cy:5+points[0][1]*90,r:3,fill:'var(--a)'})); node.append(drawing); return node;
  }
  function circuitDrawing(session) {
    const figure = text('div', '', 'circuit-drawing');
    figure.append(text('span', t('Схема трассы'), 'figure-label'));
    const points = outlinePoints(session.track_outline);
    if (points.length < 2) {
      figure.append(text('span', t('Схема недоступна'), 'muted'));
      return figure;
    }
    // Rotate the recorded outline together with its start marker to fit the wide card.
    const road = points.map(([x, y]) => [y * 200, -x * 200]);
    const xs = road.map(p => p[0]), ys = road.map(p => p[1]);
    const box = [Math.min(...xs)-10, Math.min(...ys)-10, Math.max(...xs)-Math.min(...xs)+20, Math.max(...ys)-Math.min(...ys)+20];
    const drawing = svg('svg', {viewBox:box.join(' '), role:'img', 'aria-label':t('Схема конфигурации: ')+trackName(session)});
    const path = road.map(p => p.join(',')).join(' ');
    for (const [width, color] of [[7, '#53675a'], [5.5, '#19271e'], [1.3, '#97cda0']]) {
      drawing.append(svg('polyline', {points:path, fill:'none', stroke:color, 'stroke-width':width, 'stroke-linejoin':'round', 'stroke-linecap':'round'}));
    }
    drawing.append(svg('circle', {cx:road[0][0], cy:road[0][1], r:3.5, fill:'#eeeef0', stroke:'#121113', 'stroke-width':1.5}));
    figure.append(drawing, text('span', t('Старт / финиш'), 'start-legend'));
    return figure;
  }

  function paceDrawing(laps) {
    const figure = text('div', '', 'pace-drawing');
    figure.append(text('span', t('Темп по кругам'), 'figure-label'));
    const full = laps.filter(lap => Number.isFinite(lap.duration_ms) && lap.duration_ms > 0);
    if (!full.length) {
      figure.append(text('span', t('Нет полных кругов'), 'muted'));
      return figure;
    }
    const times = full.map(lap => lap.duration_ms);
    const low = Math.min(...times), high = Math.max(...times);
    const x = lap => 4 + (lap - full[0].lap) / Math.max(1, full.at(-1).lap - full[0].lap) * 172;
    const y = time => 8 + (high - time) / Math.max(1, high - low) * 44;
    const chart = svg('svg', {viewBox:'0 0 232 67', role:'img', 'aria-label':t('Темп по кругам')});
    for (const lineY of [8, 30, 52]) chart.append(svg('line', {x1:4, x2:176, y1:lineY, y2:lineY, stroke:'var(--line)', 'stroke-dasharray':'2 3'}));
    const line = full.map(lap => [x(lap.lap), y(lap.duration_ms)].join(',')).join(' ');
    chart.append(svg('polygon', {points:'4,60 '+line+' '+x(full.at(-1).lap)+',60', fill:'#baa7ff', opacity:0.07}),
      svg('polyline', {points:line, fill:'none', stroke:'var(--b)', 'stroke-width':1.6, 'stroke-linejoin':'round'}));
    const best = full[times.indexOf(low)];
    chart.append(svg('circle', {cx:x(best.lap), cy:y(low), r:3, fill:'var(--b)'}));
    for (const ms of new Set([high,low])) chart.append(svg('text', {x:232, y:y(ms)+3, 'text-anchor':'end'}, duration(ms)));
    const limits = text('div', '', 'pace-limits');
    limits.append(text('span', t('Круг')+' '+full[0].lap), text('span', t('Круг')+' '+full.at(-1).lap));
    figure.append(chart, limits);
    return figure;
  }

  function renderRecentSession(visible) {
    const card = $('recentSession'), session = visible.find(s => s.status === 'ready');
    card.hidden = !session;
    if (!session) return;
    const info = text('div', '', 'recent-info');
    const link = text('a', trackName(session), 'recent-title');
    link.href = '#session='+encodeURIComponent(sessionId(session));
    link.setAttribute('aria-label', t('Открыть сессию')+' · '+sessionTitle(session));
    const heading = text('h2', '');
    heading.append(link);
    const stats = text('dl', '', 'recent-stats');
    for (const [label, value] of [[t('Лучший круг'),session.best_full_lap?.time || duration(session.best_full_lap?.duration_ms)], [t('Полные круги'),session.full_lap_count ?? '—']]) {
      const pair = text('div', '');
      pair.append(text('dt',label),text('dd',String(value)));
      stats.append(pair);
    }
    if(metadataLabel(session)) info.append(text('p',metadataLabel(session),'session-people'));
    info.append(text('span', t('Последняя сессия по дате заезда'), 'figure-label'), heading, text('p', sessionDateLabel(session),'recent-date'), stats);
    card.replaceChildren(circuitDrawing(session), info, paceDrawing(session.lap_pace || []));
  }

  function renderTracks() {
    const groups=groupSessions(sessions);
    if (loaded && filter && !groups.some(group=>group.key===filter)) filter='';
    $('trackList').replaceChildren();
    const all=button(t('Все треки'),()=>{filter='';renderSessions();remember();},'track-filter'+(!filter?' active':'')); all.setAttribute('aria-pressed',String(!filter)); all.append(text('span',String(sessions.length),'count-pill')); $('trackList').append(all);
    for (const group of groups) {
      const node=button('',()=>{filter=group.key;renderSessions();remember();},'track-filter'+(filter===group.key?' active':''));
      node.setAttribute('aria-pressed',String(filter===group.key)); node.append(thumbnail(group.outline,group.name));
      const copy=text('span','','track-copy');copy.append(text('strong',group.name),text('small',group.configuration || ''));node.append(copy,text('span',String(group.sessions.length),'count-pill'));$('trackList').append(node);const configure=text('a',t('Секторы трассы'),'track-sector-entry');configure.href=tracksUI.configureURL(sessionId(group.sessions[0]));$('trackList').append(configure);
    }
  }
  function updateSelection() {
    $('selectionCount').textContent=selected.size?tr`Выбрано сессий: ${selected.size}`:t('Флажки — сравнение · строка — открыть сессию');
    const allReady = selected.size > 0 && sessions.every(s => !selected.has(sessionId(s)) || s.status === 'ready');
    $('compare').disabled=!allReady; $('export').disabled=!allReady; $('clearSelection').hidden=!selected.size;
    $('deleteSession').disabled=selected.size!==1;$('bulkEditSessions').disabled=!selected.size;
  }
  function renderSessions() {
    renderTracks();
    for (const id of selected) if (!sessions.some(s=>sessionId(s)===id&&s.status!=='analyzing')) selected.delete(id);
    const visible=sortSessions(sessions.filter(s=>(!filter||trackKey(s)===filter)&&matches(s,$('search').value,catalogs)), 'date', -1);
    renderRecentSession(visible);
    const group=groupSessions(sessions).find(g=>g.key===filter);
    $('libraryHeading').textContent=group ? group.name+(group.configuration?' · '+group.configuration:'') : t('Все треки');
    $('sessionCount').textContent=tr`${visible.length} из ${sessions.length} сессий`;
    $('libraryLoading').hidden=loaded; $('libraryEmpty').hidden=!loaded||sessions.length>0; $('noResults').hidden=!loaded||!sessions.length||!!visible.length;
    $('sessionTable').hidden=!visible.length;
    $('sessions').replaceChildren();
    for (const node of document.querySelectorAll('#sessionTable [data-sort]')) {
      const th = node.closest('th');
      if (node.dataset.sort === sortColumn) th.setAttribute('aria-sort', sortDirection > 0 ? 'ascending' : 'descending');
      else th.removeAttribute('aria-sort');
    }
    for (const session of sortSessions(visible, sortColumn, sortDirection, catalogs)) {
      const id=sessionId(session),row=text('tr','','session-row'+(selected.has(id)?' selected':''));row.dataset.sessionId=id;
      const cell=text('td',''),check=document.createElement('input');check.type='checkbox';check.checked=selected.has(id);check.disabled=session.status==='analyzing';check.setAttribute('aria-label',t('Выбрать сессию ')+session.source_name);cell.append(check);row.append(cell);
      check.addEventListener('change',()=>{if(check.checked)selected.add(id);else selected.delete(id);row.classList.toggle('selected',check.checked);updateSelection();});
      const name=text('td',''),identity=text('div','','track-cell'),copy=text('div','','session-track-copy');
      const trackLabel=[trackName(session),session.configuration].filter(Boolean).join(' · ');
      const track=text('strong',trackLabel),source=text('div',session.source_name||id,'session-source');
      track.title=trackLabel;source.title=source.textContent;copy.append(track,source);
      const vehicleEvent=[session.attributes?.vehicle_name||session.vehicle_display,session.attributes?.event_name||session.event_display].filter(Boolean).join(' · ');
      if(session.status!=='ready')copy.append(text('span',t(statuses[session.status]||session.status),'session-status'+(session.error?' job-error':'')));identity.append(copy);name.append(identity);row.append(name);
      const metadata=text('td','','session-metadata'),driver=text('div',session.attributes?.driver_name||session.driver_display||'—','session-driver');
      driver.title=driver.textContent;metadata.append(driver);
      if(vehicleEvent){const details=text('div',vehicleEvent,'session-vehicle-event muted');details.title=vehicleEvent;metadata.append(details);}
      row.append(metadata);
      const dateCell = text('td', dateLabel(session.date), 'num session-date');
      if (session.start_time) dateCell.append(text('small', session.start_time, 'muted'));
      row.append(dateCell);const best=session.best_full_lap;row.append(text('td',best?.time||duration(best?.duration_ms),'num'));row.append(text('td',String(session.lap_count??session.full_lap_count??'—'),'num'));row.append(text('td',kartLabel(session, catalogs)));row.append(text('td',importedLabel(session),'small muted'));
      const action=text('td',''),open=button('→',()=>openSession(id),'row-open');open.setAttribute('aria-label',t('Открыть сессию ')+session.source_name);action.append(open);row.append(action);
      row.addEventListener('click',event=>{if(event.target.closest('input,button,a,label'))return;openSession(id);});$('sessions').append(row);
    }
    updateSelection();
    if(loaded&&screen==='library'&&restoreLibraryScroll){restoreLibraryScroll=false;requestAnimationFrame(()=>global.scrollTo(0,libraryScroll));}
  }
  function openSession(id) { if(screen==='library')libraryScroll=global.scrollY; currentId=id;remember();location.hash='session='+encodeURIComponent(id); }
  function showScreen(value) {
    screen=value;document.querySelectorAll('[data-screen]').forEach(node=>node.hidden=node.dataset.screen!==value);
    if (value === 'device') { renderDeviceStep(); refreshDeviceNetwork(); if (listedHost) renderDeviceFiles(); }
    document.querySelectorAll('[data-nav]').forEach(node=>{const current=node.dataset.nav===(['session','details'].includes(value)?'library':value);if(current)node.setAttribute('aria-current','page');else node.removeAttribute('aria-current');});
    const title={library:t('Сессии'),session:t('Сессия'),details:t('Параметры сессии'),device:t('Устройство'),tracks:t('Трассы'),settings:t('Настройки')}[value];document.title='Phasta · '+title;
  }
  async function route() {
    const hash=location.hash||'#library';
    if(screen==='tracks'&&tracksUI.busy&&hash!==previousHash){history.replaceState(null,'',previousHash);report(t('Дождись сохранения разметки.'));return;}
    if (((screen==='details'&&editorDirty)||(screen==='tracks'&&tracksUI.dirty))&&hash!==previousHash) {
      pendingDestination=hash;history.replaceState(null,'',previousHash);$('unsavedDialog').showModal();return;
    }
    if(screen==='library'&&hasRouted)libraryScroll=global.scrollY;
    hasRouted=true;previousHash=hash;clearReport();
    const params=new URLSearchParams(hash.slice(1)), kind=params.has('session')?'session':params.has('details')?'details':'';
    if(kind){currentId=params.get(kind);requestedLap=params.get('lap')||'';showScreen(kind);global.scrollTo(0,0);if(kind==='details')await openEditor();else await loadSession();}
    else {generation++;showScreen(['device','settings','tracks'].includes(hash.slice(1).split('&')[0])?hash.slice(1).split('&')[0]:'library');if(screen==='library'){restoreLibraryScroll=true;renderSessions();}else {global.scrollTo(0,0);if(screen==='tracks')await tracksUI.open(params);}}
    const returnPath=params.get('return')||'';
    $('settingsReturn').hidden=screen!=='settings'||!/^\/viewer\?/.test(returnPath)||returnPath.includes('\\');
    $('settingsReturn').dataset.returnPath=$('settingsReturn').hidden?'':returnPath;
    remember();
  }
  function sessionInfo() { return sessions.find(s=>sessionId(s)===currentId); }
  function renderSessionHeader(session) {
    $('sessionIdentity').replaceChildren(thumbnail(session.track_outline,trackName(session)));
    const copy=text('div','');copy.append(text('p',t('СЕССИЯ · ')+dateLabel(session.date),'eyebrow'),text('h1',sessionTitle(session)),text('p',session.configuration||t('Конфигурация не указана'),'muted'));$('sessionIdentity').append(copy);
    const a=session.attributes||{},tire=catalogs.tires.find(t=>t.id===a.tire_id);
    $('sessionMeta').textContent=[metadataLabel(session),kartLabel(session, catalogs),(tire?.id==='rental-default'?t('Стандартная прокатная шина'):tire?.name)||t('Шины не указаны'),a.weather||t('Погода не указана')].filter(Boolean).join('  ·  ');
    $('sessionNotes').hidden=!a.notes;$('sessionNotes').textContent=a.notes||'';
    const best=session.best_full_lap;
    const lap=detail?.laps.find(item=>item.lap===best?.lap);
    const bestStat=text(lap?.eligible?'a':'div','','stat');
    bestStat.append(text('small',t('Лучший полный круг')),text('strong',best?.time||duration(best?.duration_ms)));
    if(lap?.eligible){
      bestStat.href=viewerURL([sessionId(session)],{lapA:lap.id,view:'single'});
      bestStat.title=t('Анализ круга ')+lap.lap;
    }else if(lap?.reason) bestStat.title=diagnostic(lap.reason);
    $('sessionStats').replaceChildren(bestStat);
    for(const [label,value] of [[t('Круги · всего / полных'),`${session.lap_count??detail?.laps?.length??'—'} / ${session.full_lap_count??'—'}`],[t('Доступно для анализа'),String(detail?.eligible_count??'—')],[t('Добавлено'),importedLabel(session)]]){const stat=text('div','','stat');stat.append(text('small',label),text('strong',value));$('sessionStats').append(stat);}
    $('reanalyze').disabled=session.status==='analyzing';
    $('editSession').disabled=false;
  }
  async function loadSession() {
    if(progressionScale.sessionId!==currentId){progressionScale=progressionScaleForSession(progressionScale,currentId);progressionDraft=false;$('progressionScaleError').textContent='';for(const id of ['progressionMin','progressionMax'])$(id).removeAttribute('aria-invalid');}
    if(bSelectionSession!==currentId){bSelectionSession=currentId;bSelectionExplicit=false;}
    const token=++generation;tracksUI.resetSession(currentId);detail=null;$('communityShare').disabled=true;$('lapContent').hidden=true;$('detailStatus').textContent=t('Загрузка сессии…');$('editSession').disabled=true;
    try {
      let session=sessionInfo();if(!session)session=(await api('sessions/'+encodeURIComponent(currentId))).session;
      if(token!==generation)return;
      renderSessionHeader(session);
      if(session.status!=='ready'){$('detailStatus').textContent=(t(statuses[session.status]||session.status))+(session.error?' · '+diagnostic(session.error):'');detailSignature=JSON.stringify(session);return;}
      const data=await api('sessions/'+encodeURIComponent(currentId)+'/laps');if(token!==generation)return;
      detail={...data,laps:data.laps.map(lap=>({...lap,id:lap.id||currentId+':'+lap.lap}))};
      const preferred=requestedLap||(saved.currentId===currentId?saved.currentLap:currentLap);
      currentLap=detail.laps.some(lap=>lap.id===preferred)?preferred:(detail.laps.find(lap=>lap.lap===session.best_full_lap?.lap&&lap.eligible)||detail.laps.find(lap=>lap.eligible)||detail.laps[0])?.id||'';
      $('detailStatus').textContent=(detail.warning?diagnostic(detail.warning):'')||(!detail.laps.length?t('В этой записи нет кругов.'):'');
      renderSessionHeader(session);$('communityShare').disabled=false;$('lapContent').hidden=false;renderLaps();detailSignature=JSON.stringify(session);tracksUI.loadSession(currentId);
    }catch(error){if(token===generation){$('detailStatus').textContent=diagnostic(error);report(error);}}
  }
  function selectLap(id) { requestedLap='';currentLap=id;saved.currentLap=id;saved.currentId=currentId;remember();renderLaps(); }
  function renderLaps() {
    if(!detail)return;
    const lap=detail.laps.find(item=>item.id===currentLap),best=Math.min(...detail.laps.filter(timedFullLap).map(l=>l.duration_ms));
    const previousB=$('lapB').value;$('lapB').replaceChildren();
    const eligible=detail.laps.filter(l=>l.eligible&&l.id!==currentLap);
    for(const other of eligible){const option=text('option',tr`Круг ${other.lap} · ${other.time||duration(other.duration_ms)}`);option.value=other.id;$('lapB').append(option);}
    if(bSelectionExplicit&&eligible.some(l=>l.id===previousB))$('lapB').value=previousB;
    else {bSelectionExplicit=false;if(eligible.length)$('lapB').value=defaultComparisonLap(detail.laps,currentLap)?.id||eligible[0].id;}
    if(!eligible.length){const option=text('option',t('Нет второго пригодного круга'));option.value='';$('lapB').append(option);}
    $('lapB').disabled=!eligible.length;$('openLap').disabled=!lap?.eligible;$('compareLaps').disabled=!lap?.eligible||!eligible.length;$('openLap').textContent=lap?t('Анализ круга ')+lap.lap:t('Анализ круга');
    $('sessionLaps').replaceChildren();
    const headings=$('sessionLapTable').querySelector('thead tr');headings.replaceChildren(...[t('Круг'),t('Время'),...tracksUI.headers(),t('К лучшему'),t('Статус')].map(label=>text('th',label)));
    for(const item of visibleSessionLaps(detail.laps)){const row=text('tr','','lap-row'+(item.id===currentLap?' selected':''));row.tabIndex=0;row.setAttribute('aria-selected',String(item.id===currentLap));row.setAttribute('aria-label',tr`Круг ${item.lap}, ${item.time||duration(item.duration_ms)}`);
      const number=text('td',String(item.lap)),color=lapTimeColor(item,best);
      if(color && item.duration_ms===best)number.append(text('span','BEST','best-label'));
      const timeCell=text('td',item.time||duration(item.duration_ms),'num lap-time');
      if(color)timeCell.style.color=color;
      row.append(number,timeCell);
      for(const sector of tracksUI.cells(item.id)){const cell=text('td',duration(sector.ms),'num sector-time'+(sector.best?' sector-best':''));if(sector.ms===null)cell.title=sector.reason;row.append(cell);}
      row.append(text('td',timedFullLap(item)&&Number.isFinite(best)?(item.duration_ms===best?'—':'+'+((item.duration_ms-best)/1000).toFixed(3)+t(' с')):'—','num'));
      const status=item.eligible?t('Полный · доступен для анализа'):({out:t('Выездной круг'),in:t('Въездной круг')}[item.type]||t('Недоступен для анализа'));const statusCell=text('td',status);if(item.reason)statusCell.append(text('div',diagnostic(item.reason),'small muted'));row.append(statusCell);
      row.addEventListener('click',()=>selectLap(item.id));row.addEventListener('keydown',event=>{if(event.key==='Enter'||event.key===' '){event.preventDefault();selectLap(item.id);$('sessionLaps').querySelector('[aria-selected=true]')?.focus();}});$('sessionLaps').append(row);
    }
    renderProgression();
  }
  function renderProgression() {
    const points=lapProgress(detail?.laps||[]);$('progression').replaceChildren();$('progressionControls').hidden=!points.length;$('progressionRangeInfo').hidden=!points.length;
    if(!points.length){$('progression').append(text('p',t('Нет времён кругов для графика.'),'empty-state muted'));return;}
    const width=Math.max(500,$('progression').clientWidth||800),height=230,left=58,right=width-22,top=22,bottom=191;
    const {low,high}=progressionRange(points,progressionScale);
    const outside=points.filter(point=>point.y<low || point.y>high).length;
    if(!progressionDraft){$('progressionMin').value=low.toFixed(3);$('progressionMax').value=high.toFixed(3);}
    $('progressionFocus').setAttribute('aria-pressed',String(progressionScale.mode==='focus'));
    $('progressionAll').setAttribute('aria-pressed',String(progressionScale.mode==='all'));
    const number=value=>value.toLocaleString(I.locale,{minimumFractionDigits:3,maximumFractionDigits:3});
    $('progressionRangeInfo').textContent=t('Шкала: {low}–{high} с · за пределами: {count}',{low:number(low),high:number(high),count:outside});
    const first=points[0].x,last=points.at(-1).x;
    const x=value=>first===last?(left+right)/2:left+(value-first)/(last-first)*(right-left),y=value=>bottom-(value-low)/(high-low)*(bottom-top);
    const chart=svg('svg',{viewBox:`0 0 ${width} ${height}`,class:'progression-svg','data-scale-low':low,'data-scale-high':high,'data-scale-mode':progressionScale.mode,role:'group','aria-label':t('По горизонтали номер круга, по вертикали время круга в минутах и секундах')});
    for(const seconds of progressionTicks(low,high)){
      const tickY=y(seconds);
      chart.append(svg('line',{x1:left,y1:tickY,x2:right,y2:tickY,stroke:'var(--line)'}),svg('text',{x:left-8,y:tickY+4,'text-anchor':'end'},duration(seconds*1000)));
    }
    let previousTick=-Infinity;
    for(const {x:number} of points){
      const px=x(number);
      if(number!==last && (px-previousTick<36 || x(last)-px<36))continue;
      chart.append(svg('text',{x:px,y:bottom+20,'text-anchor':'middle'},String(number)));
      previousTick=px;
    }
    chart.append(svg('text',{x:5,y:11},t('Время · м:сс.ссс')),svg('text',{x:right,y:height-2,'text-anchor':'end'},t('Номер круга')));
    const defs=svg('defs'),clip=svg('clipPath',{id:'progressionViewport'});clip.append(svg('rect',{x:left,y:top,width:right-left,height:bottom-top}));defs.append(clip);chart.append(defs);
    chart.append(svg('polyline',{'clip-path':'url(#progressionViewport)',points:points.map(p=>`${x(p.x)},${y(p.y)}`).join(' '),stroke:'#63866d','stroke-width':1.5,fill:'none'}));
    const plot=svg('g'), hitAreas=svg('g',{'aria-hidden':'true'});
    plot.append(hitAreas);
    const tip=svg('g',{visibility:'hidden','pointer-events':'none','aria-hidden':'true'});
    const ring=svg('circle',{r:9,fill:'none',stroke:'var(--ink)'});
    const box=svg('rect',{height:24,rx:5,fill:'var(--raised)',stroke:'var(--muted)'});
    const label=svg('text',{'text-anchor':'middle',class:'progression-tip-label'});
    tip.append(ring,box,label);
    function showTip(px,py,caption) {
      label.textContent=caption;
      const boxWidth=label.getComputedTextLength()+16;
      const boxX=Math.max(0,Math.min(width-boxWidth,px-boxWidth/2));
      const boxY=py>=36 ? py-36 : py+12;
      ring.setAttribute('cx',px);
      ring.setAttribute('cy',py);
      box.setAttribute('width',boxWidth);
      box.setAttribute('x',boxX);
      box.setAttribute('y',boxY);
      label.setAttribute('x',boxX+boxWidth/2);
      label.setAttribute('y',boxY+16);
      tip.setAttribute('visibility','visible');
    }
    const hideTip=()=>tip.setAttribute('visibility','hidden');
    plot.addEventListener('pointerleave',hideTip);
    points.forEach((point,index)=>{
      const px=x(point.x),py=y(point.y),time=duration(point.duration_ms),outside=point.y<low || point.y>high;
      const caption=tr`Круг ${point.lap} · ${time}`;
      const show=()=>showTip(px,py,caption);
      // Each lap owns the strip halfway to its neighbours, including gaps in lap numbers.
      const start=index===0 ? left : (x(points[index-1].x)+px)/2;
      const end=index===points.length-1 ? right : (px+x(points[index+1].x))/2;
      const strip=svg('rect',{x:start,y:top,width:end-start,height:bottom-top,fill:'transparent'});
      strip.addEventListener('pointerenter',show);
      if(!outside)hitAreas.append(strip);
      const selected=point.id===currentLap;
      const dot=svg('circle',{cx:px,cy:py,r:selected?6:4,fill:point.eligible?'var(--a)':'var(--panel)',class:'progression-point'+(selected?' selected':'')+(outside?' outside-range':''),'data-lap-id':point.id,'data-time-ms':point.duration_ms,'aria-hidden':String(outside),tabindex:outside?-1:0,role:'button','aria-label':tr`Выбрать круг ${point.lap}: ${time}`,'aria-pressed':String(selected)});
      dot.addEventListener('pointerenter',show);
      dot.addEventListener('focus',show);
      dot.addEventListener('blur',hideTip);
      dot.addEventListener('click',()=>selectLap(point.id));
      dot.addEventListener('keydown',event=>{
        if(event.key==='Enter'||event.key===' '){
          event.preventDefault();
          selectLap(point.id);
          $('progression').querySelector('[aria-pressed=true]:not(.outside-range)')?.focus();
        }
      });
      plot.append(dot);
    });
    chart.append(plot,tip);
    $('progression').append(chart);
  }
  function resetProgressionScale(mode) {
    progressionScale={sessionId:currentId,mode,bounds:null};progressionDraft=false;
    $('progressionScaleError').textContent='';
    for(const id of ['progressionMin','progressionMax'])$(id).removeAttribute('aria-invalid');
    renderProgression();
  }
  $('progressionFocus').addEventListener('click',()=>resetProgressionScale('focus'));
  $('progressionAll').addEventListener('click',()=>resetProgressionScale('all'));
  $('progressionControls').addEventListener('input',()=>{progressionDraft=true;});
  $('progressionControls').addEventListener('submit',event=>{
    event.preventDefault();
    const bounds=progressionBounds($('progressionMin').value,$('progressionMax').value);
    if(!bounds){$('progressionScaleError').textContent=t('Укажи границы в секундах: от 0, верхняя больше нижней минимум на 0,001 с.');for(const id of ['progressionMin','progressionMax'])$(id).setAttribute('aria-invalid','true');return;}
    progressionScale={sessionId:currentId,mode:'manual',bounds};progressionDraft=false;$('progressionScaleError').textContent='';
    for(const id of ['progressionMin','progressionMax'])$(id).removeAttribute('aria-invalid');renderProgression();
  });
  const fields={driver_name:'driverName',vehicle_name:'vehicleName',event_name:'eventName',track_name:'trackName',configuration:'configuration',kart_type:'kartType',kart_id:'kartId',kart_number:'kartNumber',tire_id:'tireId',weather:'weather',notes:'notes'};
  function fillOptions(node,entries,value,empty) {node.replaceChildren();const blank=text('option',empty);blank.value='';node.append(blank);for(const entry of entries){const option=text('option',entry.id==='rental-default'?t('Стандартная прокатная шина'):entry.name);option.value=entry.id;node.append(option);}node.value=entries.some(entry=>entry.id===value)?value:'';}
  function refreshCatalogOptions(values={}) {
    const type=$('kartType').value,kart=values.kart_id??$('kartId').value,tire=values.tire_id??$('tireId').value;
    fillOptions($('kartId'),catalogs.karts.filter(entry=>entry.kart_type===type),kart,t('Не указан'));
    fillOptions($('tireId'),catalogs.tires.filter(entry=>type==='rental'||entry.id!=='rental-default'),tire,t('Не указаны'));
    $('kartId').disabled=!type;$('newKart').disabled=!type;
    $('tireHint').textContent=type==='rental'?t('Можно оставить стандартные шины или уточнить модель.'):type==='sport'?t('Выбери модель установленных шин. Если неизвестна — оставь «Не указаны».'):'';
  }
  async function openEditor() {
    const token=++generation;$('detailsError').textContent='';$('detailsForm').inert=true;editorDirty=false;$('catalogEditor').hidden=true;$('addCatalog').disabled=false;
    try {
      const [result,entries]=await Promise.all([api('sessions/'+encodeURIComponent(currentId)),api('catalogs')]);if(token!==generation)return;
      catalogs=entries;const session=result.session,a=session.attributes||{};$('detailsContext').textContent=trackName(session)+' · '+sessionDateLabel(session);$('originalTrack').textContent=t('Название с лэптаймера: ')+(session.track||t('не указано'))+t(' · исходная запись сохраняется без изменений.');$('trackName').placeholder=session.track||t('Название трека');
      for(const [key,id] of Object.entries(fields))if(!['kart_id','tire_id'].includes(key))$(id).value=a[key]||'';
      for(const [id,key] of [['driverName','driver_display'],['vehicleName','vehicle_display'],['eventName','event_display']])$(id).placeholder=session[key]||'';
      refreshCatalogOptions(a);$('detailsBack').href='#session='+encodeURIComponent(currentId);$('detailsForm').inert=false;$('saveDetails').disabled=false;
    }catch(error){if(token===generation){$('detailsError').textContent=diagnostic(error);$('detailsForm').inert=false;$('saveDetails').disabled=true;}}
  }
  function closeEditor() {editorDirty=false;location.hash='session='+encodeURIComponent(currentId);}
  function startCatalog(kind) {catalogGeneration++;catalogKind=kind;$('catalogTitle').textContent=kind==='karts'?t('Название / модель карта'):t('Название / модель шин');$('catalogName').value='';$('catalogStatus').textContent='';$('catalogEditor').hidden=false;$('catalogName').focus();}
  function renderJobs() {
    $('jobs').replaceChildren();const count=jobs.filter(active).length;$('jobCount').textContent=count?t('· активных: ')+count:'';if(count)$('jobsDetails').open=true;
    if(!jobs.length)$('jobs').append(text('p',t('Нет активных заданий.'),'muted small'));
    const kinds={import:t('Импорт'),imports:t('Импорт'),analysis:t('Анализ'),discovery:t('Поиск прибора'),list:t('Список сессий'),device_list:t('Список сессий'),download:t('Скачивание'),downloads:t('Скачивание'),reanalyze:t('Повторный анализ'),sectors:t('Пересчёт секторов')};
    for(const job of jobs.slice(0,12)){const node=text('div','','job'),head=text('div','','job-heading');head.append(text('strong',kinds[job.kind]||job.kind),text('span',t(labels[job.status]||job.status)));node.append(head,text('p',active(job) && job.total ? downloadProgress(job) : diagnostic(job.message||'')));
      if(active(job)){const progress=document.createElement('progress');progress.max=1;if(Number.isFinite(job.progress))progress.value=job.progress>1?job.progress/100:job.progress;progress.setAttribute('aria-label',t('Ход задания'));node.append(progress,button(t('Отменить'),event=>{event.currentTarget.disabled=true;api('jobs/'+encodeURIComponent(job.id)+'/cancel',{}).then(poll).catch(report);}));}
      if(job.error)node.append(text('p',diagnostic(job.error),'job-error'));$('jobs').append(node);}
  }
  function selectedDeviceNames() {
    return [...$('deviceSessions').querySelectorAll('input:checked:not(:disabled)')].map(input => input.value);
  }
  function syncDeviceSelection() {
    const available = $('deviceSessions').querySelectorAll('input:not(:disabled)').length;
    const count = selectedDeviceNames().length;
    const all = $('deviceSelectAll');
    all.disabled = deviceBusy || !available;
    all.checked = available > 0 && count === available;
    all.indeterminate = count > 0 && count < available;
    $('download').disabled = deviceBusy || !count;
  }
  function renderDeviceFiles(selection = new Set(selectedDeviceNames())) {
    const list = $('deviceSessions');
    list.replaceChildren();
    $('deviceSelectAllLabel').hidden = !deviceFiles.length;
    $('deviceEmpty').hidden = !!deviceFiles.length;
    $('deviceEmpty').textContent = deviceFiles.length ? '' : t('На приборе нет записей.');
    $('download').hidden = !deviceFiles.length;
    for (const row of sortSessions(deviceFiles, 'date', -1)) {
      const {downloaded, outline} = deviceFileInfo(row, sessions);
      const label = text('label', '', 'device-choice'), check = document.createElement('input');
      check.type = 'checkbox';
      check.value = row.name;
      check.disabled = downloaded;
      check.checked = !downloaded && selection.has(row.name);
      const name = text('span', row.name), track = row.track_name || row.track;
      const metadata = [track, dateLabel(row.date)+(row.hour?' '+row.hour:''),
        row.nlap!=null?t('Круги: ')+row.nlap:'', Number(row.best)>0?'Best '+duration(Number(row.best))+(row.nbest?t(' · круг ')+row.nbest:''):''];
      name.append(text('div', metadata.filter(Boolean).join(' · '), 'small muted'));
      label.append(check);
      if (outline) label.append(thumbnail(outline, track));
      label.append(name);
      if (downloaded) label.append(text('strong', t('Уже в библиотеке')));
      label.append(text('small', row.size?(Number(row.size)/1048576).toFixed(1)+t(' МБ'):t('Размер не указан')));
      list.append(label);
    }
    syncDeviceSelection();
  }
  function deviceList(rows, host) {
    listedHost = host;
    deviceFiles = rows;
    renderDeviceFiles(new Set());
    $('deviceStatus').textContent = t('Подключено: ')+host+t(' · записей: ')+rows.length;
    renderDeviceStep();
  }
  $('deviceSessions').addEventListener('change', syncDeviceSelection);
  $('deviceSelectAll').addEventListener('change', event => {
    for (const input of $('deviceSessions').querySelectorAll('input:not(:disabled)')) input.checked = event.target.checked;
    syncDeviceSelection();
  });
  const listRequests=new Map(),deviceJobs=new Set(),deviceRequestEpochs=new Map();
  function syncDeviceBusy(){
    deviceBusy = pendingDeviceRequests > 0 || deviceJobs.size > 0 || jobs.some(job => job.kind === 'download' && active(job));
    for (const id of ['listDevice','discover','fullDiscovery','manualConnect','retryDiscovery','wifiSetup','changeWifi','foundDevice']) $(id).disabled = deviceBusy;
    $('deviceSessions').inert = deviceBusy;
    syncDeviceSelection();
    renderDeviceStep();
  }
  function downloadProgress(job) {
    const count = t('Скачано {count} из {total}', {count:job.downloaded, total:job.total});
    return job.downloaded === job.total && job.message !== 'Скачивание заездов' ? count+' · '+diagnostic(job.message) : count;
  }
  async function connect(host) {
    const epoch=deviceEpoch;
    if(!host.trim())throw new Error(t('Укажи IP-адрес прибора или запусти поиск.'));pendingDeviceRequests++;syncDeviceBusy();$('deviceStatus').textContent=t('Подключение и чтение списка…');
    try{const result=await api('devices/list',{host:host.trim()});listRequests.set(result.job.id,{host:host.trim(),epoch});deviceRequestEpochs.set(result.job.id,epoch);deviceJobs.add(result.job.id);clearReport();}catch(error){$('deviceStatus').textContent=diagnostic(error);throw error;}finally{pendingDeviceRequests--;syncDeviceBusy();}await poll();
  }
  async function poll() {
    if(polling)return;polling=true;
    try {
      const queue=await api('jobs');
      // When a download finishes, lock out its originals before enabling selection again.
      const library=await api('sessions');loaded=true;const signature=JSON.stringify(library.sessions);
      if(signature!==sessionSignature){sessions=library.sessions;sessionSignature=signature;renderSessions();tracksUI.refreshSources();if(listedHost)renderDeviceFiles();if(screen==='session'&&JSON.stringify(sessionInfo())!==detailSignature)await loadSession();}
      tracksUI.checkStartup(sessions);
      jobs=queue.jobs;await tracksUI.syncJobs(jobs);const nextJobSignature=JSON.stringify(jobs);if(jobSignature!==nextJobSignature){jobSignature=nextJobSignature;renderJobs();}
      for(const job of jobs)if(!active(job)){
        if(job.result?.devices && deviceRequestEpochs.get(job.id)===deviceEpoch){
          knownDevices=job.result.devices;renderFoundDevices();
        }
        if(listRequests.has(job.id)){const request=listRequests.get(job.id);if(job.result?.sessions && request.epoch===deviceEpoch)deviceList(job.result.sessions,request.host);listRequests.delete(job.id);}
        if(deviceJobs.delete(job.id) && (job.kind==='download'||deviceRequestEpochs.get(job.id)===deviceEpoch)){if(['failed','cancelled','interrupted'].includes(job.status))$('deviceStatus').textContent=diagnostic(job.error?.message||job.message)||t(labels[job.status]);else if(job.kind==='download')$('deviceStatus').textContent=t('Скачивание завершено. Сессии доступны в библиотеке.');else if(job.kind==='discovery')$('deviceStatus').textContent=knownDevices.length?'':t('Прибор не найден. Проверь Wi-Fi или укажи IP вручную.');}
      }
      for(const job of jobs)if(!active(job))deviceRequestEpochs.delete(job.id);
      const downloading = jobs.find(job => job.kind === 'download' && active(job));
      if (downloading) deviceJobs.add(downloading.id);
      if (downloading?.total) $('deviceStatus').textContent = downloadProgress(downloading);
      syncDeviceBusy();
    }catch(error){$('libraryLoading').textContent=t('Не удалось загрузить библиотеку. Повторяем подключение…');report(error);}finally{polling=false;}
  }
  function goViewer(options) {remember();location.href=viewerURL([currentId],options);}
  for(const id of ['import','emptyImport'])$(id).addEventListener('click',()=>{try{clearReport();native('import');}catch(error){report(error);}});
  $('downloadSource').addEventListener('click',()=>{try{native('saveOriginal',{session_id:currentId});}catch(error){report(error);}});
  $('export').addEventListener('click',()=>{try{native('export',{session_ids:[...selected]});}catch(error){report(error);}});
  $('compare').addEventListener('click',()=>{libraryScroll=global.scrollY;remember();location.href=viewerURL([...selected],{view:'compare'});});
  $('search').value=typeof saved.search==='string'?saved.search:'';$('search').addEventListener('input',()=>{renderSessions();remember();});
  $('clearSelection').addEventListener('click',()=>{selected.clear();renderSessions();});
  for (const node of document.querySelectorAll('#sessionTable [data-sort]')) {
    node.addEventListener('click', () => {
      sortDirection = sortColumn === node.dataset.sort ? -sortDirection : 1;
      sortColumn = node.dataset.sort;
      renderSessions();
    });
  }
  const bulkFields = ['driver_name','vehicle_name','event_name'];
  $('bulkEditSessions').addEventListener('click',()=>{
    $('bulkError').textContent='';$('bulkContext').textContent=tr`Выбрано сессий: ${selected.size}`;
    for(const key of bulkFields){const input=document.querySelector('[data-bulk-value="'+key+'"]');input.value='';input.disabled=true;document.querySelector('[data-bulk-apply="'+key+'"]').checked=false;}
    $('bulkDialog').showModal();
  });
  for(const check of document.querySelectorAll('[data-bulk-apply]'))check.addEventListener('change',()=>{
    const input=document.querySelector('[data-bulk-value="'+check.dataset.bulkApply+'"]');input.disabled=!check.checked;if(check.checked)input.focus();
  });
  $('cancelBulk').addEventListener('click',()=>$('bulkDialog').close());
  $('bulkDialog').addEventListener('cancel',event=>{if($('saveBulk').disabled)event.preventDefault();});
  $('bulkForm').addEventListener('submit',async event=>{
    event.preventDefault();
    const attributes=metadataPatch(bulkFields.map(key=>({key,apply:document.querySelector('[data-bulk-apply="'+key+'"]').checked,value:document.querySelector('[data-bulk-value="'+key+'"]').value})));
    if(!Object.keys(attributes).length){$('bulkError').textContent=t('Выбери поля для изменения.');return;}
    $('saveBulk').disabled=$('cancelBulk').disabled=true;$('bulkForm').inert=true;$('bulkError').textContent='';
    try{const result=await api('sessions/attributes',{session_ids:[...selected],attributes},'PUT');
      const updated=new Map(result.sessions.map(session=>[sessionId(session),session]));sessions=sessions.map(session=>updated.get(sessionId(session))||session);sessionSignature=JSON.stringify(sessions);renderSessions();$('bulkDialog').close();
    }catch(error){$('bulkError').textContent=diagnostic(error);}finally{$('saveBulk').disabled=$('cancelBulk').disabled=false;$('bulkForm').inert=false;}
  });
  $('deleteSession').addEventListener('click', () => {
    const session = sessions.find(s => selected.has(sessionId(s)));
    if (selected.size !== 1 || !session) return;
    deleteId = sessionId(session);
    $('deleteFilename').textContent = session.source_name + ' · ' + sessionTitle(session);
    $('deleteError').textContent = '';
    $('deleteDialog').showModal();
  });
  $('cancelDelete').addEventListener('click', () => $('deleteDialog').close());
  $('deleteDialog').addEventListener('cancel', event => {
    if ($('confirmDelete').disabled) event.preventDefault();
  });
  $('confirmDelete').addEventListener('click', async () => {
    const id = deleteId;
    $('confirmDelete').disabled = $('cancelDelete').disabled = true;
    try {
      await api('sessions/' + encodeURIComponent(id), null, 'DELETE');
      selected.delete(id);
      sessions = sessions.filter(s => sessionId(s) !== id);
      sessionSignature = '';
      renderSessions();
      $('deleteDialog').close();
      await poll();
    } catch (error) {
      $('deleteError').textContent = diagnostic(error);
    } finally {
      $('confirmDelete').disabled = $('cancelDelete').disabled = false;
    }
  });
  const community = global.PhastaCommunity.create({api, duration, t, goViewer});
  function openCommunity(mode) {
    const info = sessionInfo() || detail || {};
    community.open(mode, {id:currentId, title:sessionTitle(info),
      track:info.track_display || info.track || info.listing?.track_name || '', configuration:info.configuration || '',
      laps:detail?.laps || [], warning:detail?.warning || '', currentLap});
  }
  $('communityAccountEntry').addEventListener('click',()=>community.open('account'));
  $('communityShare').addEventListener('click',()=>openCommunity('publish'));
  $('communityBrowse').addEventListener('click',()=>openCommunity('browse'));
  $('openLap').addEventListener('click',()=>goViewer({lapA:currentLap,view:'single'}));
  $('lapB').addEventListener('change',()=>{bSelectionExplicit=true;});
  $('compareLaps').addEventListener('click',()=>goViewer({lapA:currentLap,lapB:$('lapB').value,view:'compare'}));
  $('editSession').addEventListener('click',()=>{location.hash='details='+encodeURIComponent(currentId);});
  $('reanalyze').addEventListener('click',async()=>{const control=$('reanalyze');control.disabled=true;try{await api('sessions/'+encodeURIComponent(currentId)+'/reanalyze',{});await poll();}catch(error){control.disabled=false;report(error);}});
  $('detailsForm').addEventListener('input',()=>editorDirty=true);$('detailsForm').addEventListener('change',()=>editorDirty=true);
  $('kartType').addEventListener('change',()=>{const type=$('kartType').value;refreshCatalogOptions({kart_id:'',tire_id:type==='rental'?($('tireId').value||'rental-default'):($('tireId').value==='rental-default'?'':$('tireId').value)});$('catalogEditor').hidden=true;});
  $('newKart').addEventListener('click',()=>startCatalog('karts'));$('newTire').addEventListener('click',()=>startCatalog('tires'));$('cancelCatalog').addEventListener('click',()=>{catalogGeneration++;$('catalogEditor').hidden=true;});
  $('addCatalog').addEventListener('click',async()=>{
    const name=$('catalogName').value.trim();if(!name){$('catalogStatus').textContent=t('Введи название.');return;}
    const kind=catalogKind,type=$('kartType').value,token=generation,requestGeneration=catalogGeneration;const isCurrent=()=>screen==='details'&&generation===token&&catalogGeneration===requestGeneration&&catalogKind===kind&&$('kartType').value===type;
    $('addCatalog').disabled=true;
    try{const result=await api('catalogs/'+kind,{name,...(kind==='karts'?{kart_type:type}:{})});const entries=await api('catalogs');catalogs=entries;
      if(isCurrent()){refreshCatalogOptions(kind==='karts'?{kart_id:result.entry.id}:{tire_id:result.entry.id});$('catalogEditor').hidden=true;editorDirty=true;}
    }catch(error){if(isCurrent())$('catalogStatus').textContent=diagnostic(error);}finally{if(generation===token)$('addCatalog').disabled=false;}
  });
  $('detailsForm').addEventListener('submit',async event=>{
    event.preventDefault();const savingId=currentId,token=generation;const isCurrent=()=>screen==='details'&&generation===token&&currentId===savingId;
    $('saveDetails').disabled=true;$('detailsForm').inert=true;$('detailsError').textContent='';
    try{const body=Object.fromEntries(Object.entries(fields).map(([key,id])=>[key,$(id).value.trim()]));const result=await api('sessions/'+encodeURIComponent(savingId)+'/attributes',body,'PUT');
      const index=sessions.findIndex(s=>sessionId(s)===savingId);if(index>=0)sessions[index]=result.session;sessionSignature=JSON.stringify(sessions);renderSessions();if(isCurrent()){editorDirty=false;closeEditor();}
    }catch(error){if(isCurrent())$('detailsError').textContent=diagnostic(error);}finally{if(isCurrent()){$('saveDetails').disabled=false;$('detailsForm').inert=false;}}
  });
  $('cancelDetails').addEventListener('click',closeEditor);
  $('keepEditing').addEventListener('click',()=>{$('unsavedDialog').close();});
  $('discardChanges').addEventListener('click',()=>{const destination=pendingDestination;editorDirty=false;tracksUI.discard();$('unsavedDialog').close();if(destination)location.hash=destination;});
  $('unsavedDialog').addEventListener('close',()=>{pendingDestination='';});
  for(const id of ['wifiSetup','changeWifi'])$(id).addEventListener('click',()=>{try{native('wifiSetup');}catch(error){report(error);}});
  $('listDevice').addEventListener('click',()=>connect($('foundDevice').value).catch(report));
  $('manualConnect').addEventListener('click',()=>connect($('host').value).catch(report));
  $('foundDevice').addEventListener('change',()=>{renderDeviceStep();});
  for(const [id,full]of [['discover',false],['retryDiscovery',false],['fullDiscovery',true]])$(id).addEventListener('click',async()=>{
    const epoch=deviceEpoch;
    knownDevices=[];listedHost='';deviceFiles=[];renderFoundDevices();
    pendingDeviceRequests++;syncDeviceBusy();$('deviceStatus').textContent=t('Поиск прибора…');renderDeviceStep();
    try{const result=await api('discovery',{full});deviceJobs.add(result.job.id);deviceRequestEpochs.set(result.job.id,epoch);}
    catch(error){$('deviceStatus').textContent=diagnostic(error);report(error);}
    finally{pendingDeviceRequests--;syncDeviceBusy();}await poll();
  });
  $('download').addEventListener('click',async()=>{const names=selectedDeviceNames();if(!names.length)return;pendingDeviceRequests++;syncDeviceBusy();$('deviceStatus').textContent=t('Скачано {count} из {total}', {count:0, total:names.length});try{const result=await api('downloads',{host:listedHost,names});deviceJobs.add(result.job.id);}catch(error){report(error);}finally{pendingDeviceRequests--;syncDeviceBusy();}await poll();});
  function renderFoundDevices() {
    const select=$('foundDevice'),previous=select.value;select.replaceChildren();
    for(const device of knownDevices){const option=text('option',device.host+(device.status==='aim_hello'?' · MyChron':t(' · не подтверждён')));option.value=device.host;select.append(option);}
    if(knownDevices.some(device=>device.host===previous))select.value=previous;
    renderDeviceStep();
  }
  function renderDeviceStep() {
    const step=deviceConnectionStep(wifiState,$('foundDevice').value,listedHost);
    $('deviceStep').textContent=t({wifi:'Настройка Wi-Fi',discover:'Поиск прибора',connect:'Подключение',connected:'Прибор подключён'}[step]);
    $('deviceHint').textContent=t({wifi:'Подключись к сети прибора с именем AIM… Интернет не нужен.',discover:'Сеть AIM подключена. Найди прибор в этой сети.',connect:'Прибор найден. Подключись, чтобы получить список записей.',connected:'Выбери записи для скачивания в библиотеку.'}[step]);
    if(step==='wifi' && wifiState?.powered && !wifiState.ssid)$('deviceHint').textContent+=' '+t('Если сеть уже подключена, но её имя недоступно, запусти поиск через «Дополнительно».');
    $('wifiSetup').hidden=step!=='wifi';$('discover').hidden=step!=='discover';$('listDevice').hidden=step!=='connect';
    $('devices').hidden=step!=='connect';$('deviceRecords').hidden=!listedHost;
    $('deviceNetworkName').hidden=!wifiState?.ssid;$('deviceNetworkName').textContent=wifiState?.ssid||'';
    $('deviceStatus').hidden=!$('deviceStatus').textContent;
    $('manualConnect').disabled=deviceBusy||!$('host').value.trim();
  }
  $('host').addEventListener('input',renderDeviceStep);
  async function refreshDeviceNetwork() {
    if(screen!=='device'||document.hidden)return;
    if(global.webkit?.messageHandlers?.native && (!wifiRequest||Date.now()-wifiRequest.started>10000)){
      wifiRequest={id:global.crypto.randomUUID(),started:Date.now()};native('wifiStatus',{requestID:wifiRequest.id});
    }
    if(networkRefreshing)return;networkRefreshing=true;
    try{networkData=await api('network');networkError=null;}catch(error){networkError=error;}
    finally{networkRefreshing=false;renderNetwork();}
  }
  global.addEventListener('lapscope-wifi-status',event=>{
    const state=event.detail;if(!wifiRequest||state?.requestID!==wifiRequest.id)return;
    wifiRequest=null;
    const next={ssid:typeof state.ssid==='string'?state.ssid:null,powered:state.powered===true,interface:state.interface||null};
    if(wifiState && JSON.stringify(wifiState)!==JSON.stringify(next)){
      deviceEpoch++;knownDevices=[];listedHost='';deviceFiles=[];$('host').value='';$('deviceStatus').textContent='';
      renderDeviceFiles(new Set());renderFoundDevices();
    }
    wifiState=next;renderDeviceStep();
  });
  function renderNetwork() {
    $('network').textContent=networkError?diagnostic(networkError):networkData ? (networkData.address?`${networkData.interface||t('Сеть')} · ${networkData.address} · ${networkData.network||''}`:t('Активная локальная сеть не найдена. Подключи Wi-Fi прибора.')):t('Проверка сети…');
  }
  function applyLanguage(language) {
    I.setLanguage(language);I.apply();
    try { if(global.webkit?.messageHandlers?.native)native('setLanguage',{language:I.language}); } catch (_) { /* Web preview has no native menus. */ }
    renderSessions();renderJobs();showScreen(screen);
    if(screen==='session'&&sessionInfo()){renderSessionHeader(sessionInfo());if(detail)renderLaps();}
    tracksUI.refreshLanguage();
    renderNetwork();
    if(listedHost){renderDeviceFiles();const downloading=jobs.find(job=>job.kind==='download'&&active(job));$('deviceStatus').textContent=downloading?.total?downloadProgress(downloading):t('Подключено: ')+listedHost+t(' · записей: ')+deviceFiles.length;syncDeviceBusy();}
    else $('deviceStatus').textContent=t($('deviceStatus').textContent);
    $('message').textContent=diagnostic($('message').textContent);
  }
  function settingsValues(settings) {
    $('language').value=settings.language==='en'?'en':'ru';
    $('smoothingSetting').value=String(Number.isInteger(settings.smoothing) && settings.smoothing >= 1 && settings.smoothing <= 8 ? settings.smoothing : 1);
    $('drivingZones').checked=settings.driving_zones===true;
    savedSettings=settingsDraft();
  }
  let savedSettings=null;
  function settingsDraft() {
    return {language:$('language').value,smoothing:Number($('smoothingSetting').value),driving_zones:$('drivingZones').checked};
  }
  function disableSettings(disabled) {
    for(const id of ['language','smoothingSetting','drivingZones','saveSettings','settingsReturn']) $(id).disabled=disabled;
  }
  async function saveSettings(returnPath='') {
    const initialHash=location.hash;
    const changed=Object.fromEntries(Object.entries(settingsDraft()).filter(([key,value])=>savedSettings && value!==savedSettings[key]));
    disableSettings(true);
    try {
      if(Object.keys(changed).length){
        $('settingsStatus').textContent=t('Сохранение настроек…');
        const result=await api('settings',changed,'PUT');
        settingsValues(result);applyLanguage(result.language);
      }
      $('settingsStatus').textContent=t('Настройки сохранены.');
      if(returnPath && location.hash===initialHash) location.assign(returnPath);
    }
    catch(error){$('settingsStatus').textContent=diagnostic(error);}
    finally{if(savedSettings) disableSettings(false);}
  }
  $('saveSettings').addEventListener('click',()=>saveSettings());
  $('settingsReturn').addEventListener('click',()=>saveSettings($('settingsReturn').dataset.returnPath));
  global.addEventListener('lapscope-native-result',event=>{if(event.detail?.error)report(event.detail.error);else{clearReport();poll();}});
  global.addEventListener('hashchange',()=>route().catch(report));global.addEventListener('pagehide',()=>{if(screen==='library')libraryScroll=global.scrollY;remember();});
  global.addEventListener('resize',()=>{if(screen==='session'&&detail)renderProgression();});
  disableSettings(true);
  api('settings').then(settings=>{settingsValues(settings);applyLanguage(settings.language);disableSettings(false);})
    .catch(error=>{report(error);$('settingsReturn').disabled=false;});
  api('catalogs').then(result=>{catalogs=result;renderSessions();}).catch(report);
  renderDeviceStep();setInterval(refreshDeviceNetwork,3000);
  global.addEventListener('focus',refreshDeviceNetwork);
  route().catch(report);poll();setInterval(()=>{if(!document.hidden)poll();},1500);
  document.addEventListener('visibilitychange',()=>{if(!document.hidden){poll();refreshDeviceNetwork();}});
})(typeof window !== 'undefined' ? window : globalThis);

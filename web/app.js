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
    for (const key of ['lapA','lapB','lapC','lapD','view','externalPublication','externalLap','chart']) if (options[key]) parts.push(key + '=' + encodeURIComponent(options[key]));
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
  function temperatureRange(range) {
    if (!Number.isFinite(range?.min_c) || !Number.isFinite(range?.max_c)) return '—';
    const number = value => value.toLocaleString(I.locale, {minimumFractionDigits:1, maximumFractionDigits:1});
    return number(range.min_c) + '–' + number(range.max_c) + ' °C';
  }
  function temperatureColumns(detail) {
    const names = {'Water Temperature':t('Температура воды'), 'Exhaust Temperature':t('Температура выхлопа')};
    return Object.entries(detail.temperatures || {}).filter(([id]) => /^temperature_[a-f0-9]{16}$/.test(id)
      && visibleSessionLaps(detail.laps).some(lap => temperatureRange(lap.temperature_ranges?.[id]) !== '—'))
      .map(([id, info]) => ({id, label:names[info.function] || info.source_name, source:info.source_name}));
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
  function lapProgress(laps, excludedLapIds=[]) {
    const excluded=new Set(excludedLapIds);
    return laps.filter(lap => timedFullLap(lap) && Number.isInteger(lap.lap) && !excluded.has(lap.id))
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
  // Laps outside the visible scale stay in the data; the counter is shown only when there are any.
  function progressionOutsideCount(points, range) {
    return range ? points.filter(point=>point.y<range.low || point.y>range.high).length : 0;
  }
  // Chart point tooltip: number, time and, for a lap without analysis, the reason for the hollow marker.
  function progressionCaption(point) {
    const caption=tr`Круг ${point.lap} · ${duration(point.duration_ms)}`;
    return point.eligible ? caption : caption+' · '+t('Для этого круга анализ недоступен');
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
  // Comparison from the laps table: checkboxes on eligible laps, at most four (viewer bands A–D).
  const MAX_COMPARE_LAPS = 4;
  const compareEligible = lap => !!lap?.eligible && Number.isFinite(lap.duration_ms) && lap.duration_ms > 0;
  // By default the best eligible lap and the second-fastest are checked, like the former A and B.
  function defaultCompareSelection(laps) {
    const ranked = (laps || []).filter(compareEligible).sort((a,b) => a.duration_ms - b.duration_ms || a.lap - b.lap);
    if (!ranked.length) return [];
    const second = defaultComparisonLap(ranked, ranked[0].id);
    return [ranked[0].id, ...(second ? [second.id] : [])];
  }
  // Order for the viewer is by lap time: A is the fastest of the checked laps (reference: delta
  // B − A > 0, B is slower), B is next, etc.; equal times are ordered by lap number.
  // Laps added later in the viewer itself go to the end and do not change this order.
  function compareOrder(laps, ids) {
    return (laps || []).filter(lap => ids.includes(lap.id) && compareEligible(lap))
      .sort((a,b) => a.duration_ms - b.duration_ms || a.lap - b.lap).slice(0, MAX_COMPARE_LAPS);
  }
  function compareLabel(order) {
    const numbers = order.map(lap => String(lap.lap));
    if (numbers.length < 2) return t('Сравнить');
    if (numbers.length === 2) return t('Сравнить {a} и {b}', {a:numbers[0], b:numbers[1]});
    return t('Сравнить {list} и {last}', {list:numbers.slice(0, -1).join(', '), last:numbers.at(-1)});
  }
  // Viewer URL parameters: lapA…lapD in compareOrder; fewer than two laps means no comparison.
  function compareViewerOptions(order) {
    if (order.length < 2) return null;
    return {view:'compare', ...Object.fromEntries(order.map((lap, index) => ['lap' + 'ABCD'[index], lap.id]))};
  }
  // Community service "upgrade required" response (code upgrade_required, HTTP 426): banner text and
  // update link. The server sends the link (UPDATE_URL); only HTTPS is accepted. Local
  // features do not depend on it — the banner says so explicitly.
  function updateRequiredModel(error) {
    if (error?.code !== 'upgrade_required') return null;
    const minimum = /^\d{1,4}(\.\d{1,4}){0,2}$/.test(error.min_version || '') ? error.min_version : '';
    let url = '';
    try { url = new URL(error.update_url).protocol === 'https:' ? error.update_url : ''; } catch (_) { /* No link. */ }
    const text = [t('Нужно обновить Phasta: эта версия больше не поддерживается сервисом сообщества.'),
      minimum ? t('Нужна версия {version} или новее.', {version:minimum}) : '',
      t('Локальная библиотека и анализ работают как прежде.')].filter(Boolean).join(' ');
    return {text, url};
  }
  // Sector time without minutes: "22.938"; from one minute up — like lap time, "1:02.345".
  function sectorTime(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '—';
    const rounded = Math.round(ms);
    return rounded < 60000 ? Math.floor(rounded / 1000) + '.' + String(rounded % 1000).padStart(3, '0') : duration(rounded);
  }
  // Gap to the best lap in seconds, without a unit on every row: "+0.638". For the best lap and laps
  // without an official time — "—".
  function gapToBest(lap, best) {
    if (!timedFullLap(lap) || !Number.isFinite(best) || lap.duration_ms <= best) return '—';
    return '+' + ((lap.duration_ms - best) / 1000).toFixed(3);
  }
  // Label for an incomplete lap in a table row (replaces sectors and gap).
  function partialLapLabel(lap) {
    return t({in:'заезд в боксы', out:'выезд'}[lap?.type] || 'неполный круг');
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
  // Session page header (data only, no DOM). Title is the track and, if given, the configuration.
  function sessionHeading(session) {
    return [trackName(session), String(session.configuration || '').trim()].filter(Boolean).join(' · ');
  }
  // Start date and time from the lap timer's clock: recording_sort_key/start_time is the device's local time
  // without a time zone (app_core/session_info.py), so the date is built in UTC and does not shift.
  // RU "15 ноября 2026, 13:16", EN "15 November 2026, 13:16"; seconds are not shown.
  function rideDateLabel(session) {
    const key = recordingDateKey(session) || '', iso = key.match(/^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}:\d{2}))?/);
    const clock = /^\d{2}:\d{2}/.test(session.start_time || '') ? session.start_time.slice(0, 5) : iso?.[4] || '';
    let date = '';
    if (iso) {
      const parts = new Intl.DateTimeFormat(I.locale, {day:'numeric', month:'long', year:'numeric', timeZone:'UTC'})
        .formatToParts(new Date(Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]))));
      const part = type => parts.find(item => item.type === type)?.value || '';
      date = [part('day'), part('month'), part('year')].filter(Boolean).join(' ');
    } else if (session.date) date = dateLabel(session.date);
    return [date, clock].filter(Boolean).join(', ');
  }
  // "21 laps (19 full)"; the full count only if it differs from the total.
  function lapCountLabel(total, full) {
    if (!Number.isFinite(total)) return '';
    const laps = I.plural(total, '{count} круг|{count} круга|{count} кругов');
    return Number.isFinite(full) && full !== total ? laps + ' ' + I.plural(full, '({count} полный)|({count} полных)|({count} полных)') : laps;
  }
  // Session duration in minutes — from the start of the first to the end of the last libxrk interval; unknown — null.
  function sessionMinutes(laps) {
    const starts = (laps || []).map(lap => lap.start_ms).filter(Number.isFinite), ends = (laps || []).map(lap => lap.end_ms).filter(Number.isFinite);
    if (!starts.length || !ends.length) return null;
    const span = Math.max(...ends) - Math.min(...starts);
    return span > 0 ? Math.max(1, Math.round(span / 60000)) : null;
  }
  // Line under the title: date and time · laps · minutes; unknown parts are skipped.
  function sessionRideLabel(session, laps) {
    const minutes = sessionMinutes(laps);
    return [rideDateLabel(session), lapCountLabel(session.lap_count ?? laps?.length, session.full_lap_count),
      minutes ? t('{count} мин', {count:minutes}) : ''].filter(Boolean).join(' · ');
  }
  // Header meta line: only filled fields (driver, kart, event, kart, tyres, weather), without "not specified".
  function sessionMetaParts(session, catalogs = {}) {
    const a = session.attributes || {}, kart = catalogs.karts?.find(entry => entry.id === a.kart_id), tire = catalogs.tires?.find(entry => entry.id === a.tire_id);
    const model = kart?.name || {rental:t('Прокатный'), sport:t('Спортивный')}[a.kart_type] || '';
    const kartText = [model, a.kart_number ? '№ ' + a.kart_number : ''].filter(Boolean).join(' · ');
    const tireText = a.tire_id === 'rental-default' ? t('Стандартная прокатная шина') : tire?.name || '';
    return [a.driver_name || session.driver_display, a.vehicle_name || session.vehicle_display, a.event_name || session.event_display, kartText, tireText, a.weather]
      .map(value => String(value || '').trim()).filter(Boolean);
  }
  // Average pace: full laps no slower than 107% of the best; median and σ over the population (in seconds).
  // Fewer than three such laps — null. total — all full laps with a time.
  function averagePace(laps) {
    const times = (laps || []).filter(timedFullLap).map(lap => lap.duration_ms);
    if (!times.length) return null;
    const best = Math.min(...times), kept = times.filter(value => value <= best * 1.07).sort((a, b) => a - b);
    if (kept.length < 3) return null;
    const middle = kept.length >> 1, median = kept.length % 2 ? kept[middle] : (kept[middle - 1] + kept[middle]) / 2;
    const mean = kept.reduce((sum, value) => sum + value, 0) / kept.length;
    const sigma = Math.sqrt(kept.reduce((sum, value) => sum + (value - mean) ** 2, 0) / kept.length) / 1000;
    return {median_ms:median, sigma_s:sigma, count:kept.length, total:times.length, best_ms:best};
  }
  // Lap time with hundredths: 0:55.62.
  function paceTime(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '—';
    const hundredths = Math.round(ms / 10);
    return minutesSeconds(Math.floor(hundredths / 100)) + '.' + String(hundredths % 100).padStart(2, '0');
  }
  // Signed difference in seconds: −0.191 / +0.050.
  function signedSeconds(ms) {
    return (ms < 0 ? '−' : ms > 0 ? '+' : '±') + (Math.abs(ms) / 1000).toFixed(3);
  }
  // Full laps without analysis (eligible=false: prepare_lap in comparison.py rejected GPS inside the lap or at its boundaries).
  function unanalysableFullLaps(laps) {
    return (laps || []).filter(lap => lap.type === 'full' && !lap.eligible).length;
  }
  function deviceConnectionStep(wifi, knownHost, connectedHost) {
    if (connectedHost) return 'connected';
    if (knownHost) return 'connect'; // An explicit discovery/manual path also works when macOS hides SSID.
    return wifi?.powered && /^aim/i.test(wifi.ssid || '') ? 'discover' : 'wifi';
  }
  // How long to show "waiting for the macOS prompt" before trying the real search anyway.
  // The Network framework cannot tell a shown prompt from a denial (both are waiting), and on some macOS
  // versions the probe never leaves waiting without a prompt although access works (docs/WIFI_SETUP.md).
  // The Python search detects a real denial itself (local_network_denied → discoveryDenied).
  const LOCAL_NETWORK_GRACE_MS = 6000;
  // Local Network check screen before searching for the device; data only, no DOM.
  // probe.state: checking (waiting for the shell) · pending/waiting (shell probe) · granted/unavailable
  // (can search) · timeout/denied (probe stopped, a new search is needed).
  // probe.started — probe start; probe.deniedByDiscovery — discovery has already received a macOS denial.
  // phase 'fallback': no answer within the pause — run one real search instead of waiting for the probe.
  function localNetworkModel(probe, now = Date.now()) {
    if (!probe) return null;
    const state = probe.state;
    if (state === 'granted' || state === 'unavailable') return {phase:'search', message:'', settings:false, auto:false};
    if (state === 'checking') return {phase:'checking', message:t('Проверяем доступ к локальной сети…'), settings:false, auto:true};
    const final = state === 'timeout' || state === 'denied';
    if (!final && !probe.deniedByDiscovery) {
      if (now - (Number(probe.started) || 0) >= LOCAL_NETWORK_GRACE_MS) return {phase:'fallback', message:'', settings:false, auto:true};
      return {phase:'pending', message:t('Ждём разрешения macOS на доступ к локальной сети. Нажми «Разрешить» в системном запросе — поиск продолжится сам.'), settings:false, auto:true};
    }
    return {phase:'denied', settings:true, auto:!final,
      message:t('У Phasta нет доступа к локальной сети, поэтому прибор не найти. Если на экране запрос macOS, нажми «Разрешить». Если доступ отклонён, включи Phasta: Системные настройки → Конфиденциальность и безопасность → Локальная сеть.')
        + ' ' + t(final ? 'Затем снова нажми «Найти прибор».' : 'Поиск продолжится сам.')};
  }
  // After connecting in the native Wi-Fi window the device search starts by itself, but association does not
  // yet mean an IP address: wait for a fresh Wi-Fi status (new SSID, otherwise a network change would cancel
  // the search) and a DHCP address. An address equal to the previous one (before the window opened) may be a leftover
  // from the old network — it is accepted only via WIFI_SAME_ADDRESS_MS. After WIFI_AUTO_DISCOVERY_WAIT_MS
  // the search starts anyway and reports the reason itself (for example, "no IPv4").
  const WIFI_AUTO_DISCOVERY_WAIT_MS = 20000, WIFI_SAME_ADDRESS_MS = 5000;
  // auto: {address, previous, elapsed, wifiFresh, deviceBusy, deviceFound} → 'wait' | 'search' | 'done'. Data only, no DOM.
  // deviceBusy — a search, list or download is already running (or the "Local Network" probe is); deviceFound —
  // it already reached the device on this network. The periodic Wi-Fi refresh can see the AIM network and start
  // the search before the window reports the connection; a second search then broke the device's exchange with
  // the first one (01.12.2026, MyChron 6), so the connection path waits for that work instead of duplicating it.
  function wifiAutoDiscoveryStep(auto) {
    if (!auto || auto.deviceBusy) return 'wait';
    if (auto.deviceFound) return 'done';
    if (auto.elapsed >= WIFI_AUTO_DISCOVERY_WAIT_MS) return 'search';
    if (!auto.wifiFresh || !auto.address) return 'wait';
    if (auto.address === auto.previous && auto.elapsed < WIFI_SAME_ADDRESS_MS) return 'wait';
    return 'search';
  }
  // Device for auto-connect after the search: an AiM network has one MyChron. A confirmed one (aim_hello) —
  // if there is exactly one, otherwise the only one found; several candidates — the user chooses ('').
  function autoConnectHost(devices) {
    const list = Array.isArray(devices) ? devices.filter(device => device && typeof device.host === 'string' && device.host) : [];
    const confirmed = list.filter(device => device.status === 'aim_hello');
    if (confirmed.length === 1) return confirmed[0].host;
    return list.length === 1 ? list[0].host : '';
  }
  // Loader for the "device network → device → session list" path. flow — current stage (deviceFlow);
  // localPhase — Local Network check phase: while a user response is needed, the loader is hidden.
  const DEVICE_FLOW_STEPS = ['network', 'device', 'sessions'];
  function deviceProgressModel(flow, localPhase) {
    const index = DEVICE_FLOW_STEPS.indexOf(flow);
    if (index < 0 || localPhase === 'pending' || localPhase === 'denied') return null;
    return {title:t({network:'Подключаемся к сети прибора…', device:'Ищем прибор…', sessions:'Читаем список сессий…'}[flow]),
      steps:DEVICE_FLOW_STEPS.map((step, i) => ({step, state:i < index ? 'done' : i === index ? 'active' : 'pending'}))};
  }
  // Only fields that differ from the last saved version; with no loaded settings there are no changes.
  function changedSettings(saved, draft) {
    if (!saved) return {};
    return Object.fromEntries(Object.entries(draft).filter(([key,value]) => value !== saved[key]));
  }
  // Analysis stage from the job (job.stage, keys are in app_core/analysis_progress.py) → label.
  const ANALYSIS_STAGES = {copy:'Копирование в библиотеку', start:'Запуск обработчика', fonts:'Подготовка шрифтов (однократно)',
    read:'Разбор записи', channels:'GPS и каналы', export:'Сохранение данных', preview:'Схема трассы',
    laps:'Подготовка кругов', save:'Запись в библиотеку'};
  function analysisStageLabel(stage) {
    return Object.hasOwn(ANALYSIS_STAGES, stage || '') ? t(ANALYSIS_STAGES[stage]) : '';
  }
  // "Analysis: a_1.xrz" + " · Track layout"; without a known stage — the text as is.
  function withAnalysisStage(text, stage) {
    const label = analysisStageLabel(stage);
    return label ? (text ? text + ' · ' + label : label) : text;
  }
  // Download toast at the "Download selected" button: job data only, no DOM.
  // job — the download job from /jobs (or null while the request is not yet accepted);
  // requested — how many records are selected; explain — translation of backend diagnostics.
  function downloadToastModel(job, requested = 0, explain = value => String(value || '')) {
    // The worker error arrives as "MyChronError: text"; the user does not need the class name.
    const reason = value => explain(String(value || '').replace(/^[A-Z]\w*(?:Error|Exception): /, ''));
    const total = Number(job?.total) || Number(requested) || 0, done = Math.min(Number(job?.downloaded) || 0, total);
    const megabytes = value => (Math.max(0, Number(value) || 0) / 1048576).toFixed(1);
    const model = {state:'running', title:t('Скачивание с прибора'), count:total ? t('Скачано {count} из {total}', {count:done, total}) : '',
      file:'', bytes:'', fraction:null, detail:'', errors:[]};
    const status = job?.status || 'queued';
    if (status === 'completed' || status === 'succeeded') {
      const errors = Array.isArray(job.result?.errors) ? job.result.errors : [];
      return {...model, state:errors.length ? 'warning' : 'done', title:t('Скачивание завершено'),
        detail:t('Сессии доступны в библиотеке.'),
        errors:errors.map(error => t('Не удалось обработать {name}: {message}', {name:error.source_name || '', message:reason(error.message)}))};
    }
    if (status === 'failed' || status === 'interrupted')
      return {...model, state:'failed', title:t('Скачивание не удалось'), errors:[reason(job.error?.message || job.message) || t('Прервано')],
        detail:t('Проверь, что MyChron включён и Mac остаётся в его сети Wi-Fi, затем снова нажми «Скачать выбранные». Уже скачанные записи отмечены в списке.')};
    if (status === 'cancelled') return {...model, state:'cancelled', title:t('Скачивание отменено')};
    const size = Number(job?.current_size) || 0, received = Math.min(Number(job?.current_bytes) || 0, size || Infinity);
    if (job?.current && done < total) {
      model.file = t('Запись {index} из {total}: {name}', {index:done + 1, total, name:job.current});
      if (size > 0) {
        model.fraction = received / size;
        model.bytes = t('{received} из {size} МБ · {percent}%', {received:megabytes(received), size:megabytes(size), percent:Math.floor(100 * model.fraction)});
      }
    } else if (total && done >= total) {
      // All records received; then analysis follows, its progress is in the job's overall fraction.
      model.detail = job.message && job.message !== 'Скачивание заездов' ? withAnalysisStage(explain(job.message), job.stage) : t('Подготовка анализа…');
      if (Number.isFinite(job.progress)) model.fraction = Math.max(0, Math.min(1, job.progress));
    } else model.detail = t('Подключение к прибору…');
    return model;
  }
  // Empty library after a failed import: the reason and next step; otherwise ''.
  // Job error — "name: reason; name: reason" (import_result) or a general reason without a name;
  // explain translates the reason. A corrupt XRZ/HRZ/XRK file creates an "Analysis error" session,
  // so what remains here is unsupported files and folders without records.
  function importFailureMessage(jobs, sessionCount, explain = value => String(value || '')) {
    if (sessionCount) return '';
    const imports = (Array.isArray(jobs) ? jobs : []).filter(job => job?.kind === 'import');
    const latest = imports.sort((a, b) => (Number(b.created) || 0) - (Number(a.created) || 0))[0];
    if (latest?.status !== 'failed') return '';
    const reason = String(latest.error?.message || latest.message || '').split('; ').filter(Boolean).map(part => {
      const named = part.match(/^([^:]+): (.+)$/);
      return named ? named[1] + ': ' + explain(named[2]) : explain(part);
    }).join('; ').replace(/\.\s*$/, '');
    return t('Последний импорт не удался: {reason}.', {reason}) + ' '
      + t('Выбери записи XRZ, HRZ или XRK (или папку с ними) либо скачай их с прибора по Wi-Fi.');
  }
  // <main> classes for the library screen (rules are in app.css): while the library is loading
  // (library-pending) or empty (library-empty), the heading with import buttons, the tracks panel,
  // search and the selection row are hidden — an empty screen with two paths and the demo remains. jobs-none — no jobs:
  // in an empty library the "Jobs" block is then hidden too; a running or failed import keeps it.
  function libraryChromeState(loaded, sessionCount, jobCount) {
    return {'library-pending': !loaded, 'library-empty': !!loaded && !sessionCount, 'jobs-none': !jobCount};
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = {autoConnectHost, deviceProgressModel, DEVICE_FLOW_STEPS, sessionHeading, rideDateLabel, lapCountLabel, sessionMinutes, sessionRideLabel, sessionMetaParts, averagePace, paceTime, signedSeconds, unanalysableFullLaps, importFailureMessage, libraryChromeState, downloadToastModel, analysisStageLabel, withAnalysisStage, changedSettings,temperatureRange, temperatureColumns, deviceConnectionStep, localNetworkModel, LOCAL_NETWORK_GRACE_MS, wifiAutoDiscoveryStep, WIFI_AUTO_DISCOVERY_WAIT_MS, WIFI_SAME_ADDRESS_MS, deviceFileInfo, matches, viewerURL, trackKey, sortSessions, groupSessions, duration, lapProgress, dateLabel, sessionTitle, sessionDateLabel, defaultComparisonLap, recordingDateKey, visibleSessionLaps, lapTimeColor, metadataLabel, metadataPatch, progressionBounds, progressionScaleForSession, progressionRange, progressionOutsideCount, progressionCaption, progressionTicks, MAX_COMPARE_LAPS, defaultCompareSelection, compareOrder, compareLabel, compareViewerOptions, updateRequiredModel, sectorTime, gapToBest, partialLapLabel};
  if (typeof document === 'undefined') return;
  const $ = id => document.getElementById(id), selected = new Set();
  const stateKey = 'lapscope-library-ui-v1';
  let saved = {};
  try { saved = JSON.parse(sessionStorage.getItem(stateKey) || '{}'); } catch (_) { /* Storage is optional. */ }
  let sessions = [], jobs = [], catalogs = {karts:[],tires:[]}, deviceFiles = [], listedHost = '', polling = false, pollTimer;
  let sessionSignature = '', jobSignature = '', screen = 'library', currentId = '', detail = null, currentLap = '', filter = saved.filter || '';
  let progressionScale={sessionId:'',mode:'focus',bounds:null}, progressionDraft=false;
  let wifiState = null, wifiRequest = null, networkRefreshing = false, deviceEpoch = 0, knownDevices = [];
  // localNetwork — current Local Network probe before the search (see requestDiscovery).
  let localNetwork = null, localNetworkTimer = null, discoveryDenials = 0;
  // wifiAutoDiscovery — waiting for an address after connecting in the Wi-Fi window: {started, previous, wifiRequest, wifiFresh}.
  // addressBeforeWifiSetup — Wi-Fi address before the window was opened (see wifiAutoDiscoveryStep).
  let wifiAutoDiscovery = null, wifiAutoDiscoveryTimer = null, addressBeforeWifiSetup = null;
  // deviceFlow — stage of the automatic path to the record list for the loader: network | device | sessions | null.
  // autoFoundEpoch — the network (deviceEpoch) in which a search has already run: auto-search is not repeated in it.
  let deviceFlow = null, autoFoundEpoch = -1;
  // The macOS permissions notice has been shown (device_permissions_notice in library settings);
  // permissionsNoticeAction — the action waiting for "Got it".
  let permissionsNoticeSeen = false, permissionsNoticeAction = null;
  // Laps checked for comparison: kept across table redraws and moving to the viewer,
  // reset when the session changes. explicit=false — still the default choice (best + second).
  let compareState = {session:'', ids:[], explicit:false}, lapPicked = false;
  let sortColumn = 'date', sortDirection = -1, deleteIds = [];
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
    // Track messages with names and numbers: catalog template + substitution.
    for(const key of ['Трасса «{a}» уже есть. Выберите её в списке трасс.','Трасса «{a}» уже есть. Перенесите конфигурацию в неё или объедините конфигурации.','Конфигурация используется в сессиях: {a}. Подтвердите отвязку или объедините её с другой конфигурацией.','В трассе «{a}» уже есть конфигурация «{b}». Объедините их или переименуйте конфигурацию.','Нельзя объединить: {a}. Это разные конфигурации трассы.']) {
      const pattern=new RegExp('^'+key.replace(/[.*+?^${}()|[\]\\]/g,'\\$&').replace(/\\\{[ab]\\\}/g,'(.+?)')+'$'), match=normalized.match(pattern);
      if(match)return t(key,{a:key.startsWith('Нельзя')?t(match[1]):match[1],b:match[2]});
    }
    for(const prefix of ['Копирование: ','Анализ: ','Повторный анализ: ','Некорректное значение атрибута: ','Заезд отсутствует в свежем списке: ','SHA-256 не совпадает с манифестом ','Ошибка доступа к связке ключей macOS ','Сервис обмена вернул ошибку '])if(message.startsWith(prefix))return t(prefix)+message.slice(prefix.length);
    if(message.startsWith('Неполный круг: '))return message.endsWith('out')?'Out lap':message.endsWith('in')?'In lap':'Incomplete lap';
    return 'Analysis or device operation unavailable. Original diagnostic: '+message;
  }
  let lapInfoTooltip, lapInfoTimer;
  function hideLapInfo() {
    clearTimeout(lapInfoTimer);
    if(lapInfoTooltip)lapInfoTooltip.hidden=true;
  }
  // Why a lap cannot be analyzed: incomplete-lap type or GPS parsing rejection reason.
  function lapUnavailableMessage(item) {
    const kind={out:t('Выездной круг'),in:t('Въездной круг')}[item.type];
    const reason=kind && (!item.reason || item.reason.startsWith('Неполный круг:'))
      ? t('Неполный круг — анализ недоступен.') : diagnostic(item.reason);
    return [kind || t('Недоступен для анализа'),reason].filter(Boolean).join('\n');
  }
  function lapInfoButton(item) {
    const message=lapUnavailableMessage(item);
    const info=button('i',event=>{event.stopPropagation();show();},'lap-info');
    info.setAttribute('aria-label',t('Информация о круге'));
    info.setAttribute('aria-describedby','lapInfoTooltip');
    if(!lapInfoTooltip){
      lapInfoTooltip=text('div','','lap-info-tooltip');lapInfoTooltip.id='lapInfoTooltip';
      lapInfoTooltip.setAttribute('role','tooltip');lapInfoTooltip.hidden=true;document.body.append(lapInfoTooltip);
      lapInfoTooltip.addEventListener('pointerenter',()=>clearTimeout(lapInfoTimer));
      lapInfoTooltip.addEventListener('pointerleave',hideLapInfo);
    }
    function show(){
      clearTimeout(lapInfoTimer);lapInfoTooltip.textContent=message;lapInfoTooltip.hidden=false;
      const box=info.getBoundingClientRect(),tip=lapInfoTooltip.getBoundingClientRect();
      lapInfoTooltip.style.left=Math.max(8,Math.min(box.left,global.innerWidth-tip.width-8))+'px';
      lapInfoTooltip.style.top=Math.max(8,box.bottom+6+tip.height<=global.innerHeight-8 ? box.bottom+6 : box.top-tip.height-6)+'px';
    }
    info.addEventListener('pointerenter',show);
    info.addEventListener('pointerleave',()=>{if(document.activeElement!==info)lapInfoTimer=setTimeout(hideLapInfo,120);});
    info.addEventListener('focus',show);info.addEventListener('blur',hideLapInfo);
    return info;
  }
  global.addEventListener('scroll',hideLapInfo,true);
  global.addEventListener('resize',hideLapInfo);
  document.addEventListener('keydown',event=>{if(event.key==='Escape')hideLapInfo();});
  function report(error) { $('message').textContent = diagnostic(error); }
  function clearReport() { $('message').textContent=''; }
  // The target action cannot run without the previous step: show the reason and lead to the needed element,
  // rather than leave the button silently disabled.
  function nudge(target, message, status=$('message')) {
    if (status && message) { status.textContent = message; status.hidden = false; }
    if (!target) return;
    const details = target.closest('details'); if (details) details.open = true;
    target.classList.remove('needs-attention'); void target.offsetWidth; target.classList.add('needs-attention');
    target.scrollIntoView({block:'nearest'}); target.focus({preventScroll:true});
    clearTimeout(target.nudgeTimer); target.nudgeTimer = setTimeout(() => target.classList.remove('needs-attention'), 1800);
  }
  function remember() { try { sessionStorage.setItem(stateKey,JSON.stringify({filter,search:$('search').value,libraryScroll,currentId,currentLap,compare:compareState})); } catch (_) { /* The app remains usable without web storage. */ } }
  function importedLabel(session) { const value=session.imported_at ?? session.created; return Number.isFinite(value) ? new Date(value*1000).toLocaleString(I.locale,{day:'2-digit',month:'2-digit',year:'2-digit',hour:'2-digit',minute:'2-digit'}) : '—'; }
  function showUpdateRequired(model) {
    if (!model) return;
    $('updateRequiredText').textContent = model.text;
    $('updateRequiredLink').hidden = !model.url;
    if (model.url) $('updateRequiredLink').href = model.url;
    $('updateRequired').hidden = false;
  }
  async function api(path, body, method) {
    try {
      const response = await fetch('/api/v1/' + path, {credentials:'same-origin', method:method || (body ? 'POST' : 'GET'), ...(body ? {headers:{'Content-Type':'application/json'},body:JSON.stringify(body)} : {})});
      const result = await response.json();
      if (!response.ok) {
        const error = new Error(diagnostic(result.error?.message || result.message || t('Ошибка ') + response.status));
        error.code = result.error?.code;
        showUpdateRequired(updateRequiredModel(result.error));
        throw error;
      }
      return result;
    } catch (error) {
      // "Report a problem" buffer: method and path without query; request bodies are not recorded.
      global.PhastaDiagnostics?.buffer.record('api', (method || (body ? 'POST' : 'GET')) + ' ' + String(path).split('?')[0] + ': ' + (error?.message || error));
      throw error;
    }
  }
  const sessionMenu=actionMenu('sessionMore','sessionMoreMenu'), sectorMenu=actionMenu('sectorMenuButton','sectorMenu');
  const tracksUI=global.PhastaTracks.create({api,t,duration,getSessions:()=>sessions,nudge,onResults:()=>{if(screen!=='session')return;if(headerSession&&sessionId(headerSession)===currentId)renderSessionStats(headerSession);if(detail)renderLaps();},report});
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
  // Experiment: track layout and best lap of the demo in the demo row (GET /api/v1/demo, outline field in demo/demo.json).
  // Single request; without a package, without a layout or on error the row stays without a thumbnail.
  let demoPreview=null,demoInfo=null;
  function renderDemoPreview() {
    if(!demoPreview)demoPreview=api('demo').then(info=>{demoInfo=info;paintDemoPreview();}).catch(()=>{});
  }
  function paintDemoPreview() {
    const info=demoInfo;if(!info||outlinePoints(info.outline).length<2)return;
    $('emptyDemoTrack').replaceChildren(thumbnail(info.outline,info.track_name||''));$('emptyDemoTrack').hidden=false;
    $('emptyDemoCaption').textContent=t('{track} · кругов: {count} · лучший {best}',{track:info.track_name||'',count:info.lap_count??'',best:info.best_lap||''});
    $('emptyDemoCaption').hidden=false;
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
    const chosen=sessions.filter(s=>selected.has(sessionId(s)));
    const analyzing=chosen.some(s=>s.status==='analyzing'), notReady=chosen.some(s=>s.status!=='ready');
    // Without a selection the buttons are active and suggest checking sessions; the user cannot speed up analysis — then the buttons are disabled with a reason.
    const reason=analyzing?t('дождись окончания анализа выбранных сессий'):notReady?t('для сравнения и экспорта нужны сессии с готовым анализом'):'';
    $('selectionCount').textContent=selected.size?[tr`Выбрано сессий: ${selected.size}`,reason].filter(Boolean).join(' · '):t('Флажки — сравнение · строка — открыть сессию');
    $('compare').disabled=$('export').disabled=notReady; $('clearSelection').hidden=!selected.size;
    $('deleteSession').disabled=analyzing;
  }
  // true if sessions are selected; otherwise hints how to select them (or to add records first).
  function requireSelection() {
    if(selected.size)return true;
    const status=$('selectionCount');
    if(!sessions.length){nudge($('emptyImport').offsetParent?$('emptyImport'):$('import'),t('Сначала импортируй запись или скачай её с прибора.'),status);return false;}
    const first=$('sessions').querySelector('input[type=checkbox]:not(:disabled)');
    nudge(first||$('search'),first?t('Сначала отметь сессии флажками.'):t('В списке нет доступных сессий. Измени поиск или фильтр трека.'),status);
    return false;
  }
  function renderSessions() {
    renderTracks();
    for (const id of selected) if (!sessions.some(s=>sessionId(s)===id&&s.status!=='analyzing')) selected.delete(id);
    const visible=sortSessions(sessions.filter(s=>(!filter||trackKey(s)===filter)&&matches(s,$('search').value,catalogs)), 'date', -1);
    renderRecentSession(visible);
    const group=groupSessions(sessions).find(g=>g.key===filter);
    $('libraryHeading').textContent=group ? group.name+(group.configuration?' · '+group.configuration:'') : t('Все треки');
    $('sessionCount').textContent=tr`${visible.length} из ${sessions.length} сессий`;
    renderImportFailure();
    $('libraryLoading').hidden=loaded; $('libraryEmpty').hidden=!loaded||sessions.length>0; syncLibraryChrome(); if(!$('libraryEmpty').hidden)renderDemoPreview(); $('noResults').hidden=!loaded||!sessions.length||!!visible.length;
    $('sessionTable').hidden=!visible.length;
    $('sessions').replaceChildren();
    for (const node of document.querySelectorAll('#sessionTable [data-sort]')) {
      const th = node.closest('th');
      if (node.dataset.sort === sortColumn) th.setAttribute('aria-sort', sortDirection > 0 ? 'ascending' : 'descending');
      else th.removeAttribute('aria-sort');
    }
    for (const session of sortSessions(visible, sortColumn, sortDirection, catalogs)) {
      const id=sessionId(session),row=text('tr','','session-row'+(selected.has(id)?' selected':''));row.dataset.sessionId=id;
      const cell=text('td','','session-pick'),check=document.createElement('input');check.type='checkbox';check.checked=selected.has(id);check.disabled=session.status==='analyzing';check.setAttribute('aria-label',t('Выбрать сессию ')+session.source_name);cell.append(check);row.append(cell);
      // The whole checkbox cell is the click zone: toggles the selection and does not open the session.
      cell.addEventListener('click',event=>{event.stopPropagation();if(event.target!==check&&!check.disabled)check.click();});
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
    hideLapInfo();sessionMenu.close(false);sectorMenu.close(false);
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
    if(screen==='settings'&&!settingsSaving&&settingsDirty()&&hash!==previousHash){
      pendingDestination=hash;history.replaceState(null,'',previousHash);$('settingsUnsavedDialog').showModal();return;
    }
    if(screen==='library'&&hasRouted)libraryScroll=global.scrollY;
    hasRouted=true;previousHash=hash;clearReport();
    const params=new URLSearchParams(hash.slice(1)), kind=params.has('session')?'session':params.has('details')?'details':'';
    if(kind){currentId=params.get(kind);requestedLap=params.get('lap')||'';showScreen(kind);global.scrollTo(0,0);if(kind==='details')await openEditor();else await loadSession();}
    else {generation++;showScreen(['device','settings','tracks'].includes(hash.slice(1).split('&')[0])?hash.slice(1).split('&')[0]:'library');if(screen==='library'){restoreLibraryScroll=true;renderSessions();}else {global.scrollTo(0,0);if(screen==='tracks')await tracksUI.open(params);}}
    const returnPath=params.get('return')||'';
    $('settingsReturn').hidden=screen!=='settings'||!/^\/viewer\?/.test(returnPath)||returnPath.includes('\\');
    $('settingsReturn').dataset.returnPath=$('settingsReturn').hidden?'':returnPath;
    // #account comes from the Account button on the analysis page: the library with the account window on top.
    if(hash==='#account'){history.replaceState(null,'','#library');previousHash='#library';community.open('account');}
    // report=1 is removed from the URL, return=… (coming from the viewer) stays for "← Back to analysis".
    if(screen==='settings'&&params.get('report')==='1'){const kept=$('settingsReturn').dataset.returnPath?'#settings&return='+encodeURIComponent(returnPath):'#settings';history.replaceState(null,'',kept);previousHash=kept;reportUI?.open();}
    remember();
  }
  function sessionInfo() { return sessions.find(s=>sessionId(s)===currentId); }
  let headerSession=null;
  // The track layout in the header leads to "Tracks": to the linked sector configuration, if known.
  function sessionOutlineURL(session) {
    const sectors=tracksUI.sectors,id=sessionId(session);
    return tracksUI.configureURL(id,session.sector_binding?.configuration_id||(sectors?.sessionId===id?sectors.configurationId:''));
  }
  function renderSessionHeader(session) {
    headerSession=session;
    const outline=$('sessionOutline'),label=t('Открыть в «Трассах»');
    outline.replaceChildren(thumbnail(session.track_outline,trackName(session)));outline.href=sessionOutlineURL(session);outline.title=label;outline.setAttribute('aria-label',label+' · '+trackName(session));
    $('sessionHeading').textContent=sessionHeading(session);
    const ride=sessionRideLabel(session,detail?.laps);$('sessionRide').textContent=ride;$('sessionRide').hidden=!ride;
    const meta=sessionMetaParts(session,catalogs).join(' · ');$('sessionMeta').textContent=meta;$('sessionMeta').hidden=!meta;
    const a=session.attributes||{};$('sessionNotes').hidden=!a.notes;$('sessionNotes').textContent=a.notes||'';
    renderSessionStats(session);
    $('reanalyze').disabled=session.status==='analyzing';
    $('editSession').disabled=false;
  }
  function sessionStat(label, value, extra, options={}) {
    const node=text(options.href?'a':'div','','session-stat'+(options.className?' '+options.className:''));
    if(options.href)node.href=options.href;if(options.title)node.title=options.title;
    node.append(text('span',label,'session-stat-label'),text('strong',value,'session-stat-value'));
    if(extra)node.append(text('span',extra,'session-stat-extra'));
    // A clickable stat is styled as a button with an arrow so it is clear it opens the analysis.
    if(options.href){const arrow=text('span','→','session-stat-arrow');arrow.setAttribute('aria-hidden','true');node.append(arrow);}
    return node;
  }
  // Stats row under the header. Theoretical best comes from already loaded sectors (tracksUI),
  // without starting a calculation; the item appears only when sectors are ready and laps have a sector breakdown.
  function renderSessionStats(session) {
    const items=[],best=session.best_full_lap,lap=detail?.laps.find(item=>item.lap===best?.lap);
    if(best){
      const analysis=lap?.eligible?{href:viewerURL([sessionId(session)],{lapA:lap.id,view:'single'}),title:t('Анализ круга ')+lap.lap}:{title:lap?.reason?diagnostic(lap.reason):''};
      items.push(sessionStat(t('Лучший'),best.time||duration(best.duration_ms),Number.isInteger(best.lap)?tr`круг ${best.lap}`:'',{className:'session-stat-best',...analysis}));
    }
    const sectors=tracksUI.sectors,theoretical=sectors?.sessionId===sessionId(session)&&sectors.status==='ready'&&sectors.summary?.sources?.length?sectors.summary.theoretical_best_ms:null;
    if(Number.isFinite(theoretical))items.push(sessionStat(t('Теоретический'),duration(theoretical),Number.isFinite(best?.duration_ms)?signedSeconds(theoretical-best.duration_ms):'',
      {className:'session-stat-theoretical',title:t('Сумма лучших секторов — не реально проеханный круг и не обещание достижимого времени.')}));
    const pace=averagePace(detail?.laps||(session.lap_pace||[]).map(item=>({...item,type:'full'})));
    if(pace)items.push(sessionStat(t('Средний'),paceTime(pace.median_ms),'± '+pace.sigma_s.toFixed(2),
      {className:'session-stat-pace',title:t('Медиана и разброс полных кругов в пределах 107% от лучшего ({n} из {total})',{n:pace.count,total:pace.total})}));
    const speed=Number(session.max_gps_speed_kmh);
    if(session.max_gps_speed_kmh!=null&&Number.isFinite(speed)&&speed>0)items.push(sessionStat(t('Макс. скорость'),t('{speed} км/ч',{speed:Math.round(speed)}),'',{className:'session-stat-speed'}));
    $('sessionStats').replaceChildren(...items);$('sessionStats').hidden=!items.length;
    const missing=detail?unanalysableFullLaps(detail.laps):0;
    $('sessionStatsNote').textContent=missing?I.plural(missing,'{count} полный круг без пригодного GPS — его нельзя анализировать|{count} полных круга без пригодного GPS — их нельзя анализировать|{count} полных кругов без пригодного GPS — их нельзя анализировать'):'';
    $('sessionStatsNote').hidden=!missing;
    $('sessionOutline').href=sessionOutlineURL(session);
  }
  // Menu button (session header "⋯", laps block "Sectors ⚙"): aria-haspopup/aria-expanded, items are role=menuitem
  // (they can be redrawn). Arrows/Home/End move focus, Esc, Tab and a click outside the menu close it;
  // focus returns to the button. Choosing an item closes the menu before its action — a dialog then returns focus to the button.
  function actionMenu(buttonId, menuId) {
    const control=$(buttonId), menu=$(menuId);
    const items=()=>[...menu.querySelectorAll('[role=menuitem]')].filter(item=>!item.hidden&&!item.disabled);
    function open(focusLast=false) {
      menu.hidden=false;control.setAttribute('aria-expanded','true');
      const list=items();(focusLast?list.at(-1):list[0])?.focus();
    }
    function close(returnFocus=true) {
      if(menu.hidden)return;
      menu.hidden=true;control.setAttribute('aria-expanded','false');
      if(returnFocus)control.focus();
    }
    control.addEventListener('click',()=>{if(menu.hidden)open();else close();});
    control.addEventListener('keydown',event=>{if(['ArrowDown','ArrowUp'].includes(event.key)){event.preventDefault();open(event.key==='ArrowUp');}});
    menu.addEventListener('keydown',event=>{
      const list=items(),index=list.indexOf(document.activeElement);
      if(event.key==='Escape'){event.preventDefault();event.stopPropagation();close();}
      else if(event.key==='Tab')close(false);
      else if(['ArrowDown','ArrowUp','Home','End'].includes(event.key)&&list.length){event.preventDefault();
        const next={ArrowDown:(index+1)%list.length,ArrowUp:(index-1+list.length)%list.length,Home:0,End:list.length-1}[event.key];list[next].focus();}
    });
    menu.addEventListener('click',event=>{if(event.target.closest('[role=menuitem]'))close();},true);
    // A click outside the menu closes it; focus returns to the button only if it was inside the menu.
    document.addEventListener('pointerdown',event=>{if(!menu.hidden&&!menu.contains(event.target)&&!control.contains(event.target))close(menu.contains(document.activeElement));},true);
    return {open,close};
  }
  async function loadSession() {
    if(progressionScale.sessionId!==currentId){progressionScale=progressionScaleForSession(progressionScale,currentId);progressionDraft=false;$('progressionScaleError').textContent='';for(const id of ['progressionMin','progressionMax'])$(id).removeAttribute('aria-invalid');}
    if(compareState.session!==currentId){
      const stored=saved.compare;saved.compare=null;lapPicked=false;
      compareState=stored?.session===currentId&&Array.isArray(stored.ids)?{session:currentId,ids:stored.ids.filter(id=>typeof id==='string'),explicit:!!stored.explicit}:{session:currentId,ids:[],explicit:false};
    }
    const token=++generation;tracksUI.resetSession(currentId);detail=null;$('communityShare').disabled=true;$('lapContent').hidden=true;$('detailStatus').textContent=t('Загрузка сессии…');$('editSession').disabled=true;
    try {
      let session=sessionInfo();if(!session)session=(await api('sessions/'+encodeURIComponent(currentId))).session;
      if(token!==generation)return;
      renderSessionHeader(session);
      if(session.status!=='ready'){$('detailStatus').textContent=(t(statuses[session.status]||session.status))+(session.error?' · '+diagnostic(session.error):'')+(session.status==='failed'?' '+t('Попробуй «Пересчитать» в разделе «Повторный анализ записи» ниже. Если ошибка повторится, файл может быть повреждён: скачай запись с прибора заново или сообщи о проблеме (Справка → Сообщить о проблеме…).'):'');detailSignature=JSON.stringify(session);return;}
      const data=await api('sessions/'+encodeURIComponent(currentId)+'/laps');if(token!==generation)return;
      detail={...data,laps:data.laps.map(lap=>({...lap,id:lap.id||currentId+':'+lap.lap}))};
      const preferred=requestedLap||(saved.currentId===currentId?saved.currentLap:currentLap);
      currentLap=detail.laps.some(lap=>lap.id===preferred)?preferred:(detail.laps.find(lap=>lap.lap===session.best_full_lap?.lap&&lap.eligible)||detail.laps.find(lap=>lap.eligible)||detail.laps[0])?.id||'';
      $('detailStatus').textContent=(detail.warning?diagnostic(detail.warning):'')||(!detail.laps.length?t('В этой записи нет кругов.'):'');
      renderSessionHeader(session);$('communityShare').disabled=false;$('lapContent').hidden=false;renderLaps();detailSignature=JSON.stringify(session);tracksUI.loadSession(currentId);
    }catch(error){if(token===generation){$('detailStatus').textContent=diagnostic(error);report(error);}}
  }
  // A point on the lap time chart also marks the lap in the table (class selected); analysis and comparison do not depend on it.
  function selectLap(id) { requestedLap='';currentLap=id;lapPicked=true;saved.currentLap=id;saved.currentId=currentId;remember();renderLaps(); }
  // The compare button reflects the checked laps; the viewer URL is in data-href (a click opens the same one).
  function renderCompareButton() {
    const laps=detail?.laps||[],order=compareOrder(laps,compareState.ids),options=compareViewerOptions(order),control=$('compareLaps');
    control.textContent=compareLabel(order);control.disabled=!options;
    control.title=options?'':t(laps.filter(compareEligible).length<2?'Нет второго пригодного круга':'Отметь 2–4 круга');
    control.dataset.href=options?viewerURL([currentId],options):'';
  }
  // Checkboxes after a selection change: with four checked the rest are disabled; the table is not redrawn,
  // so focus stays on the checkbox.
  function syncCompareChecks() {
    const full=compareState.ids.length>=MAX_COMPARE_LAPS;
    for(const check of $('sessionLaps').querySelectorAll('input.lap-compare')){
      check.checked=compareState.ids.includes(check.dataset.lapId);check.disabled=full&&!check.checked;
      check.closest('td').title=check.disabled?t('Можно сравнить до 4 кругов'):'';
    }
    renderCompareButton();
  }
  function toggleCompare(id, on) {
    const ids=compareState.ids.filter(other=>other!==id);
    if(on&&ids.length<MAX_COMPARE_LAPS)ids.push(id);
    compareState={...compareState,ids,explicit:true};remember();syncCompareChecks();
  }
  // Laps table: compare checkbox · lap · time · sectors · gap · temperatures · "Analysis →".
  // A click or Enter on an eligible row opens the lap analysis; incomplete laps are a dimmed row with a label.
  function renderLaps() {
    if(!detail)return;
    const excluded=new Set(tracksUI.sectors?.excludedLapIds||[]);
    const best=Math.min(...detail.laps.filter(timedFullLap).map(l=>l.duration_ms));
    const eligibleIds=new Set(detail.laps.filter(compareEligible).map(lap=>lap.id));
    compareState.ids=compareState.explicit?compareState.ids.filter(id=>eligibleIds.has(id)).slice(0,MAX_COMPARE_LAPS):defaultCompareSelection(detail.laps);
    hideLapInfo();
    $('sessionLaps').replaceChildren();
    const temperatures=temperatureColumns(detail),sectorNames=tracksUI.headers();
    const hidden=value=>text('span',value,'visually-hidden');
    const pickHead=text('th','','lap-pick');pickHead.append(hidden(t('Сравнить')));
    const gapHead=text('th',t('К лучшему, с'),'num lap-gap');gapHead.title=t('Лучший — фиолетовый · быстрые — зелёные · +0,5 с — жёлтый · +2 с — красный');
    const openHead=text('th','','lap-open');openHead.append(hidden(t('Анализ')));
    $('sessionLapTable').querySelector('thead tr').replaceChildren(pickHead,text('th',t('Круг')),text('th',t('Время')),...sectorNames.map(name=>text('th',name,'num')),gapHead,...temperatures.map(channel=>text('th',channel.label)),openHead);
    for(const item of visibleSessionLaps(detail.laps)){
      const full=item.type==='full',isBest=timedFullLap(item)&&item.duration_ms===best,time=item.time||duration(item.duration_ms);
      const row=text('tr','','lap-row'+(item.eligible?' lap-analysable':'')+(isBest?' lap-best':'')+(full?'':' lap-partial')+(lapPicked&&item.id===currentLap?' selected':''));
      row.dataset.lapId=item.id;
      if(excluded.has(item.id)){
        row.classList.add('lap-excluded');row.title=t('Исключён из расчёта секторов');
      }
      const pick=text('td','','lap-pick');
      if(item.eligible){
        const label=text('label','','lap-pick-label'),check=text('input','','lap-compare');
        check.type='checkbox';check.dataset.lapId=item.id;check.setAttribute('aria-label',tr`Сравнить круг ${item.lap}`);
        check.addEventListener('change',()=>toggleCompare(item.id,check.checked));
        label.append(check);pick.append(label);
      }
      // The checkbox and its cell do not open the analysis; a click on the cell next to the checkbox toggles it.
      pick.addEventListener('click',event=>{event.stopPropagation();const check=pick.querySelector('input');if(check&&!check.disabled&&!event.target.closest('label'))check.click();});
      const number=text('td',String(item.lap),'lap-number');
      // ⓘ — a keyboard-accessible reason why the lap cannot be analyzed (for incomplete ones also a label in the row).
      if(!item.eligible)number.append(lapInfoButton(item));
      const timeCell=text('td',time,'num lap-time'+(isBest?' lap-time-best':''));
      if(isBest)timeCell.append(hidden(' · '+t('лучший')));
      row.append(pick,number,timeCell);
      if(full){
        for(const sector of tracksUI.cells(item.id)){const cell=text('td',sectorTime(sector.ms),'num sector-time'+(sector.best?' sector-best':''));if(sector.ms===null)cell.title=sector.reason;row.append(cell);}
        // Color scale is on the gap: green → yellow (+0.5 s) → red (+2 s); the best has "—".
        const gap=text('td',gapToBest(item,best),'num lap-gap'),color=!isBest&&lapTimeColor(item,best);
        if(color)gap.style.color=color;
        row.append(gap);
      }else{
        const label=text('td',partialLapLabel(item),'lap-partial-label');label.colSpan=sectorNames.length+1;row.append(label);
      }
      for(const channel of temperatures){
        const range=temperatureRange(item.temperature_ranges?.[channel.id]),cell=text('td','','num');
        if(range!=='—' && item.eligible){
          const link=text('a',range,'temperature-range');
          link.href=viewerURL([currentId],{lapA:item.id,view:'single',chart:channel.id});
          link.title=t('Анализ круга ')+item.lap+' · '+channel.label;
          link.addEventListener('click',()=>{currentLap=item.id;remember();});
          cell.append(link);
        }else cell.textContent=range;
        cell.title=channel.source;row.append(cell);
      }
      const open=text('td','','lap-open');row.append(open);
      if(item.eligible){
        // The "Analysis →" link has the same target as the former "Lap N analysis" button; the row just forwards the click to it.
        const link=text('a',t('Анализ')+' →','lap-open-link');
        link.href=viewerURL([currentId],{lapA:item.id,view:'single'});link.tabIndex=-1;link.setAttribute('aria-hidden','true');
        link.addEventListener('click',()=>{requestedLap='';currentLap=item.id;saved.currentLap=item.id;saved.currentId=currentId;remember();});
        open.append(link);
        row.tabIndex=0;
        row.setAttribute('aria-label',t('Анализ круга {lap} · {time}',{lap:item.lap,time})+(isBest?' · '+t('лучший'):''));
        row.addEventListener('click',event=>{if(!event.target.closest('a,button,input,label'))link.click();});
        row.addEventListener('keydown',event=>{if(event.target===row&&(event.key==='Enter'||event.key===' ')){event.preventDefault();link.click();}});
      }else row.title=lapUnavailableMessage(item);
      $('sessionLaps').append(row);
    }
    syncCompareChecks();
    renderProgression();
  }
  function renderProgression() {
    const points=lapProgress(detail?.laps||[],tracksUI.sectors?.excludedLapIds),custom=progressionScale.mode==='manual';$('progression').replaceChildren();
    $('progressionModes').hidden=!points.length;$('progressionControls').hidden=!points.length||!custom;
    if(!points.length){$('progressionRangeInfo').textContent='';$('progression').append(text('p',t('Нет времён кругов для графика.'),'empty-state muted'));return;}
    const width=Math.max(500,$('progression').clientWidth||800),height=230,left=58,right=width-22,top=14,bottom=191;
    const {low,high}=progressionRange(points,progressionScale);
    const outside=progressionOutsideCount(points,{low,high});
    if(!progressionDraft){$('progressionMin').value=low.toFixed(3);$('progressionMax').value=high.toFixed(3);}
    for(const [id,mode] of [['progressionFocus','focus'],['progressionAll','all'],['progressionCustom','manual']])$(id).setAttribute('aria-pressed',String(progressionScale.mode===mode));
    $('progressionRangeInfo').textContent=outside?t('Вне диапазона: {count}',{count:outside}):'';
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
    chart.append(svg('text',{x:right,y:height-2,'text-anchor':'end'},t('Номер круга')));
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
      const caption=progressionCaption(point);
      const show=()=>showTip(px,py,caption);
      // Each lap owns the strip halfway to its neighbours, including gaps in lap numbers.
      const start=index===0 ? left : (x(points[index-1].x)+px)/2;
      const end=index===points.length-1 ? right : (px+x(points[index+1].x))/2;
      const strip=svg('rect',{x:start,y:top,width:end-start,height:bottom-top,fill:'transparent'});
      strip.addEventListener('pointerenter',show);
      if(!outside)hitAreas.append(strip);
      const selected=point.id===currentLap;
      const dot=svg('circle',{cx:px,cy:py,r:selected?6:4,fill:point.eligible?'var(--a)':'var(--panel)',class:'progression-point'+(selected?' selected':'')+(outside?' outside-range':''),'data-lap-id':point.id,'data-time-ms':point.duration_ms,'aria-hidden':String(outside),tabindex:outside?-1:0,role:'button','aria-label':tr`Выбрать круг ${point.lap}: ${time}`+(point.eligible?'':'. '+t('Для этого круга анализ недоступен')),'aria-pressed':String(selected)});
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
  // "Custom" opens fields with the current scale bounds; the chart does not change until "Apply".
  $('progressionCustom').addEventListener('click',()=>{
    if(progressionScale.mode==='manual')return;
    const range=progressionRange(lapProgress(detail?.laps||[],tracksUI.sectors?.excludedLapIds),progressionScale);
    if(!range)return;
    progressionScale={sessionId:currentId,mode:'manual',bounds:range};progressionDraft=false;
    $('progressionScaleError').textContent='';
    for(const id of ['progressionMin','progressionMax'])$(id).removeAttribute('aria-invalid');
    renderProgression();
  });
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
    $('kartHint').textContent=type?'':t('Модель выбирается после типа карта.');
    $('tireHint').textContent=type==='rental'?t('Можно оставить стандартные шины или уточнить модель.'):type==='sport'?t('Выбери модель установленных шин. Если неизвестна — оставь «Не указаны».'):'';
  }
  async function openEditor() {
    const token=++generation;$('detailsError').textContent='';$('detailsImported').textContent='';$('detailsForm').inert=true;editorDirty=false;$('catalogEditor').hidden=true;$('addCatalog').disabled=false;
    try {
      const [result,entries]=await Promise.all([api('sessions/'+encodeURIComponent(currentId)),api('catalogs')]);if(token!==generation)return;
      catalogs=entries;const session=result.session,a=session.attributes||{};$('detailsContext').textContent=trackName(session)+' · '+sessionDateLabel(session);$('detailsImported').textContent=t('Добавлено в библиотеку: {date}',{date:importedLabel(session)});$('originalTrack').textContent=t('Название с лэптаймера: ')+(session.track||t('не указано'))+t(' · исходная запись сохраняется без изменений.');$('trackName').placeholder=session.track||t('Название трека');
      for(const [key,id] of Object.entries(fields))if(!['kart_id','tire_id'].includes(key))$(id).value=a[key]||'';
      for(const [id,key] of [['driverName','driver_display'],['vehicleName','vehicle_display'],['eventName','event_display']])$(id).placeholder=session[key]||'';
      refreshCatalogOptions(a);$('detailsBack').href='#session='+encodeURIComponent(currentId);$('detailsForm').inert=false;$('saveDetails').disabled=false;
    }catch(error){if(token===generation){$('detailsError').textContent=diagnostic(error);$('detailsForm').inert=false;$('saveDetails').disabled=true;}}
  }
  function closeEditor() {editorDirty=false;location.hash='session='+encodeURIComponent(currentId);}
  function startCatalog(kind) {catalogGeneration++;catalogKind=kind;$('catalogTitle').textContent=kind==='karts'?t('Название / модель карта'):t('Название / модель шин');$('catalogName').value='';$('catalogStatus').textContent='';$('catalogEditor').hidden=false;$('catalogName').focus();}
  function syncLibraryChrome() {
    const state=libraryChromeState(loaded,sessions.length,jobs.length),main=$('main');
    for(const [name,on] of Object.entries(state))main.classList.toggle(name,on);
    // In an empty library there is nothing to do on "Tracks" (no record for a reference lap): the item is hidden, the screen leads to sessions.
    document.querySelectorAll('[data-nav="tracks"]').forEach(node=>node.hidden=state['library-empty']);
    if(state['library-empty']&&screen==='tracks'&&!tracksUI.dirty&&!tracksUI.busy)location.replace('#library');
    // A hidden search field must not hold focus (WebKit focuses the first field when a window opens).
    if((state['library-pending']||state['library-empty'])&&document.activeElement===$('search'))$('search').blur();
  }
  function renderImportFailure() {
    const message=importFailureMessage(jobs,sessions.length,diagnostic),node=$('emptyImportError');
    if(node.textContent!==message)node.textContent=message;node.hidden=!message;
  }
  function renderJobs() {
    renderImportFailure();syncLibraryChrome();
    $('jobs').replaceChildren();const count=jobs.filter(active).length;$('jobCount').textContent=count?t('· активных: ')+count:'';if(count)$('jobsDetails').open=true;
    if(!jobs.length)$('jobs').append(text('p',t('Нет активных заданий.'),'muted small'));
    const kinds={import:t('Импорт'),imports:t('Импорт'),analysis:t('Анализ'),discovery:t('Поиск прибора'),list:t('Список сессий'),device_list:t('Список сессий'),download:t('Скачивание'),downloads:t('Скачивание'),reanalyze:t('Повторный анализ'),sectors:t('Пересчёт секторов')};
    for(const job of jobs.slice(0,12)){const node=text('div','','job'),head=text('div','','job-heading');head.append(text('strong',kinds[job.kind]||job.kind),text('span',t(labels[job.status]||job.status)));node.append(head,text('p',active(job) && job.total ? downloadProgress(job) : active(job) ? withAnalysisStage(diagnostic(job.message||''),job.stage) : diagnostic(job.message||'')));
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
    $('download').disabled = deviceBusy || !available; // Without a selection the button hints to check records.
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
      const name = text('span', row.name, 'device-choice-name'), track = row.track_name || row.track;
      const metadata = [track, dateLabel(row.date)+(row.hour?' '+row.hour:''),
        row.nlap!=null?t('Круги: ')+row.nlap:'', Number(row.best)>0?'Best '+duration(Number(row.best)):''];
      name.append(text('div', metadata.filter(Boolean).join(' · '), 'small muted'));
      // Row columns are fixed in CSS (grid): an empty layout or status cell does not shift the others.
      const preview = outline ? thumbnail(outline, track) : text('span', '', 'track-thumb device-thumb-empty');
      if (!outline) preview.setAttribute('aria-hidden', 'true');
      label.append(check, preview, name);
      if (downloaded) label.append(text('strong', t('Уже в библиотеке'), 'device-choice-status'));
      label.append(text('small', row.size?(Number(row.size)/1048576).toFixed(1)+t(' МБ'):t('Размер не указан'), 'device-choice-size'));
      list.append(label);
    }
    syncDeviceSelection();
  }
  function deviceList(rows, host) {
    listedHost = host;
    deviceFiles = rows;
    renderDeviceFiles(new Set());
    $('deviceStatus').textContent = t('Подключено: ')+host+t(' · записей: ')+rows.length;
    deviceFlow = null;
    renderDeviceStep();
  }
  $('deviceSessions').addEventListener('change', syncDeviceSelection);
  $('deviceSelectAll').addEventListener('change', event => {
    for (const input of $('deviceSessions').querySelectorAll('input:not(:disabled)')) input.checked = event.target.checked;
    syncDeviceSelection();
  });
  const listRequests=new Map(),deviceJobs=new Set(),deviceRequestEpochs=new Map();
  function syncDeviceBusy(){
    // While the shell answers the Local Network probe (usually instantly), a repeated search is not needed.
    deviceBusy = pendingDeviceRequests > 0 || deviceJobs.size > 0 || localNetwork?.state === 'checking' || wifiAutoDiscovery !== null || jobs.some(job => job.kind === 'download' && active(job));
    for (const id of ['listDevice','discover','fullDiscovery','manualConnect','retryDiscovery','wifiSetup','changeWifi','foundDevice']) $(id).disabled = deviceBusy;
    $('deviceSessions').inert = deviceBusy;
    syncDeviceSelection();
    renderDeviceStep();
  }
  function downloadProgress(job) {
    const count = t('Скачано {count} из {total}', {count:job.downloaded, total:job.total});
    if (job.downloaded === job.total && job.message !== 'Скачивание заездов') return count+' · '+withAnalysisStage(diagnostic(job.message), job.stage);
    const live = downloadToastModel(job, 0, diagnostic);
    return live.bytes ? count+' · '+job.current+' · '+live.bytes : count;
  }
  // Toast at "Download selected": live progress until completion or error.
  // toastDownload.id — the job being shown; null while the request is not yet accepted.
  let toastDownload = null, toastHideTimer = 0;
  function downloadToastNode() {
    let node = $('downloadToast');
    if (node) return node;
    node = document.createElement('div');
    node.id = 'downloadToast';
    node.className = 'download-toast';
    node.setAttribute('role', 'status');
    node.hidden = true;
    $('download').after(node);
    return node;
  }
  function hideDownloadToast() {
    clearTimeout(toastHideTimer);
    toastDownload = null;
    downloadToastNode().hidden = true;
  }
  function showDownloadToast(job) {
    if (!toastDownload) return;
    const model = downloadToastModel(job, toastDownload.requested, diagnostic), node = downloadToastNode();
    const finished = model.state !== 'running';
    node.className = 'download-toast ' + model.state;
    const head = text('div', '', 'download-toast-head');
    head.append(text('strong', model.title));
    if (finished) {
      const close = button('×', hideDownloadToast, 'download-toast-close');
      close.setAttribute('aria-label', t('Закрыть'));
      head.append(close);
    }
    const parts = [head];
    if (model.count) parts.push(text('p', model.count, 'download-toast-count'));
    if (model.file) parts.push(text('p', model.file, 'download-toast-file'));
    if (model.fraction !== null) {
      const bar = document.createElement('progress');
      bar.max = 1;
      bar.value = model.fraction;
      bar.setAttribute('aria-label', t('Ход скачивания'));
      parts.push(bar);
    } else if (!finished) {
      const bar = document.createElement('progress');  // No value — indeterminate progress.
      bar.setAttribute('aria-label', t('Ход скачивания'));
      parts.push(bar);
    }
    if (model.bytes) parts.push(text('p', model.bytes, 'download-toast-bytes small muted'));
    if (model.detail) parts.push(text('p', model.detail, 'download-toast-detail small'));
    for (const error of model.errors) parts.push(text('p', error, 'download-toast-error small'));
    node.replaceChildren(...parts);
    node.hidden = false;
    if (finished && !toastDownload.finished) {
      toastDownload.finished = true;
      // A clean completion removes itself; errors stay until closed.
      if (model.state === 'done') toastHideTimer = setTimeout(hideDownloadToast, 8000);
    }
  }
  function syncDownloadToast() {
    if (!toastDownload) {
      // A job started before the page reload also gets a toast.
      const running = jobs.find(job => job.kind === 'download' && active(job));
      if (!running) return;
      toastDownload = {id:running.id, requested:running.total || 0};
    }
    if (!toastDownload.id) return;
    const job = jobs.find(item => item.id === toastDownload.id);
    if (job) showDownloadToast(job);
  }
  async function connect(host) {
    const epoch=deviceEpoch;
    if(!host.trim())throw new Error(t('Укажи IP-адрес прибора или запусти поиск.'));cancelLocalNetwork();pendingDeviceRequests++;syncDeviceBusy();$('deviceStatus').textContent=t('Подключение и чтение списка…');setDeviceFlow('sessions');
    try{const result=await api('devices/list',{host:host.trim()});listRequests.set(result.job.id,{host:host.trim(),epoch});deviceRequestEpochs.set(result.job.id,epoch);deviceJobs.add(result.job.id);clearReport();}catch(error){$('deviceStatus').textContent=diagnostic(error);setDeviceFlow(null);throw error;}finally{pendingDeviceRequests--;syncDeviceBusy();}await poll();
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
        if(deviceJobs.delete(job.id) && (job.kind==='download'||deviceRequestEpochs.get(job.id)===deviceEpoch)){if(['failed','cancelled','interrupted'].includes(job.status)){$('deviceStatus').textContent=diagnostic(job.error?.message||job.message)||t(labels[job.status]);if(job.kind!=='download')setDeviceFlow(null);}else if(job.kind==='download')$('deviceStatus').textContent=t('Скачивание завершено. Сессии доступны в библиотеке.');else if(job.kind==='discovery'&&job.result?.local_network_denied)discoveryDenied(lastDiscoveryFull);else if(job.kind==='discovery')discoveryFinished();}
      }
      for(const job of jobs)if(!active(job))deviceRequestEpochs.delete(job.id);
      const downloading = jobs.find(job => job.kind === 'download' && active(job));
      if (downloading) deviceJobs.add(downloading.id);
      if (downloading?.total) $('deviceStatus').textContent = downloadProgress(downloading);
      syncDownloadToast();
      syncDeviceBusy();
    }catch(error){$('libraryLoading').textContent=t('Не удалось загрузить библиотеку. Повторяем подключение…');report(error);}finally{
      polling=false;clearTimeout(pollTimer);
      pollTimer=setTimeout(()=>{if(!document.hidden)poll();},jobs.some(active)?250:1500);
    }
  }
  function goViewer(options) {remember();location.href=viewerURL([currentId],options);}
  // Demo session: the backend copies a ready (already analyzed) build package and returns it immediately.
  function demoStatus(message) {const node=$('emptyDemoStatus');node.textContent=message||'';node.hidden=!message;}
  $('emptyDemo').addEventListener('click',async()=>{
    const control=$('emptyDemo');control.disabled=true;clearReport();demoStatus('');
    try{const result=await api('demo',{});catalogs=await api('catalogs');await poll();if(screen==='library')openSession(sessionId(result.session));}
    catch(error){demoStatus(t('Не удалось открыть демо-сессию: {reason}',{reason:diagnostic(error)}));}
    finally{control.disabled=false;}
  });
  for(const id of ['import','emptyImport'])$(id).addEventListener('click',()=>{try{clearReport();native('import');}catch(error){report(error);}});
  $('downloadSource').addEventListener('click',()=>{try{native('saveOriginal',{session_id:currentId});}catch(error){report(error);}});
  $('export').addEventListener('click',()=>{if(!requireSelection())return;try{native('export',{session_ids:[...selected]});}catch(error){report(error);}});
  $('compare').addEventListener('click',()=>{if(!requireSelection())return;libraryScroll=global.scrollY;remember();location.href=viewerURL([...selected],{view:'compare'});});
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
    if(!requireSelection())return;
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
  function showDeleteList() {
    const chosen = sessions.filter(s => deleteIds.includes(sessionId(s))), many = chosen.length > 1, shown = 8;
    $('deleteTitle').textContent = many ? tr`Удалить сессии из библиотеки: ${chosen.length}?` : t('Удалить сессию из библиотеки?');
    $('confirmDelete').textContent = many ? tr`Удалить сессии: ${chosen.length}` : t('Удалить сессию');
    $('deleteDescription').textContent = t(many ? 'Будут удалены локальные копии записей, результаты анализа и заметки.' : 'Будут удалены локальная копия записи, результаты анализа и заметки.');
    const items = chosen.slice(0, shown).map(session => text('li', session.source_name + ' · ' + sessionTitle(session)));
    if (chosen.length > shown) items.push(text('li', tr`и ещё ${chosen.length - shown}`, 'muted'));
    $('deleteFilename').replaceChildren(...items);
  }
  $('deleteSession').addEventListener('click', () => {
    if (!requireSelection()) return;
    deleteIds = sessions.filter(s => selected.has(sessionId(s))).map(sessionId);
    if (!deleteIds.length) return;
    showDeleteList();
    $('deleteError').textContent = '';
    $('deleteDialog').showModal();
  });
  $('cancelDelete').addEventListener('click', () => $('deleteDialog').close());
  $('deleteDialog').addEventListener('cancel', event => {
    if ($('confirmDelete').disabled) event.preventDefault();
  });
  // Delete one by one: each session is deleted atomically; on failure only the undeleted ones remain in the dialog.
  $('confirmDelete').addEventListener('click', async () => {
    const ids = deleteIds.slice(), failed = [];
    let lastError = null;
    $('confirmDelete').disabled = $('cancelDelete').disabled = true;
    $('deleteError').textContent = '';
    try {
      for (const id of ids) {
        try {
          await api('sessions/' + encodeURIComponent(id), null, 'DELETE');
          selected.delete(id);
          sessions = sessions.filter(s => sessionId(s) !== id);
        } catch (error) { failed.push(id); lastError = error; }
      }
      sessionSignature = '';
      renderSessions();
      if (failed.length) {
        deleteIds = failed;
        showDeleteList();
        $('deleteError').textContent = (ids.length > 1 ? tr`Не удалось удалить сессий: ${failed.length}.` + ' ' : '') + diagnostic(lastError);
      } else $('deleteDialog').close();
      await poll();
    } finally {
      $('confirmDelete').disabled = $('cancelDelete').disabled = false;
    }
  });
  const community = global.PhastaCommunity.create({api, duration, t, diagnostic, goViewer, nudge});
  function openCommunity(mode) {
    const info = sessionInfo() || detail || {};
    community.open(mode, {id:currentId, title:sessionTitle(info),
      track:info.track_display || info.track || info.listing?.track_name || '', configuration:info.configuration || '',
      laps:detail?.laps || [], warning:detail?.warning || '', currentLap});
  }
  $('communityAccountEntry').addEventListener('click',()=>community.open('account'));
  $('communityShare').addEventListener('click',()=>openCommunity('publish'));
  $('communityBrowse').addEventListener('click',()=>openCommunity('browse'));
  $('compareLaps').addEventListener('click',()=>{const options=compareViewerOptions(compareOrder(detail?.laps||[],compareState.ids));if(options)goViewer(options);});
  $('editSession').addEventListener('click',()=>{location.hash='details='+encodeURIComponent(currentId);});
  $('reanalyze').addEventListener('click',async()=>{const control=$('reanalyze');control.disabled=true;try{await api('sessions/'+encodeURIComponent(currentId)+'/reanalyze',{});await poll();}catch(error){control.disabled=false;report(error);}});
  $('detailsForm').addEventListener('input',()=>editorDirty=true);$('detailsForm').addEventListener('change',()=>editorDirty=true);
  $('kartType').addEventListener('change',()=>{const type=$('kartType').value;refreshCatalogOptions({kart_id:'',tire_id:type==='rental'?($('tireId').value||'rental-default'):($('tireId').value==='rental-default'?'':$('tireId').value)});$('catalogEditor').hidden=true;});
  // The kart model depends on the type: without a type, lead to the "Kart type" field.
  function requireKartType(){if($('kartType').value)return true;nudge($('kartType'),t('Сначала выбери тип карта.'),$('kartHint'));return false;}
  $('kartId').addEventListener('mousedown',event=>{if(!requireKartType())event.preventDefault();});
  $('kartId').addEventListener('keydown',event=>{if(!['Tab','Shift','Escape'].includes(event.key)&&!requireKartType())event.preventDefault();});
  $('newKart').addEventListener('click',()=>{if(requireKartType())startCatalog('karts');});$('newTire').addEventListener('click',()=>startCatalog('tires'));$('cancelCatalog').addEventListener('click',()=>{catalogGeneration++;$('catalogEditor').hidden=true;});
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
  // Before the first action after which macOS asks for permissions (location — Wi-Fi network names,
  // "Local Network" — finding and connecting to the device), show a notice once, in the app's style.
  function withPermissionsNotice(action){
    if(permissionsNoticeSeen||!global.webkit?.messageHandlers?.native){action();return;}
    permissionsNoticeAction=action;$('permissionsDialog').showModal();
  }
  $('permissionsContinue').addEventListener('click',()=>{
    const action=permissionsNoticeAction;permissionsNoticeAction=null;permissionsNoticeSeen=true;$('permissionsDialog').close();
    api('settings',{device_permissions_notice:true},'PUT').catch(report);
    action?.();
  });
  $('permissionsCancel').addEventListener('click',()=>$('permissionsDialog').close());
  $('permissionsDialog').addEventListener('close',()=>{permissionsNoticeAction=null;});
  for(const id of ['wifiSetup','changeWifi'])$(id).addEventListener('click',()=>{cancelWifiAutoDiscovery();withPermissionsNotice(()=>{addressBeforeWifiSetup=networkData?.address||null;try{native('wifiSetup');}catch(error){report(error);}});});
  $('listDevice').addEventListener('click',()=>withPermissionsNotice(()=>connect($('foundDevice').value).catch(report)));
  $('manualConnect').addEventListener('click',()=>{if(!$('host').value.trim()){nudge($('host'),t('Сначала введи IP-адрес прибора.'),$('deviceStatus'));return;}withPermissionsNotice(()=>connect($('host').value).catch(report));});
  $('foundDevice').addEventListener('change',()=>{renderDeviceStep();});
  let lastDiscoveryFull=false;
  async function startDiscovery(full){
    const epoch=deviceEpoch;lastDiscoveryFull=full;
    knownDevices=[];listedHost='';deviceFiles=[];renderFoundDevices();
    pendingDeviceRequests++;syncDeviceBusy();$('deviceStatus').textContent=t('Поиск прибора…');renderDeviceStep();
    try{const result=await api('discovery',{full});deviceJobs.add(result.job.id);deviceRequestEpochs.set(result.job.id,epoch);}
    catch(error){$('deviceStatus').textContent=diagnostic(error);setDeviceFlow(null);report(error);}
    finally{pendingDeviceRequests--;syncDeviceBusy();}await poll();
  }
  // Search finished: one device (an AiM network has just one) — connect at once and read the list;
  // several — choose in "Found device"; none — a hint what to check.
  function discoveryFinished(){
    const host=autoConnectHost(knownDevices);
    if(host){$('foundDevice').value=host;connect(host).catch(report);return;}
    $('deviceStatus').textContent=knownDevices.length?'':t('Прибор не найден. Проверь, что MyChron включён, а Mac подключён к его сети Wi-Fi, затем повтори поиск или укажи IP прибора в «Дополнительно».');
    setDeviceFlow(null);
  }
  function setDeviceFlow(flow){deviceFlow=flow;renderDeviceStep();}
  // The "Device" screen is already on the AIM network: the search starts by itself, once per network (deviceEpoch),
  // if nothing is running and the network already has an address. A repeat search after "not found" is via the button.
  function maybeAutoFindDevice(){
    if(!permissionsNoticeSeen||screen!=='device'||document.hidden||autoFoundEpoch===deviceEpoch||wifiAutoDiscovery||localNetwork||pendingDeviceRequests||deviceJobs.size)return;
    if(listedHost||knownDevices.length||!networkData?.address||deviceConnectionStep(wifiState,$('foundDevice').value,listedHost)!=='discover')return;
    findDevice(false);
  }
  // macOS "Local Network" permission: before searching, the shell checks access (LocalNetworkProbe.swift).
  // While the prompt is unanswered — "waiting for permission", not "not found"; after "Allow" the search
  // repeats by itself. localNetwork — current probe: {requestID,state,started,full,epoch,deniedByDiscovery}.
  // discoveryDenials — how many times in a row the Python search got a denial after a "granted" probe (loop guard).
  function cancelLocalNetwork(){
    clearTimeout(localNetworkTimer);
    if(localNetwork&&global.webkit?.messageHandlers?.native){try{native('localNetworkProbeCancel');}catch(_){/* No shell — nothing to cancel. */}}
    localNetwork=null;$('openLocalNetworkSettings').hidden=true;syncDeviceBusy();
  }
  function renderLocalNetwork(){
    clearTimeout(localNetworkTimer);
    const model=localNetworkModel(localNetwork);
    $('openLocalNetworkSettings').hidden=!(model?.settings&&global.webkit?.messageHandlers?.native);
    if(!model||model.phase==='search')return;
    // No probe answer within LOCAL_NETWORK_GRACE_MS: one real search; a macOS denial comes back as
    // local_network_denied and re-arms the probe with the settings hint (discoveryDenied).
    if(model.phase==='fallback'){const {full}=localNetwork;cancelLocalNetwork();startDiscovery(full).catch(report);return;}
    $('deviceStatus').textContent=model.message;renderDeviceStep();
    // "Waiting for a reply" gives way to the fallback search if there is no reply for longer than LOCAL_NETWORK_GRACE_MS.
    if(model.phase==='pending')localNetworkTimer=setTimeout(renderLocalNetwork,Math.max(50,LOCAL_NETWORK_GRACE_MS-(Date.now()-localNetwork.started)+20));
    if(model.phase==='checking')localNetworkTimer=setTimeout(()=>{if(localNetwork?.state==='checking')localNetworkUpdate({requestID:localNetwork.requestID,state:'unavailable'});},3000);
  }
  function requestDiscovery(full,deniedByDiscovery=false){
    cancelLocalNetwork();
    if(!global.webkit?.messageHandlers?.native){
      if(!deniedByDiscovery)return startDiscovery(full);
      localNetwork={requestID:'',state:'denied',started:Date.now(),full,epoch:deviceEpoch,deniedByDiscovery};renderLocalNetwork();return;
    }
    if(!deniedByDiscovery){knownDevices=[];listedHost='';deviceFiles=[];renderFoundDevices();}
    localNetwork={requestID:global.crypto.randomUUID(),state:'checking',started:Date.now(),full,epoch:deviceEpoch,deniedByDiscovery};
    try{native('localNetworkProbe',{requestID:localNetwork.requestID});}
    catch(error){localNetwork=null;syncDeviceBusy();return startDiscovery(full);}
    syncDeviceBusy();renderLocalNetwork();
  }
  function localNetworkUpdate(detail){
    if(!localNetwork||detail?.requestID!==localNetwork.requestID)return;
    if(localNetwork.epoch!==deviceEpoch){cancelLocalNetwork();return;}
    const state=['granted','unavailable','pending','waiting','timeout'].includes(detail.state)?detail.state:'unavailable';
    if(state==='granted'||state==='unavailable'){
      const {full}=localNetwork;clearTimeout(localNetworkTimer);localNetwork=null;$('openLocalNetworkSettings').hidden=true;
      startDiscovery(full).catch(report);return;
    }
    localNetwork={...localNetwork,state};syncDeviceBusy();renderLocalNetwork();
  }
  global.addEventListener('lapscope-local-network',event=>localNetworkUpdate(event.detail));
  // The Python search got an instant EHOSTUNREACH/EPERM on all addresses: this is a macOS prohibition, not "not found".
  function discoveryDenied(full){
    discoveryDenials++;
    if(discoveryDenials>1){cancelLocalNetwork();localNetwork={requestID:'',state:'denied',started:Date.now(),full,epoch:deviceEpoch,deniedByDiscovery:true};renderLocalNetwork();return;}
    requestDiscovery(full,true);
  }
  // "Find device" / "Full search" and the automatic search after Wi-Fi connects — one path.
  function findDevice(full){cancelWifiAutoDiscovery();discoveryDenials=0;autoFoundEpoch=deviceEpoch;deviceFlow='device';Promise.resolve(requestDiscovery(full)).catch(report);}
  for(const [id,full]of [['discover',false],['retryDiscovery',false],['fullDiscovery',true]])$(id).addEventListener('click',()=>withPermissionsNotice(()=>findDevice(full)));
  // The Wi-Fi window closed after a successful connection (App.swift → lapscope-wifi-connected).
  function cancelWifiAutoDiscovery(){clearTimeout(wifiAutoDiscoveryTimer);if(wifiAutoDiscovery){wifiAutoDiscovery=null;syncDeviceBusy();}if(deviceFlow==='network')setDeviceFlow(null);}
  global.addEventListener('lapscope-wifi-connected',()=>{
    cancelWifiAutoDiscovery();if(screen!=='device')return;
    cancelLocalNetwork();knownDevices=[];listedHost='';deviceFiles=[];renderDeviceFiles(new Set());renderFoundDevices();
    // Fresh Wi-Fi status: an SSID change changes deviceEpoch before the search starts, not after.
    wifiAutoDiscovery={started:Date.now(),previous:addressBeforeWifiSetup,wifiRequest:null,wifiFresh:!global.webkit?.messageHandlers?.native};
    if(!wifiAutoDiscovery.wifiFresh){wifiRequest={id:global.crypto.randomUUID(),started:Date.now()};wifiAutoDiscovery.wifiRequest=wifiRequest.id;native('wifiStatus',{requestID:wifiRequest.id});}
    $('deviceStatus').textContent=t('Wi-Fi подключён. Ждём IP-адрес в сети прибора…');syncDeviceBusy();deviceFlow='network';renderDeviceStep();
    wifiAutoDiscoveryTick();
  });
  async function wifiAutoDiscoveryTick(){
    const auto=wifiAutoDiscovery;if(!auto)return;
    if(screen!=='device'){cancelWifiAutoDiscovery();return;}
    let address=null;
    try{networkData=await api('network');networkError=null;address=networkData?.address||null;}catch(error){networkError=error;}
    renderNetwork();
    if(auto!==wifiAutoDiscovery)return;
    const deviceBusy=pendingDeviceRequests>0||deviceJobs.size>0||localNetwork!==null;
    const next=wifiAutoDiscoveryStep({...auto,address,elapsed:Date.now()-auto.started,deviceBusy,deviceFound:!!(listedHost||knownDevices.length)});
    // The search started by another path already reached the device on this network: nothing more to do.
    if(next==='done'){cancelWifiAutoDiscovery();return;}
    if(next==='wait'){
      // Waiting for a search that is already running: show it, not "waiting for an address".
      if(deviceBusy){if(deviceFlow==='network')setDeviceFlow('device');}
      else{$('deviceStatus').textContent=t('Wi-Fi подключён. Ждём IP-адрес в сети прибора…');renderDeviceStep();}
      wifiAutoDiscoveryTimer=setTimeout(wifiAutoDiscoveryTick,700);return;
    }
    findDevice(false);
  }
  $('openLocalNetworkSettings').addEventListener('click',()=>{try{native('openLocalNetworkSettings');}catch(error){report(error);}});
  $('download').addEventListener('click',async()=>{const names=selectedDeviceNames();if(!names.length){nudge($('deviceSessions').querySelector('input:not(:disabled)'),t('Сначала отметь записи для скачивания.'),$('deviceStatus'));return;}pendingDeviceRequests++;syncDeviceBusy();$('deviceStatus').textContent=t('Скачано {count} из {total}', {count:0, total:names.length});clearTimeout(toastHideTimer);toastDownload={id:null,requested:names.length};showDownloadToast(null);try{const result=await api('downloads',{host:listedHost,names});deviceJobs.add(result.job.id);toastDownload.id=result.job.id;}catch(error){report(error);showDownloadToast({status:'failed',error:{message:error?.message||String(error)}});}finally{pendingDeviceRequests--;syncDeviceBusy();}await poll();});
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
    if(step==='wifi' && wifiState && !wifiState.powered)$('deviceHint').textContent=t('Wi-Fi на этом Mac выключен или недоступен. Включи Wi-Fi в строке меню или в Системных настройках, затем нажми «Настроить Wi-Fi».');
    $('wifiSetup').hidden=step!=='wifi';$('discover').hidden=step!=='discover';$('listDevice').hidden=step!=='connect';
    $('devices').hidden=step!=='connect';$('deviceRecords').hidden=!listedHost;
    $('deviceNetworkName').hidden=!wifiState?.ssid;$('deviceNetworkName').textContent=wifiState?.ssid||'';
    // The automatic-path loader replaces the hint, step buttons and status line.
    const progress=deviceProgressModel(listedHost?null:deviceFlow,localNetworkModel(localNetwork)?.phase);
    $('deviceProgress').hidden=!progress;
    if(progress){$('deviceProgressTitle').textContent=progress.title;for(const item of progress.steps)$('deviceProgress').querySelector('[data-step="'+item.step+'"]').dataset.state=item.state;}
    $('deviceHint').hidden=!!progress;$('deviceNext').hidden=!!progress;if(progress)$('devices').hidden=true;
    $('deviceStatus').hidden=!$('deviceStatus').textContent||!!progress;
    $('manualConnect').disabled=deviceBusy;
  }
  $('host').addEventListener('input',renderDeviceStep);
  async function refreshDeviceNetwork() {
    if(screen!=='device'||document.hidden)return;
    if(global.webkit?.messageHandlers?.native && (!wifiRequest||Date.now()-wifiRequest.started>10000)){
      wifiRequest={id:global.crypto.randomUUID(),started:Date.now()};native('wifiStatus',{requestID:wifiRequest.id});
    }
    if(networkRefreshing)return;networkRefreshing=true;
    try{networkData=await api('network');networkError=null;}catch(error){networkError=error;}
    finally{networkRefreshing=false;renderNetwork();maybeAutoFindDevice();}
  }
  global.addEventListener('lapscope-wifi-status',event=>{
    const state=event.detail;if(!wifiRequest||state?.requestID!==wifiRequest.id)return;
    wifiRequest=null;
    const next={ssid:typeof state.ssid==='string'?state.ssid:null,powered:state.powered===true,interface:state.interface||null};
    if(wifiState && JSON.stringify(wifiState)!==JSON.stringify(next)){
      deviceEpoch++;cancelLocalNetwork();knownDevices=[];listedHost='';deviceFiles=[];$('host').value='';$('deviceStatus').textContent='';
      if(deviceFlow!=='network')deviceFlow=null;
      renderDeviceFiles(new Set());renderFoundDevices();
    }
    wifiState=next;
    if(wifiAutoDiscovery&&state.requestID===wifiAutoDiscovery.wifiRequest){wifiAutoDiscovery.wifiFresh=true;$('deviceStatus').textContent=t('Wi-Fi подключён. Ждём IP-адрес в сети прибора…');}
    renderDeviceStep();maybeAutoFindDevice();
  });
  function renderNetwork() {
    $('network').textContent=networkError?diagnostic(networkError):networkData ? (networkData.address?`${networkData.interface||t('Сеть')} · ${networkData.address} · ${networkData.network||''}`:t('Активная локальная сеть не найдена. Подключи Wi-Fi прибора.')):t('Проверка сети…');
  }
  function applyLanguage(language) {
    I.setLanguage(language);I.apply();paintDemoPreview();
    try { if(global.webkit?.messageHandlers?.native)native('setLanguage',{language:I.language}); } catch (_) { /* Web preview has no native menus. */ }
    renderSessions();renderJobs();showScreen(screen);
    if(screen==='session'&&sessionInfo()){renderSessionHeader(sessionInfo());if(detail)renderLaps();}
    tracksUI.refreshLanguage();
    renderNetwork();
    if(listedHost){renderDeviceFiles();const downloading=jobs.find(job=>job.kind==='download'&&active(job));$('deviceStatus').textContent=downloading?.total?downloadProgress(downloading):t('Подключено: ')+listedHost+t(' · записей: ')+deviceFiles.length;syncDeviceBusy();}
    else if(localNetwork)renderLocalNetwork();
    else $('deviceStatus').textContent=t($('deviceStatus').textContent);
    $('message').textContent=diagnostic($('message').textContent);
  }
  function settingsValues(settings) {
    $('language').value=settings.language==='ru'?'ru':'en';
    $('smoothingSetting').value=String(Number.isInteger(settings.smoothing) && settings.smoothing >= 1 && settings.smoothing <= 8 ? settings.smoothing : 4);
    savedSettings=settingsDraft();
  }
  let savedSettings=null,settingsSaving=false;
  function settingsDirty() { return Object.keys(changedSettings(savedSettings,settingsDraft())).length>0; }
  function settingsDraft() {
    return {language:$('language').value,smoothing:Number($('smoothingSetting').value)};
  }
  function disableSettings(disabled) {
    for(const id of ['language','smoothingSetting','saveSettings','settingsReturn']) $(id).disabled=disabled;
  }
  async function saveSettings(returnPath='') {
    const initialHash=location.hash;
    const changed=changedSettings(savedSettings,settingsDraft());
    disableSettings(true);settingsSaving=true;
    try {
      if(Object.keys(changed).length){
        $('settingsStatus').textContent=t('Сохранение настроек…');
        const result=await api('settings',changed,'PUT');
        settingsValues(result);applyLanguage(result.language);if(result.device_permissions_notice===true)permissionsNoticeSeen=true;
      }
      $('settingsStatus').textContent=t('Настройки сохранены.');
      if(returnPath && location.hash===initialHash) location.assign(returnPath);
    }
    catch(error){$('settingsStatus').textContent=diagnostic(error);}
    finally{settingsSaving=false;if(savedSettings) disableSettings(false);}
  }
  $('saveSettings').addEventListener('click',()=>saveSettings());
  // Leaving the settings screen with unsaved edits: save and leave, discard edits and leave, or stay.
  $('settingsSaveAndLeave').addEventListener('click',()=>{const destination=pendingDestination;$('settingsUnsavedDialog').close();saveSettings(destination);});
  $('settingsDiscardAndLeave').addEventListener('click',()=>{const destination=pendingDestination;if(savedSettings)settingsValues(savedSettings);$('settingsStatus').textContent='';$('settingsUnsavedDialog').close();if(destination)location.hash=destination;});
  $('settingsStay').addEventListener('click',()=>$('settingsUnsavedDialog').close());
  $('settingsUnsavedDialog').addEventListener('close',()=>{pendingDestination='';});
  $('settingsReturn').addEventListener('click',()=>saveSettings($('settingsReturn').dataset.returnPath));
  // "Report a problem": a button in settings, the Help menu (shell event) and #settings&report=1.
  const reportUI=global.PhastaDiagnostics?.createReportDialog({document,win:global,api,native,t,describeError:diagnostic,buffer:global.PhastaDiagnostics.buffer,language:()=>I.language});
  $('reportProblem').addEventListener('click',()=>reportUI?.open());
  global.addEventListener('lapscope-report-problem',event=>{if(!reportUI)return;event.preventDefault();reportUI.open();});
  global.addEventListener('lapscope-native-result',event=>{if(event.detail?.error)report(event.detail.error);else{clearReport();poll();}});
  global.addEventListener('hashchange',()=>route().catch(report));global.addEventListener('pagehide',()=>{if(screen==='library')libraryScroll=global.scrollY;remember();});
  global.addEventListener('resize',()=>{if(screen==='session'&&detail)renderProgression();});
  disableSettings(true);
  api('settings').then(settings=>{settingsValues(settings);applyLanguage(settings.language);permissionsNoticeSeen=settings.device_permissions_notice===true;disableSettings(false);maybeAutoFindDevice();})
    .catch(error=>{report(error);$('settingsReturn').disabled=false;});
  api('catalogs').then(result=>{catalogs=result;renderSessions();}).catch(report);
  renderDeviceStep();setInterval(refreshDeviceNetwork,3000);
  global.addEventListener('focus',refreshDeviceNetwork);
  route().catch(report);poll();
  document.addEventListener('visibilitychange',()=>{if(!document.hidden){poll();refreshDeviceNetwork();}});
})(typeof window !== 'undefined' ? window : globalThis);

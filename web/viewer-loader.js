/* SPDX-License-Identifier: GPL-3.0-or-later */
(function (global) {
  'use strict';
  const tr = (ru,en) => global.LapScopeI18n?.language === 'en' ? en : ru;
  const arrays = ['time_ms', 'speed_kmh', 'latitude_deg', 'longitude_deg', 'rpm'];
  async function api(path, options = {}) {
    const response = await fetch('/api/v1/' + path, {credentials: 'same-origin', ...options});
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error(result.error?.message || result.message || 'Ошибка ' + response.status), {status:response.status});
    return result;
  }
  function pairLoader(request) {
    let controller, generation = 0;
    return async function (data, ids) {
      controller?.abort(); controller = new AbortController();
      const token = ++generation, signal = controller.signal;
      const laps = await Promise.all([...new Set(ids)].map(async id => {
        const lap = data.laps.find(value => value.id === id);
        if (!lap) throw new Error(tr('Выбранный круг недоступен.','Selected lap is unavailable.'));
        if (lap.time_ms) return lap;
        return {...lap, ...await request('laps/' + encodeURIComponent(id) + '/samples', {signal})};
      }));
      if (token !== generation) return;
      // Keep the single downloaded community lap available when switching sides offline.
      for (const lap of data.laps) if (!lap.external && !ids.includes(lap.id)) for (const key of arrays) delete lap[key];
      for (const lap of laps) Object.assign(data.laps.find(value => value.id === lap.id), lap);
    };
  }
  function defaultComparison(laps, a, sessionId) {
    const owner = lap => lap.session_id || lap.id?.split(':')[0];
    const ordered = laps.filter(lap => lap.eligible && owner(lap) === sessionId)
      .sort((x,y) => x.duration_ms-y.duration_ms || (x.lap || 0)-(y.lap || 0));
    const candidate = ordered[owner(a || {}) === sessionId && ordered.length > 1 ? 1 : 0];
    return candidate?.id === a?.id ? ordered.find(lap => lap.id !== a.id) || candidate : candidate;
  }
  function combine(sessions) {
    const laps = sessions.flatMap(session => session.laps.map(lap => ({...lap, external: session.external === true, session_id: session.session_id, id: lap.id || session.session_id + ':' + lap.lap})));
    const good = laps.filter(lap => lap.eligible).sort((a, b) => a.duration_ms - b.duration_ms);
    const a = good.find(lap => lap.session_id === sessions[0].session_id) || good[0];
    const target = sessions.find(session => session.session_id !== a?.session_id && good.some(lap => lap.session_id === session.session_id))?.session_id || a?.session_id;
    const b = defaultComparison(good, a, target) || a;
    return {...sessions[0], sessions: sessions.map(({laps, ...metadata}) => metadata), laps,
      defaults: [a?.id || null, b?.id || null], eligible_count: good.length,
      full_lap_count: sessions.reduce((sum, session) => sum + session.full_lap_count, 0)};
  }
  function sameTrack(a, b) {
    const normalized = value => (value || '').trim().replace(/\s+/g, ' ').toLowerCase();
    const name = session => normalized(session.track_display || session.track);
    return !!name(a) && name(a) === name(b) && normalized(a.configuration) === normalized(b.configuration);
  }
  async function trackSessions(reference, request) {
    const library = await request('sessions');
    const sessions = [reference];
    for (const entry of library.sessions) {
      if (entry.id !== reference.session_id && entry.status === 'ready' && sameTrack(reference, entry)) {
        try { sessions.push(await request('sessions/' + encodeURIComponent(entry.id) + '/laps')); }
        catch (error) { if (error.status !== 404) throw error; } // Deleted since the library list was read.
      }
    }
    return sessions;
  }
  function applySelection(data, params) {
    const good = data.laps.filter(lap => lap.eligible);
    const requestedA = params.get('lapA'), requestedB = params.get('lapB');
    const extras = [params.get('lapC'), params.get('lapD')].filter(Boolean);
    const find = id => good.find(lap => lap.id === id);
    if (requestedA && !find(requestedA)) throw new Error(tr('Выбранный круг A недоступен для анализа. Вернись к сессии и выбери другой круг.','Lap A is unavailable for analysis. Return to the session and choose another lap.'));
    if (requestedB && !find(requestedB)) throw new Error(tr('Выбранный круг B недоступен для сравнения. Вернись к сессии и выбери другой круг.','Lap B is unavailable for comparison. Return to the session and choose another lap.'));
    for (const [i, id] of extras.entries()) if (!find(id)) throw new Error(tr('Выбранный круг ' + ['C','D'][i] + ' недоступен для сравнения.', 'Lap ' + ['C','D'][i] + ' is unavailable for comparison.'));
    const a = requestedA ? find(requestedA) : find(data.defaults[0]);
    const owner = lap => lap?.session_id || lap?.id?.split(':')[0];
    const target = owner(find(data.defaults[1])) || owner(a);
    const b = requestedB ? find(requestedB) : defaultComparison(good, a, target) || a;
    return {...data, defaults:[a?.id || null, b?.id || null, ...extras],
      initial_view: params.get('view') === 'single' ? 'single' : 'compare', initial_axis:params.get('axis') === 'ghost' ? 'ghost' : 'analysis'};
  }
  async function viewerSessions(params, request) {
    const ids = [...new Set(params.getAll('session'))];
    const metadata = id => request('sessions/' + encodeURIComponent(id) + '/laps');
    if (params.has('externalPublication') || params.has('externalLap')) {
      const reference = await metadata(ids[0]);
      if (!reference.laps.some(lap => lap.eligible)) throw new Error(tr('В заезде нет пригодного полного круга.','This session has no eligible complete lap.'));
      const publication = params.get('externalPublication'), lap = params.get('externalLap');
      const query = new URLSearchParams({publication_id: publication, lap});
      const external = await request('community/external?' + query);
      return [reference, external];
    }
    if (params.get('scope') === 'track') return trackSessions(await metadata(ids[0]), request);
    return Promise.all(ids.map(metadata));
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = {pairLoader, combine, applySelection, defaultComparison, trackSessions, viewerSessions};
  if (typeof document === 'undefined') return;
  async function boot() {
    const params = new URLSearchParams(location.search);
    const ids = [...new Set(params.getAll('session'))];
    if (!ids.length) throw new Error(tr('Выбери заезды в библиотеке.','Select sessions in the library.'));
    document.getElementById('backLink').href = '/#session=' + encodeURIComponent(ids[0]);
    document.getElementById('backLink').textContent = tr('← К сессии','← Back to session');
    const settings = await api('settings');
    global.LapScopeI18n?.setLanguage(settings.language);
    const sessions = await viewerSessions(params, api);
    const external = sessions.find(session => session.external);
    const trackScope = !external && params.get('scope') === 'track';
    global.LapScopeI18n?.setLanguage(settings.language);
    global.LapScopeI18n?.apply(document);
    document.getElementById('backLink').textContent = tr('← К сессии','← Back to session');
    let saves = Promise.resolve();
    function saveSettings(patch) {
      const body = JSON.stringify(patch);
      saves = saves.catch(() => {}).then(() => api('settings', {method: 'PUT', headers: {'Content-Type': 'application/json'}, body}));
      return saves;
    }
    global.LapScopeApp = {settings, trackScope, externalSelection: external && {
      publication:params.get('externalPublication'), lap:params.get('externalLap'), localId:ids[0]
    }, loadTrack: external ? null : async reference => combine(await trackSessions(reference, api)), loadPair: pairLoader(api), saveFollowCursor(enabled) {
      settings.follow_cursor = enabled;
      return saveSettings({follow_cursor: enabled});
    }, saveChartLayout(layout, map) {
      settings.chart_layout = layout;
      settings.map_split = {...map};
      return saveSettings({chart_layout: layout, map_split: settings.map_split});
    }, saveTrajectory(patch) {
      Object.assign(settings, patch);
      return saveSettings(patch);
    }, saveOffset(id, offset) {
      settings.arcgis_offsets ||= {}; settings.arcgis_offsets[id] = {...offset};
      return saveSettings({arcgis_offsets: settings.arcgis_offsets});
    }};
    document.getElementById('comparison-data').textContent = JSON.stringify(applySelection(combine(sessions), params));
    const script = document.createElement('script'); script.src = '/assets/comparison.js'; document.body.append(script);
  }
  boot().catch(error => { document.getElementById('warning').textContent = error.message; document.getElementById('workspace').hidden = true; });
})(typeof window !== 'undefined' ? window : globalThis);

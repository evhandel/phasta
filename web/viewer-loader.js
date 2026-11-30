/* SPDX-License-Identifier: GPL-3.0-or-later */
(function (global) {
  'use strict';
  const tr = (ru,en) => global.LapScopeI18n?.language === 'en' ? en : ru;
  const arrays = ['time_ms', 'speed_kmh', 'latitude_deg', 'longitude_deg', 'rpm', 'temperatures'];
  async function api(path, options = {}) {
    try {
      const response = await fetch('/api/v1/' + path, {credentials: 'same-origin', ...options});
      const result = await response.json();
      if (!response.ok) throw Object.assign(new Error(result.error?.message || result.message || 'Ошибка ' + response.status), {status:response.status});
      return result;
    } catch (error) {
      // For "Report a problem": the path without the query; cancelled lap loads are not counted as errors.
      if (error?.name !== 'AbortError') global.PhastaDiagnostics?.buffer.record('api', String(path).split('?')[0] + ': ' + (error?.message || error));
      throw error;
    }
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
  function sourceLoader(request) {
    let controller;
    return async function (data, ids, enabled) {
      controller?.abort(); controller = new AbortController();
      if (!enabled) return;
      const signal = controller.signal;
      const owners = new Set(ids.map(id => data.laps.find(l => l.id === id)?.session_id));
      await Promise.all(data.sessions.filter(s => owners.has(s.session_id) && !s.external && !s.common_start_source).map(async session => {
        try { session.common_start_source = await request('sessions/' + encodeURIComponent(session.session_id) + '/common-start-source', {signal}); }
        catch (error) { if (error.status !== 404) throw error; } // Old/sample-only libraries get a precise unavailable explanation.
      }));
    };
  }
  function defaultComparison(laps, a, sessionId) {
    const owner = lap => lap.session_id || lap.id?.split(':')[0];
    const ordered = laps.filter(lap => lap.eligible && owner(lap) === sessionId)
      .sort((x,y) => x.duration_ms-y.duration_ms || (x.lap || 0)-(y.lap || 0));
    const candidate = ordered[owner(a || {}) === sessionId && ordered.length > 1 ? 1 : 0];
    return candidate?.id === a?.id ? ordered.find(lap => lap.id !== a.id) || candidate : candidate;
  }
  const MAX_LAPS = 4;
  // Notice about sessions marked in the library that did not make it into the comparison.
  function selectionNotice(withoutLap, overLimit) {
    const notes = [];
    if (withoutLap === 1) notes.push(tr('В одной из выбранных сессий нет пригодного полного круга — она не попала в сравнение.', 'One selected session has no eligible complete lap and was left out of the comparison.'));
    else if (withoutLap > 1) notes.push(tr(`Сессий без пригодного полного круга: ${withoutLap} — они не попали в сравнение.`, `${withoutLap} selected sessions have no eligible complete lap and were left out of the comparison.`));
    if (overLimit) notes.push(tr(`Сравнить можно до ${MAX_LAPS} кругов: показаны лучшие круги первых ${MAX_LAPS} сессий, ещё ${overLimit} — нет.`, `Up to ${MAX_LAPS} laps can be compared: showing the best laps of the first ${MAX_LAPS} sessions, ${overLimit} more not shown.`));
    return notes.join(' ');
  }
  // bestPerSession — comparing sessions marked in the library: by default the best eligible
  // lap of each of the first four marked sessions, ordered by time (A is the fastest,
  // B the next, and so on). Laps added later in the viewer do not change this order. For a whole track
  // (scope=track, "+ Lap" for the track) the A/B pair remains: a track can have any number of sessions.
  function combine(sessions, {bestPerSession = false} = {}) {
    const laps = sessions.flatMap(session => session.laps.map(lap => ({...lap, external: session.external === true, session_id: session.session_id, id: lap.id || session.session_id + ':' + lap.lap})));
    const good = laps.filter(lap => lap.eligible).sort((a, b) => a.duration_ms - b.duration_ms);
    const a = good.find(lap => lap.session_id === sessions[0].session_id) || good[0];
    const target = sessions.find(session => session.session_id !== a?.session_id && good.some(lap => lap.session_id === session.session_id))?.session_id || a?.session_id;
    const b = defaultComparison(good, a, target) || a;
    let defaults = [a?.id || null, b?.id || null], notice = '';
    if (bestPerSession && sessions.length > 1) {
      const bests = sessions.map(session => good.filter(lap => lap.session_id === session.session_id)
        .sort((x, y) => x.duration_ms - y.duration_ms || (x.lap || 0) - (y.lap || 0))[0]).filter(Boolean);
      // Fewer than two sessions with laps: the previous pair (two laps of one session), but with an explanation.
      if (bests.length > 1) defaults = bests.slice(0, MAX_LAPS)
        .sort((x, y) => x.duration_ms - y.duration_ms || (x.lap || 0) - (y.lap || 0)).map(lap => lap.id);
      notice = selectionNotice(sessions.length - bests.length, Math.max(0, bests.length - MAX_LAPS));
    }
    const {common_start_source: _source, ...reference} = sessions[0];
    return {...reference, sessions: sessions.map(({laps, ...metadata}) => metadata), laps,
      defaults, eligible_count: good.length, ...(notice ? {selection_notice: notice} : {}),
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
    // Without lapA…lapD in the URL (comparison from the library), C/D come from defaults: the best laps
    // of the third and fourth sessions. An explicit lap URL defines the whole selection.
    const explicit = ['lapA', 'lapB', 'lapC', 'lapD'].some(key => params.has(key));
    const extras = explicit ? [params.get('lapC'), params.get('lapD')].filter(Boolean) : (data.defaults || []).slice(2, MAX_LAPS).filter(Boolean);
    const find = id => good.find(lap => lap.id === id);
    if (requestedA && !find(requestedA)) throw new Error(tr('Выбранный круг A недоступен для анализа. Вернись к сессии и выбери другой круг.','Lap A is unavailable for analysis. Return to the session and choose another lap.'));
    if (requestedB && !find(requestedB)) throw new Error(tr('Выбранный круг B недоступен для сравнения. Вернись к сессии и выбери другой круг.','Lap B is unavailable for comparison. Return to the session and choose another lap.'));
    for (const [i, id] of extras.entries()) if (!find(id)) throw new Error(tr('Выбранный круг ' + ['C','D'][i] + ' недоступен для сравнения.', 'Lap ' + ['C','D'][i] + ' is unavailable for comparison.'));
    const a = requestedA ? find(requestedA) : find(data.defaults[0]);
    const owner = lap => lap?.session_id || lap?.id?.split(':')[0];
    const target = owner(find(data.defaults[1])) || owner(a);
    const b = requestedB ? find(requestedB) : defaultComparison(good, a, target) || a;
    return {...data, defaults:[a?.id || null, b?.id || null, ...extras],
      initial_chart: /^temperature_[a-f0-9]{16}$/.test(params.get('chart') || '') ? params.get('chart') : null,
      initial_common_start: params.get('commonStart') === '1',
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
  if (typeof module !== 'undefined' && module.exports) module.exports = {MAX_LAPS, pairLoader, sourceLoader, combine, applySelection, defaultComparison, trackSessions, viewerSessions};
  if (typeof document === 'undefined') return;
  // The masthead is the app's own (app_core/viewer_page.py); the account window lives on the app page.
  document.getElementById('communityAccountEntry')?.addEventListener('click', () => { location.href = '/#account'; });
  async function boot() {
    const params = new URLSearchParams(location.search);
    const ids = [...new Set(params.getAll('session'))];
    if (!ids.length) throw new Error(tr('Выбери заезды в библиотеке.','Select sessions in the library.'));
    document.getElementById('backLink').href = '/#session=' + encodeURIComponent(ids[0]);
    document.getElementById('backLink').textContent = tr('← Сессия','← Session');
    const settings = await api('settings');
    global.LapScopeI18n?.setLanguage(settings.language);
    const sessions = await viewerSessions(params, api);
    const external = sessions.find(session => session.external);
    const trackScope = !external && params.get('scope') === 'track';
    global.LapScopeI18n?.setLanguage(settings.language);
    global.LapScopeI18n?.apply(document);
    document.getElementById('backLink').textContent = tr('← Сессия','← Session');
    let saves = Promise.resolve();
    function saveSettings(patch) {
      const body = JSON.stringify(patch);
      saves = saves.catch(() => {}).then(() => api('settings', {method: 'PUT', headers: {'Content-Type': 'application/json'}, body}));
      return saves;
    }
    global.LapScopeApp = {settings, trackScope, externalSelection: external && {
      publication:params.get('externalPublication'), lap:params.get('externalLap'), localId:ids[0]
    }, loadTrack: external ? null : async reference => combine(await trackSessions(reference, api)), loadPair: pairLoader(api), loadCommonStart: sourceLoader(api), saveFollowCursor(enabled) {
      settings.follow_cursor = enabled;
      return saveSettings({follow_cursor: enabled});
    }, saveChartLayout(layout, map) {
      settings.chart_layout = layout;
      settings.map_split = {...map};
      return saveSettings({chart_layout: layout, map_split: settings.map_split});
    }, saveDrivingZones(enabled) {
      settings.driving_zones = enabled;
      return saveSettings({driving_zones: enabled});
    }, saveChartLineWidth(width) {
      settings.chart_line_width = width;
      return saveSettings({chart_line_width: width});
    }, saveTrajectory(patch) {
      Object.assign(settings, patch);
      return saveSettings(patch);
    }, saveOffset(id, offset) {
      settings.arcgis_offsets ||= {}; settings.arcgis_offsets[id] = {...offset};
      return saveSettings({arcgis_offsets: settings.arcgis_offsets});
    }};
    document.getElementById('comparison-data').textContent = JSON.stringify(applySelection(combine(sessions, {bestPerSession: !trackScope && !external}), params));
    const script = document.createElement('script'); script.src = '/assets/comparison.js'; document.body.append(script);
  }
  boot().catch(error => { document.getElementById('warning').textContent = error.message; document.getElementById('workspace').hidden = true; });
})(typeof window !== 'undefined' ? window : globalThis);

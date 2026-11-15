/* SPDX-License-Identifier: GPL-3.0-or-later */
(function (global) {
  'use strict';

  function rankLaps(laps) {
    return laps.filter(lap => lap.eligible && lap.type === 'full' && lap.duration_ms > 0)
      .sort((a, b) => a.duration_ms - b.duration_ms || a.lap - b.lap);
  }

  // Device labels may combine both catalog names, e.g. "Pomposa K2" or "RUS_right".
  function catalogName(value) {
    return (value || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  }

  function matchCircuit(tracks, trackLabel, layoutLabel) {
    const name = catalogName(trackLabel), layout = catalogName(layoutLabel);
    if (!name) return {};
    const matches = [];
    for (const track of tracks) {
      const venue = catalogName(track.name);
      const combined = track.configurations.filter(c => catalogName(track.name + ' ' + c.name) === name);
      if (name !== venue && !combined.length) continue;
      const layouts = layout ? track.configurations.filter(c => catalogName(c.name) === layout)
        : name === venue ? track.configurations : combined;
      matches.push({track:track.id, config:layouts.length === 1 ? layouts[0].id : ''});
    }
    return matches.length === 1 ? matches[0] : {};
  }

  function create({api, duration, t, goViewer}) {
    const node = name => document.getElementById('community' + name);
    const dialog = node('Dialog'), track = node('Track'), config = node('Config');
    const requestIds = new Map();
    let session, mode, tracks = [], auth = {}, signingIn = false, publishing = false;
    let generation = 0, catalogGeneration = 0, timer, waitingSince = 0;
    let tracksLoading = false, tracksNotice = '', tracksRetry = false;

    function setStatus(message) { node('Status').textContent = message; }
    function option(value, label) { return new Option(label, String(value)); }
    function lapLabel(lap) { return t('Круг {n} · {time}', {n:lap.lap, time:duration(lap.duration_ms)}); }
    function configurationKey() { return 'phasta-community-config-' + session.id; }
    function savedConfig() {
      try { return JSON.parse(sessionStorage.getItem(configurationKey()) || '{}'); }
      catch (_) { return {}; }
    }
    function rememberConfig() {
      try { sessionStorage.setItem(configurationKey(), JSON.stringify({track:track.value, config:config.value})); }
      catch (_) { /* Catalog navigation also works without session storage. */ }
    }
    function showConfigs(selected = '') {
      const configurations = tracks.find(item => item.id === track.value)?.configurations || [];
      config.replaceChildren(option('', t('Выбери конфигурацию')), ...configurations.map(item => option(item.id, item.name)));
      config.value = configurations.some(item => item.id === selected) ? selected : '';
    }
    function showCircuitStatus() {
      let prompt = '';
      if (tracks.length) {
        if (!track.value) prompt = 'Выбери трассу из общего каталога вручную.';
        else if (config.options.length < 2) prompt = 'У этой трассы пока нет конфигураций.';
        else if (!config.value) prompt = 'Выбери конфигурацию этой трассы.';
      }
      node('CircuitStatus').textContent = tracksLoading ? t('Загрузка трасс…') :
        [tracksNotice, prompt && t(prompt)].filter(Boolean).join(' ');
      node('RetryTracks').hidden = tracksLoading || !tracksRetry;
    }
    function selectedLaps() {
      return [...node('Laps').querySelectorAll('input:checked')].map(input => Number(input.value)).sort((a, b) => a - b);
    }
    function renderPreview() {
      const selected = new Set(selectedLaps());
      const laps = session.laps.filter(lap => selected.has(lap.lap)).sort((a,b) => a.lap - b.lap);
      node('PreviewLaps').replaceChildren(...laps.map(lap => {
        const item = document.createElement('li');
        item.textContent = lapLabel(lap);
        return item;
      }));
      node('PreviewEmpty').hidden = laps.length > 0;
    }
    function updateControls() {
      const count = selectedLaps().length;
      if (mode === 'publish') {
        node('PreviewCircuit').hidden = !track.value;
        node('PreviewCircuit').textContent = [track, config].filter(select => select.value)
          .map(select => select.selectedOptions[0].textContent).join(' · ');
      }
      node('Submit').disabled = tracksLoading || publishing || !auth.authenticated || !config.value || !node('Nick').value.trim() || !count || count > 32;
      node('Refresh').disabled = publishing || tracksLoading || !config.value;
      node('RetryTracks').disabled = publishing;
      node('Login').disabled = signingIn || publishing || (!auth.configured && !auth.authenticated);
      let reason = '';
      if (mode === 'publish' && !publishing) {
        if (!node('Laps').children.length) reason = 'Для публикации нужен пригодный полный круг.';
        else if (auth.configured === false) reason = 'Публикация станет доступна после настройки входа.';
        else if (!auth.authenticated) reason = 'Для публикации войди через Google.';
        else if (!config.value && tracks.length) reason = 'Выбери трассу и конфигурацию.';
        else if (!node('Nick').value.trim()) reason = 'Укажи публичный ник.';
        else if (!count) reason = 'Выбери хотя бы один круг.';
      }
      node('Requirements').textContent = reason ? t(reason) : '';
      track.disabled = publishing || !tracks.length;
      config.disabled = publishing || !track.value || config.options.length < 2;
      node('Nick').disabled = publishing;
      for (const input of node('Laps').querySelectorAll('input')) input.disabled = publishing || (!input.checked && count >= 32);
    }
    function showAuth() {
      node('Login').textContent = t(auth.authenticated ? 'Выйти' : 'Войти через Google');
      const label = auth.authenticated ? 'Вход выполнен' : signingIn ? 'Заверши вход в системном браузере.' :
        auth.configured ? 'Для публикации войди через Google.' : 'Для входа через Google нужны Domain и Client ID приложения Phasta в Auth0.';
      node('Account').textContent = auth.error || t(label);
      updateControls();
    }
    async function loadAuth(token) {
      try {
        const result = await api('community/auth');
        if (token !== generation) return;
        auth = result;
        signingIn = !!auth.pending && !auth.authenticated && !auth.error;
        showAuth();
        if (signingIn) pollAuth(token);
      } catch (error) {
        if (token === generation) { node('Account').textContent = error.message; updateControls(); }
      }
    }
    function pollAuth(token) {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        if (token !== generation) return;
        try {
          const result = await api('community/auth');
          if (token !== generation) return;
          auth = result;
          signingIn = !auth.authenticated && !auth.error && auth.pending !== false && Date.now() - waitingSince < 300000;
          showAuth();
          if (signingIn) pollAuth(token);
          else if (mode === 'browse') await loadPublications();
        } catch (error) {
          if (token === generation) { signingIn = false; showAuth(); node('Account').textContent = error.message; }
        }
      }, 900);
    }
    node('Login').addEventListener('click', async () => {
      const token = generation;
      signingIn = true;
      updateControls();
      try {
        if (auth.authenticated) {
          await api('community/logout', {});
          if (token !== generation) return;
          signingIn = false;
          await loadAuth(token);
          if (token === generation && mode === 'browse') await loadPublications();
        } else {
          await api('community/login', {});
          if (token !== generation) return;
          waitingSince = Date.now();
          delete auth.error;
          showAuth();
          pollAuth(token);
        }
      } catch (error) {
        if (token === generation) { signingIn = false; showAuth(); node('Account').textContent = error.message; }
      }
    });

    function publicationCard(record) {
      const card = document.createElement('article'), title = document.createElement('h3');
      card.className = 'community-card';
      title.textContent = record.nickname;
      const date = document.createElement('time');
      date.className = 'small muted';
      date.dateTime = record.published_at;
      date.textContent = new Date(record.published_at).toLocaleString(document.documentElement.lang, {dateStyle:'medium',timeStyle:'short'});
      const actions = document.createElement('div');
      actions.className = 'button-row';
      const label = document.createElement('label'), select = document.createElement('select');
      label.className = 'field';
      label.append(t('Круг сообщества'), select);
      const laps = [...record.laps].sort((a,b) => a.duration_ms - b.duration_ms || a.lap - b.lap);
      select.replaceChildren(...laps.map(lap => option(lap.lap, lapLabel(lap) + (lap.has_rpm ? ' · RPM' : ''))));
      const compare = document.createElement('button');
      compare.textContent = t('Сравнить с моим кругом');
      compare.disabled = !node('LocalLap').value || !laps.length;
      compare.addEventListener('click', () => goViewer({
        lapA:node('LocalLap').value, view:'compare', externalPublication:record.id, externalLap:select.value
      }));
      actions.append(label, compare);
      if (record.owned) {
        const remove = document.createElement('button');
        remove.textContent = t('Снять публикацию');
        remove.addEventListener('click', async () => {
          const token = generation, previousConfig = config.value;
          remove.disabled = true;
          try {
            await api('community/publications/' + encodeURIComponent(record.id), null, 'DELETE');
            if (generation === token && config.value === previousConfig) await loadPublications(t('Публикация снята.'));
          } catch (error) {
            if (generation === token && config.value === previousConfig) setStatus(error.message);
          } finally { remove.disabled = false; }
        });
        actions.append(remove);
      }
      card.append(title, date, actions);
      return card;
    }
    async function loadPublications(message = '') {
      const token = ++catalogGeneration, selected = config.value;
      node('List').replaceChildren();
      if (!selected || mode !== 'browse') { setStatus(''); return; }
      setStatus(t('Загрузка сессий сообщества…'));
      try {
        const data = await api('community/publications?configuration_id=' + encodeURIComponent(selected));
        if (token !== catalogGeneration) return;
        node('List').replaceChildren(...data.publications.map(publicationCard));
        setStatus([message, data.publications.length ? '' : t('На этой конфигурации пока нет публикаций.')].filter(Boolean).join(' '));
      } catch (error) { if (token === catalogGeneration) setStatus(error.message); }
    }
    async function loadTracks() {
      if (tracksLoading) return;
      const token = generation;
      tracksLoading = true;
      showCircuitStatus();
      updateControls();
      try {
        const data = await api('community/tracks');
        if (token !== generation) return;
        const saved = track.value ? {track:track.value, config:config.value} : savedConfig() || {};
        tracks = data.tracks;
        track.replaceChildren(option('', t('Выбери трассу')), ...tracks.map(item => option(item.id, item.name)));
        const selection = tracks.some(item => item.id === saved.track)
          ? saved : matchCircuit(tracks, session.track, session.configuration);
        track.value = selection.track || '';
        showConfigs(selection.config);
        const fallback = data.source === 'cached' || data.source === 'bundled';
        tracksRetry = fallback || !tracks.length;
        if (fallback) {
          const message = data.source === 'cached' ? 'Открыт сохранённый каталог. Для публикации нужно подключение к сервису.' :
            'Открыт каталог из приложения. Для публикации нужно подключение к сервису.';
          tracksNotice = [data.warning && t(data.warning), t(message)].filter(Boolean).join(' ');
        } else {
          tracksNotice = tracks.length ? '' : t('В каталоге пока нет трасс.');
        }
      } catch (error) {
        if (token !== generation) return;
        tracksNotice = [t('Не удалось загрузить каталог трасс.'), error.message].filter(Boolean).join(' ');
        tracksRetry = true;
        return;
      } finally {
        if (token === generation) {
          tracksLoading = false;
          showCircuitStatus();
          updateControls();
        }
      }
      await loadPublications();
    }

    function showMode(next) {
      mode = next;
      const accountOnly = mode === 'account';
      node('Title').textContent = t(accountOnly ? 'Аккаунт' : mode === 'publish' ? 'Опубликовать круги' : 'Сессии сообщества');
      node('Circuit').hidden = accountOnly;
      node('Session').hidden = accountOnly;
      node('Preview').hidden = mode !== 'publish';
      node('PublishPanel').hidden = mode !== 'publish';
      node('CatalogPanel').hidden = mode !== 'browse';
    }
    function open(next, local) {
      session = local;
      const token = ++generation;
      tracks = [];
      tracksLoading = tracksRetry = false;
      tracksNotice = '';
      auth = {};
      signingIn = publishing = false;
      clearTimeout(timer);
      waitingSince = Date.now();
      showMode(next);
      node('Account').textContent = t('Проверка входа…');
      node('Login').textContent = t('Войти через Google');
      setStatus('');
      if (next === 'account') {
        updateControls();
        dialog.showModal();
        loadAuth(token);
        return;
      }
      node('Session').textContent = session.title;
      track.replaceChildren(option('', t('Выбери трассу')));
      showConfigs();
      node('List').replaceChildren();
      const ranked = rankLaps(session.laps), best = ranked[0];
      node('LocalLap').replaceChildren(...ranked.map(lap => option(lap.id, lapLabel(lap))));
      if (ranked.some(lap => lap.id === local.currentLap)) node('LocalLap').value = local.currentLap;
      if (!best) node('LocalLap').replaceChildren(option('', t('Нет пригодных полных кругов')));
      node('LapNote').textContent = [local.warning, best ? t('Можно отметить до 32 кругов.') : t('Нет пригодных полных кругов')].filter(Boolean).join(' ');
      node('Laps').replaceChildren(...ranked.slice().sort((a,b) => a.lap-b.lap).map(lap => {
        const label = document.createElement('label'), input = document.createElement('input');
        input.type = 'checkbox';
        input.value = lap.lap;
        input.checked = lap === best;
        label.append(input, lapLabel(lap));
        return label;
      }));
      if (next === 'publish') renderPreview();
      updateControls();
      dialog.showModal();
      dialog.scrollTop = 0;
      loadAuth(token);
      loadTracks();
    }
    function circuitChanged() {
      rememberConfig();
      showCircuitStatus();
      updateControls();
      loadPublications();
    }
    track.addEventListener('change', () => { showConfigs(); circuitChanged(); });
    config.addEventListener('change', circuitChanged);
    node('RetryTracks').addEventListener('click', loadTracks);
    node('Refresh').addEventListener('click', () => loadPublications());
    node('Nick').addEventListener('input', updateControls);
    node('Laps').addEventListener('change', () => { renderPreview(); updateControls(); });
    node('Submit').addEventListener('click', async () => {
      if (node('Submit').disabled) return;
      const token = generation;
      const body = {session_id:session.id, configuration_id:config.value, nickname:node('Nick').value.trim(), laps:selectedLaps()};
      const key = JSON.stringify(body);
      if (!requestIds.has(key)) requestIds.set(key, crypto.randomUUID());
      publishing = true;
      updateControls();
      setStatus(t('Загрузка выбранных кругов…'));
      try {
        await api('community/publish', {...body, request_id:requestIds.get(key)});
        requestIds.delete(key);
        if (token !== generation) return;
        showMode('browse');
        await loadPublications(t('Круги опубликованы.'));
      } catch (error) {
        if (token === generation) setStatus(error.message + ' ' + t('Повтори публикацию с тем же выбором, чтобы продолжить загрузку.'));
      } finally {
        if (token === generation) { publishing = false; updateControls(); }
      }
    });
    node('Close').addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => {
      // WebKit may deliver the previous close event after a new dialog opens.
      if (dialog.open) return;
      generation++;
      catalogGeneration++;
      clearTimeout(timer);
    });
    return {open};
  }

  const api = {create, rankLaps, matchCircuit};
  global.PhastaCommunity = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);

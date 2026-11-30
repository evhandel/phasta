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

  // Первый недостающий шаг публикации. Шаги, которые пользователь может сделать сам
  // (login, circuit, nick, laps), не блокируют кнопку: нажатие ведёт к ним.
  function publishBlocker({laps, auth, tracks, config, nick, count}) {
    if (!laps) return 'no_laps';
    if (!auth.authenticated) {
      if (!('configured' in auth)) return 'auth_loading';
      return auth.configured ? 'login' : 'auth_unconfigured';
    }
    if (!config) return tracks ? 'circuit' : 'no_catalog';
    if (!nick) return 'nick';
    if (!count) return 'laps';
    return '';
  }
  const actionableBlockers = new Set(['', 'login', 'circuit', 'nick', 'laps']);
  const blockerReasons = {
    no_laps:'Для публикации нужен пригодный полный круг.',
    auth_loading:'Проверка входа…',
    auth_unconfigured:'Публикация станет доступна после настройки входа.',
    login:'Для публикации нужен вход. После входа публикация продолжится.',
    circuit:'Выбери трассу и конфигурацию.',
    nick:'Укажи публичный ник.',
    laps:'Выбери хотя бы один круг.'
  };

  function create({api, duration, t, diagnostic = value => value, goViewer, nudge}) {
    nudge = nudge || ((target, message, status) => { if (status) status.textContent = message; target?.focus(); });
    const node = name => document.getElementById('community' + name);
    const dialog = node('Dialog'), track = node('Track'), config = node('Config');
    const requestIds = new Map();
    let session, mode, tracks = [], auth = {}, signingIn = false, publishing = false;
    let generation = 0, catalogGeneration = 0, timer, waitingSince = 0, signingInWith = '';
    let tracksLoading = false, tracksNotice = '', tracksRetry = false;
    let afterLogin = null; // Действие, ради которого начат вход; выполняется после успешного входа.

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
      const blocker = currentBlocker();
      node('Submit').disabled = tracksLoading || publishing || signingIn || !actionableBlockers.has(blocker) || count > 32;
      node('Submit').textContent = t(blocker === 'login' ? 'Войти и опубликовать' : 'Опубликовать');
      node('Refresh').disabled = publishing || tracksLoading || !config.value;
      node('RetryTracks').disabled = publishing;
      node('Login').disabled = signingIn || publishing || (!auth.configured && !auth.authenticated);
      const reason = mode === 'publish' && !publishing ? blockerReasons[blocker] : '';
      node('Requirements').textContent = reason ? t(reason) : '';
      track.disabled = publishing || !tracks.length;
      config.disabled = publishing || !track.value || config.options.length < 2;
      node('Nick').disabled = publishing;
      for (const input of node('Laps').querySelectorAll('input')) input.disabled = publishing || (!input.checked && count >= 32);
    }
    function currentBlocker() {
      return publishBlocker({laps:node('Laps').children.length, auth, tracks:tracks.length, config:config.value,
        nick:node('Nick').value.trim(), count:selectedLaps().length});
    }
    function startLogin(next) {
      afterLogin = next;
      login();
    }
    function showAuth() {
      // «Вход с Apple» — основной способ (нативный лист у подписанных сборок), Google — мелкой ссылкой.
      const apple = !auth.authenticated && !!auth.providers?.includes('apple');
      node('Apple').hidden = !apple;
      node('Login').classList.toggle('text-button', apple);
      node('Apple').disabled = signingIn || publishing || !auth.configured;
      node('Delete').hidden = !auth.authenticated;
      node('Delete').disabled = publishing || signingIn;
      node('ClearBlocks').hidden = !auth.authenticated;
      for (const toggle of node('List').querySelectorAll('.community-report-toggle')) toggle.hidden = !auth.authenticated;
      if (!auth.authenticated) closeReportPanels();
      node('DeletionCheck').hidden = !auth.deletion_pending;
      node('Login').textContent = t(auth.authenticated ? 'Выйти' : 'Войти через Google');
      const waiting = signingInWith === 'apple' && auth.native_apple ? 'Подтверди вход в окне Apple.' : 'Заверши вход в открывшемся окне.';
      const label = auth.authenticated ? 'Вход выполнен' : signingIn ? waiting : !('configured' in auth) ? 'Проверка входа…' :
        auth.configured ? 'Для публикации войди в аккаунт.' : 'Для входа нужны Domain и Client ID приложения Phasta в Auth0.';
      node('Account').textContent = (auth.error && diagnostic(auth.error)) || t(label);
      updateControls();
    }
    async function loadAuth(token) {
      try {
        const result = await api('community/auth');
        if (token !== generation) return;
        auth = result;
        signingIn = !!auth.pending && !auth.authenticated && !auth.error;
        showAuth();
        if (auth.deletion_pending) checkDeletion(token);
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
          else {
            const next = auth.authenticated ? afterLogin : null;
            afterLogin = null;
            if (mode === 'browse') await loadPublications();
            if (next && token === generation) await next();
          }
        } catch (error) {
          if (token === generation) { afterLogin = null; signingIn = false; showAuth(); node('Account').textContent = error.message; }
        }
      }, 900);
    }
    async function login(provider) {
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
          provider = provider || auth.providers?.[0] || 'google';
          signingInWith = provider;
          await api('community/login', {provider});
          if (token !== generation) return;
          waitingSince = Date.now();
          delete auth.error;
          showAuth();
          pollAuth(token);
        }
      } catch (error) {
        if (token === generation) { afterLogin = null; signingIn = false; showAuth(); node('Account').textContent = error.message; }
      }
    }
    node('Login').addEventListener('click', () => login(auth.authenticated ? undefined : 'google'));
    node('Apple').addEventListener('click', () => login('apple'));
    node('Delete').addEventListener('click', () => { node('DeleteConfirm').hidden = false; node('DeleteCancel').focus(); });
    node('DeleteCancel').addEventListener('click', () => { node('DeleteConfirm').hidden = true; node('Delete').focus(); });
    function showDeletion(result) {
      const messages = {
        complete: 'Аккаунт удалён из действующих систем. Локальная библиотека сохранена. Резервные копии удаляются по политике сервиса.',
        pending: 'Запрос принят. Удаление ещё не завершено. Публикации скрыты; сервис повторит попытку при сбое. Проверьте статус позже.',
        unconfirmed: 'Завершение удаления не подтверждено. Войдите и повторите запрос; не создавайте новый аккаунт для проверки.',
        none: ''
      };
      node('DeletionStatus').textContent = t(messages[result.state] || messages.unconfirmed);
      auth.deletion_pending = !['complete', 'none'].includes(result.state);
      showAuth();
    }
    async function checkDeletion(token = generation) {
      try {
        const result = await api('community/account/deletion');
        if (token === generation) showDeletion(result);
      } catch (error) { if (token === generation) node('DeletionStatus').textContent = error.message; }
    }
    node('DeletionCheck').addEventListener('click', () => checkDeletion());
    node('DeleteSubmit').addEventListener('click', async () => {
      const token = generation;
      node('DeleteSubmit').disabled = true;
      try {
        const result = await api('community/account', {confirmed:true}, 'DELETE');
        if (token !== generation) return;
        node('DeleteConfirm').hidden = true;
        auth.authenticated = false;
        showDeletion(result);
        await loadAuth(token);
      } catch (error) { if (token === generation) node('DeletionStatus').textContent = error.message; }
      finally { node('DeleteSubmit').disabled = false; }
    });
    node('ClearBlocks').addEventListener('click', async () => {
      try {
        await api('community/blocks', null, 'DELETE');
        setStatus(t('Блокировки сброшены.'));
        if (mode === 'browse') await loadPublications(t('Блокировки сброшены.'));
      } catch (error) { setStatus(error.message); }
    });
    async function loadPolicy(token) {
      try {
        const policy = await api('community/policy');
        if (token !== generation) return;
        node('Support').textContent = policy.support_email ? t('Поддержка и жалобы: {email}', {email:policy.support_email}) : t('Публичный контакт поддержки ещё не настроен.');
      } catch (_) { if (token === generation) node('Support').textContent = t('Контакт поддержки сейчас недоступен.'); }
    }

    function publicationCard(record) {
      const card = document.createElement('article'), head = document.createElement('div'), who = document.createElement('div');
      const title = document.createElement('h3');
      card.className = 'community-card';
      head.className = 'community-card-head';
      title.textContent = record.nickname;
      const date = document.createElement('time');
      date.className = 'small muted';
      date.dateTime = record.published_at;
      date.textContent = new Date(record.published_at).toLocaleString(document.documentElement.lang, {dateStyle:'medium',timeStyle:'short'});
      who.append(title, date);
      head.append(who);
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
      card.append(head, actions);
      if (record.moderation_pending) {
        const note = document.createElement('p');
        note.className = 'small muted';
        note.textContent = t('Публикация ожидает проверки публичного ника.');
        card.append(note);
        compare.disabled = true;
      }
      // Жалоба/блокировка обязательны по Apple 1.2, но второстепенны: маленькая кнопка
      // в шапке карточки и всплывающая панель. Без входа не показываются (showAuth).
      if (!record.owned) {
        const toggle = document.createElement('button'), panel = document.createElement('div');
        toggle.type = 'button';
        toggle.className = 'community-report-toggle';
        toggle.textContent = t('Пожаловаться');
        toggle.setAttribute('aria-haspopup', 'dialog');
        toggle.setAttribute('aria-expanded', 'false');
        toggle.hidden = !auth.authenticated;
        panel.className = 'community-report-popover';
        panel.setAttribute('role', 'dialog');
        panel.setAttribute('aria-label', t('Жалоба на публикацию'));
        panel.hidden = true;
        const field = document.createElement('label'), reason = document.createElement('select');
        field.className = 'field';
        field.append(t('Причина жалобы'), reason);
        reason.replaceChildren(...[['abuse','Оскорбления или угрозы'],['privacy','Чужие персональные данные'],['unsafe','Опасный контент'],['other','Другое нарушение']].map(([value,text]) => option(value,t(text))));
        const row = document.createElement('div'), report = document.createElement('button'), block = document.createElement('button');
        row.className = 'button-row';
        report.textContent = t('Отправить жалобу');
        block.textContent = t('Заблокировать автора');
        for (const [button, action] of [[report,'reports'],[block,'block']]) {
          button.addEventListener('click', async () => {
            if (await publicationAction(record.id, action, reason.value, button)) closeReportPanels();
          });
        }
        row.append(report, block);
        panel.append(field, row);
        toggle.addEventListener('click', event => {
          event.stopPropagation();
          const opening = panel.hidden;
          closeReportPanels();
          if (!opening) return;
          panel.hidden = false;
          toggle.setAttribute('aria-expanded', 'true');
          reason.focus();
        });
        head.append(toggle);
        card.append(panel);
      }
      return card;
    }
    function closeReportPanels() {
      for (const panel of node('List').querySelectorAll('.community-report-popover')) panel.hidden = true;
      for (const toggle of node('List').querySelectorAll('.community-report-toggle')) toggle.setAttribute('aria-expanded', 'false');
    }
    async function publicationAction(id, action, reasonValue, button) {
      const token = generation;
      button.disabled = true;
      try {
        await api('community/publications/' + encodeURIComponent(id) + '/' + action, action === 'reports' ? {reason:reasonValue} : {});
        if (token !== generation) return false;
        if (action === 'block') await loadPublications(t('Автор заблокирован. Его публикации скрыты для вашего аккаунта.'));
        else setStatus(t('Жалоба принята и передана на проверку.'));
        return true;
      } catch (error) { if (token === generation) setStatus(error.message); return false; }
      finally { button.disabled = false; }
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
      afterLogin = null;
      clearTimeout(timer);
      waitingSince = Date.now();
      showMode(next);
      node('Account').textContent = t('Проверка входа…');
      node('Login').textContent = t('Войти через Google');
      setStatus('');
      node('DeleteConfirm').hidden = true;
      node('DeletionStatus').textContent = '';
      showAuth();
      loadPolicy(token);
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
    // Всплывающая панель жалобы закрывается кликом мимо неё и Escape (сам диалог при этом остаётся открытым).
    node('Dialog').addEventListener('click', event => {
      if (!event.target.closest('.community-report-popover, .community-report-toggle')) closeReportPanels();
    });
    node('Dialog').addEventListener('keydown', event => {
      if (event.key !== 'Escape' || !event.target.closest('.community-report-popover')) return;
      event.preventDefault();
      const toggle = event.target.closest('.community-card')?.querySelector('.community-report-toggle');
      closeReportPanels();
      toggle?.focus();
    });
    node('Nick').addEventListener('input', updateControls);
    node('Laps').addEventListener('change', () => { renderPreview(); updateControls(); });
    // Не хватает шага — запускаем его (вход) или ведём к полю; после входа публикация продолжается сама.
    async function publish() {
      if (node('Submit').disabled) return;
      const blocker = currentBlocker(), status = node('Requirements');
      if (blocker === 'login') { startLogin(publish); return; }
      if (blocker === 'circuit') {
        const target = track.value && !config.disabled ? config : track;
        nudge(target, t(!track.value ? 'Выбери трассу и конфигурацию.' : config.disabled ? 'У этой трассы пока нет конфигураций.' : 'Выбери конфигурацию этой трассы.'), status);
        return;
      }
      if (blocker === 'nick') { nudge(node('Nick'), t('Укажи публичный ник.'), status); return; }
      if (blocker === 'laps') { nudge(node('Laps').querySelector('input:not(:disabled)'), t('Выбери хотя бы один круг.'), status); return; }
      if (blocker) return;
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
        await loadPublications(t('Круги загружены. Новый публичный ник появится в каталоге после проверки.'));
      } catch (error) {
        if (token === generation) setStatus(error.message + ' ' + t('Повтори публикацию с тем же выбором, чтобы продолжить загрузку.'));
      } finally {
        if (token === generation) { publishing = false; updateControls(); }
      }
    }
    node('Submit').addEventListener('click', publish);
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

  const api = {create, rankLaps, matchCircuit, publishBlocker};
  global.PhastaCommunity = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);

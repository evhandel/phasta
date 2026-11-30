/* SPDX-License-Identifier: GPL-3.0-or-later */
// "Report a problem": a ring buffer of UI errors and the report preview dialog.
// The buffer lives in sessionStorage, so viewer (/viewer) errors remain available after
// switching to the settings screen. The report itself is assembled and sanitized by the backend (app_core/diagnostics.py);
// the shell saves the file via NSSavePanel. Nothing is sent over the network.
(function (global) {
  'use strict';
  const STORAGE_KEY = 'phasta-diagnostics-js-v1', LIMIT = 30, MESSAGE_LIMIT = 1000, STACK_LIMIT = 2000, REQUEST_LIMIT = 50;
  const clip = (value, limit) => { const text = String(value ?? ''); return text.length > limit ? text.slice(0, limit - 1) + '…' : text; };
  // The local service address (the port changes on every launch) is not needed in the report.
  const local = value => String(value ?? '').replace(/https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?/g, '');

  function createBuffer({limit = LIMIT, storage = null, key = STORAGE_KEY, now = () => new Date()} = {}) {
    let entries = [];
    try {
      const saved = JSON.parse(storage?.getItem(key) || '[]');
      if (Array.isArray(saved)) entries = saved.filter(entry => entry && typeof entry.message === 'string').slice(-limit);
    } catch (_) { /* A corrupted or unavailable buffer starts over. */ }
    function persist() { try { storage?.setItem(key, JSON.stringify(entries)); } catch (_) { /* Without storage the buffer lives until navigation. */ } }
    function record(kind, message, extra = {}) {
      const entry = {time:now().toISOString(), kind:clip(kind, 40), message:clip(local(message), MESSAGE_LIMIT)};
      if (extra.source) entry.source = clip(local(extra.source), 300);
      if (extra.stack) entry.stack = clip(local(extra.stack), STACK_LIMIT);
      const last = entries[entries.length - 1];
      if (last && last.kind === entry.kind && last.message === entry.message && last.source === entry.source) {
        last.count = (last.count || 1) + 1; last.time = entry.time;  // a repeat of the same error does not push out the others
      } else {
        entries.push(entry);
        if (entries.length > limit) entries.splice(0, entries.length - limit);
      }
      persist();
      return entry;
    }
    return {record, entries:() => entries.map(entry => ({...entry})), clear() { entries = []; persist(); }};
  }

  function install(win, buffer) {
    win.addEventListener('error', event => {
      // Image and map tile load errors come without a message and are not code errors.
      if (!event.message && event.target && event.target !== win) return;
      const source = event.filename ? event.filename + ':' + (event.lineno || 0) + ':' + (event.colno || 0) : '';
      buffer.record('error', event.message || String(event.error || 'error'), {source, stack:event.error?.stack});
    });
    win.addEventListener('unhandledrejection', event => {
      const reason = event.reason;
      if (reason?.name === 'AbortError') return;  // cancelled lap loads are a normal case
      buffer.record('unhandledrejection', reason?.message || String(reason), {stack:reason?.stack});
    });
  }

  // '#session=…&lap=…' → 'session': session and lap identifiers do not get into the report.
  function screenName(hash) {
    const first = String(hash || '').replace(/^#/, '').split('&')[0].split('=')[0];
    return /^[a-z-]{1,24}$/.test(first) ? first : 'library';
  }

  function requestBody({includeSessions = false, errors = [], shell = null, ui = {}} = {}) {
    const body = {include_sessions:includeSessions === true, client:{errors:errors.slice(-REQUEST_LIMIT), ui}};
    if (shell && typeof shell === 'object') body.shell = shell;
    return body;
  }

  function supportText(contact, t) {
    const email = typeof contact?.email === 'string' ? contact.email : '', url = typeof contact?.url === 'string' ? contact.url : '';
    if (email) return {text:t('Поддержка: {contact}', {contact:email}), href:'mailto:' + email, label:email};
    if (url && /^https:\/\//.test(url)) return {text:t('Поддержка: {contact}', {contact:url}), href:url, label:url};
    return {text:t('Контакт поддержки пока не указан в этой сборке.'), href:'', label:''};
  }

  // Links to public pages (support site, policy, map terms) — https only.
  function pageLinks(contact, t) {
    const pages = contact?.pages && typeof contact.pages === 'object' ? contact.pages : {};
    return [['support', 'Сайт поддержки'], ['privacy', 'Политика конфиденциальности'], ['map_terms', 'Условия использования карт']]
      .filter(([key]) => typeof pages[key] === 'string' && /^https:\/\//.test(pages[key]))
      .map(([key, label]) => ({href:pages[key], label:t(label)}));
  }

  // What exactly goes into the file — by the sections the backend returned.
  function previewModel(report, t) {
    const items = [];
    for (const section of report?.sections || []) {
      const count = Number.isInteger(section.count) ? section.count : 0;
      if (section.id === 'header') items.push(t('Версия, сборка, macOS и архитектура'));
      else if (section.id === 'operation') items.push(t('Текущие и недавние задания (активных: {count})', {count}));
      else if (section.id === 'shell') items.push(t('Ошибки оболочки macOS: {count}', {count}));
      else if (section.id === 'python') items.push(t('Ошибки и журналы Python: {count}', {count}));
      else if (section.id === 'javascript') items.push(t('Ошибки интерфейса (JavaScript): {count}', {count}));
      else if (section.id === 'sessions') items.push(section.count === null
        ? t('Список сессий, имена пилотов и файлов записей: не включены')
        : t('Список сессий по вашему выбору: {count}', {count}));
    }
    items.push(t('Никогда не входят: записи, GPS-траектории, токены, ключи и пароли. Домашняя папка заменена на ~.'));
    const kilobytes = Math.max(1, Math.ceil((Number(report?.bytes) || 0) / 1024));
    return {items, size:t('Размер файла: {size} КБ', {size:kilobytes}), filename:report?.filename || '', text:report?.text || ''};
  }

  function createReportDialog({document, win, api, native, t, describeError = error => error?.message || String(error), buffer, language = () => 'en'}) {
    const $ = id => document.getElementById(id), dialog = $('reportDialog');
    if (!dialog) return null;
    let current = null, generation = 0, saving = false;
    const waiters = new Map();
    win.addEventListener('lapscope-diagnostics-context', event => {
      const resolve = waiters.get(event.detail?.requestID);
      if (resolve) { waiters.delete(event.detail.requestID); resolve(event.detail.shell || null); }
    });
    win.addEventListener('lapscope-diagnostics-saved', event => {
      saving = false; $('reportSave').disabled = !current;
      const detail = event.detail || {};
      if (detail.ok) $('reportStatus').textContent = t('Отчёт сохранён: {name}. Приложите файл к сообщению в поддержку.', {name:detail.name || ''});
      else if (detail.cancelled) $('reportStatus').textContent = current ? previewModel(current, t).size : '';
      else $('reportStatus').textContent = t('Не удалось сохранить отчёт: {error}', {error:describeError(detail.error)});
    });
    function shellContext() {
      return new Promise(resolve => {
        if (!win.webkit?.messageHandlers?.native) { resolve(null); return; }
        const id = Math.random().toString(36).slice(2, 14);
        const timer = setTimeout(() => { waiters.delete(id); resolve(null); }, 2000);
        waiters.set(id, value => { clearTimeout(timer); resolve(value); });
        try { native('diagnosticsContext', {requestID:id}); } catch (_) { clearTimeout(timer); waiters.delete(id); resolve(null); }
      });
    }
    function showSupport(contact) {
      const info = supportText(contact, t);
      for (const id of ['reportSupport', 'supportContact']) {
        const node = $(id); if (!node) continue;
        if (!info.href) { node.textContent = info.text; continue; }
        const link = document.createElement('a'); link.href = info.href; link.textContent = info.label;
        node.replaceChildren(t('Поддержка: {contact}', {contact:''}), link);
      }
      const about = $('aboutLinks');
      // The report returns only a contact without pages — then we leave the links alone.
      if (about && contact?.pages) about.replaceChildren(...pageLinks(contact, t).flatMap((item, index) => {
        const link = document.createElement('a'); link.href = item.href; link.textContent = item.label;
        return index ? [' · ', link] : [link];
      }));
    }
    function render(report) {
      const model = previewModel(report, t);
      $('reportSections').replaceChildren(...model.items.map(item => { const li = document.createElement('li'); li.textContent = item; return li; }));
      $('reportPreview').textContent = model.text;
      $('reportStatus').textContent = model.size;
      $('reportSave').disabled = false;
      if (report.support) showSupport(report.support);
    }
    async function prepare() {
      const token = ++generation;
      current = null; $('reportSave').disabled = true; $('reportSections').replaceChildren(); $('reportPreview').textContent = '';
      $('reportStatus').textContent = t('Готовим отчёт…');
      try {
        const shell = await shellContext();
        const report = await api('diagnostics', requestBody({includeSessions:$('reportIncludeSessions').checked, errors:buffer.entries(), shell,
          ui:{screen:screenName(win.location?.hash), language:language(), user_agent:clip(win.navigator?.userAgent, 300)}}));
        if (token !== generation) return;
        current = report; render(report);
      } catch (error) { if (token === generation) $('reportStatus').textContent = describeError(error); }
    }
    $('reportIncludeSessions').addEventListener('change', prepare);
    $('reportCancel').addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => { generation++; current = null; saving = false; });
    $('reportSave').addEventListener('click', () => {
      if (!current || saving) return;
      try {
        native('saveDiagnostics', {report_id:current.id, filename:current.filename});
        saving = true; $('reportSave').disabled = true; $('reportStatus').textContent = t('Выберите, куда сохранить отчёт…');
      } catch (error) { $('reportStatus').textContent = describeError(error); }
    });
    api('support').then(showSupport).catch(() => showSupport(null));
    return {
      open() {
        $('reportIncludeSessions').checked = false;  // session metadata — only by explicit choice in this window
        if (!dialog.open) dialog.showModal();
        return prepare();
      },
      get report() { return current; },
    };
  }

  let storage = null;
  try { storage = global.sessionStorage || null; } catch (_) { storage = null; }
  const buffer = createBuffer({storage});
  if (typeof global.addEventListener === 'function' && typeof document !== 'undefined') install(global, buffer);
  const api = {buffer, createBuffer, install, screenName, requestBody, supportText, pageLinks, previewModel, createReportDialog, LIMIT};
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.PhastaDiagnostics = api;
})(typeof window !== 'undefined' ? window : globalThis);

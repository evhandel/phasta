// «Сообщить о проблеме»: буфер ошибок интерфейса, модель предпросмотра, диалог и переводы.
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const I = require('../web/i18n.js');
const catalog = require('../web/i18n-shell.js');
const D = require('../web/diagnostics.js');

function memoryStorage(initial = {}) {
  const data = {...initial};
  return {getItem:key => data[key] ?? null, setItem:(key, value) => { data[key] = String(value); }, data};
}
function fakeWindow() {
  const listeners = {};
  return {
    listeners, location:{hash:'#session=' + 'a'.repeat(64) + '&lap=x'}, navigator:{userAgent:'Mozilla/5.0 AppleWebKit Phasta/0.3.3'},
    addEventListener(name, handler) { (listeners[name] ||= []).push(handler); },
    emit(name, event) { for (const handler of listeners[name] || []) handler(event); },
  };
}

test('error buffer is bounded, coalesces repeats, survives navigation and drops the local origin', () => {
  const storage = memoryStorage();
  let clock = 0;
  const buffer = D.createBuffer({limit:3, storage, now:() => new Date(Date.UTC(2026, 10, 23, 0, 0, clock++))});
  buffer.record('api', 'GET sessions: failed at http://127.0.0.1:53211/api/v1/sessions');
  buffer.record('api', 'GET sessions: failed at http://127.0.0.1:53211/api/v1/sessions');
  assert.equal(buffer.entries().length, 1);
  assert.equal(buffer.entries()[0].count, 2);
  assert.equal(buffer.entries()[0].message, 'GET sessions: failed at /api/v1/sessions');
  for (const index of [1, 2, 3, 4]) buffer.record('error', 'error ' + index, {stack:'x'.repeat(5000)});
  const entries = buffer.entries();
  assert.deepEqual(entries.map(entry => entry.message), ['error 2', 'error 3', 'error 4']);
  assert.ok(entries.every(entry => entry.stack.length <= 2000));
  assert.ok(D.createBuffer({limit:3, storage}).entries().length === 3, 'the viewer page and the app share the session buffer');
  assert.equal(D.createBuffer({storage:memoryStorage({'phasta-diagnostics-js-v1':'not json'})}).entries().length, 0);
  const throwing = {getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }};
  const fallback = D.createBuffer({storage:throwing});
  fallback.record('error', 'still kept in memory');
  assert.equal(fallback.entries().length, 1);
  assert.ok(D.createBuffer({}).record('error', 'y'.repeat(5000)).message.length <= 1000);
});

test('window errors and unhandled rejections are captured; resource loads and aborted fetches are not', () => {
  const win = fakeWindow(), buffer = D.createBuffer({});
  D.install(win, buffer);
  win.emit('error', {message:'TypeError: x is undefined', filename:'http://127.0.0.1:5000/assets/app.js', lineno:3, colno:9, error:{stack:'at render (http://127.0.0.1:5000/assets/app.js:3:9)'}, target:win});
  win.emit('error', {message:'', target:{tagName:'IMG'}});
  win.emit('unhandledrejection', {reason:Object.assign(new Error('aborted'), {name:'AbortError'})});
  win.emit('unhandledrejection', {reason:new Error('Lap request failed')});
  const entries = buffer.entries();
  assert.deepEqual(entries.map(entry => entry.kind), ['error', 'unhandledrejection']);
  assert.equal(entries[0].source, '/assets/app.js:3:9');
  assert.equal(entries[0].stack, 'at render (/assets/app.js:3:9)');
});

test('request never opts into session details by default and keeps only the screen name', () => {
  assert.equal(D.screenName('#session=' + 'a'.repeat(64) + '&lap=x'), 'session');
  assert.equal(D.screenName('#settings&report=1'), 'settings');
  assert.equal(D.screenName('#<script>'), 'library');
  const body = D.requestBody({errors:Array.from({length:80}, (_, index) => ({message:String(index)}))});
  assert.equal(body.include_sessions, false);
  assert.equal(body.client.errors.length, 50);
  assert.equal(body.client.errors[0].message, '30');
  assert.equal(body.shell, undefined);
  assert.equal(D.requestBody({includeSessions:'yes'}).include_sessions, false);
  assert.equal(D.requestBody({includeSessions:true, shell:{errors:[]}}).include_sessions, true);
});

test('preview model lists what is and is not written, in both languages', () => {
  const report = {bytes:2500, filename:'Phasta-diagnostics-20261123-101500.txt', text:'Phasta diagnostic report',
    sections:[{id:'header', count:null}, {id:'operation', count:1}, {id:'shell', count:2}, {id:'python', count:3}, {id:'javascript', count:4}, {id:'sessions', count:null}]};
  I.setLanguage('en');
  let model = D.previewModel(report, I.t);
  assert.deepEqual(model.items, ['Version, build, macOS and architecture', 'Current and recent jobs (active: 1)', 'macOS shell errors: 2',
    'Python errors and logs: 3', 'Interface (JavaScript) errors: 4', 'Session list, driver names and recording file names: not included',
    'Never included: recordings, GPS tracks, tokens, keys and passwords. Your home folder is shown as ~.']);
  assert.equal(model.size, 'File size: 3 KB');
  assert.equal(D.previewModel({...report, sections:[{id:'sessions', count:7}]}, I.t).items[0], 'Session list, added by you: 7');
  I.setLanguage('ru');
  model = D.previewModel(report, I.t);
  assert.equal(model.items[5], 'Список сессий, имена пилотов и файлов записей: не включены');
  assert.equal(model.size, 'Размер файла: 3 КБ');
  I.setLanguage('en');
});

test('support text is neutral until one contact is configured', () => {
  I.setLanguage('en');
  assert.deepEqual(D.supportText({email:'', url:''}, I.t), {text:'A support contact is not yet listed in this build.', href:'', label:''});
  assert.equal(D.supportText({email:'help@example.org', url:''}, I.t).href, 'mailto:help@example.org');
  assert.equal(D.supportText({email:'', url:'https://example.org/help'}, I.t).text, 'Support: https://example.org/help');
  assert.equal(D.supportText({email:'', url:'javascript:alert(1)'}, I.t).href, '');
  assert.deepEqual(D.pageLinks({pages:{support:'https://example.org/s', privacy:'javascript:alert(1)', map_terms:'https://example.org/m'}}, I.t).map(link => link.href),
    ['https://example.org/s', 'https://example.org/m']);
  assert.deepEqual(D.pageLinks({email:'help@example.org'}, I.t), []);
});

function fakeDocument(ids) {
  const nodes = {};
  const element = id => ({
    id, textContent:'', checked:false, disabled:false, open:false, children:[], listeners:{},
    addEventListener(name, handler) { (this.listeners[name] ||= []).push(handler); },
    fire(name) { for (const handler of this.listeners[name] || []) handler({}); },
    replaceChildren(...children) { this.children = children; this.textContent = children.map(child => typeof child === 'string' ? child : child.textContent).join(''); },
    showModal() { this.open = true; }, close() { this.open = false; this.fire('close'); },
  });
  for (const id of ids) nodes[id] = element(id);
  return {nodes, getElementById:id => nodes[id] || null, createElement:tag => ({tag, textContent:'', href:''})};
}

test('dialog previews, re-previews on opt-in and saves exactly the previewed report id', async () => {
  I.setLanguage('en');
  const document = fakeDocument(['reportDialog', 'reportIncludeSessions', 'reportSections', 'reportPreview', 'reportStatus', 'reportSave', 'reportCancel', 'reportSupport', 'supportContact']);
  const win = fakeWindow(), calls = [], posted = [];
  win.webkit = {messageHandlers:{native:{}}};
  const api = async (path, body) => {
    calls.push([path, body]);
    if (path === 'support') return {email:'', url:''};
    return {id:String(calls.length).padStart(32, '0'), filename:'Phasta-diagnostics-20261123-101500.txt', bytes:900, text:'report ' + body.include_sessions,
      sections:[{id:'header', count:null}, {id:'sessions', count:body.include_sessions ? 1 : null}], support:{email:'', url:''}};
  };
  const native = (command, extra) => {
    posted.push([command, extra]);
    if (command === 'diagnosticsContext') win.emit('lapscope-diagnostics-context', {detail:{requestID:extra.requestID, shell:{errors:[{message:'exit 1'}], arch:'arm64'}}});
  };
  const buffer = D.createBuffer({});
  buffer.record('api', 'GET catalogs: offline');
  const dialog = D.createReportDialog({document, win, api, native, t:I.t, buffer, language:() => 'en'});
  const nodes = document.nodes;
  nodes.reportIncludeSessions.checked = true;  // осталось от прошлого открытия
  await dialog.open();
  assert.equal(nodes.reportDialog.open, true);
  assert.equal(nodes.reportIncludeSessions.checked, false);
  const [, first] = calls.find(([pathName]) => pathName === 'diagnostics');
  assert.equal(first.include_sessions, false);
  assert.equal(first.client.ui.screen, 'session');
  assert.deepEqual(first.client.errors.map(entry => entry.message), ['GET catalogs: offline']);
  assert.deepEqual(first.shell, {errors:[{message:'exit 1'}], arch:'arm64'});
  assert.equal(nodes.reportPreview.textContent, 'report false');
  assert.equal(nodes.reportSave.disabled, false);
  assert.match(nodes.reportSections.textContent, /not included/);
  assert.equal(nodes.reportSupport.textContent, 'A support contact is not yet listed in this build.');

  nodes.reportIncludeSessions.checked = true;
  nodes.reportIncludeSessions.fire('change');
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(nodes.reportPreview.textContent, 'report true');
  const reportId = dialog.report.id;
  nodes.reportSave.fire('click');
  assert.deepEqual(posted.at(-1), ['saveDiagnostics', {report_id:reportId, filename:'Phasta-diagnostics-20261123-101500.txt'}]);
  assert.equal(nodes.reportSave.disabled, true);
  win.emit('lapscope-diagnostics-saved', {detail:{ok:true, name:'Phasta-diagnostics-20261123-101500.txt'}});
  assert.equal(nodes.reportStatus.textContent, 'Report saved: Phasta-diagnostics-20261123-101500.txt. Attach the file to your message to support.');
  win.emit('lapscope-diagnostics-saved', {detail:{ok:false, error:'Disk is locked'}});
  assert.equal(nodes.reportStatus.textContent, 'Could not save the report: Disk is locked');
});

test('dialog works without the native shell: no shell data and a clear save error', async () => {
  I.setLanguage('en');
  const document = fakeDocument(['reportDialog', 'reportIncludeSessions', 'reportSections', 'reportPreview', 'reportStatus', 'reportSave', 'reportCancel']);
  const win = fakeWindow(), bodies = [];
  const api = async (pathName, body) => { if (body) bodies.push(body); return {id:'1'.repeat(32), filename:'x.txt', bytes:1, text:'t', sections:[]}; };
  const native = () => { throw new Error('Open Phasta.app'); };
  const dialog = D.createReportDialog({document, win, api, native, t:I.t, buffer:D.createBuffer({})});
  await dialog.open();
  assert.equal(bodies[0].shell, undefined);
  document.nodes.reportSave.fire('click');
  assert.equal(document.nodes.reportStatus.textContent, 'Open Phasta.app');
  assert.equal(D.createReportDialog({document:{getElementById:() => null}, win, api, native, t:I.t, buffer:D.createBuffer({})}), null);
});

test('every interface string of the report has an English translation and the pages load the buffer first', () => {
  const source = fs.readFileSync(path.join(__dirname, '../web/diagnostics.js'), 'utf8');
  const keys = [...source.matchAll(/\bt\('([^']+)'/g)].map(match => match[1]);
  assert.ok(keys.length >= 15);
  assert.deepEqual(keys.filter(key => !Object.hasOwn(catalog.en, key)), []);
  const html = fs.readFileSync(path.join(__dirname, '../web/app.html'), 'utf8');
  const scripts = [...html.matchAll(/<script src="\/assets\/([^"]+)"/g)].map(match => match[1]);
  assert.equal(scripts[0], 'diagnostics.js');
  for (const id of ['reportDialog', 'reportIncludeSessions', 'reportPreview', 'reportSave', 'reportProblem', 'supportContact']) assert.match(html, new RegExp('id="' + id + '"'));
  assert.doesNotMatch(html, /id="reportIncludeSessions"[^>]*checked/);
  const viewer = fs.readFileSync(path.join(__dirname, '../app_core/viewer_page.py'), 'utf8');
  assert.match(viewer, /<script src="\/assets\/diagnostics\.js"><\/script><script src="\/assets\/i18n\.js">/);
  const shell = fs.readFileSync(path.join(__dirname, '../macos/Phasta/App.swift'), 'utf8');
  assert.match(shell, /l\("Сообщить о проблеме…", "Report a Problem…"\)/);
  assert.match(shell, /NSApp\.helpMenu = help/);
});

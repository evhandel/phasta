// Runs in the packaged WKWebView. Community responses are explicit in-memory
// fixtures; the local library/API are real and isolated by LAPSCOPE_DATA_DIR.
const waitFor = async (probe, label) => {
  const until = Date.now() + 15000;
  while (!probe()) {
    if (Date.now() > until) throw Error('Timed out: ' + label);
    await new Promise(resolve => setTimeout(resolve, 40));
  }
};
await waitFor(() => document.getElementById('libraryLoading').hidden, 'library');
const originalFetch = window.fetch.bind(window);
let signedIn = true, deleted = false, blocked = false, reported = false, outage = false, deletion = 'none';
const calls = [];
window.fetch = async (url, options = {}) => {
  const path = String(url).split('/api/v1/community/')[1];
  if (!path) return originalFetch(url, options);
  calls.push([path, options.method || 'GET']);
  const json = (data, status=200) => new Response(JSON.stringify(data), {status,headers:{'Content-Type':'application/json'}});
  if (path === 'auth') return json({authenticated:signedIn,configured:true,providers:['apple'],deletion_pending:deletion !== 'none' && deletion !== 'complete'});
  if (path === 'logout') { signedIn = false; return json({authenticated:false}); }
  if (path === 'account') {
    if (outage) return json({error:{message:'Сервис обмена недоступен. Проверьте подключение и повторите попытку.'}},503);
    if (!JSON.parse(options.body).confirmed) throw Error('Missing confirmation');
    deletion = 'pending'; signedIn = false; deleted = true;
    return json({state:deletion});
  }
  if (path === 'account/deletion') return json({state:deletion});
  if (path === 'tracks') return json({tracks:[{id:'rim',name:'RIM',configurations:[{id:'rim-sport',name:'sport'}]}]});
  if (path.startsWith('publications?')) return json({publications:blocked ? [] : [{id:'00000000-0000-4000-8000-000000000001',nickname:'Fixture driver',published_at:'2026-11-19T12:00:00Z',owned:false,laps:[{lap:2,duration_ms:62000,has_rpm:true}]}]});
  if (path.endsWith('/reports')) { reported = true; return json({id:'fixture-report',state:'open'}); }
  if (path.endsWith('/block')) { blocked = true; return json({blocked:true}); }
  if (path === 'blocks') { blocked = false; return json({cleared:true}); }
  throw Error('Unexpected community request: ' + path);
};
const byId = id => document.getElementById('community'+id);
const before = await (await originalFetch('/api/v1/sessions')).json();
document.getElementById('communityAccountEntry').click();
await waitFor(() => !byId('Delete').hidden, 'signed-in account');
if (!byId('Apple').hidden) throw Error('Unconfigured Apple login visible');
// The support contact is built into the app: shown from the local /api/v1/support, no cloud call.
const support = await (await originalFetch('/api/v1/support')).json();
if (!support.email) throw Error('Built-in support e-mail is missing');
await waitFor(() => byId('Support').textContent.includes(support.email), 'built-in support contact');
if (calls.some(([path]) => path === 'policy')) throw Error('Community asked the cloud for the support contact');
byId('Delete').click();
if (byId('DeleteConfirm').hidden) throw Error('No deletion confirmation');
byId('DeleteCancel').click();
if (!byId('DeleteConfirm').hidden || deleted) throw Error('Cancel deleted account');
byId('Delete').click();
outage = true;
byId('DeleteSubmit').click();
await waitFor(() => byId('DeletionStatus').textContent.length > 0, 'deletion error');
if (deleted || byId('DeleteConfirm').hidden) throw Error('Failure falsely completed deletion');
outage = false;
byId('DeleteSubmit').click();
await waitFor(() => deleted && !byId('DeletionCheck').hidden, 'pending deletion');
if (/^Аккаунт удалён|^Your account has been deleted/.test(byId('DeletionStatus').textContent)) throw Error('Pending deletion shown as success');
deletion = 'complete';
byId('DeletionCheck').click();
await waitFor(() => byId('DeletionCheck').hidden, 'completed deletion');
byId('Close').click();
await new Promise(resolve=>setTimeout(resolve,100));
// Exercise new report/block controls with real DOM and localized text.
signedIn = true; deletion = 'none';
const local = before.sessions[0];
if (!local) throw Error('Expected isolated synthetic library');
location.hash = 'session='+local.id;
await waitFor(() => !document.getElementById('communityBrowse').disabled && !document.getElementById('sessionScreen').hidden, 'session');
document.getElementById('communityBrowse').click();
await waitFor(() => byId('Track').options.length > 1, 'tracks');
byId('Track').value = 'rim'; byId('Track').dispatchEvent(new Event('change'));
byId('Config').value = 'rim-sport'; byId('Config').dispatchEvent(new Event('change'));
await waitFor(() => byId('List').querySelectorAll('button').length >= 3, 'publication');
const toggle = () => byId('List').querySelector('.community-report-toggle');
const popover = () => byId('List').querySelector('.community-report-popover');
if (toggle().hidden || !popover().hidden) throw Error('Report control state is wrong for a signed-in user');
toggle().click();
if (popover().hidden) throw Error('Report popover did not open');
popover().querySelectorAll('button')[0].click();
await waitFor(() => reported && popover().hidden, 'report');
toggle().click();
popover().querySelectorAll('button')[1].click();
await waitFor(() => blocked && !byId('List').children.length, 'block');
byId('ClearBlocks').click();
await waitFor(() => !blocked && byId('List').children.length > 0, 'reset blocks');
if (byId('List').querySelector('label select').getBoundingClientRect().width < 120) throw Error('Lap selector collapsed');
const after = await (await originalFetch('/api/v1/sessions')).json();
if (JSON.stringify(before) !== JSON.stringify(after)) throw Error('Local library changed');
if (new URLSearchParams(location.search).get('smoke') !== 'browse') {
  byId('Close').click();
  await new Promise(resolve=>setTimeout(resolve,100));
  document.getElementById('communityAccountEntry').click();
  await waitFor(() => !byId('Delete').hidden, 'account reopened');
  byId('Delete').click();
}
const dialog = byId('Dialog');
if (dialog.scrollWidth > dialog.clientWidth + 2) throw Error('Horizontal overflow');
return {ok:true,engine:navigator.userAgent,language:document.documentElement.lang,calls,localSessions:after.sessions.length,cloud:'in-memory fixtures only',checks:['confirmation','cancel','503-no-false-success','pending','complete','report','block','unblock','apple-hidden','local-library-preserved']};

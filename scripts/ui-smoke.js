// Body for WKWebView.callAsyncJavaScript; test harness only, never shipped to UI.
const waitFor = async (test, description) => {
  const deadline = Date.now() + 30000;
  while (!test()) { if (Date.now() > deadline) throw new Error('Timed out: ' + description); await new Promise(resolve => setTimeout(resolve, 100)); }
};
await waitFor(() => document.querySelector('#sessions tr td:first-child input:not(:disabled)'), 'library populated');
if (document.querySelector('[data-sort="date"]').closest('th').getAttribute('aria-sort') !== 'descending')
  throw new Error('Library must start with the newest session date first');
const before = document.querySelectorAll('#sessions tr').length;
const first = document.querySelector('#sessions tr td:first-child input:not(:disabled)'); first.click();
if (document.querySelector('#compare').disabled) throw new Error('Selecting session did not enable comparison');
if (document.querySelector('#export').disabled) throw new Error('Selecting session did not enable export');
const search = document.querySelector('#search'); search.value = '__no_such_session_smoke__'; search.dispatchEvent(new Event('input'));
if (document.querySelectorAll('#sessions tr').length !== 0 || document.querySelector('#noResults').hidden) throw new Error('Library search failed');
search.value = ''; search.dispatchEvent(new Event('input'));
if (document.querySelectorAll('#sessions tr').length !== before) throw new Error('Search reset did not restore rows');
document.querySelector('#clearSelection').click();
const libraryHash = location.hash; document.querySelector('#compare').click();
if (location.hash !== libraryHash || !document.querySelector('#sessions input.needs-attention')) throw new Error('Compare without selection must point to session checkboxes');
const response = await fetch('/api/v1/sessions'); const library = await response.json();
const session = library.sessions.find(session => session.status === 'ready');
const id = session.id || session.session_id;
const metadata = await (await fetch('/api/v1/sessions/' + encodeURIComponent(id) + '/laps')).json();
if (metadata.laps.some(lap => lap.time_ms || lap.latitude_deg || lap.rpm)) throw new Error('Metadata endpoint shipped sample arrays');
return {ok:true,kind:'library',sessions:before,selection:true,search:true,metadataOnly:true,title:document.title};

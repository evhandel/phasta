// Run with the native WKWebView smoke harness and one analyzed session in an isolated library.
const byId = id => document.getElementById(id);
async function waitFor(check, label) {
  const limit = Date.now() + 30000;
  while (!check()) {
    if (Date.now() > limit) throw new Error(label + ' ' + byId('communityStatus')?.textContent);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}
await waitFor(() => byId('libraryLoading') && byId('libraryLoading').hidden, 'Library ready');
byId('communityAccountEntry').click();
await waitFor(() => byId('communityDialog').open && !byId('communityAccount').textContent.includes('…'), 'Account status');
if (!byId('communityLogin').getClientRects().length || byId('communityCircuit').getClientRects().length)
  throw new Error('Account dialog should show sign-in independently of circuit selection');
const authStatus = await (await fetch('/api/v1/community/auth')).json();
if (!authStatus.configured && (!byId('communityLogin').disabled || !byId('communityAccount').textContent.includes('Client ID')))
  throw new Error('Missing Auth0 setup reason');
byId('communityClose').click();
const response = await fetch(new URL('/api/v1/sessions', window.location.href).href);
const session = (await response.json()).sessions.find(entry => entry.status === 'ready');
if (!session) throw new Error('Smoke library must contain an analyzed session');
if (location.hash !== '#session=' + session.id) location.hash = 'session=' + session.id;
await waitFor(() => byId('sessionLaps').children.length && !byId('communityShare').disabled, 'Open local laps');
byId('communityShare').click();
await waitFor(() => byId('communityTrack').options.length > 1, 'Load staging tracks');
const selected = [...byId('communityLaps').querySelectorAll('input:checked')];
if (selected.length !== 1) throw new Error('Expected one selected lap');
const bestLap = +selected[0].value;
const preview = byId('communityPreviewLaps');
if (preview.children.length !== 1 || preview.firstElementChild.textContent !== selected[0].parentElement.textContent)
  throw new Error('Preview must show the checked lap and its official time');
if (byId('communityPreview').getBoundingClientRect().top >= byId('communityLaps').getBoundingClientRect().top)
  throw new Error('Selected lap must appear above the checklist');
if ((session.track_display || session.track) === 'Pomposa K2' && !session.configuration &&
    (byId('communityTrack').value !== 'pomposa' || byId('communityConfig').value !== 'pomposa-k2'))
  throw new Error('Pomposa K2 was not selected automatically');
const autoLayout = byId('communityConfig').value;
const other = [...byId('communityLaps').querySelectorAll('input:not(:checked)')].pop();
if (other) {
  other.click();
  if (preview.children.length !== 2 || ![...preview.children].some(li => li.textContent === other.parentElement.textContent))
    throw new Error('Newly checked lap missing from preview');
  selected[0].click();
  if (preview.children.length !== 1 || preview.firstElementChild.textContent !== other.parentElement.textContent)
    throw new Error('Removed lap still in preview');
  other.click();
  if (preview.children.length || byId('communityPreviewEmpty').hidden) throw new Error('Empty preview missing');
}
change('communityTrack', 'rim');
change('communityConfig', 'rim-sport');
if (!byId('communityPreviewCircuit').textContent.includes('sport')) throw new Error('Manual layout missing in preview');
byId('communityClose').click();
await waitFor(() => !byId('communityDialog').open, 'Close dialog');
byId('communityBrowse').click();
await waitFor(() => byId('communityTrack').options.length > 1 && !byId('communityTrack').disabled, 'Open guest catalog');
if (byId('communityConfig').value !== 'rim-sport') throw new Error('Manual choice lost on reopen');
function change(id, value) {
  byId(id).value = value;
  byId(id).dispatchEvent(new Event('change', {bubbles:true}));
}
change('communityTrack', 'pomposa');
change('communityConfig', 'pomposa-k2');
await waitFor(() => byId('communityList').children.length || /нет публикаций|no publications/i.test(byId('communityStatus').textContent), 'Read filtered catalog');
return {ok:true, accountEntry:true, authConfigured:authStatus.configured, autoLayout, preview:true, bestLap, configurationsLoaded:byId('communityTrack').options.length-1,
        filteredConfiguration:byId('communityConfig').value, listed:byId('communityList').children.length};

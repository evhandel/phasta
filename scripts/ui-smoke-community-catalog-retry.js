// Native WKWebView acceptance with an isolated, analyzed session whose local track name
// and layout do not match the staging catalog. No sign-in or publication is performed.
const node = name => document.getElementById('community' + name);
async function waitFor(check, description) {
  const deadline = Date.now() + 30000;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(description + ' ' + (node('CircuitStatus')?.textContent || ''));
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}
function select(name, value) {
  const element = node(name);
  if (element.disabled || ![...element.options].some(item => item.value === value))
    throw new Error(name + ' missing selectable option ' + value);
  element.value = value;
  element.dispatchEvent(new Event('change', {bubbles:true}));
}
function checkedLaps() {
  return [...node('Laps').querySelectorAll('input:checked')].map(input => input.value);
}
const originalFetch = window.fetch.bind(window);
await waitFor(() => document.getElementById('libraryLoading')?.hidden, 'Load library');
const session = (await (await originalFetch('/api/v1/sessions')).json()).sessions.find(item => item.status === 'ready');
if (!session) throw new Error('Expected analyzed session');
const catalog = await (await originalFetch('/api/v1/community/tracks')).json();
if (!catalog.tracks?.length) throw new Error('Expected populated track list');
if (window.PhastaCommunity.matchCircuit(catalog.tracks, session.track_display || session.track, session.configuration).track)
  throw new Error('The smoke fixture must have an unrecognized circuit name');
location.hash = 'session=' + session.id;
await waitFor(() => document.getElementById('sessionLaps').children.length && !node('Share').disabled, 'Load local laps');
// For the offline run, start the backend with an unreachable HTTPS proxy and
// pass --ui-smoke-path '/?catalogSource=bundled' (fresh library) or 'cached'.
const expectedSource = new URL(location.href).searchParams.get('catalogSource');
if (expectedSource) {
  if (!['bundled', 'cached'].includes(expectedSource) || catalog.source !== expectedSource || !catalog.warning)
    throw new Error('Unexpected offline catalog source: ' + catalog.source);
  node('Share').click();
  await waitFor(() => node('Track').options.length > 1 && !node('Track').disabled, 'Load offline catalog');
  if (!node('RetryTracks').getClientRects().length || !node('CircuitStatus').textContent.trim() || node('Track').value)
    throw new Error('Expected offline warning and available manual selection');
  select('Track', 'pomposa');
  select('Config', 'pomposa-k2');
  return {ok:true, catalogSource:catalog.source, manualLayout:node('Config').value, tracks:catalog.tracks.length};
}
if (['bundled', 'cached'].includes(catalog.source)) throw new Error('Live staging catalog unavailable');
let trackReads = 0;
window.fetch = function(input, options) {
  const path = new URL(input instanceof Request ? input.url : input, location.href).pathname;
  if (path === '/api/v1/community/tracks') {
    trackReads++;
    if (trackReads === 1) return Promise.resolve(new Response(JSON.stringify({error:{message:'QA catalog unavailable'}}), {status:503}));
    if (trackReads === 2) return Promise.resolve(new Response(JSON.stringify({...catalog, source:'bundled', warning:'QA staging unavailable'})));
  }
  return originalFetch(input, options);
};
try {
  node('Share').click();
  await waitFor(() => node('RetryTracks')?.getClientRects().length && !node('RetryTracks').disabled, 'Show retry in publish');
  if (!node('CircuitStatus').textContent.trim() || !node('Track').disabled)
    throw new Error('Missing catalog error or empty enabled selector');
  const extra = node('Laps').querySelector('input:not(:checked)');
  if (!extra) throw new Error('Fixture needs two eligible laps');
  extra.click();
  node('Nick').value = 'QA driver';
  node('Nick').dispatchEvent(new Event('input', {bubbles:true}));
  const expectedLaps = checkedLaps();
  node('RetryTracks').click();
  await waitFor(() => node('Track').options.length > 1 && !node('Track').disabled, 'Load fallback catalog');
  if (node('Track').value || node('Config').value || !node('CircuitStatus').textContent.trim() ||
      !node('RetryTracks').getClientRects().length || node('RetryTracks').disabled)
    throw new Error('Unrecognized session must allow manual selection and retry on fallback');
  select('Track', 'pomposa');
  select('Config', 'pomposa-k2');
  node('RetryTracks').click();
  await waitFor(() => trackReads === 3 && !node('RetryTracks').getClientRects().length &&
    !node('Track').disabled, 'Replace fallback with live staging catalog');
  if (!node('Dialog').open || node('Track').value !== 'pomposa' || node('Config').value !== 'pomposa-k2' ||
      node('Nick').value !== 'QA driver' || JSON.stringify(checkedLaps()) !== JSON.stringify(expectedLaps))
    throw new Error('Retry reset publication form');
  return {ok:true, unknownLocalName:true, manualTrack:node('Track').value, manualLayout:node('Config').value,
    selectedLaps:checkedLaps().length, retainedNickname:true, trackReads, realStagingTracks:catalog.tracks.length};
} finally {
  window.fetch = originalFetch;
}

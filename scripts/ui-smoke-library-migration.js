// Native WKWebView acceptance with a synthetic migrated library, no network.
const until = Date.now() + 30000;
while (!document.getElementById('libraryLoading').hidden) {
  if (Date.now() > until) throw Error('Library did not load');
  await new Promise(resolve => setTimeout(resolve, 100));
}
async function get(path) {
  const response = await fetch(path);
  if (!response.ok) throw Error(path + ': ' + response.status);
  return response.json();
}
const sessions = await get('/api/v1/sessions');
const settings = await get('/api/v1/settings');
const tracks = await get('/api/v1/tracks');
if (sessions.sessions.length !== 1) throw Error('Expected one migrated session');
if (sessions.sessions[0].attributes.notes !== 'Keep my notes') throw Error('Annotations lost');
if (settings.language !== 'en' || settings.smoothing !== 5) throw Error('Settings lost');
if (tracks.tracks.length !== 1) throw Error('Track layouts lost');
return {ok: true, sessions: sessions.sessions.length, settings, tracks, network: 'not contacted'};

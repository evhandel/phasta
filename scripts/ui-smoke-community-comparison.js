// Open the URL emitted by the community card in the native WKWebView smoke harness.
const byId = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
const requestedLocal = params.get('lapA');
const requestedRemote = 'community-' + params.get('externalPublication') + ':' + params.get('externalLap');
const deadline = Date.now() + 30000;
while (!window.LapScopeApp?.externalSelection || byId('workspace').hidden ||
       !byId('chipDeltaB').textContent || byId('lapChipB').dataset.lap !== requestedRemote) {
  if (Date.now() >= deadline) throw new Error('External comparison unavailable: ' + (byId('warning')?.textContent || document.body.innerText.slice(0,200)));
  await new Promise(resolve => setTimeout(resolve, 100));
}
if (byId('lapChipA').dataset.lap !== requestedLocal || byId('chipB').hidden || !byId('chipC').hidden)
  throw new Error('Viewer did not select the requested local and community laps');
const data = JSON.parse(byId('comparison-data').textContent);
const remote = data.laps.find(lap => lap.id === requestedRemote);
const local = data.laps.find(lap => lap.id === requestedLocal);
if (!remote?.external || remote.time_ms.length !== 1001 || !local?.duration_ms || byId('deltaPanel').hidden)
  throw new Error('Missing community samples, official times, or delta panel');
const officialDeltaMs = local.duration_ms - remote.duration_ms;
// The official time difference is in chip B, signed B − A ("+" — B is slower than A).
const expectedDelta = (officialDeltaMs > 0 ? '−' : '+') + (Math.abs(officialDeltaMs) / 1000).toFixed(3);
if (byId('chipDeltaB').textContent !== expectedDelta)
  throw new Error('Displayed lap-time difference does not match the two official times');
byId('cursor').value = '500';
byId('cursor').dispatchEvent(new Event('input'));
await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
const delta = byId('cursorDeltaB').textContent;
if (!/\d/.test(delta) || !/км\/ч|km\/h/.test(byId('cursorSpeedA').textContent) || !/^\d+\.\d$/.test(byId('cursorSpeedB').textContent))
  throw new Error('Expected a compatible pair with a midpoint delta and two speed readings: ' + byId('warning').textContent);
return {ok:true, localLap:local.lap, externalLap:remote.lap, localMs:local.duration_ms, remoteMs:remote.duration_ms,
  midpointDelta:delta, officialDeltaMs, points:remote.time_ms.length};

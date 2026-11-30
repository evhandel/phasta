// Native WKWebView acceptance: exported HTML executes with its embedded samples.
// Run only with an isolated LAPSCOPE_DATA_DIR containing real recordings.
// Start the native harness at /viewer: the library page's stricter CSP would
// otherwise be inherited by srcdoc and block the export's inline scripts.
const request = async (path, options) => {
  const response = await fetch('/api/v1/' + path, options);
  if (!response.ok) throw new Error(path + ': ' + response.status);
  return response;
};
const library = await (await request('sessions')).json();
const ready = library.sessions.filter(session => session.status === 'ready');
const first = ready.find(session => session.full_lap_count >= 4);
if (!first) throw new Error('Need a real session with four full laps');
const selected = ready.filter(session => session.track_display === first.track_display && session.configuration === first.configuration).slice(0, 3);
const html = await (await request('export', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({session_ids:selected.map(session => session.id)})})).text();
const iframe = document.createElement('iframe');
iframe.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;border:0;z-index:10000;background:#101014';
document.body.append(iframe);
iframe.srcdoc = html;
const waitFor = async (test, label) => {
  const end = Date.now() + 30000;
  while (!test()) {
    if (Date.now() > end) throw new Error(label + ': ' + iframe.contentDocument?.getElementById('warning')?.textContent);
    await new Promise(resolve => setTimeout(resolve, 80));
  }
};
const $ = id => iframe.contentDocument?.getElementById(id);
await waitFor(() => $('cursorLapA')?.textContent.match(/km\/h|км\/ч/) && !$('workspace').hidden, 'standalone boot');
const frame = () => new Promise(resolve => iframe.contentWindow.requestAnimationFrame(() => iframe.contentWindow.requestAnimationFrame(resolve)));
const errors = [];
iframe.contentWindow.addEventListener('error', event => errors.push(event.message));
if (iframe.contentWindow.LapScopeApp) throw new Error('Export depends on app loader');
$('addLap').click();
await waitFor(() => !$('chipC').hidden && !$('lapPopover').hidden && !$('workspace').hidden, 'third embedded lap');
await frame();
$('addLap').click();
await waitFor(() => !$('chipD').hidden && !$('workspace').hidden, 'fourth embedded lap');
await frame();
const shown = () => ['A','B','C','D'].map(side => $('lapChip' + side).dataset.lap).filter(Boolean);
const ids = shown();
if (new Set(ids).size !== 4 || !$('addLap').hidden) throw new Error('Export four-lap limit/uniqueness failed');
if ($('lapPopover').dataset.lane !== 'd') $('lapChipC').click(); else { $('lapChipD').click(); $('lapChipC').click(); }
$('lapPopoverReference').click(); await frame();
if (shown()[0] !== ids[2] || shown()[2] !== ids[0]) throw new Error('Export C reference swap failed');
$('axisSeconds').click();
$('cursor').value = '500';
$('cursor').dispatchEvent(new iframe.contentWindow.Event('input', {bubbles:true}));
await frame();
for (const id of ['speedPlot','deltaPlot']) {
  const canvas = $(id), pixels = canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;
  if (canvas.width < 100 || !pixels.some(value => value)) throw new Error(id + ' empty in standalone');
}
if (errors.length) throw new Error(errors.join('; '));
return {ok:true, kind:'standalone-export', sessions:selected.length, fourLaps:ids, referenceSwap:true, seconds:true, embeddedSamples:true, bytes:html.length};

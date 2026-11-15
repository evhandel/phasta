// Body for WKWebView.callAsyncJavaScript; test harness only, never shipped to UI.
const $ = id => document.getElementById(id);
const waitFor = async (test, description) => {
  const deadline = Date.now() + 30000;
  while (!test()) { if (Date.now() > deadline) throw new Error('Timed out: ' + description + '; ' + $('warning')?.textContent); await new Promise(resolve => setTimeout(resolve, 100)); }
};
const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
await waitFor(() => window.LapScopeApp && !$('workspace').hidden && $('readingA').textContent.match(/км\/ч|km\/h/), 'pair loaded and drawn');
const errors = []; window.addEventListener('error',event => errors.push(event.message));
const defaults = [$('reference').value,$('comparison').value];
if ($('comparisonMode').value !== 'analysis') throw new Error('Distance analysis must be the app default');
const change = (id,value) => { $(id).value = value; $(id).dispatchEvent(new Event('change')); };
const pairReady = async () => { await waitFor(() => !$('workspace').hidden,'selected samples'); await frame(); };
const defaultReading = $('readingA').textContent;
change('comparisonMode','analysis'); await frame();
if ($('deltaPanel').hidden) throw new Error('Analysis delta panel missing');
if ($('smoothing')) throw new Error('Smoothing control belongs in Settings');
const settings=await (await fetch('/api/v1/settings')).json();
if(settings.smoothing>1&&!$('smoothingStatus').textContent.includes(String(settings.smoothing)))throw new Error('Saved smoothing not applied');
$('cursor').value = '500'; $('cursor').dispatchEvent(new Event('input')); await frame();
if ($('readingA').textContent === defaultReading) throw new Error('Cursor did not change displayed data');
const speedCanvas = $('speedPlot');
if (speedCanvas.width < 100 || speedCanvas.height < 100) throw new Error('Canvas was not sized');
const pixels = speedCanvas.getContext('2d').getImageData(0,0,speedCanvas.width,speedCanvas.height).data;
if (!pixels.some(value => value)) throw new Error('Speed canvas empty');
const midpoint = $('readingA').textContent;
$('swap').click(); await pairReady();
if ($('reference').value !== defaults[1] || $('comparison').value !== defaults[0]) throw new Error('Swap failed');
$('swap').click(); await pairReady();
// Rapid selection proves obsolete fetches cannot replace the latest pair.
const options = [...$('reference').options].filter(option => !option.disabled);
if (options.length > 1) { change('reference',options[0].value); change('reference',options.at(-1).value); change('reference',defaults[0]); await pairReady(); }
if ($('reference').value !== defaults[0]) throw new Error('Stale selection replaced reference');
change('comparisonMode','ghost'); await frame();
if ($('deltaPanel').hidden || $('playback').hidden) throw new Error('Time delta or playback controls failed');
$('play').click(); await new Promise(resolve => setTimeout(resolve,350)); $('play').click(); await frame();
if (Number($('cursor').value) <= 0) throw new Error('Ghost playback did not advance');
if (errors.length) throw new Error(errors.join('; '));
return {ok:true,kind:'viewer',defaults,mode:'ghost',analysis:true,smoothing:true,cursor:true,midpoint,swap:true,rapidSelection:true,playback:true,rpmVisible:!$('rpmPanel').hidden,canvas:[speedCanvas.width,speedCanvas.height],warning:$('warning').textContent};

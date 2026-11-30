// Native WKWebView acceptance against an isolated library with temperature recordings.
const $ = id => document.getElementById(id);
const errors = []; window.addEventListener('error', e => errors.push(e.message));
const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
const wait = async (test, label) => { const until = Date.now() + 30000; while (!test()) { if (Date.now() > until) throw new Error(label + ': ' + $('warning')?.textContent); await new Promise(r => setTimeout(r, 80)); } await frame(); };
const change = async (id, value) => { $(id).value = value; $(id).dispatchEvent(new Event('change', {bubbles:true})); await wait(() => !$('workspace').hidden, id); };
// Lap chips: a chip popover picks the session and lap; laps on screen are the chips' data-lap.
const openChip = side => { if ($('lapPopover').hidden || $('lapPopover').dataset.lane !== side.toLowerCase()) $('lapChip' + side).click(); };
const pickSession = async (side, session) => { openChip(side); await change('lapPopoverSession', session); };
const pickLap = async (side, lap) => { openChip(side); [...$('lapPopoverLaps').children].find(node => node.dataset.lap === lap).click(); await wait(() => !$('workspace').hidden, 'lap ' + side); };
await wait(() => window.LapScopeApp && !$('workspace').hidden && $('cursorLapA').textContent.match(/км\/ч|km\/h/), 'viewer');
const sessions = (await (await fetch('/api/v1/sessions')).json()).sessions;
const water = sessions.find(s => s.source_name === 'gagen_q.xrk');
const dry = sessions.find(s => s.source_name === 'samvel_q.xrk');
if (!water || !dry) throw new Error('Expected isolated RIM Kart sessions');
const waterMeta = await (await fetch('/api/v1/sessions/' + water.id + '/laps')).json();
const [id] = Object.entries(waterMeta.temperatures).find(([, info]) => info.available);
if (waterMeta.laps.some(lap => lap.temperatures)) throw new Error('Metadata contains sample arrays');
// Begin with the session without temperature, then expand the track at runtime.
if (!$('lapChipA').dataset.lap.startsWith(dry.id + ':')) throw new Error('Begin on samvel_q');
if (document.querySelector('[data-chart^="temperature_"]:not([hidden])')) throw new Error('Absent sensor shown');
$('addLap').click(); await wait(() => window.LapScopeApp.trackScope && !$('workspace').hidden, 'expanded track');
await pickSession('A', water.id); await pickSession('B', water.id);
const laps = waterMeta.laps.filter(lap => lap.eligible);
await pickLap('A', laps[0].id); await pickLap('B', laps[1].id); $('lapPopoverClose').click();
$('cursor').value = '500'; $('cursor').dispatchEvent(new Event('input')); await frame();
if ($(id + 'Panel').hidden || !$(id + 'Reading').textContent.includes('°C')) throw new Error('Temperature absent');
const reading = $(id + 'Reading').textContent;
const samples = await (await fetch('/api/v1/laps/' + encodeURIComponent(laps[0].id) + '/samples')).json();
// Temperatures use a fixed 50-point window (25 before, 24 after) that stops at gaps.
const raw = samples.temperatures[id], window50 = [raw[500]];
for (let i = 499; i >= 475 && Number.isFinite(raw[i]); i--) window50.push(raw[i]);
for (let i = 501; i <= 524 && Number.isFinite(raw[i]); i++) window50.push(raw[i]);
const expected = (window50.reduce((a, b) => a + b) / window50.length).toFixed(1) + ' °C';
const rawReading = raw[500].toFixed(1) + ' °C';
// Default order while comparing: delta, speed, RPM, temperatures, then acceleration.
const order = [...$('chartStack').children].filter(panel => !panel.hidden).map(panel => panel.id.replace(/Panel$/, ''));
const rank = chart => chart.startsWith('temperature_') ? 3 : {delta:0, speed:1, rpm:2, longitudinal:4, lateral:5}[chart];
if (order[0] !== 'delta' || order.some((chart, i) => i && rank(order[i - 1]) > rank(chart)) || !order.includes(id))
  throw new Error('Chart order: ' + order.join(','));
if (!reading.includes('A: ' + expected)) throw new Error('Cursor temperature mismatch: ' + reading + ' expected ' + expected);
const canvas = $(id + 'Plot');
if (canvas.width < 100 || !canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data.some(v=>v)) throw new Error('Empty temperature plot');
const rect = canvas.getBoundingClientRect();
canvas.dispatchEvent(new PointerEvent('pointermove', {pointerType:'mouse', clientX:rect.left + rect.width/2, clientY:rect.top+30})); await frame();
if ($('plotTooltip').hidden || !$('plotTooltip').textContent.includes('°C')) throw new Error('Temperature tooltip missing');
for (const id of ['axisSeconds', 'axisMetres']) { $(id).click(); await wait(() => !$('workspace').hidden, id); }
await pickSession('B', dry.id);
if ($(id + 'Panel').hidden || !$(id + 'Status').textContent.match(/B: (нет данных|no data)/)) throw new Error('Mixed sensor comparison');
$('removeB').click(); await wait(() => !$('workspace').hidden && $('chipB').hidden, 'single lap');
await pickSession('A',dry.id);
if (!$(id + 'Panel').hidden) throw new Error('Empty single-lap temperature not hidden');
await pickSession('A',water.id); $('lapPopoverClose').click();
const visible = $(id + 'Visible'); visible.checked=false; visible.dispatchEvent(new Event('change')); await frame();
if (!$(id + 'Panel').hidden) throw new Error('Hide temperature failed');
visible.checked=true; visible.dispatchEvent(new Event('change')); await frame();
const saved = await (await fetch('/api/v1/settings')).json();
if (!saved.chart_layout.some(row=>row.id===id)) throw new Error('Temperature layout not saved');
// Keep the final snapshot focused on the new graph.
for (const key of ['speed','longitudinal','lateral','rpm']) { $(key+'Visible').checked=false; $(key+'Visible').dispatchEvent(new Event('change')); }
$('cursor').value='500'; $('cursor').dispatchEvent(new Event('input')); await frame();
if (errors.length) throw new Error(errors.join('; '));
return {ok:true,kind:'temperatures',channel:id,reading,expected,rawReading,order,lazyTrackExpansion:true,missingSensor:true,tooltip:true,metresAndSeconds:true,layoutSaved:true};

const test = require('node:test');
const assert = require('node:assert/strict');
const c = require('../web/comparison.js');
const {pairLoader} = require('../web/viewer-loader.js');
const id = 'temperature_0123456789abcdef';
const lap = (duration = 1000) => ({time_ms:[0, duration / 2, duration], speed_kmh:[30,40,30],
  latitude_deg:[41,41.001,41], longitude_deg:[44,44.001,44], temperatures:{[id]:[20,null,40]}});

test('temperatures follow native sensor gaps through spatial and time modes, without smoothing', () => {
  const a = lap(), b = lap(2000), alignment = {eligible:true, mapping:[0,.5,1]};
  const spatial = c.modeSeries(a,b,alignment,'analysis');
  assert.deepEqual(spatial[1].temperatures[id], [20,null,null]);
  const timed = c.modeSeries(a,b,alignment,'ghost');
  assert.equal(timed[0].temperatures[id].at(-1), null, 'no signal after finish');
  const smooth = c.smoothSeries(spatial, 4);
  assert.deepEqual(smooth.map(l=>l.temperatures), spatial.map(l=>l.temperatures));
  assert.equal(c.sampleRpm([-10,0,10], .25), -10);
  assert.equal(c.sampleRpm(a.temperatures[id], .25), null);
  assert.equal(c.sampleRpm(a.temperatures[id], 1), 40);
});

test('lazy loading includes temperatures, evicts deselected arrays and tolerates old sessions', async () => {
  const first = {...lap(), id:'one:1'}, second = {...lap(), id:'two:1'};
  const data = {laps:[first, second, {id:'old:1'}]};
  const load = pairLoader(async () => ({time_ms:[0,500,1000]}));
  await load(data, ['old:1']);
  assert.equal(data.laps[0].temperatures, undefined);
  assert.equal(data.laps[1].temperatures, undefined);
  assert.equal(data.laps[2].temperatures, undefined);
  assert.deepEqual(data.laps[2].time_ms,[0,500,1000]);
});

const shell = require('../web/app.js');
const i18n = require('../web/i18n.js');
test('session ranges use localized extrema, omit missing columns and deep-link the selected sensor', () => {
  i18n.setLanguage('ru');
  assert.equal(shell.temperatureRange({min_c:23.65625, max_c:57.3125}), '23,7–57,3 °C');
  assert.equal(shell.temperatureRange(undefined), '—');
  assert.equal(shell.temperatureRange({min_c:0, max_c:0}), '0,0–0,0 °C');
  const detail = {temperatures:{[id]:{function:'Water Temperature',source_name:'Water Temp'}},
    laps:[{type:'full', temperature_ranges:{[id]:{min_c:23.65625,max_c:57.3125}}}]};
  assert.equal(shell.temperatureColumns(detail)[0].id, id);
  assert.equal(shell.temperatureColumns({...detail,laps:[{type:'full'}]}).length, 0);
  const url = shell.viewerURL(['session'],{lapA:'session:9',view:'single',chart:id});
  const params = new URLSearchParams(url.split('?')[1]);
  const {applySelection} = require('../web/viewer-loader.js');
  const selected = applySelection({laps:[{id:'session:9',eligible:true}],defaults:['session:9','session:9']}, params);
  assert.equal(selected.initial_chart,id);
  assert.equal(selected.initial_view,'single');
  assert.equal(selected.defaults[0],'session:9');
});

test('viewer temperature titles: localized purpose without a duplicate channel name; suffix only among sensors of one kind', () => {
  const viewer = require('../web/comparison.js');
  i18n.setLanguage('ru');
  const water = {function:'Water Temperature', source_name:'Water Temp'}, head = {function:'Water Temperature', source_name:'Head Temp'};
  assert.equal(viewer.temperatureTitle(water, [water]), 'Температура воды');
  assert.equal(viewer.temperatureTitle(water, [water, {function:'Exhaust Temperature', source_name:'EGT'}]), 'Температура воды');
  assert.equal(viewer.temperatureTitle(water, [water, head]), 'Температура воды · Water Temp');
  assert.equal(viewer.temperatureTitle({source_name:'Box'}, []), 'Температура · Box');
  i18n.setLanguage('en');
  assert.equal(viewer.temperatureTitle({function:'Exhaust Temperature', source_name:'EGT'}, []), 'Exhaust temperature');
  i18n.setLanguage('ru');
  assert.equal(viewer.fullCoverage(1), true);assert.equal(viewer.fullCoverage(.9996), true);
  assert.equal(viewer.fullCoverage(.999), false);assert.equal(viewer.fullCoverage(undefined), false);
});

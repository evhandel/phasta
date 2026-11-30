const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const I = require('../web/i18n.js');
const catalog = require('../web/i18n-shell.js');
const {MAX_COMPARE_LAPS, defaultCompareSelection, compareOrder, compareLabel, compareViewerOptions, viewerURL,
  sectorTime, gapToBest, partialLapLabel} = require('../web/app.js');

const lap = (number, ms, extra = {}) => ({id:'s:' + number, lap:number, type:'full', duration_ms:ms, eligible:true, ...extra});
const session = [lap(1, 76100), lap(2, 75200), lap(3, 74827), lap(4, 75050, {eligible:false}), lap(5, 74990), lap(6, 75400), lap(7, 74842),
  {id:'s:8', lap:8, type:'in', duration_ms:77654, eligible:false}];

test('default comparison selection is the best eligible lap plus the second-best eligible lap', () => {
  assert.deepEqual(defaultCompareSelection(session), ['s:3', 's:7']);
  // The best official lap without GPS is not marked: the two best usable ones are taken.
  assert.deepEqual(defaultCompareSelection([lap(1, 70000, {eligible:false}), lap(2, 71000), lap(3, 72000), lap(4, 71500)]), ['s:2', 's:4']);
  assert.deepEqual(defaultCompareSelection([lap(1, 70000)]), ['s:1']);
  assert.deepEqual(defaultCompareSelection([lap(1, 70000, {eligible:false})]), []);
  assert.deepEqual(defaultCompareSelection([]), []);
  assert.equal(MAX_COMPARE_LAPS, 4);
});

test('viewer order follows lap time: A is the fastest checked lap, B the next one and so on', () => {
  const ids = order => order.map(item => item.id);
  assert.deepEqual(ids(compareOrder(session, ['s:7', 's:3'])), ['s:3', 's:7']);
  assert.deepEqual(ids(compareOrder(session, ['s:6', 's:7', 's:3', 's:2'])), ['s:3', 's:7', 's:2', 's:6']);
  // Without a best lap the reference becomes the fastest of the marked ones.
  assert.deepEqual(ids(compareOrder(session, ['s:6', 's:2', 's:7'])), ['s:7', 's:2', 's:6']);
  // Unusable and unknown laps are dropped; no more than four are passed.
  assert.deepEqual(ids(compareOrder(session, ['s:4', 's:8', 'missing', 's:1'])), ['s:1']);
  assert.equal(compareOrder(session, ['s:1', 's:2', 's:3', 's:5', 's:6', 's:7']).length, 4);
  // Equal time: the reference is the lower lap number.
  assert.deepEqual(ids(compareOrder([lap(4, 70000), lap(2, 70000)], ['s:4', 's:2'])), ['s:2', 's:4']);
});

test('compare button label lists the laps in viewer order, in Russian and English', () => {
  const label = ids => compareLabel(compareOrder(session, ids));
  I.setLanguage('ru');
  try {
    assert.equal(label([]), 'Сравнить');
    assert.equal(label(['s:3']), 'Сравнить');
    assert.equal(label(['s:3', 's:7']), 'Сравнить 3 и 7');
    assert.equal(label(['s:7', 's:3', 's:5']), 'Сравнить 3, 7 и 5');
    assert.equal(label(['s:3', 's:7', 's:5', 's:6']), 'Сравнить 3, 7, 5 и 6');
  } finally { I.setLanguage('en'); }
  assert.equal(label(['s:3', 's:7']), 'Compare 3 and 7');
  assert.equal(label(['s:3', 's:7', 's:5', 's:6']), 'Compare 3, 7, 5 and 6');
  assert.equal(label(['s:3']), 'Compare');
});

test('comparison opens the viewer with lapA–lapD of one session, keeping the track scope', () => {
  assert.equal(compareViewerOptions(compareOrder(session, ['s:3'])), null);
  const options = compareViewerOptions(compareOrder(session, ['s:6', 's:7', 's:3', 's:2']));
  assert.deepEqual(options, {view:'compare', lapA:'s:3', lapB:'s:7', lapC:'s:2', lapD:'s:6'});
  assert.equal(viewerURL(['s'], options), '/viewer?session=s&scope=track&lapA=s%3A3&lapB=s%3A7&lapC=s%3A2&lapD=s%3A6&view=compare');
  assert.equal(viewerURL(['s'], compareViewerOptions(compareOrder(session, ['s:3', 's:7']))), '/viewer?session=s&scope=track&lapA=s%3A3&lapB=s%3A7&view=compare');
  // Single-lap analysis uses the same address as the old «Анализ круга N» button.
  assert.equal(viewerURL(['s'], {lapA:'s:3', view:'single'}), '/viewer?session=s&lapA=s%3A3&view=single');
});

test('sector times drop the minutes below one minute; the gap has no unit per row', () => {
  assert.equal(sectorTime(22938), '22.938');
  assert.equal(sectorTime(22937.6), '22.938');
  assert.equal(sectorTime(9001), '9.001');
  assert.equal(sectorTime(59999.6), '1:00.000');
  assert.equal(sectorTime(61234), '1:01.234');
  for (const missing of [null, undefined, NaN, -1]) assert.equal(sectorTime(missing), '—');
  const best = 74827;
  assert.equal(gapToBest(lap(7, 74842), best), '+0.015');
  assert.equal(gapToBest(lap(1, 75465), best), '+0.638');
  assert.equal(gapToBest(lap(3, best), best), '—');
  assert.equal(gapToBest({...lap(9, 77654), type:'in'}, best), '—');
  assert.equal(gapToBest({...lap(9, 77654), invalid:true}, best), '—');
  assert.equal(gapToBest(lap(5, 75000), Infinity), '—');
  // No usable GPS: the official time remains, the gap is shown.
  assert.equal(gapToBest(lap(4, 75050, {eligible:false}), best), '+0.223');
});

test('incomplete laps are labelled by type in Russian and English', () => {
  I.setLanguage('ru');
  try {
    assert.equal(partialLapLabel({type:'in'}), 'заезд в боксы');
    assert.equal(partialLapLabel({type:'out'}), 'выезд');
    assert.equal(partialLapLabel({type:'unknown'}), 'неполный круг');
  } finally { I.setLanguage('en'); }
  assert.equal(partialLapLabel({type:'in'}), 'in-lap');
  assert.equal(partialLapLabel({type:'out'}), 'out-lap');
  assert.equal(partialLapLabel({type:'crossing'}), 'incomplete lap');
});

test('laps block markup: one compare button and a secondary Sectors menu; old controls and the legend are gone', () => {
  const html = fs.readFileSync(require.resolve('../web/app.html'), 'utf8');
  const panel = html.slice(html.indexOf('<section class="panel lap-panel">'), html.indexOf('<details class="panel analysis-options">'));
  assert.ok(panel.length > 0);
  for (const removed of ['id="openLap"', 'id="lapB"', 'compare-choice', 'lap-color-legend', 'Сравнить A и B', 'Анализ круга'])
    assert.ok(!panel.includes(removed), removed);
  const order = ['id="compareLaps"', 'id="sectorSetup"', 'id="sectorMenuButton"'].map(marker => panel.indexOf(marker));
  assert.ok(order.every(index => index >= 0) && order[0] < order[1] && order[1] < order[2], order.join());
  assert.match(panel, /<button id="compareLaps" type="button" class="accent-action" disabled>/);
  assert.match(panel, /<button id="sectorMenuButton" type="button" class="action-menu-button sector-menu-button" aria-haspopup="menu" aria-expanded="false" aria-controls="sectorMenu">/);
  assert.match(panel, /<div id="sectorMenu" class="action-menu" role="menu" aria-labelledby="sectorMenuButton" hidden><\/div>/);
  assert.match(panel, /<div id="sessionSectors" class="session-sectors" aria-live="polite"><\/div><div class="table-scroll"><table id="sessionLapTable"/);
  const source = fs.readFileSync(require.resolve('../web/app.js'), 'utf8');
  // The colour legend is the tooltip of the «К лучшему, с» header; the note about the sector sum is the tooltip of «Теоретического».
  assert.match(source, /gapHead\.title=t\('Лучший — фиолетовый · быстрые — зелёные · \+0,5 с — жёлтый · \+2 с — красный'\)/);
  assert.match(source, /className:'session-stat-theoretical',title:t\('Сумма лучших секторов — не реально проеханный круг и не обещание достижимого времени\.'\)/);
  assert.doesNotMatch(source, /BEST/);
  const tracks = fs.readFileSync(require.resolve('../web/tracks.js'), 'utf8');
  for (const removed of ['Источники секторов и разметка', 'Все пригодные круги', 'sector-details', 'Сумма лучших секторов'])
    assert.ok(!tracks.includes(removed), removed);
  // «Пересчитать сектора» is offered only for sectors that are not ready.
  assert.match(tracks, /renderCalculation\(host,result\.status!=='ready'\)/);
  assert.match(tracks, /recalculate\.id='recalculateSectors'/);
});

test('new laps-block strings are translated and the removed ones left the catalog', () => {
  for (const key of ['Секторы', 'Разметка секторов…', 'Круги для расчёта…', 'Выбрать версию разметки…', 'Сравнить', 'Сравнить {a} и {b}',
    'Сравнить {list} и {last}', 'Отметь 2–4 круга', 'Можно сравнить до 4 кругов', 'Сравнить круг {0}', 'Анализ', 'Анализ круга {lap} · {time}',
    'лучший', 'заезд в боксы', 'выезд', 'неполный круг', 'К лучшему, с', 'Разметка или запись изменились', 'Пересчитать сектора',
    'Настроить сектора', 'Лучший — фиолетовый · быстрые — зелёные · +0,5 с — жёлтый · +2 с — красный'])
    assert.ok(Object.hasOwn(catalog.en, key), key);
  for (const key of ['Анализ круга', 'Сравнить с', 'Круг B для сравнения', 'Сравнить A и B', 'Источники секторов и разметка', 'Все пригодные круги',
    'Нужен пересчёт секторов', 'Результаты появятся после завершения расчёта.', 'Пересчёт завершён', 'Загрузка секторов…',
    'К лучшему', ' с', 'Выбрать версию разметки'])
    assert.ok(!Object.hasOwn(catalog.en, key), key);
  // «Пересчёт секторов» is a job name in «Задания», not a laps-block row: a translation is needed.
  assert.equal(catalog.en['Пересчёт секторов'], 'Sector recalculation');
});

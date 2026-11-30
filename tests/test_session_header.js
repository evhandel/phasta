// Session page header: title, run line, meta line and metrics line (data only).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const I = require('../web/i18n.js');
const catalog = require('../web/i18n-shell.js');
const {sessionHeading, rideDateLabel, lapCountLabel, sessionMinutes, sessionRideLabel, sessionMetaParts,
  averagePace, paceTime, signedSeconds, unanalysableFullLaps} = require('../web/app.js');

const full = (lap, duration_ms, extra = {}) => ({lap, type:'full', duration_ms, eligible:true, ...extra});

test('average pace keeps complete laps within 107% of the best: median and population sigma', () => {
  // 60 s best → threshold 64.2 s; 70 s and the out lap are excluded, incomplete and invalid are not counted.
  const laps = [{lap:1, type:'out', duration_ms:90000}, full(2, 61000), full(3, 60000), full(4, 62000), full(5, 70000),
    full(6, 59000, {invalid:true}), {lap:7, type:'in', duration_ms:65000}];
  const pace = averagePace(laps);
  assert.equal(pace.count, 3); assert.equal(pace.total, 4); assert.equal(pace.best_ms, 60000);
  assert.equal(pace.median_ms, 61000);
  assert.ok(Math.abs(pace.sigma_s - Math.sqrt(2 / 3)) < 1e-12);
  // Even number of laps: the median is the mean of the two middle ones.
  assert.equal(averagePace([full(1, 60000), full(2, 60100), full(3, 60300), full(4, 60500)]).median_ms, 60200);
  // Inclusive threshold: exactly 107% is included.
  assert.equal(averagePace([full(1, 60000), full(2, 64200), full(3, 64200)]).count, 3);
  // Fewer than three suitable laps: no item.
  assert.equal(averagePace([full(1, 60000), full(2, 61000), full(3, 80000)]), null);
  assert.equal(averagePace([]), null); assert.equal(averagePace(undefined), null);
  assert.equal(paceTime(55620), '0:55.62'); assert.equal(paceTime(59996), '1:00.00'); assert.equal(paceTime(NaN), '—');
  assert.equal(signedSeconds(-191), '−0.191'); assert.equal(signedSeconds(50), '+0.050'); assert.equal(signedSeconds(0), '±0.000');
});

test('title is the track with an optional layout; the ride line is the logger date, laps and minutes', () => {
  const session = {track:'RIM', track_display:'RIM Kart', configuration:'', date:'15/11/2026', start_time:'13:16:43',
    recording_sort_key:'2026-11-15T13:16:43', lap_count:21, full_lap_count:19};
  assert.equal(sessionHeading(session), 'RIM Kart');
  assert.equal(sessionHeading({...session, configuration:'Short'}), 'RIM Kart · Short');
  const laps = [{lap:1, type:'out', start_ms:0, end_ms:60000}, {lap:2, type:'full', start_ms:60000, end_ms:1440000}];
  assert.equal(sessionMinutes(laps), 24); assert.equal(sessionMinutes([]), null); assert.equal(sessionMinutes(undefined), null);
  I.setLanguage('ru');
  try {
    assert.equal(rideDateLabel(session), '15 ноября 2026, 13:16');
    assert.equal(sessionRideLabel(session, laps), '15 ноября 2026, 13:16 · 21 круг (19 полных) · 24 мин');
    assert.equal(sessionRideLabel({...session, full_lap_count:21}), '15 ноября 2026, 13:16 · 21 круг');
    assert.deepEqual([1, 2, 5, 11, 22].map(count => lapCountLabel(count, count)), ['1 круг', '2 круга', '5 кругов', '11 кругов', '22 круга']);
    assert.equal(lapCountLabel(2, 1), '2 круга (1 полный)');
    // No recording clock: date only; no date: time only.
    assert.equal(rideDateLabel({...session, start_time:'', recording_sort_key:'2026-01-02'}), '2 января 2026');
    assert.equal(rideDateLabel({start_time:'09:05:00', recording_sort_key:''}), '09:05');
  } finally { I.setLanguage('en'); }
  assert.equal(rideDateLabel(session), '15 November 2026, 13:16');
  assert.equal(sessionRideLabel(session, laps), '15 November 2026, 13:16 · 21 laps (19 complete) · 24 min');
  assert.equal(lapCountLabel(1, 1), '1 lap');
});

test('meta line lists only filled fields and never shows not-specified placeholders', () => {
  const catalogs = {karts:[{id:'k1', name:'Sodi RT10'}], tires:[{id:'t1', name:'MG Red'}]};
  const session = {driver_display:'Gagen', vehicle_display:'RM Senior', event_display:'GKM 2026 Finals', attributes:{kart_type:'', tire_id:'', weather:''}};
  assert.deepEqual(sessionMetaParts(session, catalogs), ['Gagen', 'RM Senior', 'GKM 2026 Finals']);
  assert.deepEqual(sessionMetaParts({attributes:{}}, catalogs), []);
  assert.deepEqual(sessionMetaParts({attributes:{kart_id:'k1', kart_number:'17', tire_id:'t1', weather:' Сухо '}}, catalogs), ['Sodi RT10 · № 17', 'MG Red', 'Сухо']);
  assert.deepEqual(sessionMetaParts({attributes:{kart_type:'rental', tire_id:'rental-default'}}), ['Rental kart', 'Standard rental tyres']);
  const source = fs.readFileSync(require.resolve('../web/app.js'), 'utf8');
  for (const removed of ['Шины не указаны', 'Погода не указана', 'Конфигурация не указана', 'СЕССИЯ · ', 'Доступно для анализа', 'Круги · всего / полных']) {
    assert.ok(!source.includes(removed), removed); assert.ok(!Object.hasOwn(catalog.en, removed), removed);
  }
});

test('the unanalysable warning counts complete laps without analysis, with plural forms', () => {
  const laps = [{lap:1, type:'out', eligible:false}, full(2, 60000), full(3, 61000, {eligible:false}), full(4, 62000, {eligible:false})];
  assert.equal(unanalysableFullLaps(laps), 2); assert.equal(unanalysableFullLaps([full(1, 60000)]), 0);
  const key = '{count} полный круг без пригодного GPS — его нельзя анализировать|{count} полных круга без пригодного GPS — их нельзя анализировать|{count} полных кругов без пригодного GPS — их нельзя анализировать';
  assert.ok(Object.hasOwn(catalog.en, key));
  assert.equal(I.plural(1, key), '1 complete lap has no usable GPS and can\'t be analysed');
  assert.equal(I.plural(2, key), '2 complete laps have no usable GPS and can\'t be analysed');
  I.setLanguage('ru');
  try {
    assert.equal(I.plural(1, key), '1 полный круг без пригодного GPS — его нельзя анализировать');
    assert.equal(I.plural(2, key), '2 полных круга без пригодного GPS — их нельзя анализировать');
    assert.equal(I.plural(5, key), '5 полных кругов без пригодного GPS — их нельзя анализировать');
  } finally { I.setLanguage('en'); }
});

test('session header markup: Edit, Publish and an accessible ⋯ menu with Download original and Community sessions', () => {
  const html = fs.readFileSync(require.resolve('../web/app.html'), 'utf8');
  const screen = html.slice(html.indexOf('<section id="sessionScreen"'), html.indexOf('<p id="detailStatus"'));
  const order = ['id="editSession"', 'id="communityShare"', 'id="sessionMore"'].map(marker => screen.indexOf(marker));
  assert.ok(order.every(index => index >= 0) && order[0] < order[1] && order[1] < order[2], order.join());
  assert.match(screen, /<button id="sessionMore" type="button"[^>]*aria-haspopup="menu" aria-expanded="false" aria-controls="sessionMoreMenu"/);
  const menu = screen.slice(screen.indexOf('<div id="sessionMoreMenu"'));
  assert.match(menu, /^<div id="sessionMoreMenu" class="action-menu" role="menu" aria-labelledby="sessionMore" hidden>/);
  for (const id of ['downloadSource', 'communityBrowse']) assert.match(menu, new RegExp('<button id="' + id + '" type="button" role="menuitem"'));
  assert.ok(!screen.includes('eyebrow')); assert.ok(!screen.includes('Параметры сессии'));
  assert.match(screen, /<a id="sessionOutline" class="track-thumb-link"/);
  const source = fs.readFileSync(require.resolve('../web/app.js'), 'utf8');
  // Shared menu helper: the same for the header «⋯» and the laps block «Секторы ⚙».
  assert.match(source, /function actionMenu\(buttonId, menuId\)/);
  assert.match(source, /const sessionMenu=actionMenu\('sessionMore','sessionMoreMenu'\), sectorMenu=actionMenu\('sectorMenuButton','sectorMenu'\);/);
  assert.match(source, /if\(event\.key==='Escape'\)\{event\.preventDefault\(\);event\.stopPropagation\(\);close\(\);\}/);
  assert.match(source, /else if\(event\.key==='Tab'\)close\(false\);/);
  assert.match(source, /document\.addEventListener\('pointerdown'/);
  // The import date is on the session parameters screen, not in the header.
  assert.match(html, /<p id="detailsContext" class="muted"><\/p><p id="detailsImported" class="small muted"><\/p>/);
  assert.match(source, /\$\('detailsImported'\)\.textContent=t\('Добавлено в библиотеку: \{date\}'/);
  for (const key of ['← Сессии', 'Изменить', 'Другие действия', 'Лучший', 'круг {0}', 'Теоретический', 'Средний', 'Макс. скорость', '{speed} км/ч', '{count} мин',
    'Медиана и разброс полных кругов в пределах 107% от лучшего ({n} из {total})', 'Открыть в «Трассах»', 'Добавлено в библиотеку: {date}'])
    assert.ok(Object.hasOwn(catalog.en, key), key);
});

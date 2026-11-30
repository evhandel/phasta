/* SPDX-License-Identifier: GPL-3.0-or-later */
(function (global) {
  "use strict";
  const tr = (ru, en) => global.LapScopeI18n?.language === "en" ? en : ru;
  const diagnosticTranslations = {
  "Dубликат времени на границе круга": "Duplicate timestamp at the lap boundary",
  "Дубликат времени на границе круга": "Duplicate timestamp at the lap boundary",
  "Нет однозначных соседних отсчётов для границы; экстраполяция запрещена": "The lap boundary has no unambiguous neighbouring samples; extrapolation is not allowed",
  "Некорректные границы круга": "Invalid lap boundaries",
  "Длительность не соответствует границам": "Lap duration does not match its boundaries",
  "Недостаточная сетка сравнения": "Too few points for comparison",
  "Неверный порядок границ": "Lap boundaries are out of order",
  "Неконечное значение GPS": "GPS data contains a non-finite value",
  "Невалидный GPS-отсчёт внутри круга или у его границы": "Invalid GPS sample within the lap or at its boundary",
  "Время не возрастает: дубликат или обратный ход": "Timestamps contain duplicate or out-of-order values",
  "Разрыв GPS превышает допустимый интервал": "GPS gap exceeds the allowed interval",
  "Значения GPS вне допустимого диапазона": "GPS values are outside the valid range",
  "Нулевая дистанция или остановка: время по расстоянию неоднозначно": "Zero distance or a stop makes time-versus-distance matching ambiguous",
  "Датчик оборотов не подключён": "RPM sensor was not connected",
  "RPM не включён для этого заезда: подключение датчика не подтверждено": "RPM analysis is disabled for this session: sensor connection was not confirmed",
  "Канал RPM отсутствует или пуст": "RPM channel is missing or empty",
  "Время RPM не возрастает однозначно": "RPM timestamps contain duplicate or out-of-order values",
  "Нет достаточного ненулевого сигнала RPM": "Insufficient non-zero RPM readings"
};
  function localizeDiagnostic(value) {
    if (!value || global.LapScopeI18n?.language !== "en" || !/[А-Яа-яЁё]/.test(value)) return value || "";
    if (diagnosticTranslations[value]) return diagnosticTranslations[value];
    if (/^Неполный круг: out/.test(value)) return "Out lap — incomplete lap";
    if (/^Неполный круг: in/.test(value)) return "In lap — incomplete lap";
    if (/^Неизвестные единицы RPM:/.test(value)) return "Unknown RPM units: " + value.split(":").slice(1).join(":").trim();
    const warning = value.match(/^Официальный лучший круг №(\d+) недоступен: (.*)\.(.*)$/s);
    if (warning) return `Official best lap ${warning[1]} is unavailable: ${localizeDiagnostic(warning[2])}.` + (warning[3] ? " " + localizeDiagnostic(warning[3].trim()) : "");
    if (/Пригоден только один круг/.test(value)) return "Only one lap meets the analysis requirements; self-comparison is available.";
    return "Recording diagnostic: " + value;
  }
  const clamp = (v, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, v));
  function sample(values, u) {
    const p = clamp(u) * (values.length - 1), i = Math.floor(p), f = p - i;
    return values[i] + ((values[Math.min(i + 1, values.length - 1)] - values[i]) * f);
  }
  function sampleRpm(values, u) {
    if (!values?.length) return null;
    const p = clamp(u) * (values.length - 1), i = Math.floor(p), next = Math.min(i + 1, values.length - 1);
    if (!Number.isFinite(values[i]) || (p > i && !Number.isFinite(values[next]))) return null;
    return values[i];
  }
  function metrics(a, b, limits) {
    const separation = a.latitude_deg.map((lat, i) => {
      const rad = Math.PI / 180;
      return 6371000 * Math.hypot((nullableSample(b.latitude_deg, i / (a.latitude_deg.length - 1)) - lat) * rad,
        (nullableSample(b.longitude_deg, i / (a.latitude_deg.length - 1)) - a.longitude_deg[i]) * rad * Math.cos((lat + nullableSample(b.latitude_deg, i / (a.latitude_deg.length - 1))) / 2 * rad));
    }).sort((x, y) => x - y);
    const result = {relative_length: Math.abs(a.length_m - b.length_m) / Math.max(a.length_m, b.length_m),
      p95_m: sample(separation, .95), max_m: separation[separation.length - 1]};
    result.length_difference_m = Math.abs(a.length_m - b.length_m);
    result.length_limit_m = Math.max(limits.absolute_length_m ?? 20, (limits.relative_length ?? .03) * Math.max(a.length_m, b.length_m));
    result.eligible = result.length_difference_m <= result.length_limit_m && result.p95_m <= limits.p95_m && result.max_m <= limits.max_m;
    return result;
  }
  function reading(a, b, u) {
    const lap = l => ({time: sample(l.time_ms, u) / 1000, speed: sample(l.speed_kmh, u),
      lat: sample(l.latitude_deg, u), lon: sample(l.longitude_deg, u), rpm: sampleRpm(l.rpm, u)});
    const A = lap(a), B = lap(b);
    return {A, B, distance: clamp(u) * a.length_m, delta: B.time - A.time};
  }
  function section(a, b, viewport) {
    const begin = reading(a, b, viewport[0]), end = reading(a, b, viewport[1]);
    return {A: end.A.time - begin.A.time, B: end.B.time - begin.B.time, delta: end.delta - begin.delta};
  }
  // A station is a transverse gate through A, perpendicular to its local heading.
  // Only forward crossings near the expected lap progress are candidates. Never
  // extrapolate across the start/finish or silently choose a second track branch.
  function spatialAlignment(a, b) {
    const n = a.time_ms.length, m = b.time_ms.length;
    if (n === m && a.latitude_deg.every((v, i) => v === b.latitude_deg[i] && a.longitude_deg[i] === b.longitude_deg[i]))
      return {mapping:Array.from({length:n}, (_, i) => i / (n - 1)), separation:Array(n).fill(0), coverage:1, ambiguous:0, reversed:0, eligible:true};
    const lat0 = a.latitude_deg[0], lon0 = a.longitude_deg[0], rad = Math.PI / 180;
    const xy = l => l.latitude_deg.map((lat, i) => [
      (l.longitude_deg[i] - lon0) * rad * 6371000 * Math.cos(lat0 * rad),
      (lat - lat0) * rad * 6371000]);
    const aa = xy(a), bb = xy(b), mapping = [], separation = [];
    const radius = Math.max(2, Math.round((n - 1) * .003));
    let previous = -1, ambiguous = 0, reversed = 0;
    for (let i = 0; i < n; i++) {
      // Rebuilt laps end on the exact same gate, whose heading can differ slightly
      // from the new trajectory tangent. Preserve those measured shared endpoints.
      const gate = a.common_start_gate;
      if ((i === 0 || i === n-1) && gate && b.common_start_gate &&
          ['lat','lon','dx','dy'].every(key => gate[key] === b.common_start_gate[key])) {
        const point = bb[i === 0 ? 0 : m-1], anchor = aa[i];
        const dx = point[0]-anchor[0], dy = point[1]-anchor[1], distance = Math.hypot(dx,dy);
        if (Math.abs(dx*gate.dx + dy*gate.dy) <= .01 && distance <= 20) {
          const u = i === 0 ? 0 : 1;
          if (u > previous) { mapping.push(u); separation.push(distance); previous=u; continue; }
        }
      }
      const lo = aa[Math.max(0, i - radius)], hi = aa[Math.min(n - 1, i + radius)];
      const dx = hi[0] - lo[0], dy = hi[1] - lo[1], norm = Math.hypot(dx, dy);
      const candidates = [];
      const expected = i / (n - 1), start = Math.max(0, Math.floor((expected - .04) * (m - 1)));
      const end = Math.min(m - 2, Math.ceil((expected + .04) * (m - 1)));
      if (norm > .01) for (let j = start; j <= end; j++) {
        const p = bb[j], q = bb[j + 1];
        const before = ((p[0] - aa[i][0]) * dx + (p[1] - aa[i][1]) * dy) / norm;
        const after = ((q[0] - aa[i][0]) * dx + (q[1] - aa[i][1]) * dy) / norm;
        if (before > 1e-7 || after < -1e-7 || after - before < 1e-7) continue;
        const f = clamp(-before / (after - before)), u = (j + f) / (m - 1);
        const distance = Math.hypot(p[0] + f * (q[0] - p[0]) - aa[i][0], p[1] + f * (q[1] - p[1]) - aa[i][1]);
        if (distance <= 20 && (!candidates.length || Math.abs(u - candidates.at(-1).u) > 1e-7)) candidates.push({u, distance});
      }
      let match = candidates.length === 1 ? candidates[0] : null;
      if (candidates.length > 1) ambiguous++;
      if (match && match.u <= previous + 1e-9) { reversed++; match = null; }
      if (match) previous = match.u;
      mapping.push(match ? match.u : null); separation.push(match ? match.distance : null);
    }
    const coverage = mapping.filter(Number.isFinite).length / n;
    // Sparse, ambiguous, or non-monotone registration is not a valid time delta.
    const eligible = coverage >= .95 && ambiguous === 0 && reversed === 0;
    return {mapping, separation, coverage, ambiguous, reversed, eligible};
  }
  function nullableSample(values, u) {
    if (!values || !Number.isFinite(u)) return null;
    const p = clamp(u) * (values.length - 1), i = Math.floor(p), f = p - i;
    if (!Number.isFinite(values[i])) return null;
    if (f < 1e-10) return values[i];
    return Number.isFinite(values[i + 1]) ? values[i] + (values[i + 1] - values[i]) * f : null;
  }
  function timeU(lap, milliseconds) {
    const times = lap.time_ms;
    if (!Number.isFinite(milliseconds) || milliseconds < times[0] || milliseconds > times.at(-1)) return null;
    let lo = 0, hi = times.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (times[mid] <= milliseconds) lo = mid; else hi = mid; }
    return (lo + (milliseconds - times[lo]) / (times[hi] - times[lo])) / (times.length - 1);
  }
  // Shared charts use the reference lap A's cached raw-GPS crossings.
  function sectorSpans(lap, mode, commonDuration) {
    const times=lap?.sector_boundaries_ms, names=lap?.sector_names;
    if(!Array.isArray(times)||!Array.isArray(names)||times.length!==names.length+1||names.length<2||
      times[0]!==0||times.at(-1)!==lap.duration_ms||
      times.some((value,i)=>!Number.isFinite(value)||(i>0&&value<=times[i-1])))return [];
    if(mode==='ghost'&&!(commonDuration>=lap.duration_ms))return [];
    if(mode!=='ghost'&&!(lap.time_ms?.length>1))return [];
    const positions=times.map(ms=>mode==='ghost'?ms/commonDuration:timeU(lap,ms));
    if(positions.some(u=>!Number.isFinite(u)))return [];
    return names.map((name,i)=>({name,start:positions[i],end:positions[i+1]}));
  }
  function lapReading(lap, u) {
    if (!Number.isFinite(u)) return {time:null, speed:null, lat:null, lon:null, rpm:null};
    return {time: sample(lap.time_ms, u) / 1000, speed: nullableSample(lap.speed_kmh, u),
      lat: sample(lap.latitude_deg, u), lon: sample(lap.longitude_deg, u), rpm: sampleRpm(lap.rpm, u)};
  }
  function modeReading(a, b, alignment, mode, u, duration = Math.max(a.time_ms.at(-1), b.time_ms.at(-1))) {
    if (mode === "ghost") {
      const elapsed = clamp(u) * duration;
      const at = lap => {
        const finish = lap.time_ms.at(-1), r = lapReading(lap, timeU(lap, Math.min(elapsed, finish)));
        r.time = Math.min(elapsed, finish) / 1000;
        r.finished = elapsed >= finish;
        if (elapsed > finish) { r.speed = null; r.rpm = null; }
        return r;
      };
      return {A:at(a), B:at(b), elapsed:elapsed / 1000, delta:null};
    }
    const A = lapReading(a, u), B = lapReading(b, alignment.eligible ? nullableSample(alignment.mapping, u) : null);
    return {A, B, distance:clamp(u) * a.length_m, delta:B.time === null ? null : B.time - A.time};
  }
  function resampleRpm(values, indexes) {
    if (!values) return undefined;
    let previous = null;
    return indexes.map(u => {
      let value = Number.isFinite(u) ? sampleRpm(values, u) : null;
      if (Number.isFinite(u) && Number.isFinite(previous)) {
        const from = Math.ceil(previous * (values.length - 1)), to = Math.floor(u * (values.length - 1));
        for (let i = from; i <= to; i++) if (!Number.isFinite(values[i])) { value = null; break; }
      }
      previous = u;
      return value;
    });
  }
  // Derivatives use time windows, not fixed sample counts. These are GPS estimates,
  // never accelerometer readings. Invalid intervals and implausible spikes stay gaps.
  function estimateAcceleration(lap) {
    const t = lap.time_ms, n = t.length, longitudinal = Array(n).fill(null), lateral = Array(n).fill(null);
    const rad = Math.PI / 180, gravity = 9.80665;
    const valid = i => [t[i], lap.speed_kmh[i], lap.latitude_deg[i], lap.longitude_deg[i]].every(Number.isFinite)
      && lap.speed_kmh[i] >= 0 && lap.speed_kmh[i] <= 220;
    for (let i = 1; i < n - 1; i++) {
      if (!valid(i)) continue;
      let lo = i - 1, hi = i + 1;
      while (lo > 0 && t[i] - t[lo] < 200) lo--;
      while (hi < n - 1 && t[hi] - t[i] < 200) hi++;
      if (t[i] - t[lo] < 100 || t[hi] - t[i] < 100) continue;
      let usable = true;
      for (let j = lo; j <= hi; j++) if (!valid(j) || (j > lo && (t[j] <= t[j-1] || t[j] - t[j-1] > 500))) { usable = false; break; }
      if (!usable) continue;
      const dt = (t[hi] - t[lo]) / 1000;
      const along = (lap.speed_kmh[hi] - lap.speed_kmh[lo]) / 3.6 / dt / gravity;
      if (Math.abs(along) <= 4) longitudinal[i] = along;
      const east = j => (lap.longitude_deg[j] - lap.longitude_deg[i]) * rad * 6371000 * Math.cos(lap.latitude_deg[i] * rad);
      const north = j => (lap.latitude_deg[j] - lap.latitude_deg[i]) * rad * 6371000;
      const first = [-east(lo), -north(lo)], second = [east(hi), north(hi)];
      if (lap.speed_kmh[i] < 5 || Math.hypot(...first) < .2 || Math.hypot(...second) < .2) continue;
      const angle = Math.atan2(first[0] * second[1] - first[1] * second[0], first[0] * second[0] + first[1] * second[1]);
      const across = lap.speed_kmh[i] / 3.6 * angle / (dt / 2) / gravity;
      if (Math.abs(across) <= 4) lateral[i] = across;
    }
    return {...lap, accel_long_g: longitudinal, accel_lat_g: lateral};
  }
  // Classify sustained GPS speed changes, not pedal input. Hysteresis keeps
  // threshold noise from producing alternating marks; invalid data splits zones.
  function drivingPhases(lap, {enter = .12, exit = .06, minimumMs = 350} = {}) {
    const phases = [], times = lap.time_ms, values = lap.accel_long_g;
    let kind = 0, start = -1, segment = 0;
    function finish(end) {
      if (start >= 0 && times[end] - times[start] >= minimumMs)
        phases.push({kind, start, end, segment});
      start = -1;
    }
    for (let i = 0; i < times.length; i++) {
      const value = values[i];
      const valid = Number.isFinite(value) && Math.abs(value) <= 4 && Number.isFinite(times[i])
        && Number.isFinite(lap.speed_kmh[i]) && lap.speed_kmh[i] >= 10;
      if (!valid || (i && (times[i] <= times[i-1] || times[i] - times[i-1] > 500))) {
        finish(i - 1);
        segment++;
        kind = 0;
        if (!valid) continue;
      }
      const next = kind && value * kind >= exit ? kind : value >= enter ? 1 : value <= -enter ? -1 : 0;
      if (next !== kind || start < 0) {
        finish(i - 1);
        kind = next;
        start = i;
      }
    }
    finish(times.length - 1);
    return phases;
  }
  function drivingZones(lap, options) {
    return drivingPhases(lap, options).filter(phase => phase.kind !== 0).map(({kind, start, end}) =>
      ({kind: kind < 0 ? "deceleration" : "acceleration", start, end}));
  }
  function drivingEvents(lap) {
    const events = [];
    let previous = null, lastMotion = null;
    for (const phase of drivingPhases(lap)) {
      if (previous?.segment !== phase.segment) { previous = null; lastMotion = null; }
      const braking = phase.kind === -1 && lastMotion === 1;
      const pickup = phase.kind === 1 && previous && previous.kind !== 1;
      if (braking || pickup)
        events.push({kind: braking ? "braking" : "pickup", index: phase.start, time_ms: lap.time_ms[phase.start]});
      if (phase.kind) lastMotion = phase.kind;
      previous = phase;
    }
    return events;
  }
  function mapEvents(a, b, mapping) {
    const marks = drivingEvents(a).map(event => ({...event, side: "A", progress: event.index / (a.time_ms.length - 1)}));
    if (!b || a.id === b.id) return marks;
    // Invert the existing A→B track-position matches so paint order follows
    // the circuit even when the trajectories have different lengths or pace.
    const gates = mapping.flatMap((u, i) => Number.isFinite(u) ? [{u, at: i / (mapping.length - 1)}] : []);
    for (const event of drivingEvents(b)) {
      const u = event.index / (b.time_ms.length - 1);
      const hi = gates.findIndex(gate => gate.u >= u);
      let progress = u;
      if (hi > 0) {
        const left = gates[hi-1], right = gates[hi];
        progress = left.at + (u - left.u) / (right.u - left.u) * (right.at - left.at);
      } else if (hi === 0) progress = gates[0].at + u - gates[0].u;
      else if (gates.length) progress = gates.at(-1).at + u - gates.at(-1).u;
      marks.push({...event, side: "B", progress});
    }
    return marks.sort((left, right) => left.progress - right.progress);
  }
  // Event markers on the trajectory: colour is the event (red is braking, green is acceleration),
  // fill is the lap. A is filled, B is outlined, C is half-filled, D is outlined with a dot in the centre.
  // In the direction of travel A and C are on the left, B and D on the right; C and D are farther from the line, so that the markers of all four
  // laps in one corner do not overlap.
  const markerStyles = {A: "filled", B: "outline", C: "half", D: "dot"};
  function markerPlacement(label) {
    return {style: markerStyles[label] || "filled", side: label === "B" || label === "D" ? -1 : 1, gap: label === "C" || label === "D" ? 14 : 0};
  }
  const markerHalo = "#121113";
  // Legend swatch: the same shapes as on the map, apex up; colour is the cell's currentColor.
  function markerSwatch(label) {
    const style = markerPlacement(label).style, outline = "7,2 12,12 2,12";
    if (style === "filled")
      return `<svg viewBox="0 0 14 14" width="15" height="15"><polygon points="${outline}" fill="currentColor" stroke="${markerHalo}" stroke-width="1.5" stroke-linejoin="round"/></svg>`;
    const inner = style === "half" ? `<polygon points="7,2 7,12 2,12" fill="currentColor"/>`
      : style === "dot" ? `<circle cx="7" cy="8.7" r="1.7" fill="currentColor"/>` : "";
    return `<svg viewBox="0 0 14 14" width="15" height="15"><polygon points="${outline}" fill="${markerHalo}" stroke="${markerHalo}" stroke-width="3" stroke-linejoin="round"/>${inner}<polygon points="${outline}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>`;
  }
  function markerStyleName(label) {
    const style = markerPlacement(label).style;
    return style === "filled" ? tr("закрашенный треугольник", "filled triangle")
      : style === "outline" ? tr("контурный треугольник", "outlined triangle")
      : style === "half" ? tr("наполовину закрашенный треугольник", "half-filled triangle")
      : tr("контурный треугольник с точкой", "outlined triangle with a dot");
  }
  // The legend caption names only the laps that are shown.
  function markerSidesCaption(labels) {
    const left = labels.filter(label => markerPlacement(label).side > 0), right = labels.filter(label => markerPlacement(label).side < 0);
    const ru = `По ходу движения ${left.join(" и ")} слева${right.length ? ", " + right.join(" и ") + " справа" : ""}. События оценены по GPS.`;
    const en = `In the direction of travel, ${left.join(" and ")} ${left.length > 1 ? "are" : "is"} on the left${right.length ? ` and ${right.join(" and ")} on the right` : ""}. Events are estimated from GPS.`;
    return tr(ru, en);
  }
  const temperatureId = id => /^temperature_[a-f0-9]{16}$/.test(id);
  // A known purpose gives a localised title without a duplicate such as "Water temperature · Water Temp".
  // The channel name stays as a suffix only when there are several sensors of the same purpose (all means all sensors).
  function temperatureTitle(info, all = []) {
    const names = {"Water Temperature": tr("Температура воды", "Water temperature"),
      "Exhaust Temperature": tr("Температура выхлопа", "Exhaust temperature")};
    const base = names[info?.function];
    if (!base) return tr("Температура", "Temperature") + " · " + (info?.source_name || "°C");
    const siblings = all.filter(other => other?.function === info.function).length;
    return siblings > 1 && info.source_name ? base + " · " + info.source_name : base;
  }
  // The frequency and coverage caption is visible under the chart only if at least one lap is not fully covered.
  const fullCoverage = coverage => Number.isFinite(coverage) && Math.round(coverage * 1000) >= 1000;
  const chartIds = ["delta", "speed", "rpm", "longitudinal", "lateral"];
  // Default order: delta (only while comparing), speed, RPM, temperatures, GPS acceleration.
  const chartRanks = {delta: 0, speed: 1, rpm: 2, longitudinal: 4, lateral: 5};
  const chartRank = id => temperatureId(id) ? 3 : chartRanks[id] ?? 6;
  function defaultChartOrder(rows) {
    return rows.slice().sort((a, b) => chartRank(a.id) - chartRank(b.id) || chartIds.indexOf(a.id) - chartIds.indexOf(b.id));
  }
  // A new chart keeps a user's custom order and lands at its default position.
  function insertChartRow(rows, row) {
    let index = 0;
    rows.forEach((item, i) => { if (chartRank(item.id) <= chartRank(row.id)) index = i + 1; });
    rows.splice(index, 0, row);
  }
  // Layouts saved with the previous default order (temperatures appended last) were not
  // reordered by the user, so they move to the current default; heights and visibility stay.
  const previousDefaultOrder = ["delta", "speed", "longitudinal", "lateral", "rpm"];
  function previousDefaultLayout(rows) {
    const ids = rows.map(row => row.id), base = ids.filter(id => !temperatureId(id));
    const firstTemperature = ids.findIndex(temperatureId);
    return base.join() === previousDefaultOrder.filter(id => base.includes(id)).join()
      && (firstTemperature < 0 || ids.slice(firstTemperature).every(temperatureId));
  }
  const minChartHeight = 80, maxChartHeight = 900;
  function chartPreferences(saved) {
    const rows = [];
    for (const row of Array.isArray(saved) ? saved : []) {
      if (!chartIds.includes(row?.id) || typeof row.visible !== "boolean" || rows.some(r => r.id === row.id)) continue;
      const entry = {id: row.id, visible: row.visible};
      if (Number.isFinite(row.height)) entry.height = clamp(row.height, minChartHeight, maxChartHeight);
      rows.push(entry);
    }
    const reorder = previousDefaultLayout(rows);
    for (const id of chartIds) if (!rows.some(r => r.id === id)) insertChartRow(rows, {id, visible: true});
    return reorder ? defaultChartOrder(rows) : rows;
  }
  // Wheel/trackpad changes the map zoom level. deltaMode 1 is lines, 2 is pages.
  function wheelZoomStep(deltaY, deltaMode = 0) {
    const pixels = Number(deltaY) * (deltaMode === 1 ? 16 : deltaMode === 2 ? 400 : 1);
    if (!Number.isFinite(pixels) || !pixels) return 0;
    return clamp(-pixels * .0015, -.12, .12);
  }
  // Width of the data lines on every chart, in CSS pixels; grid and cursor lines stay as they are.
  // Default is 1 px (as CHART_LINE_WIDTH_DEFAULT in app_core/viewer_settings.py).
  const defaultChartLineWidth = 1;
  function chartLineWidth(value) {
    return Number.isFinite(value) && value >= .5 && value <= 5 && value * 2 === Math.round(value * 2) ? value : defaultChartLineWidth;
  }
  // Default smoothing is 4 points (as SMOOTHING_DEFAULT in app_core/viewer_settings.py);
  // 1 means "Off". Replacing the previously saved default is done in the library, not here.
  const defaultSmoothing = 4;
  function smoothingLevel(points) {
    return Number.isInteger(points) && points >= 1 && points <= 8 ? points : defaultSmoothing;
  }
  function displaySettings(settings = {}) {
    return {smoothing:smoothingLevel(settings.smoothing),
      drivingZones:settings.driving_zones !== false};
  }
  // Accumulated delta X − A (X is B/C/D) at the same track cross-section: "−" means X is ahead of A
  // (faster), "+" means X is behind; the same sign as the lap time difference in the chip.
  // In seconds mode the delta is taken at A's position at its time after the start; speed
  // and the ghost map independently use the shared time after the start.
  function comparisonDelta(a, b, alignment, mode, u, duration = Math.max(a.time_ms.at(-1), b.time_ms.at(-1))) {
    if (!alignment.eligible) return null;
    const au = mode === "ghost" ? timeU(a, clamp(u) * duration) : u;
    if (!Number.isFinite(au)) return null;
    const bu = nullableSample(alignment.mapping, au);
    return Number.isFinite(bu) ? (sample(b.time_ms, bu) - sample(a.time_ms, au)) / 1000 : null;
  }
  function resampleSignal(values, indexes) {
    let previous = null;
    return indexes.map(u => {
      let value = nullableSample(values, u);
      if (values && Number.isFinite(u) && Number.isFinite(previous)) {
        for (let i = Math.ceil(previous * (values.length - 1)); i <= Math.floor(u * (values.length - 1)); i++) {
          if (!Number.isFinite(values[i])) { value = null; break; }
        }
      }
      previous = u;
      return value;
    });
  }
  function modeSeries(a, b, alignment, mode, duration = Math.max(a.time_ms.at(-1), b.time_ms.at(-1))) {
    const n = a.time_ms.length;
    const resample = (lap, indexes) => ({...lap,
      ...Object.fromEntries(["time_ms", "speed_kmh", "latitude_deg", "longitude_deg"].map(key =>
        [key, resampleSignal(lap[key], indexes)])),
      ...(lap.rpm ? {rpm:resampleRpm(lap.rpm, indexes)} : {}),
      ...(lap.temperatures ? {temperatures:Object.fromEntries(Object.entries(lap.temperatures).map(([id, values]) => [id, resampleRpm(values, indexes)]))} : {}),
      ...Object.fromEntries(["accel_long_g", "accel_lat_g"].map(key => [key, resampleSignal(lap[key], indexes)]))});
    if (mode === "ghost") {
      const indexes = lap => Array.from({length:n}, (_, i) => timeU(lap, duration * i / (n - 1)));
      return [resample(a, indexes(a)), resample(b, indexes(b))];
    }
    return [a, resample(b, alignment.eligible ? alignment.mapping : Array(n).fill(null))];
  }
  // Temperatures change slowly and their sensors are noisy: always a 50-point window,
  // independent of the user smoothing level for speed, RPM and acceleration.
  const temperatureSmoothing = 50;
  function smoothValues(values, points) {
    if (!values || !Number.isInteger(points) || points <= 1) return values;
    const left = Math.floor(points / 2), right = points - left - 1;
    return values.map((v, i) => {
      if (!Number.isFinite(v)) return null;
      let total = v, count = 1;
      // Stop at gaps and boundaries: never mix samples across missing data.
      for (const [direction, radius] of [[-1, left], [1, right]]) {
        for (let step = 1; step <= radius; step++) {
          const next = values[i + direction * step];
          if (!Number.isFinite(next)) break;
          total += next; count++;
        }
      }
      return total / count;
    });
  }
  function smoothSeries(series, points) {
    return series.map(lap => ({...lap, speed_kmh:smoothValues(lap.speed_kmh, points),
      ...(lap.rpm ? {rpm:smoothValues(lap.rpm, points)} : {}),
      ...(lap.temperatures ? {temperatures:Object.fromEntries(Object.entries(lap.temperatures).map(([id, values]) =>
        [id, smoothValues(values, temperatureSmoothing)]))} : {}),
      accel_long_g:smoothValues(lap.accel_long_g, points), accel_lat_g:smoothValues(lap.accel_lat_g, points)}));
  }
  function viewport(u1, u2) {
    const lo = clamp(Math.min(u1, u2)), hi = clamp(Math.max(u1, u2));
    return hi - lo >= .002 ? [lo, hi] : null;
  }
  function normalizeData(data) {
    if (data.sessions) return data;
    const session_id = data.session_id || data.source_name + ":" + data.date;
    return {...data, sessions: [{...data, session_id, laps: undefined}],
      laps: data.laps.map(l => ({...l, id: session_id + ":" + l.lap, session_id})),
      defaults: data.defaults.map(n => n === null ? null : session_id + ":" + n)};
  }
  function sessionLaps(data, sessionId) { return data.laps.filter(l => l.session_id === sessionId); }
  function bestInSession(data, sessionId) {
    return sessionLaps(data, sessionId).filter(l => l.eligible).sort((a, b) => a.duration_ms - b.duration_ms || a.lap - b.lap)[0];
  }
  // A lap added to the comparison avoids laps already on screen; when every eligible lap
  // (of the chosen session, if any) is in use, a repeat is allowed.
  function freshLap(data, usedIds, sessionId) {
    const ordered = (sessionId ? sessionLaps(data, sessionId) : data.laps).filter(lap => lap.eligible)
      .sort((a, b) => a.duration_ms - b.duration_ms || a.lap - b.lap);
    return ordered.find(lap => !usedIds.includes(lap.id)) || ordered[0];
  }
  function defaultComparisonLap(data, referenceId, sessionId) {
    const reference = data.laps.find(lap => lap.id === referenceId);
    const ordered = sessionLaps(data, sessionId).filter(lap => lap.eligible)
      .sort((a,b) => a.duration_ms-b.duration_ms || a.lap-b.lap);
    const candidate = ordered[reference?.session_id === sessionId && ordered.length > 1 ? 1 : 0];
    return candidate?.id === referenceId ? ordered.find(lap => lap.id !== referenceId) || candidate : candidate;
  }
  const sessionOf = (data, lap) => data.sessions?.find(session => session.session_id === lap?.session_id);
  // The loaded set is already chosen by the user (or limited to the track by the loader).
  // Names do not determine compatibility: metrics and spatialAlignment check it.
  // "+ Lap": first the best lap of session A not yet shown, then of the other loaded
  // sessions; if all are shown, the best lap of session A is repeated.
  function nextLap(data, ids) {
    const a = data.laps.find(lap => lap.id === ids[0]);
    const other = lap => lap.session_id !== a?.session_id;
    const ordered = data.laps.filter(lap => lap.eligible)
      .sort((x, y) => other(x) - other(y) || x.duration_ms - y.duration_ms || x.lap - y.lap);
    return ordered.find(lap => !ids.includes(lap.id)) || ordered[0];
  }
  // A lap already shown under another letter is swapped with it, so there are no repeats on screen.
  function assignLap(ids, index, lapId) {
    const next = [...ids], other = next.indexOf(lapId);
    if (other >= 0 && other !== index) next[other] = next[index];
    next[index] = lapId;
    return next;
  }
  // The mode follows the number of laps: one is lap analysis, two or more is comparison.
  function withSelection(state, ids) {
    const laps = ids.filter(Boolean).slice(0, 4);
    return {...state, reference:laps[0], comparison:laps[1] || laps[0], extra:laps.slice(2),
      viewMode:laps.length > 1 ? "compare" : "single", cursorU:0, viewportU:[0, 1]};
  }
  const driverName = session => session?.attributes?.driver_name || session?.attrs?.driver_name || session?.driver_display || session?.driver_name || "";
  // Short session date for chips and the list: "25 Oct, 00:45" without seconds; the year only if not the current one.
  function shortSessionDate(session, language = "ru", now = new Date()) {
    const key = recordingDateKey(session || {});
    if (!key) return [session?.date, String(session?.start_time || "").slice(0, 5)].filter(Boolean).join(" ");
    const [date, clock] = key.split("T"), [year, month, day] = date.split("-").map(Number);
    const options = {day:"numeric", month:"short", timeZone:"UTC", ...(year !== now.getFullYear() ? {year:"numeric"} : {})};
    const label = new Intl.DateTimeFormat(language === "en" ? "en-GB" : "ru-RU", options).format(Date.UTC(year, month - 1, day));
    return clock ? `${label}, ${clock.slice(0, 5)}` : label;
  }
  // "Eugene · 25 Oct, 00:45": without track, file and seconds; the full name is in the tooltip.
  function shortSessionLabel(session, language = "ru", now = new Date()) {
    return [driverName(session) || (session?.external ? session.source_name : ""), shortSessionDate(session, language, now)].filter(Boolean).join(" · ") || session?.source_name || "";
  }
  const signedSeconds = n => `${n >= 0 ? "+" : "−"}${Math.abs(n).toFixed(3)}`;
  // Chip caption: pilot (otherwise the short session caption), "lap N", time and difference from A
  // (B/C/D; "+" is slower than A). If laps of different sessions are on screen, the date is added to the pilot.
  function lapChipModel(lap, session, reference, language = "ru", withDate = false, now = new Date()) {
    const name = withDate ? shortSessionLabel(session, language, now) : driverName(session) || shortSessionLabel(session, language, now);
    const time = Number.isFinite(lap.duration_ms) ? formatTime(lap.duration_ms / 1000) : lap.time || "—";
    const delta = reference && Number.isFinite(lap.duration_ms) && Number.isFinite(reference.duration_ms)
      ? signedSeconds((lap.duration_ms - reference.duration_ms) / 1000) : "";
    return {name, lap:(language === "en" ? "lap " : "круг ") + lap.lap, time, delta};
  }
  // Viewer URL for the laps on screen: lapA…lapD, view from the number of laps, axis.
  function viewerSearch(ids, {axis = "analysis", sessions = [], trackSession = null, external = null, commonStart = false} = {}) {
    const params = new URLSearchParams();
    if (external) {
      params.set("session", external.localId);
      params.set("externalPublication", external.publication);
      params.set("externalLap", external.lap);
    } else if (trackSession) {
      params.set("session", trackSession);
      params.set("scope", "track");
    } else sessions.forEach(id => params.append("session", id));
    ids.slice(0, 4).forEach((id, i) => params.set("lap" + laneLabels[i], id));
    params.set("view", ids.length > 1 ? "compare" : "single");
    params.set("axis", axis === "ghost" ? "ghost" : "analysis");
    if (commonStart) params.set("commonStart", "1");
    return params.toString();
  }
  function recordingDateKey(session) {
    // Canonical empty keys mean unknown; never reinterpret a rejected source date.
    if (Object.hasOwn(session, "recording_sort_key")) return session.recording_sort_key || null;
    const date = session.date || "";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    const parsed = new Date(date + "T00:00:00Z");
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) return null;
    const clock = session.start_time || session.hour || "00:00:00";
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(clock)) return date;
    return date + "T" + (clock.length === 5 ? clock + ":00" : clock);
  }
  function sortViewerSessions(sessions) {
    return [...sessions].sort((a, b) => String(recordingDateKey(b) || "").localeCompare(String(recordingDateKey(a) || "")));
  }
  function createState(data) {
    return {reference: data.defaults[0], comparison: data.defaults[1], extra: data.defaults.slice(2, 4), cursorU: 0, viewportU: [0, 1], mapMode: "tracks", comparisonMode: data.initial_axis === "ghost" ? "ghost" : "analysis", viewMode: data.initial_view || "compare", smoothing: defaultSmoothing};
  }
  function selectPair(state, a, b) { return {...state, reference: a, comparison: b, viewportU: [0, 1], cursorU: 0}; }
  function swapPair(state) { return {...state, reference: state.comparison, comparison: state.reference}; }
  function resetView(state) { return {...state, viewportU: [0, 1]}; }
  function mercator(lat, lon) {
    const r = clamp(lat, -85.05112878, 85.05112878) * Math.PI / 180;
    return [(lon + 180) / 360, (1 - Math.log(Math.tan(Math.PI / 4 + r / 2)) / Math.PI) / 2];
  }
  function screenPoint(lat, lon, camera, width, height) {
    const p = mercator(lat, lon), scale = 256 * 2 ** camera.zoom;
    return [(p[0] - camera.x) * scale + width / 2, (p[1] - camera.y) * scale + height / 2];
  }
  // Direction of the lap start on screen: the first trajectory point at least a few pixels
  // from the start (coincident points occur at the start of a lap).
  function startDirection(points, minPx = 3) {
    const start = points?.[0];
    if (!start || !start.every(Number.isFinite)) return null;
    for (const p of points.slice(1, 200)) {
      if (!p.every(Number.isFinite)) continue;
      const dx = p[0] - start[0], dy = p[1] - start[1], length = Math.hypot(dx, dy);
      if (length >= minPx) return [dx / length, dy / length];
    }
    return [1, 0];
  }
  // A's start/finish line: a black-and-white checkerboard across the trajectory, without a label.
  function drawStartLine(ctx, points) {
    const direction = startDirection(points);
    if (!direction) return;
    const cell = 3, rows = 6, cols = 2;
    ctx.save();
    ctx.translate(points[0][0], points[0][1]);
    ctx.rotate(Math.atan2(direction[1], direction[0]));
    for (let col = 0; col < cols; col++) for (let row = 0; row < rows; row++) {
      ctx.fillStyle = (row + col) % 2 ? "#111" : "#fff";
      ctx.fillRect((col - cols / 2) * cell, (row - rows / 2) * cell, cell, cell);
    }
    ctx.strokeStyle = "#111"; ctx.lineWidth = 1;
    ctx.strokeRect(-cols / 2 * cell, -rows / 2 * cell, cols * cell, rows * cell);
    ctx.restore();
  }
  // Default lap colours A–D: green, blue, yellow, reddish (as TRAJECTORY_COLORS in
  // app_core/viewer_settings.py). The former default colour in its own slot (saved together with the
  // other settings, not chosen) is replaced by the new one; other saved colours remain.
  const defaultTrajectoryColors = ["#71d083", "#6fa8ff", "#f0d267", "#f06a5f"];
  // Former palettes: before 26.11.2026 and 26–28.11.2026 (pink D).
  const legacyTrajectoryColors = [["#71d083", "#f07474", "#6ca8ff", "#f2d35e"], ["#71d083", "#6fa8ff", "#f0d267", "#f08fc0"]];
  function trajectorySettings(settings = {}) {
    return {colors:defaultTrajectoryColors.map((fallback, i) => {
      const saved = settings.trajectory_colors?.[i];
      return /^#[0-9a-f]{6}$/i.test(saved) && !legacyTrajectoryColors.some(legacy => saved.toLowerCase() === legacy[i]) ? saved : fallback;
    }),
      width:Number.isFinite(settings.trajectory_width) ? Math.round(clamp(settings.trajectory_width, .5, 6) * 2) / 2 : 2};
  }
  const laneLabels = ["A", "B", "C", "D"];
  function selectedIds(state) { return state.viewMode === "single" ? [state.reference] : [state.reference, state.comparison, ...(state.extra || [])].filter(Boolean).slice(0, 4); }
  function swapReference(state, index) {
    const ids = [state.reference, state.comparison, ...(state.extra || [])];
    if (!Number.isInteger(index) || index < 1 || index >= ids.length) return state;
    [ids[0], ids[index]] = [ids[index], ids[0]];
    return {...state, reference:ids[0], comparison:ids[1], extra:ids.slice(2), cursorU:0, viewportU:[0,1]};
  }
  function comparisonLanes(laps, limits) {
    const a = laps[0], duration = Math.max(...laps.map(lap => lap.time_ms.at(-1)));
    return {duration, lanes:laps.map((lap, i) => {
      const pair = metrics(a, lap, limits), alignment = spatialAlignment(a, lap);
      if (!pair.eligible) alignment.eligible = false;
      return {lap, pair, alignment, label:laneLabels[i]};
    })};
  }
  function axisTicks(length, viewport, seconds = false) {
    const span = (viewport[1] - viewport[0]) * length;
    const base = seconds ? .1 : 100;
    const target = span / 5 / base;
    const power = 10 ** Math.floor(Math.log10(Math.max(target, 1)));
    const step = base * [1, 2, 5, 10].find(n => n * power >= target) * power;
    const ticks = [];
    for (let value = Math.ceil(viewport[0] * length / step) * step; value <= viewport[1] * length + 1e-8; value += step)
      ticks.push({value:Math.round(value * 1e8) / 1e8, u:value / length});
    return ticks;
  }
  // Round Y-axis ticks: the step from the 1-2-5×10ⁿ series, ticks are multiples of the step, the axis expands outwards to
  // the nearest ticks. zero means zero is always in range (delta, accelerations); minSpan is the minimum span
  // for flat data. Labels use toFixed with the same number of digits, without tails like 0.30000000000000004.
  function niceTicks(min, max, {zero = false, minSpan = 0, maxTicks = 6} = {}) {
    if (!Number.isFinite(min) || !Number.isFinite(max)) return null;
    if (min > max) [min, max] = [max, min];
    if (zero) { min = Math.min(min, 0); max = Math.max(max, 0); }
    const wanted = Math.max(minSpan, max - min) || Math.abs(min) * .1 || 1;
    if (max - min < wanted) {
      const grow = wanted - (max - min);
      // A zero added for a tick stays a boundary: a flat delta of 0 grows in both directions.
      if (zero && min === 0 && max > 0) max += grow;
      else if (zero && max === 0 && min < 0) min -= grow;
      else { min -= grow / 2; max += grow / 2; }
    }
    let power = 10 ** Math.floor(Math.log10((max - min) / maxTicks));
    for (;;) {
      for (const factor of [1, 2, 5]) {
        const step = factor * power;
        const first = Math.floor(min / step + 1e-9), last = Math.ceil(max / step - 1e-9);
        if (last - first + 1 > maxTicks) continue;
        const decimals = Math.max(0, Math.ceil(-Math.log10(step) - 1e-9));
        const ticks = [];
        for (let k = first; k <= last; k++) {
          const label = (k === 0 ? 0 : k * step).toFixed(decimals);
          ticks.push({value:Number(label), label});
        }
        return {min:ticks[0].value, max:ticks.at(-1).value, step:Number(step.toFixed(decimals)), decimals, ticks};
      }
      power *= 10;
    }
  }
  const speedPalette = ["#71d083", "#f2d35e", "#f06464"];
  function speedColor(fraction, high = speedPalette[2]) {
    const stops = [speedPalette[0], speedPalette[1], high];
    const p = clamp(fraction) * 2, index = Math.min(1, Math.floor(p)), f = p - index;
    const rgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
    const from = rgb(stops[index]), to = rgb(stops[index + 1]);
    return "#" + from.map((v, i) => Math.round(v + (to[i] - v) * f).toString(16).padStart(2, "0")).join("");
  }
  function mapSpeedScale(speeds, high = speedPalette[2]) {
    const valid = speeds.filter(Number.isFinite), min = Math.min(...valid), max = Math.max(...valid), runs = [];
    for (let i = 1; i < speeds.length; i++) {
      if (!Number.isFinite(speeds[i - 1]) || !Number.isFinite(speeds[i])) continue;
      const mean = (speeds[i - 1] + speeds[i]) / 2;
      const color = speedColor(max === min ? 0 : (mean - min) / (max - min), high);
      const last = runs.at(-1);
      if (last?.color === color && last.end === i - 1) last.end = i;
      else runs.push({side:0, start:i - 1, end:i, color});
    }
    return {min, max, runs};
  }
  function followCamera(camera, width, height, reference, other) {
    if (!Number.isFinite(reference.lat) || !Number.isFinite(reference.lon) || !width || !height) return camera;
    const [ax, ay] = screenPoint(reference.lat, reference.lon, camera, width, height);
    const [bx, by] = Number.isFinite(other?.lat) && Number.isFinite(other.lon)
      ? screenPoint(other.lat, other.lon, camera, width, height) : [ax, ay];
    function shift(a, b, lo, hi) {
      const min = Math.abs(a - b) <= hi - lo ? Math.min(a, b) : a;
      const max = Math.abs(a - b) <= hi - lo ? Math.max(a, b) : a;
      return Math.min(0, min - lo) + Math.max(0, max - hi);
    }
    const padX = Math.min(64, width / 4), padY = Math.min(64, height / 4);
    const dx = shift(ax, bx, padX, width - padX);
    const dy = shift(ay, by, Math.min(112, height / 3), height - padY);
    if (Math.abs(dx) < .25 && Math.abs(dy) < .25) return camera;
    const scale = 256 * 2 ** camera.zoom;
    return {...camera, x: camera.x + dx / scale, y: camera.y + dy / scale};
  }
  function nearestU(points, x, y) {
    let best = Infinity, chosen = 0;
    for (let i = 0; i < points.length - 1; i++) {
      const [ax, ay] = points[i], dx = points[i + 1][0] - ax, dy = points[i + 1][1] - ay;
      const f = dx * dx + dy * dy ? clamp(((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)) : 0;
      const distance = Math.hypot(x - ax - f * dx, y - ay - f * dy);
      if (distance < best) { best = distance; chosen = (i + f) / (points.length - 1); }
    }
    return {u: chosen, pixels: best};
  }
  function formatTime(seconds) {
    const ms = Math.round(seconds * 1000), minutes = Math.floor(ms / 60000);
    return `${minutes}:${((ms % 60000) / 1000).toFixed(3).padStart(6, "0")}`;
  }
  const api = {sectorSpans, startDirection, temperatureTitle, fullCoverage, wheelZoomStep, recordingDateKey, sortViewerSessions, chartPreferences, chartLineWidth, defaultChartOrder, insertChartRow, trajectorySettings, selectedIds, swapReference, comparisonLanes, axisTicks, niceTicks, speedColor, localizeDiagnostic, drivingZones, drivingEvents, mapEvents, markerPlacement, markerSwatch, markerSidesCaption, displaySettings, estimateAcceleration, comparisonDelta, resampleSignal, smoothValues, smoothSeries, resampleRpm, spatialAlignment, nullableSample, timeU, modeReading, modeSeries, sampleRpm, normalizeData, sessionLaps, bestInSession, freshLap, defaultComparisonLap, nextLap, assignLap, withSelection, shortSessionDate, shortSessionLabel, lapChipModel, signedSeconds, viewerSearch, clamp, sample, metrics, reading, section, viewport, createState, selectPair, swapPair, resetView,
    mercator, screenPoint, mapSpeedScale, followCamera, nearestU, formatTime};
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (typeof document === "undefined") return;

  const data = normalizeData(JSON.parse(document.getElementById("comparison-data").textContent)), $ = id => document.getElementById(id);
  global.LapScopeI18n?.setLanguage(global.LapScopeApp?.settings?.language || data.display_settings?.language);
  global.LapScopeI18n?.apply(document);
  // Legend marker swatches: the same shapes as on the map; the tooltip names the lap and the shape.
  for (const swatch of document.querySelectorAll?.(".zones-legend [data-marker]") || []) {
    swatch.innerHTML = markerSwatch(swatch.dataset.marker);
    swatch.title = swatch.dataset.marker + ": " + markerStyleName(swatch.dataset.marker);
  }
  const appearance = trajectorySettings(global.LapScopeApp?.settings || data.display_settings);
  const colors = Object.fromEntries(laneLabels.map((label, i) => [label, appearance.colors[i]]));
  let lanes = [], plots = [], commonDuration = 0;
  let commonStartEnabled = data.initial_common_start === true;
  const commonStart = global.PhastaCommonStart;
  $("commonStart").checked = commonStartEnabled;
  $("commonStartLabel").textContent = tr("Общая линия старта A", "Common start line A");
  $("commonStartStatus").textContent = tr("Пересчитать круги от линии A, используя соседние круги. Официальные времена сохраняются.", "Recalculate laps from A’s line using neighbouring laps. Official times are preserved.");
  $("commonStart").addEventListener("change", () => {
    commonStartEnabled = $("commonStart").checked;
    selection = null; state.cursorU = 0; state.viewportU = [0, 1];
    refreshPair();
  });
  let initialChart = data.initial_chart;
  let state = {...createState(data), ...displaySettings(global.LapScopeApp?.settings || data.display_settings)}, a, b, pair, alignment, plotA, plotB, zones = [], pending = false, selection = null;
  let playing = false, playbackLast = null, playbackGeneration = 0;
  let camera = {x: .5, y: .5, zoom: 16}, mapPoints = [], mapStrokes = [], layerGeneration = 0;
  const mapConfig = JSON.parse($("map-config").textContent);
  const satellite = global.MyChronTiles ? new global.MyChronTiles.Layer($("mapTiles"), status => {
    if(state.mapMode!=="satellite")return;
    $("mapStatus").textContent=status==='error'
      ? tr("Не удалось загрузить снимки ArcGIS. Проверь интернет и повтори загрузку. Траектории остаются доступны.","Could not load ArcGIS imagery. Check your connection and retry. Racing lines remain available.")
      : status==='loaded' ? "" : tr("Загрузка ArcGIS Satellite…","Loading ArcGIS Satellite…");
    $("mapStatus").classList.toggle('warning',status==='error');$("mapRetry").hidden=status!=='error';
  }, attribution => { $("mapCredits").textContent=attribution; }) : null;
  // Esri imagery terms of use: a link next to the attribution, only in the app.
  if (typeof mapConfig.terms_url === "string" && /^https:\/\//.test(mapConfig.terms_url)) {
    $("mapTerms").href = mapConfig.terms_url; $("mapTerms").textContent = tr("Условия карт", "Map terms"); $("mapTermsWrap").hidden = false;
  }
  const followButton = $("followCursor");
  let following = (global.LapScopeApp?.settings || data.display_settings)?.follow_cursor !== false;
  const followKey = "lapscope.viewer.followCursor";
  if (!global.LapScopeApp) {
    try {
      const saved = global.localStorage.getItem(followKey);
      if (saved === "true" || saved === "false") following = saved === "true";
    } catch (_) {}
  }
  followButton.setAttribute("aria-pressed", String(following));
  let followOnDraw = false;
  function requestCursorDraw() {
    followOnDraw = following;
    requestDraw();
  }
  followButton.addEventListener("click", () => {
    following = !following;
    followButton.setAttribute("aria-pressed", String(following));
    requestCursorDraw();
    if (global.LapScopeApp) {
      global.LapScopeApp.saveFollowCursor(following).catch(() => {
        $("mapStatus").textContent = tr("Не удалось сохранить настройку слежения.", "Could not save the follow-cursor preference.");
      });
    } else {
      try { global.localStorage.setItem(followKey, String(following)); } catch (_) {}
    }
  });
  let offsetKey = "", offsetLatitude = 0, offsetSession = null;
  let imageOffset = {east: 0, north: 0};
  function loadOffset(sessionId) {
    if (offsetSession === sessionId) return;
    offsetSession = sessionId;
    offsetKey = "phasta.arcgis.alignment.v1:" + sessionId;
    offsetLatitude = sessionLaps(data, sessionId).find(l => l.eligible && l.latitude_deg)?.latitude_deg?.[0] || 0;
    let value = {east: 0, north: 0};
    try { value = global.LapScopeApp ? global.LapScopeApp.settings.arcgis_offsets?.[sessionId] : JSON.parse(global.localStorage.getItem(offsetKey)); } catch (_) {}
    applyOffset(value, false);
  }
  function applyOffset(value, save = true) {
    imageOffset = global.MyChronTiles.normalizeOffset(value);
    $("offsetEast").value = imageOffset.east.toFixed(1); $("offsetNorth").value = imageOffset.north.toFixed(1);
    satellite?.setOffset(imageOffset, offsetLatitude);
    let stored = true;
    if (save && global.LapScopeApp) {
      global.LapScopeApp.saveOffset(offsetSession, imageOffset).catch(() => { $("offsetStatus").textContent += tr(" Не удалось сохранить поправку. Повтори изменение.", " Could not save the offset. Try adjusting it again."); });
    } else if (save) try {
      if (!imageOffset.east && !imageOffset.north) global.localStorage.removeItem(offsetKey);
      else global.localStorage.setItem(offsetKey, JSON.stringify(imageOffset));
    } catch (_) { stored = false; }
    $("offsetStatus").textContent = tr(`Снимок: восток ${imageOffset.east.toFixed(1)} м · север ${imageOffset.north.toFixed(1)} м.`, `Imagery: east ${imageOffset.east.toFixed(1)} m · north ${imageOffset.north.toFixed(1)} m.`) + (stored ? "" : tr(" Сохранение недоступно — поправка действует только на этой странице.", " Saving is unavailable; this offset applies to this page only."));
    requestDraw();
  }
  for (const id of ["offsetEast", "offsetNorth"]) $(id).addEventListener("change", () => {
    if (!$("offsetEast").value || !$("offsetNorth").value || !$("offsetEast").checkValidity() || !$("offsetNorth").checkValidity()) {
      $("offsetStatus").textContent = tr("Введи сдвиг от −200 до +200 м с шагом 0,1 м.", "Enter an offset from −200 to +200 m in steps of 0.1 m."); return;
    }
    applyOffset({east: Number($("offsetEast").value), north: Number($("offsetNorth").value)});
  });
  for (const [id, axis, direction] of [["offsetWest", "east", -1], ["offsetEastward", "east", 1], ["offsetNorthward", "north", 1], ["offsetSouth", "north", -1]])
    $(id).addEventListener("click", () => applyOffset({...imageOffset, [axis]: Math.round((imageOffset[axis] + direction * Number($("offsetStep").value)) * 10) / 10}));
  $("offsetReset").addEventListener("click", () => applyOffset({east: 0, north: 0}));
  // Chart X axis: distance (m) or time after the start (s), one switch on the chart panel.
  const axisButtons = {analysis:"axisMetres", ghost:"axisSeconds"};
  const signedValue = signedSeconds;
  const signed = n => `${signedValue(n)} ${tr("с", "s")}`;
  const time = formatTime;
  $("title").textContent = data.track + tr(" · сравнение кругов", " · lap comparison");
  $("method").textContent = data.method;
  const sessionTrack = s => [s?.track_display || s?.track || data.track, s?.configuration].filter(Boolean).join(" · ");
  const sessionLabel = (s, best = "") => [s.attributes?.driver_name || s.attrs?.driver_name || s.driver_display || s.driver_name, [s.date, s.start_time].filter(Boolean).join(" "), sessionTrack(s), best, s.source_name].filter(Boolean).join(" · ");
  function sessionBestLabel(s) {
    const bestMs = sessionLaps(data, s.session_id).reduce((best, lap) =>
      lap.type === "full" && Number.isFinite(lap.duration_ms) && lap.duration_ms > 0 ? Math.min(best, lap.duration_ms) : best, Infinity);
    return sessionLabel(s, tr("Лучший круг", "Best lap") + " " + (Number.isFinite(bestMs) ? formatTime(bestMs / 1000) : "—"));
  }
  function fillSessions() {
    $("lapTable").replaceChildren();
    for (const s of sortViewerSessions(data.sessions)) {
      for (const lap of sessionLaps(data, s.session_id)) {
        const row = document.createElement("tr");
        for (const value of [`${sessionLabel(s)} / ${tr("№", "Lap ")}${lap.lap}`, tr(({full:"Полный",out:"Въездной",in:"Выездной"}[lap.type] || lap.type), ({full:"Complete lap",out:"Out lap",in:"In lap"}[lap.type] || lap.type)), lap.time, lap.eligible ? tr(`Доступен · ${lap.length_m.toFixed(1)} м`, `Available · ${lap.length_m.toFixed(1)} m`) : localizeDiagnostic(lap.reason)]) {
          const cell = document.createElement("td"); cell.textContent = value; row.append(cell);
        }
        $("lapTable").append(row);
      }
    }
  }
  fillSessions();
  // The diagnostics remain accessible even if no lap survives strict validation.
  if (!data.eligible_count) {
    $("empty").hidden = false; $("warning").textContent = localizeDiagnostic(data.warning);
    for (const node of document.querySelectorAll(".cursor-bar,.layout")) node.hidden = true;
    for (const id of ["lapChipA", "addLap", "reset", "axisMetres", "axisSeconds", "play", "smoothing"]) $(id) && ($(id).disabled = true);
    return;
  }
  const layoutKey = "lapscope.viewer.chartLayout";
  const settings = global.LapScopeApp?.settings || data.display_settings || {};
  let speedHighColor = "#f06464";
  // Explicitly available for WKWebView visual review; does not change telemetry.
  global.PhastaSpeedRampPreview = high => {
    speedHighColor = high === "orange" ? "#f59443" : "#f06464";
    renderPair(false);
  };
  // ── Lap chips ── One chip per lap: colour dot, letter, pilot, "lap N", time and difference from A.
  // A click opens the shared popover (session, lap, "Make reference", line colour and width).
  const lapOf = id => data.laps.find(lap => lap.id === id);
  const language = () => global.LapScopeI18n?.language === "en" ? "en" : "ru";
  let popoverSide = null;
  function renderChips() {
    const ids = selectedIds(state), reference = lapOf(ids[0]);
    const withDate = new Set(ids.map(id => lapOf(id)?.session_id)).size > 1;
    for (const [i, side] of laneLabels.entries()) {
      // Lap colour is a single CSS variable for the chip, cursor bar and legends; the map and charts take the same colors[side].
      document.documentElement?.style.setProperty("--" + side.toLowerCase(), colors[side]);
      const lap = lapOf(ids[i]), button = $("lapChip" + side);
      $("chip" + side).hidden = !lap;
      if (i > 1) $("cursorLap" + side).hidden = !lap;
      button.dataset.lap = lap?.id || "";
      if (!lap) { if (popoverSide === side) closePopover(false); continue; }
      const session = sessionOf(data, lap), model = lapChipModel(lap, session, i ? reference : null, language(), withDate);
      $("chipLabel" + side).textContent = `${model.name} · ${model.lap}`;
      $("chipTime" + side).textContent = model.time;
      button.title = (session ? sessionBestLabel(session) + "\n" : "") + tr("Выбрать сессию, круг и цвет линии", "Choose session, lap and line colour");
      if (i) {
        $("chipDelta" + side).textContent = model.delta;
        $("chipDelta" + side).title = tr("Разница времени круга с A: «+» — медленнее A", "Lap time difference from A: + means slower than A");
        const remove = tr(`Убрать круг ${side}`, `Remove lap ${side}`);
        $("remove" + side).setAttribute("aria-label", remove); $("remove" + side).title = remove;
      }
    }
    $("addLap").hidden = ids.length >= 4 || !data.laps.some(lap => lap.eligible);
    // One lap on screen: the button says outright that it adds a lap to compare; after that, the short "+ Lap".
    $("addLapFirst").hidden = ids.length > 1; $("addLapMore").hidden = ids.length <= 1;
    $("addLap").title = ids.length > 1 ? tr("Добавить ещё круг для сравнения", "Add another lap to compare")
      : tr("Добавить второй круг и сравнить его с A", "Add a second lap and compare it with A");
    if (popoverSide) renderPopover();
  }
  function renderPopover() {
    const side = popoverSide, index = laneLabels.indexOf(side), ids = selectedIds(state), lap = lapOf(ids[index]);
    if (!lap) { closePopover(false); return; }
    const popover = $("lapPopover"), list = $("lapPopoverLaps");
    const listFocused = Boolean(list.contains?.(document.activeElement));
    popover.dataset.lane = side.toLowerCase();
    $("lapPopoverTitle").textContent = index ? tr(`Круг ${side}`, `Lap ${side}`) : tr("Круг A · опорный", "Lap A · reference");
    // All letters are chosen from the loaded set, even if the track names differ.
    const select = $("lapPopoverSession");
    select.replaceChildren();
    for (const s of sortViewerSessions(data.sessions)) {
      const option = document.createElement("option"); option.value = s.session_id;
      option.textContent = shortSessionLabel(s, language()) || sessionLabel(s);
      option.title = sessionBestLabel(s); option.disabled = !s.eligible_count;
      select.append(option);
    }
    select.value = lap.session_id;
    list.replaceChildren();
    const best = bestInSession(data, lap.session_id);
    let pressed = null;
    for (const item of sessionLaps(data, lap.session_id)) {
      const button = document.createElement("button"), time = Number.isFinite(item.duration_ms) ? formatTime(item.duration_ms / 1000) : item.time;
      button.type = "button"; button.className = "lap-option"; button.dataset.lap = item.id;
      const shownAs = laneLabels.filter((_, j) => ids[j] === item.id && j !== index);
      const parts = [[`${tr("№", "Lap ")}${item.lap}`, "lap-option-number"], [time, "lap-option-time"]];
      if (item.id === best?.id) parts.push(["★", "lap-option-best"]);
      for (const other of shownAs) parts.push([other, "lap-option-lane lane-" + other.toLowerCase()]);
      for (const [text, className] of parts) { const span = document.createElement("span"); span.className = className; span.textContent = text; button.append(span); }
      const description = [`${tr("Круг", "Lap")} ${item.lap}`, time, item.id === best?.id ? tr("лучший в сессии", "best in session") : "",
        ...shownAs.map(other => tr(`показан как ${other}`, `shown as ${other}`)), item.eligible ? "" : localizeDiagnostic(item.reason)].filter(Boolean).join(" · ");
      button.setAttribute("aria-label", description);
      button.setAttribute("aria-pressed", String(item.id === lap.id));
      if (item.id === lap.id) pressed = button;
      if (!item.eligible) { button.setAttribute("aria-disabled", "true"); button.title = localizeDiagnostic(item.reason); }
      else if (item.id === best?.id) button.title = tr("Лучший круг сессии", "Best lap of the session");
      button.addEventListener("click", () => { if (item.eligible && item.id !== lap.id) pickLap(index, item.id); });
      list.append(button);
    }
    if (listFocused) pressed?.focus?.({preventScroll:true});
    $("lapPopoverReference").hidden = !index;
    // In single-lap analysis the trajectory is coloured by speed: colour and width appear with the second lap.
    $("lapAppearance").hidden = ids.length < 2; $("lapAppearanceSingle").hidden = ids.length > 1;
    $("lapPopoverColor").value = colors[side];
    $("trajectoryWidth").value = String(appearance.width);
    $("trajectoryWidthValue").textContent = appearance.width + " px";
    placePopover();
  }
  function placePopover() {
    const popover = $("lapPopover"), chip = $("chip" + popoverSide), host = $("lapControls");
    if (!popoverSide || popover.hidden) return;
    const maxLeft = Math.max(0, (host.clientWidth || 0) - (popover.offsetWidth || 0));
    popover.style.left = Math.min(Math.max(0, chip.offsetLeft || 0), maxLeft) + "px";
    popover.style.top = (chip.offsetTop || 0) + (chip.offsetHeight || 0) + 6 + "px";
  }
  function openPopover(side) {
    if (popoverSide && popoverSide !== side) $("lapChip" + popoverSide).setAttribute("aria-expanded", "false");
    popoverSide = side;
    $("lapPopover").hidden = false;
    $("lapChip" + side).setAttribute("aria-expanded", "true");
    renderPopover();
    const pressed = [...($("lapPopoverLaps").children || [])].find(node => node.getAttribute?.("aria-pressed") === "true");
    (pressed || $("lapPopoverSession")).focus?.({preventScroll:true});
  }
  function closePopover(returnFocus = true, side = popoverSide) {
    if (!popoverSide) return;
    $("lapChip" + popoverSide).setAttribute("aria-expanded", "false");
    $("lapPopover").hidden = true; popoverSide = null;
    if (returnFocus && side) $("lapChip" + side).focus?.({preventScroll:true});
  }
  function showLapNotice(text = "") { $("lapNotice").textContent = text; $("lapNotice").hidden = !text; }
  function setSelection(ids, notice = "") {
    if (selectedIds(state).length === 1 && ids.length > 1) compareWholeTrack = true;
    selection = null; state = withSelection(state, ids); $("cursor").value = 0;
    showLapNotice(notice);
    refreshPair();
  }
  function pickLap(index, lapId) {
    setSelection(assignLap(selectedIds(state), index, lapId));
  }
  for (const side of laneLabels) $("lapChip" + side).addEventListener("click", () => popoverSide === side ? closePopover() : openPopover(side));
  $("lapPopoverClose").addEventListener("click", () => closePopover());
  $("lapPopoverSession").addEventListener("change", e => {
    const index = laneLabels.indexOf(popoverSide), ids = selectedIds(state);
    // A takes the session's best lap (if it is shown under another letter, they are swapped);
    // B–D take the best of those not yet shown, a repeat is allowed only if all laps of the session are shown.
    if (index === 0) { const lap = bestInSession(data, e.target.value); if (lap) pickLap(0, lap.id); return; }
    const lap = index > 0 && freshLap(data, ids.filter((_, i) => i !== index), e.target.value);
    if (lap) { ids[index] = lap.id; setSelection(ids); }
  });
  $("lapPopoverReference").addEventListener("click", () => {
    const index = laneLabels.indexOf(popoverSide);
    if (index < 1) return;
    selection = null; state = swapReference(state, index); showLapNotice();
    closePopover(false); refreshPair(false);
    $("lapChipA").focus?.({preventScroll:true});
  });
  $("lapPopover").addEventListener("keydown", e => {
    if (e.key !== "Escape") return;
    e.preventDefault(); e.stopPropagation(); closePopover();
  });
  // Focus left the popover (Tab): close without returning focus; without relatedTarget (system colour picker) keep it open.
  $("lapPopover").addEventListener("focusout", e => {
    const next = e.relatedTarget;
    if (popoverSide && next && !$("lapPopover").contains?.(next) && !$("chip" + popoverSide).contains?.(next)) closePopover(false);
  });
  document.addEventListener("keydown", e => { if (e.key === "Escape" && popoverSide && $("chip" + popoverSide).contains?.(e.target)) { e.preventDefault(); closePopover(); } });
  document.addEventListener("pointerdown", e => {
    if (popoverSide && !$("lapPopover").contains?.(e.target) && !$("chip" + popoverSide).contains?.(e.target)) closePopover(false);
  }, true);
  global.addEventListener("resize", placePopover);
  for (const [index, side] of [[1, "B"], [2, "C"], [3, "D"]]) $("remove" + side).addEventListener("click", () => {
    const ids = selectedIds(state);
    if (index >= ids.length) return;
    ids.splice(index, 1); setSelection(ids);
    // Focus goes to the neighbouring chip: the one that took the place of the removed one, or the previous one.
    $("lapChip" + laneLabels[Math.min(index, ids.length - 1)]).focus?.({preventScroll:true});
  });
  $("addLap").addEventListener("click", () => {
    const ids = selectedIds(state), lap = ids.length < 4 && nextLap(data, ids);
    if (!lap) return;
    setSelection([...ids, lap.id]);
    openPopover(laneLabels[ids.length]);
  });
  async function saveAppearance() {
    const patch = {trajectory_colors:laneLabels.map(label => colors[label]), trajectory_width:appearance.width};
    try {
      if (global.LapScopeApp?.saveTrajectory) await global.LapScopeApp.saveTrajectory(patch);
      else global.localStorage?.setItem("lapscope.viewer.trajectory", JSON.stringify(patch));
      $("trajectorySaveStatus").textContent = "";
    } catch (_) { $("trajectorySaveStatus").textContent = tr("Не удалось сохранить цвета и толщину. Повтори изменение.", "Could not save line appearance. Try adjusting it again."); }
  }
  if (!global.LapScopeApp) try {
    const saved = JSON.parse(global.localStorage?.getItem("lapscope.viewer.trajectory") || "null");
    if (saved) { Object.assign(appearance, trajectorySettings(saved)); laneLabels.forEach((side, i) => colors[side] = appearance.colors[i]); }
  } catch (_) {}
  const lapsLoaded = () => selectedIds(state).every(id => lapOf(id)?.time_ms);
  // Colour belongs to the letter (A–D), as in the trajectory_colors setting; width is shared by all trajectories.
  $("lapPopoverColor").addEventListener("input", e => {
    if (!popoverSide || !/^#[0-9a-f]{6}$/i.test(e.target.value)) return;
    colors[popoverSide] = e.target.value;
    document.documentElement?.style.setProperty("--" + popoverSide.toLowerCase(), colors[popoverSide]);
    if (lapsLoaded()) renderPair(false);
  });
  $("lapPopoverColor").addEventListener("change", saveAppearance);
  $("trajectoryWidth").addEventListener("input", e => { appearance.width = trajectorySettings({trajectory_width:Number(e.target.value)}).width; $("trajectoryWidthValue").textContent = appearance.width + " px"; if (lapsLoaded()) renderPair(false); });
  $("trajectoryWidth").addEventListener("change", saveAppearance);
  let savedLayout = settings.chart_layout, savedMap = settings.map_split, savedLineWidth = settings.chart_line_width;
  if (!global.LapScopeApp) {
    try {
      savedLayout = JSON.parse(global.localStorage.getItem(layoutKey)) ?? savedLayout;
      savedMap = JSON.parse(global.localStorage.getItem(layoutKey + ".map")) ?? savedMap;
      savedLineWidth = JSON.parse(global.localStorage.getItem(layoutKey + ".lineWidth")) ?? savedLineWidth;
    } catch (_) {}
  }
  let plotLineWidth = chartLineWidth(savedLineWidth);
  const temperatureCharts = {};
  const temperatureInfos = () => Object.values(temperatureDefinitions());
  function createTemperatureChart(id, info) {
    temperatureCharts[id] = info || {};
    chartIds.push(id);
    const panel = document.createElement("div"); panel.id = id + "Panel"; panel.hidden = true;
    // IDs are validated; recording names are inserted only as text below.
    panel.innerHTML = `<div class="panel-head"><h2></h2><span class="muted">°C · <span id="${id}SeriesLegend"></span></span></div>
      <canvas id="${id}Plot" class="plot temperature" tabindex="0"></canvas>
      <p id="${id}Reading" class="small"></p><p id="${id}Status" class="small muted"></p>`;
    panel.querySelector("h2").textContent = temperatureTitle(info, temperatureInfos());
    panel.querySelector("canvas").setAttribute("aria-label", temperatureTitle(info, temperatureInfos()) + tr(" · °C, общий курсор и выделение участка", " · °C, shared cursor and range selection"));
    $("chartStack").append(panel);
    const option = document.createElement("div"); option.id = id + "Option"; option.className = "chart-option";
    option.innerHTML = `<label><input type="checkbox" id="${id}Visible" checked> <span id="${id}Name"></span></label>
      <button type="button" id="${id}Up" aria-labelledby="moveChartUp ${id}Name">↑</button>
      <button type="button" id="${id}Down" aria-labelledby="moveChartDown ${id}Name">↓</button>`;
    option.querySelector("span").textContent = temperatureTitle(info, temperatureInfos());
    $("chartOrder").append(option);
  }
  function temperatureDefinitions() {
    return Object.assign({}, ...data.sessions.map(session => session.temperatures || {}));
  }
  const initialTemperatures = temperatureDefinitions();
  // Retain hidden preferences for sensors from sessions not currently open.
  for (const row of Array.isArray(savedLayout) ? savedLayout : [])
    if (temperatureId(row?.id) && !initialTemperatures[row.id]) initialTemperatures[row.id] = {};
  for (const [id, info] of Object.entries(initialTemperatures))
    if (temperatureId(id)) createTemperatureChart(id, info);
  const chartLayout = chartPreferences(savedLayout);
  function syncTemperatureCharts() {
    for (const [id, info] of Object.entries(temperatureDefinitions())) {
      if (!temperatureId(id)) continue;
      if (temperatureCharts[id]) {
        temperatureCharts[id] = info;
        $(id + "Panel").querySelector("h2").textContent = $(id + "Name").textContent = temperatureTitle(info, temperatureInfos());
        continue;
      }
      createTemperatureChart(id, info);
      const row = {id, visible:true}; insertChartRow(chartLayout, row);
      bindChartOption(row); bindChartSize(row); bindPlot($(id + "Plot"));
    }
    reorderChartNodes();
  }
  function reorderChartNodes() {
    $("chartStack").replaceChildren(...chartLayout.map(row => $(row.id + "Panel")));
    $("chartOrder").replaceChildren(...chartLayout.map(row => $(row.id + "Option")));
  }
  function chartAvailable(id) {
    if (id === "delta") return state.viewMode !== "single";
    if (id === "rpm") return lanes.some(lane => Boolean(lane.lap.rpm));
    if (temperatureId(id)) return lanes.some(lane => lane.lap.temperatures?.[id]?.some(Number.isFinite));
    return true;
  }
  function applyChartLayout() {
    const available = chartLayout.filter(row => chartAvailable(row.id));
    for (const row of chartLayout) {
      const id = row.id, index = available.indexOf(row);
      $(id + "Panel").hidden = index < 0 || !row.visible;
      $(id + "Option").hidden = index < 0;
      $(id + "Visible").checked = row.visible;
      $(id + "Up").disabled = index <= 0;
      $(id + "Down").disabled = index < 0 || index === available.length - 1;
    }
    const empty = !available.some(row => row.visible);
    $("noVisibleCharts").hidden = !empty;
    $("plotHeight").disabled = empty;
    $("axisLabel").hidden = empty;
  }
  function changedChartLayout() {
    hideTooltip();
    applyChartLayout();
    requestDraw();
    const status = $("chartLayoutStatus");
    status.hidden = true;
    const failed = () => {
      status.hidden = false;
      status.textContent = tr("Выбор графиков действует до закрытия страницы. Сохранение недоступно.", "Chart choices apply to this page. Saving is unavailable.");
    };
    if (global.LapScopeApp) global.LapScopeApp.saveChartLayout(chartLayout, mapLayout).catch(failed);
    else try {
      global.localStorage.setItem(layoutKey, JSON.stringify(chartLayout));
      global.localStorage.setItem(layoutKey + ".map", JSON.stringify(mapLayout));
    } catch (_) { failed(); }
  }
  reorderChartNodes();
  const toolbarPanels = [["chartLayoutToggle", "chartOptions"], ["analysisHelpToggle", "analysisHelp"]];
  for (const [toggle, panel] of toolbarPanels) $(toggle).addEventListener("click", () => {
    const open = $(panel).hidden;
    for (const [otherToggle, otherPanel] of toolbarPanels) {
      $(otherPanel).hidden = !(open && otherPanel === panel);
      $(otherToggle).setAttribute("aria-expanded", String(open && otherPanel === panel));
    }
  });
  function bindChartOption(row) {
    $(row.id + "Visible").addEventListener("change", e => {
      row.visible = e.target.checked;
      changedChartLayout();
    });
    for (const [direction, step] of [["Up", -1], ["Down", 1]]) {
      const button = $(row.id + direction);
      button.addEventListener("click", () => {
        const available = chartLayout.filter(item => chartAvailable(item.id));
        const neighbor = available[available.indexOf(row) + step];
        if (!neighbor) return;
        const from = chartLayout.indexOf(row), to = chartLayout.indexOf(neighbor);
        [chartLayout[from], chartLayout[to]] = [neighbor, row];
        reorderChartNodes();
        changedChartLayout();
        (button.disabled ? $(row.id + (step < 0 ? "Down" : "Up")) : button).focus({preventScroll:true});
      });
    }
  }
  chartLayout.forEach(bindChartOption);
  const stack = $("chartStack");
  const defaultHeight = Number($("plotHeight").defaultValue);
  const layout = $("analysisLayout"), mapDivider = $("mapDivider");
  const stackedMap = matchMedia("(max-width: 1000px)");
  const defaultMapWidth = 100 / 3, defaultMapHeight = 280;
  const mapLayout = {
    visible: savedMap?.visible !== false,
    width: Number.isFinite(savedMap?.width) ? clamp(savedMap.width, 25, 65) : defaultMapWidth,
    height: Number.isFinite(savedMap?.height) ? clamp(savedMap.height, 160, 640) : defaultMapHeight
  };
  let pendingMapFit = false;
  const hideMap = $("hideMap"), showMap = $("showMap");
  hideMap.textContent = tr("Скрыть карту", "Hide map");
  showMap.textContent = tr("Показать карту", "Show map");
  function applyMapVisibility() {
    $("mapPanel").hidden = mapDivider.hidden = !mapLayout.visible;
    showMap.hidden = mapLayout.visible;
    if (mapLayout.visible) {
      updateMapDivider();
      if (pendingMapFit) fitMap();
    }
  }
  for (const button of [hideMap, showMap]) button.addEventListener("click", () => {
    mapLayout.visible = button === showMap;
    applyMapVisibility();
    changedChartLayout();
    (mapLayout.visible ? hideMap : showMap).focus({preventScroll:true});
  });
  applyMapVisibility();
  function applyMapSize() {
    layout.style.setProperty("--map-share", mapLayout.width + "%");
    layout.style.setProperty("--stacked-map-side", mapLayout.height + "px");
  }
  function updateDivider(handle, vertical, value, min, max) {
    handle.setAttribute("aria-orientation", vertical ? "vertical" : "horizontal");
    handle.setAttribute("aria-valuemin", Math.round(min));
    handle.setAttribute("aria-valuemax", Math.round(max));
    handle.setAttribute("aria-valuenow", Math.round(value));
    handle.setAttribute("aria-valuetext", Math.round(value) + " px");
  }
  // All dividers use CSS pixels. The desktop map share is stored as a percentage.
  function bindDivider(handle, isVertical, read, limits, write) {
    let drag = null;
    function resize(value) {
      const [min, max] = limits();
      write(clamp(value, min, max));
      requestDraw();
    }
    function finish(commit) {
      if (!drag) return;
      const {pointer, initial, vertical, moved} = drag;
      drag = null;
      if (handle.hasPointerCapture(pointer)) handle.releasePointerCapture(pointer);
      delete handle.dataset.active;
      if (!moved || vertical !== isVertical()) return;
      if (commit) changedChartLayout();
      else resize(initial);
    }
    handle.addEventListener("pointerdown", event => {
      if (drag || event.button !== 0 || !event.isPrimary) return;
      const vertical = isVertical();
      drag = {pointer:event.pointerId, vertical, initial:read(), start:vertical ? event.clientX : event.clientY, moved:false};
      handle.setPointerCapture(event.pointerId);
      handle.dataset.active = "";
      handle.focus({preventScroll:true});
      hideTooltip();
    });
    handle.addEventListener("pointermove", event => {
      if (event.pointerId !== drag?.pointer) return;
      if (drag.vertical !== isVertical()) { finish(false); return; }
      const delta = (drag.vertical ? event.clientX : event.clientY) - drag.start;
      if (!drag.moved && Math.abs(delta) < 2) return;
      drag.moved = true;
      resize(drag.initial + delta);
    });
    handle.addEventListener("pointerup", event => { if (event.pointerId === drag?.pointer) finish(true); });
    for (const type of ["pointercancel", "lostpointercapture"])
      handle.addEventListener(type, event => { if (event.pointerId === drag?.pointer) finish(false); });
    global.addEventListener("blur", () => finish(false));
    handle.addEventListener("keydown", event => {
      if (event.key === "Escape" && drag) { finish(false); event.preventDefault(); return; }
      const keys = isVertical() ? ["ArrowLeft", "ArrowRight"] : ["ArrowUp", "ArrowDown"];
      const direction = keys.indexOf(event.key);
      if (direction < 0 || drag) return;
      event.preventDefault();
      resize(read() + (direction ? 16 : -16));
      changedChartLayout();
    });
  }
  function mapLimits() {
    if (!stackedMap.matches) return [layout.clientWidth * .25, layout.clientWidth * .65];
    const panel = $("mapPanel"), style = getComputedStyle(panel);
    const available = panel.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const maxSide = clamp(available, 0, 640);
    return [Math.min(160, maxSide), maxSide];
  }
  function mapDimension() {
    return stackedMap.matches ? $("map").getBoundingClientRect().width : layout.clientWidth * mapLayout.width / 100;
  }
  function updateMapDivider() {
    if (mapLayout.visible) updateDivider(mapDivider, !stackedMap.matches, mapDimension(), ...mapLimits());
  }
  applyMapSize();
  mapDivider.title = mapDivider.getAttribute("aria-label");
  updateMapDivider();
  bindDivider(mapDivider, () => !stackedMap.matches, mapDimension, mapLimits, value => {
    if (stackedMap.matches) mapLayout.height = value;
    else mapLayout.width = clamp(100 * value / layout.clientWidth, 25, 65);
    applyMapSize();
    updateMapDivider();
  });
  global.addEventListener("resize", updateMapDivider);
  function sizeChart(row) {
    const height = row.height ?? defaultHeight;
    const panel = $(row.id + "Panel");
    panel.style.setProperty("--plot-height", height + "px");
    updateDivider(panel.querySelector(".resize-divider"), false, height, minChartHeight, maxChartHeight);
  }
  let gesture = null, scrollFrame = 0, dropPanel = null;
  const dragLabel = document.createElement("div");
  dragLabel.className = "chart-drag-label";
  dragLabel.hidden = true;
  dragLabel.setAttribute("aria-hidden", "true");
  document.body.append(dragLabel);

  function showDropTarget() {
    const {x, y, panel} = gesture;
    let target = document.elementFromPoint(x, y)?.closest("#chartStack > div");
    if (target === panel) target = null;
    if (target === dropPanel) return;
    if (dropPanel) delete dropPanel.dataset.drop;
    dropPanel = target;
    if (target) {
      const followsSource = panel.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING;
      target.dataset.drop = followsSource ? "after" : "before";
    }
  }
  function scrollWhileMoving() {
    const edge = 52, y = gesture.y;
    const distance = y < edge ? y - edge : Math.max(0, y - innerHeight + edge);
    if (distance) {
      global.scrollBy(0, clamp(distance / 3, -16, 16));
      showDropTarget();
    }
    scrollFrame = requestAnimationFrame(scrollWhileMoving);
  }
  function finishGesture(commit) {
    if (!gesture) return;
    const {row, panel, pointer, moved} = gesture;
    const target = dropPanel;
    if (target) delete target.dataset.drop;
    dropPanel = null;
    cancelAnimationFrame(scrollFrame);
    dragLabel.hidden = true;
    delete panel.dataset.editing;
    gesture = null;
    if (stack.hasPointerCapture(pointer)) stack.releasePointerCapture(pointer);
    if (!moved || !commit || !target) return;
    const from = chartLayout.indexOf(row), to = chartLayout.findIndex(item => item.id === target.dataset.chart);
    chartLayout.splice(from, 1);
    chartLayout.splice(to, 0, row);
    reorderChartNodes();
    changedChartLayout();
  }
  function bindChartSize(row) {
    const panel = $(row.id + "Panel"), head = panel.querySelector(".panel-head");
    panel.dataset.chart = row.id;
    head.dataset.handle = "move";
    head.title = tr("Перетащите за заголовок, чтобы переместить график", "Drag the heading to move this chart");
    const divider = document.createElement("div");
    divider.className = "resize-divider";
    divider.tabIndex = 0;
    divider.setAttribute("role", "separator");
    divider.setAttribute("aria-controls", row.id + "Plot");
    divider.title = tr("Изменить высоту графика", "Resize chart height") + " · " + panel.querySelector("h2").textContent;
    divider.setAttribute("aria-label", divider.title);
    panel.append(divider);
    bindDivider(divider, () => false, () => row.height ?? defaultHeight, () => [minChartHeight, maxChartHeight], value => {
      row.height = Math.round(value);
      sizeChart(row);
    });
    sizeChart(row);
  }
  chartLayout.forEach(bindChartSize);
  stack.addEventListener("pointerdown", event => {
    const handle = event.target.closest("[data-handle]");
    if (!handle || gesture || event.button !== 0 || !event.isPrimary) return;
    // Drag only by the dots on the left (header padding) or the title, not by the legend on the right.
    if (handle.classList.contains("panel-head") && !event.target.closest("h2")
      && event.clientX - handle.getBoundingClientRect().left > (parseFloat(global.getComputedStyle(handle).paddingLeft) || 17)) return;
    const panel = handle.closest("[data-chart]");
    const row = chartLayout.find(item => item.id === panel.dataset.chart);
    hideTooltip();
    gesture = {row, panel, pointer:event.pointerId, startX:event.clientX, startY:event.clientY, moved:false};
    stack.setPointerCapture(event.pointerId);
  });
  stack.addEventListener("pointermove", event => {
    if (!gesture || event.pointerId !== gesture.pointer) return;
    const g = gesture, dx = event.clientX - g.startX, dy = event.clientY - g.startY;
    if (!g.moved && Math.hypot(dx, dy) < 4) return;
    const starting = !g.moved;
    g.moved = true;
    g.panel.dataset.editing = "move";
    g.x = event.clientX;
    g.y = event.clientY;
    if (starting) {
      dragLabel.textContent = g.panel.querySelector("h2").textContent;
      dragLabel.hidden = false;
      scrollFrame = requestAnimationFrame(scrollWhileMoving);
    }
    dragLabel.style.transform = 'translate(' + (g.x + 12) + 'px,' + (g.y + 12) + 'px)';
    showDropTarget();
  });
  stack.addEventListener("pointerup", event => {
    if (event.pointerId === gesture?.pointer) finishGesture(true);
  });
  for (const type of ["pointercancel", "lostpointercapture"]) stack.addEventListener(type, event => {
    if (event.pointerId === gesture?.pointer) finishGesture(false);
  });
  global.addEventListener("blur", () => finishGesture(false));
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && gesture) {
      event.preventDefault();
      event.stopPropagation();
      finishGesture(false);
    }
  }, true);
  $("resetChartLayout").addEventListener("click", () => {
    finishGesture(false);
    chartLayout.splice(0, chartLayout.length, ...defaultChartOrder(chartLayout));
    for (const row of chartLayout) {
      row.visible = true;
      delete row.height;
      sizeChart(row);
    }
    mapLayout.visible = true;
    mapLayout.width = defaultMapWidth;
    mapLayout.height = defaultMapHeight;
    applyMapSize();
    applyMapVisibility();
    updateMapDivider();
    $("plotHeight").value = defaultHeight;
    setPlotLineWidth(defaultChartLineWidth); saveLineWidth();
    reorderChartNodes();
    changedChartLayout();
  });

  function dimensions(canvas) {
    const r = canvas.getBoundingClientRect(), dpr = global.devicePixelRatio || 1;
    const w = Math.max(1, r.width), h = Math.max(1, r.height);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext("2d"); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, w, h);
    ctx.font = '11px "Red Hat Mono", monospace';
    return {ctx, w, h};
  }
  function currentReading(u = state.cursorU) {
    const r = {elapsed:u * commonDuration / 1000, distance:u * a.length_m, deltas:[]};
    lanes.forEach((lane, i) => {
      const reading = modeReading(a, lane.lap, lane.alignment, state.comparisonMode, u, commonDuration).B;
      const series = plots[i];
      if (Number.isFinite(reading.speed)) reading.speed = nullableSample(series.speed_kmh, u);
      if (Number.isFinite(reading.rpm)) reading.rpm = sampleRpm(series.rpm, u);
      reading.longitudinal = nullableSample(series.accel_long_g, u);
      reading.lateral = nullableSample(series.accel_lat_g, u);
      r[lane.label] = reading;
      r.deltas[i] = comparisonDelta(a, lane.lap, lane.alignment, state.comparisonMode, u, commonDuration);
    });
    r.B ||= {...r.A}; r.delta = r.deltas[1];
    return r;
  }
  function mapCursor(u) {
    const next = state.comparisonMode === "ghost" ? sample(a.time_ms, u) / commonDuration : u;
    if (next < state.viewportU[0] || next > state.viewportU[1]) state = resetView(state);
    cursor(next);
  }
  function stopPlayback() {
    playing = false; playbackLast = null; playbackGeneration++;
    $("play").textContent = tr("▶ Воспроизвести", "▶ Play");
  }
  function startPlayback() {
    if (!pair.eligible || state.comparisonMode !== "ghost") return;
    if (state.cursorU >= state.viewportU[1]) state.cursorU = state.viewportU[0];
    playing = true; playbackLast = null; const generation = ++playbackGeneration;
    $("play").textContent = tr("Ⅱ Пауза", "Ⅱ Pause");
    const tick = timestamp => {
      if (!playing || generation !== playbackGeneration) return;
      if (playbackLast !== null) {
        const dt = Math.max(0, Math.min(timestamp - playbackLast, 250));
        state.cursorU = Math.min(state.viewportU[1], state.cursorU + dt * Number($("playbackRate").value) / commonDuration);
        $("cursor").value = Math.round(state.cursorU * 1000); requestCursorDraw();
      }
      playbackLast = timestamp;
      if (state.cursorU >= state.viewportU[1]) stopPlayback();
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }
  function updateMode() {
    hideTooltip();
    plots = smoothSeries(lanes.map((lane, i) => modeSeries(a, lane.lap, lane.alignment, state.comparisonMode, commonDuration)[i ? 1 : 0]), state.smoothing);
    [plotA, plotB] = plots;
    if ($("smoothing")) $("smoothing").value = String(state.smoothing);
    $("smoothingStatus").textContent = state.smoothing > 1
      ? tr(`Скорость, RPM и оценки ускорений: скользящее среднее ${state.smoothing} точек графика, включая показания курсора. Пики могут стать ниже. GPS, время и дельта без сглаживания. Температуры — всегда ${temperatureSmoothing} точек.`, `Speed, RPM and acceleration estimates: ${state.smoothing}-point moving average, including cursor readouts. Peaks may be reduced. GPS, lap times and delta are not smoothed. Temperatures always use ${temperatureSmoothing} points.`)
      : tr(`Скорость, RPM и ускорения без дополнительного сглаживания; температуры — скользящее среднее ${temperatureSmoothing} точек. Ускорения — оценка по GPS в окне около 0,4 с; GPS-траектория, времена и дельта не меняются.`, `Speed, RPM and acceleration are not additionally smoothed; temperatures use a ${temperatureSmoothing}-point moving average. Acceleration is estimated from GPS over roughly 0.4 s; racing line, lap times and delta stay unchanged.`);
    const ghost = state.comparisonMode === "ghost";
    for (const [mode, id] of Object.entries(axisButtons)) $(id).setAttribute("aria-pressed", String(mode === state.comparisonMode));
    if ($("analysisSettings") && global.LapScopeApp) {
      $("analysisSettings").hidden = false;
      const shared = global.LapScopeApp.externalSelection;
      const search = viewerSearch(selectedIds(state), {axis:state.comparisonMode, external:shared,
        trackSession:!shared && global.LapScopeApp.trackScope ? a.session_id : null, sessions:data.sessions.map(s => s.session_id), commonStart:commonStartEnabled});
      $("analysisSettings").href = "/#settings&return=" + encodeURIComponent("/viewer?" + search);
      // The page URL follows the chips: reloading and "Back" from settings open the same laps.
      if (global.location?.pathname === "/viewer" && global.location.search !== "?" + search)
        try { global.history?.replaceState(global.history.state, "", "/viewer?" + search); } catch (_) {}
    }
    if ($("zonesLegend")) {
      $("zonesLegend").hidden = false;
      $("markerRowB").hidden = state.viewMode === "single" || a.id === b.id;
      for (const side of laneLabels) {
        if (side !== "A") $("markerRow" + side).hidden = !lanes.some(lane => lane.label === side) || (side === "B" && a.id === b.id);
        const marks = zones.filter(event => event.side === side);
        const braking = marks.filter(event => event.kind === "braking").length;
        $("braking" + side).textContent = braking;
        $("pickup" + side).textContent = marks.length - braking;
      }
      $("zonesSides").textContent = markerSidesCaption(laneLabels.filter(side => side === "A" || !$("markerRow" + side).hidden));
    }
    for (const channel of ["speed", "rpm", ...Object.keys(temperatureCharts)]) {
      const legend = $(channel + "SeriesLegend");
      legend.replaceChildren();
      for (const lane of lanes) { const item = document.createElement("span"); item.style.color = colors[lane.label]; item.textContent = lane.label + " "; legend.append(item); }
    }
    $("playback").hidden = !ghost;
    for (const node of document.querySelectorAll(".comparison-only")) node.hidden = state.viewMode === "single";
    document.title = sessionTrack(data.sessions.find(s => s.session_id === a.session_id)) + tr(" · Phasta анализ", " · Phasta analysis");
    $("title").textContent = sessionTrack(data.sessions.find(s => s.session_id === a.session_id)) + (state.viewMode === "single" ? tr(" · анализ круга", " · lap analysis") : tr(" · сравнение кругов", " · lap comparison"));
    $("deltaTitle").title = ghost ? tr("В позиции A · секунды от старта A; после финиша A — пропуск", "At A’s position · elapsed seconds from A’s start; no delta after A finishes") : tr("Общее сечение трассы · метры вдоль A", "Same track position · distance along A in metres");
    // Cursor position follows the m|s axis; the label is visually hidden and duplicated by the cell tooltip.
    $("positionLabel").textContent = ghost ? tr("Время после общего старта", "Elapsed time from the start") : tr("Дистанция вдоль A", "Distance along A");
    $("cursorPositionCell").title = $("positionLabel").textContent;
    // X-axis numbers have no units, so the short caption under the last chart stays.
    $("axisLabel").textContent = ghost ? tr("с · от общего старта", "s · from the start") : tr("м · вдоль круга A", "m · along lap A");
    $("method").textContent = state.viewMode === "single" ? tr("Один круг: траектория и телеметрия с общим курсором. Чтобы сравнить, добавь круг кнопкой «+ Круг».", "Single lap: racing line and telemetry share a linked cursor. To compare, add a lap with “+ Lap”.") : ghost
      ? tr("Призраки: оба карта показаны в один момент после общего старта. После финиша маркер останавливается. Положение зависит от точности GPS.", "Ghost replay: both karts share elapsed time from the start. Each marker stops at its finish. Position accuracy depends on GPS.")
      : tr("Анализ: время и скорость в одном поперечном сечении трассы A. Маркеры показывают прохождение этого сечения в разные моменты, а не гонку. GPS даёт приблизительную дельту.", "Distance analysis: compare time and speed at the same track position. Markers show each lap crossing that position at different times, not a live race. GPS time delta is an estimate.");
    $("cursor").disabled = false;
    renderChips();
    $("play").disabled = !pair.eligible;
    requestDraw();
  }
  function cursor(u) {
    stopPlayback();
    state.cursorU = clamp(u, ...state.viewportU); $("cursor").value = Math.round(state.cursorU * 1000);
    requestCursorDraw();
  }
  function requestDraw() {
    if (pending) return;
    pending = true; requestAnimationFrame(() => { pending = false; draw(); });
  }
  let pairGeneration = 0;
  let compareWholeTrack = false;
  function refreshPair(fit = true) {
    stopPlayback();
    hideTooltip();
    const generation = ++pairGeneration;
    if (global.LapScopeApp) {
      for (const id of ["axisMetres", "axisSeconds", "smoothing", "reset", "play"]) $(id) && ($(id).disabled = true);
      renderChips();
      $("workspace").hidden = true;
      $("warning").textContent = tr("Загрузка выбранных кругов…", "Loading selected laps…");
      const app = global.LapScopeApp;
      async function loadSelectedPair() {
        // Only a single session is expanded. An explicit set of several sessions is kept,
        // even if the user temporarily removed all compared laps and is adding B again.
        if (compareWholeTrack && state.viewMode === "compare" && data.sessions.length === 1 && app.loadTrack && !app.trackScope) {
          const owner = data.laps.find(lap => lap.id === state.reference).session_id;
          const session = data.sessions.find(item => item.session_id === owner);
          const expanded = await app.loadTrack({...session, laps:sessionLaps(data, owner)});
          if (generation !== pairGeneration) return;
          Object.assign(data, expanded);
          app.trackScope = true;
          if (state.comparison === state.reference || !data.laps.some(lap => lap.id === state.comparison && lap.eligible)) {
            state.comparison = data.defaults[1] || state.reference;
          }
          fillSessions();
        }
        await app.loadPair(data, selectedIds(state));
        if (generation !== pairGeneration) return;
        await app.loadCommonStart?.(data, selectedIds(state), commonStartEnabled && commonStartApplies(selectedIds(state).map(id => data.laps.find(l => l.id === id))));
      }
      loadSelectedPair().then(() => {
        if (generation !== pairGeneration) return;
        $("workspace").hidden = false;
        for (const id of ["axisMetres", "axisSeconds", "smoothing", "reset", "play"]) $(id) && ($(id).disabled = false);
        renderPair(fit);
      }).catch(error => {
        if (generation !== pairGeneration || error.name === "AbortError") return;
        $("warning").textContent = tr("Не удалось загрузить круги: ", "Could not load laps: ") + error.message + tr(". Выбери круг повторно.", ". Select the lap again.");
      });
      return;
    }
    renderPair(fit);
  }
  // The common-line switch is needed only when the starts of the compared laps differ.
  // With one lap, coinciding lines, or without reliable GPS at the lap start, the block
  // is hidden and the saved checkbox is not applied.
  function commonStartApplies(selected) {
    if (!commonStart || selected.length < 2 || selected.some(lap => !lap)) return false;
    try { return !commonStart.sameStart(selected); } catch { return false; }
  }
  function renderPair(fit = true) {
    let selected = selectedIds(state).map(id => data.laps.find(l => l.id === id));
    const commonStartShown = commonStartApplies(selected), commonStartActive = commonStartEnabled && commonStartShown;
    $("commonStartControls").hidden = !commonStartShown;
    $("workspace").hidden = false;
    $("commonStartTimes").hidden = true;
    $("commonStartTimes").replaceChildren();
    $("commonStartStatus").textContent = commonStartActive
      ? tr("Круги пересчитаны от общей линии A. Официальные времена показаны в карточках кругов. Секторные метки скрыты.", "Laps recalculated from A’s common line. Lap cards show official times. Sector markers are hidden.")
      : tr("Пересчитать круги от линии A, используя соседние круги. Официальные времена сохраняются.", "Recalculate laps from A’s line using neighbouring laps. Official times are preserved.");
    if (commonStartActive) {
      try {
        if (!commonStart) throw Object.assign(new Error('source'), {code:'source'});
        selected = commonStart.build(selected, data.sessions);
        const check = comparisonLanes(selected, data.limits);
        const bad = check.lanes.find(lane => !lane.alignment.eligible);
        if (bad) throw Object.assign(new Error('geometry'), {code:'geometry', lane:bad.label});
        $("commonStartTimes").hidden = false;
        $("commonStartTimes").setAttribute("aria-label", tr("Время от общей линии старта", "Times from the common start line"));
        for (const [i, lap] of selected.entries()) {
          const item = document.createElement("span"); item.style.color = colors[laneLabels[i]];
          item.textContent = `${laneLabels[i]} ${time(lap.duration_ms / 1000)}${i ? " (" + signedSeconds((lap.duration_ms-selected[0].duration_ms)/1000) + ")" : ""}`;
          $("commonStartTimes").append(item);
        }
      } catch (error) {
        $("workspace").hidden = true;
        $("warning").textContent = tr("Общая линия старта недоступна", "Common start unavailable") + (error.lane ? " · " + error.lane : "") + ": " + (commonStart?.message(error.code, language()) || $("commonStartStatus").textContent);
        renderChips();
        return;
      }
    }
    selected = selected.map(estimateAcceleration);
    const model = comparisonLanes(selected, data.limits);
    lanes = model.lanes; commonDuration = model.duration;
    a = selected[0]; b = selected[1] || a;
    renderChips();
    const selectedB = data.laps.find(l => l.id === state.comparison);
    if (global.LapScopeApp) {
      const localId = global.LapScopeApp.externalSelection?.localId || a.session_id;
      const localLap = [a, selectedB].find(lap => lap.session_id === localId);
      $("backLink").href = "/#session=" + encodeURIComponent(localId) + (localLap ? "&lap=" + encodeURIComponent(localLap.id) : "");
      $("backLink").textContent = tr("← Сессия", "← Session");
    }
    const activeSession = data.sessions.find(s => s.session_id === a.session_id);
    if (document.createElementNS) {
      const outline = activeSession?.track_outline;
      const validOutline = Array.isArray(outline) && outline.length > 1 && outline.every(p => Array.isArray(p) && p.length === 2 && p.every(v => Number.isFinite(v) && v >= 0 && v <= 1));
      $("headerTrack").replaceChildren();
      // SVGElement does not reflect the HTMLElement.hidden property in WebKit.
      if (validOutline) $("headerTrack").removeAttribute("hidden");
      else $("headerTrack").setAttribute("hidden", "");
      if (validOutline) {
        const path = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
        path.setAttribute("points", outline.map(p => p.join(",")).join(" "));
        $("headerTrack").append(path);
      }
    }
    loadOffset(a.session_id);
    const selectedSessions = data.sessions.filter(s => lanes.some(lane => lane.lap.session_id === s.session_id));
    const warnings = selectedSessions.filter(s => s.warning).map(s => sessionLabel(s) + ": " + localizeDiagnostic(s.warning));
    const gap = Math.max(...selectedSessions.map(s => s.gap_threshold_ms).filter(Number.isFinite));
    pair = lanes[0].pair;
    alignment = (lanes[1] || lanes[0]).alignment;
    updateMapEvents();
    $("warning").textContent = warnings.join(" ");
    if (state.viewMode !== "single" && a.id === b.id && sessionLaps(data,a.session_id).filter(lap => lap.eligible).length === 1)
      $("warning").textContent += tr(" В этой сессии только один пригодный круг: A и B показывают один круг.", " This session has one usable lap: A and B show the same lap.");
    const incompatible = lanes.slice(1).filter(lane => !lane.alignment.eligible);
    if (incompatible.length) $("warning").textContent = warnings.concat(incompatible.map(lane =>
      tr(`${lane.label} − A: пространственная дельта недоступна; траектории несовместимы или сопоставление ненадёжно.`, `${lane.label} − A: spatial delta unavailable; incompatible racing lines or unreliable matching.`))).join(" ");
    $("pairDetails").textContent = lanes.slice(1).map(lane => `${lane.label} − A: ${(100 * lane.alignment.coverage).toFixed(1)}% · p95 ${lane.pair.p95_m.toFixed(2)} m · ${lane.alignment.eligible ? "✓" : "—"}`).join("; ");
    syncTemperatureCharts();
    if (initialChart) {
      const row = chartLayout.find(row => row.id === initialChart);
      initialChart = null;
      if (row && chartAvailable(row.id)) {
        // A deep link only reveals and scrolls to its chart; the saved order stays as it is.
        row.visible = true;
        requestAnimationFrame(() => { $(row.id + "Panel").scrollIntoView({block:"center"}); $(row.id + "Plot").focus({preventScroll:true}); });
      }
    }
    updateMode();
    applyChartLayout();
    for (const id of Object.keys(temperatureCharts)) {
      const status = lanes.map(({label, lap}) => {
        const info = data.sessions.find(session => session.session_id === lap.session_id)?.temperatures?.[id];
        return lap.temperatures?.[id]
          ? `${label}: ${info?.nominal_hz || "—"} ${tr("Гц", "Hz")} · ${(100 * lap.temperature_coverage[id]).toFixed(1)}% ${tr("круга", "lap coverage")}`
          : `${label}: ${tr("нет данных", "no data")}`;
      }).join(" · ");
      $(id + "Status").textContent = status;
      $(id + "Status").hidden = lanes.every(({lap}) => lap.temperatures?.[id] && fullCoverage(lap.temperature_coverage?.[id]));
      $(id + "Panel").querySelector("h2").title = [temperatureCharts[id]?.source_name, status].filter(Boolean).join("\n");
    }
    for (const side of laneLabels) $("cursorRpm" + side).hidden = !chartAvailable("rpm");
    $("rpmStatus").textContent = lanes.map(lane => [lane.label, lane.lap]).map(([label, lap]) => {
      const info = data.sessions.find(s => s.session_id === lap.session_id)?.rpm;
      return lap.rpm ? tr(`${label}: RPM · ${info?.nominal_hz || "—"} Гц · покрытие круга ${(100 * lap.rpm_coverage).toFixed(1)}%`, `${label}: RPM · ${info?.nominal_hz || "—"} Hz · ${(100 * lap.rpm_coverage).toFixed(1)}% lap coverage`)
        : `${label}: ${localizeDiagnostic(info?.reason) || tr("RPM недоступен", "RPM unavailable")}`;
    }).join(". ");
    $("rpmStatus").hidden = lanes.every(({lap}) => lap.rpm && fullCoverage(lap.rpm_coverage));
    $("rpmTitle").title = $("rpmStatus").textContent;
    const speedScale = state.viewMode === "single" ? mapSpeedScale(a.speed_kmh, speedHighColor) : null;
    mapStrokes = speedScale ? speedScale.runs : lanes.map(({lap, label}, side) => ({
      side, start:0, end:lap.latitude_deg.length - 1, color:colors[label], width:appearance.width
    }));
    mapStrokes = mapStrokes.flatMap(stroke => {
      const lap = lanes[stroke.side].lap, runs = []; let start = null;
      for (let i = stroke.start; i <= stroke.end; i++) {
        if (Number.isFinite(lap.latitude_deg[i]) && Number.isFinite(lap.longitude_deg[i])) { if (start === null) start = i; }
        else if (start !== null) { if (i - start > 1) runs.push({...stroke, start, end:i - 1}); start = null; }
      }
      if (start !== null && stroke.end > start) runs.push({...stroke, start});
      return runs;
    });
    const legend = $("mapSpeedLegend");
    legend.hidden = !speedScale || !Number.isFinite(speedScale.min);
    if (!legend.hidden) {
      $("mapSpeedMin").textContent = tr("Скорость", "Speed") + " · " + Math.round(speedScale.min);
      $("mapSpeedMax").textContent = Math.round(speedScale.max) + " " + tr("км/ч", "km/h");
      legend.style.setProperty("--speed-ramp", speedScale.min === speedScale.max ? speedPalette[0] : "linear-gradient(to right," + [speedPalette[0], speedPalette[1], speedHighColor].join(",") + ")");
    }
    if (fit) fitMap(); else requestDraw();
  }
  function fitMap() {
    // Fit after the panel has dimensions when a lap was loaded with the map hidden.
    pendingMapFit = !mapLayout.visible;
    if (pendingMapFit) { requestDraw(); return; }
    const points = lanes.flatMap(({lap:l}) => l.latitude_deg.map((lat, i) => mercator(lat, l.longitude_deg[i])));
    const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
    const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
    const w = $("map").clientWidth, h = $("map").clientHeight;
    camera = {x: (minX + maxX) / 2, y: (minY + maxY) / 2,
      zoom: clamp(Math.log2(Math.min((w - 48) / Math.max(maxX - minX, 1e-8), (h - 72) / Math.max(maxY - minY, 1e-8)) / 256), 10, 20)};
    changedMap();
  }
  let hover = null;
  function hideTooltip() {
    hover = null;
    $("plotTooltip").hidden = true;
  }
  function showPlotValues(type, arrays, at) {
    const tip = $("plotTooltip");
    const unit = temperatureId(type) ? "°C" : {speed: tr("км/ч", "km/h"), rpm: tr("об/мин", "RPM"), delta: tr("с", "s"), longitudinal: "g", lateral: "g"}[type];
    const precision = temperatureId(type) ? 1 : {speed: 1, rpm: 0, delta: 3, longitudinal: 2, lateral: 2}[type];
    tip.textContent = arrays.map((array, i) => {
      const value = at(array, state.cursorU);
      const label = type === "delta" ? "Δ " + laneLabels[i + 1] + " − A" : laneLabels[i];
      return label + "   " + (Number.isFinite(value) ? value.toFixed(precision) + " " + unit : "—");
    }).join("\n") + "\n" + (state.comparisonMode === "ghost" ? `X  ${(state.cursorU * commonDuration / 1000).toFixed(2)} ${tr("с", "s")}` : `X  ${(state.cursorU * a.length_m).toFixed(1)} ${tr("м", "m")}`);
    tip.hidden = false;
    const x = hover.x + 12 + tip.offsetWidth < global.innerWidth ? hover.x + 12 : hover.x - tip.offsetWidth - 12;
    tip.style.left = Math.max(4, x) + "px";
    tip.style.top = Math.max(4, Math.min(hover.y + 12, global.innerHeight - tip.offsetHeight - 4)) + "px";
  }
  function drawPlot(canvas, type, showSectorLabels) {
    const sectors=sectorSpans(a,state.comparisonMode,commonDuration);
    const {ctx, w, h} = dimensions(canvas), left = 52, right = w - 16, top = 12, bottom = h - (sectors.length&&showSectorLabels?46:28);
    const [u0, u1] = state.viewportU;
    const x = u => left + (u - u0) / (u1 - u0) * (right - left);
    const channel = {speed:"speed_kmh", rpm:"rpm", longitudinal:"accel_long_g", lateral:"accel_lat_g"}[type];
    const arrays = type === "delta"
      ? lanes.slice(1).map(lane => a.time_ms.map((_, i) => comparisonDelta(a, lane.lap, lane.alignment, state.comparisonMode, i / (a.time_ms.length - 1), commonDuration)))
      : plots.map(lap => (temperatureId(type) ? lap.temperatures?.[type] : lap[channel]) || lap.time_ms.map(() => null));
    const stepped = type === "rpm" || temperatureId(type);
    const at = stepped ? sampleRpm : nullableSample;
    if (hover?.canvas === canvas) showPlotValues(type, arrays, at);
    const values = arrays.flatMap(arr => [at(arr, u0), at(arr, u1), ...arr.filter((v, i) => i / (arr.length - 1) >= u0 && i / (arr.length - 1) <= u1)]).filter(Number.isFinite);
    if (!values.length) { ctx.fillStyle = "#98959f"; ctx.textAlign = "center"; ctx.fillText(temperatureId(type) ? tr("Нет температуры на этом участке", "No temperature data in this range") : type === "rpm" ? tr("Нет RPM на этом участке", "No RPM data in this range") : type === "longitudinal" || type === "lateral" ? tr("Нет надёжных данных GPS для оценки ускорения", "No reliable GPS acceleration estimate") : tr("Нет надёжного сопоставления на этом участке", "No reliable track-position match in this range"), w / 2, h / 2); return; }
    // Y axis on round ticks over the visible range; for delta and accelerations zero is always a tick.
    const scale = niceTicks(Math.min(...values), Math.max(...values), {zero:["delta", "longitudinal", "lateral"].includes(type),
      minSpan:type === "rpm" ? 300 : type === "speed" ? 3 : temperatureId(type) ? 1 : .03});
    const {min, max} = scale;
    const y = v => bottom - (v - min) / (max - min) * (bottom - top);
    for (const tick of scale.ticks) {
      const yy = y(tick.value);
      ctx.strokeStyle = "#2b292d"; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(left, yy); ctx.lineTo(right, yy); ctx.stroke();
      ctx.fillStyle = "#98959f"; ctx.textAlign = "right"; ctx.fillText(tick.label, left - 8, yy + 4);
    }
    for (const tick of axisTicks(state.comparisonMode === "ghost" ? commonDuration / 1000 : a.length_m, state.viewportU, state.comparisonMode === "ghost")) {
      ctx.fillStyle = "#98959f"; ctx.textAlign = "center"; ctx.fillText(String(tick.value), x(tick.u), bottom + 20);
    }
    ctx.save();ctx.strokeStyle='#b5b2bc88';ctx.fillStyle='#b5b2bc';ctx.lineWidth=1;ctx.setLineDash([4,4]);ctx.textAlign='center';
    for(const [i,sector] of sectors.entries()){
      if(i>0&&sector.start>=u0&&sector.start<=u1){ctx.beginPath();ctx.moveTo(x(sector.start),top);ctx.lineTo(x(sector.start),bottom);ctx.stroke();}
      const lo=Math.max(u0,sector.start),hi=Math.min(u1,sector.end);
      if(showSectorLabels&&hi>lo&&x(hi)-x(lo)>=ctx.measureText(sector.name).width+8)ctx.fillText(sector.name,(x(lo)+x(hi))/2,h-4);
    }
    ctx.restore();
    if (!pair.eligible) { ctx.fillStyle = "#ffd292"; ctx.textAlign = "center"; ctx.fillText(tr("Пара не прошла проверку — выбери другие круги", "These laps are incompatible; choose another pair"), w / 2, h / 2); return; }
    ctx.save(); ctx.beginPath(); ctx.rect(left, top, right - left, bottom - top); ctx.clip();
    if (type === "delta") { ctx.strokeStyle = "#b5b2bc"; ctx.beginPath(); ctx.moveTo(left, y(0)); ctx.lineTo(right, y(0)); ctx.stroke(); }
    arrays.forEach((arr, line) => {
      ctx.strokeStyle = colors[laneLabels[line + (type === "delta" ? 1 : 0)]]; ctx.lineWidth = plotLineWidth;
      ctx.beginPath(); let previous = null;
      arr.forEach((v, i) => {
        if (!Number.isFinite(v)) { previous = null; return; }
        const xx = x(i / (arr.length - 1)), yy = y(v);
        if (previous === null) ctx.moveTo(xx, yy);
        else { if (stepped) ctx.lineTo(xx, y(previous)); ctx.lineTo(xx, yy); }
        previous = v;
      }); ctx.stroke();
    });
    if (selection) { ctx.fillStyle = "#8ab7cf35"; const lo = Math.min(selection[0], selection[1]), hi = Math.max(selection[0], selection[1]); ctx.fillRect(x(lo), top, x(hi) - x(lo), bottom - top); }
    ctx.strokeStyle = "#ffffffa0"; ctx.setLineDash([3, 3]); ctx.beginPath(); ctx.moveTo(x(state.cursorU), top); ctx.lineTo(x(state.cursorU), bottom); ctx.stroke(); ctx.setLineDash([]);
    arrays.forEach((arr, line) => { if (!Number.isFinite(at(arr, state.cursorU))) return; ctx.fillStyle = colors[laneLabels[line + (type === "delta" ? 1 : 0)]]; ctx.beginPath(); ctx.arc(x(state.cursorU), y(at(arr, state.cursorU)), 4, 0, 2 * Math.PI); ctx.fill(); });
    ctx.restore();
  }
  function updateMapEvents() {
    // Markers are always computed; the A–D checkboxes in the legend decide what to show.
    zones = mapEvents(a, null, lanes[0].alignment.mapping);
    for (const lane of lanes.slice(1)) zones.push(...mapEvents(a, lane.lap, lane.alignment.mapping).filter(event => event.side === "B").map(event => ({...event, side:lane.label})));
    zones.sort((a, b) => a.progress - b.progress);
  }
  // The A marker checkbox is remembered (driving_zones in library settings, in a standalone report —
  // the browser); when analysis opens, the checkboxes of all laps A–D are set the same way. B–D change only on screen.
  const markerKey = "lapscope.viewer.markers";
  let markersOn = state.drivingZones;
  if (!global.LapScopeApp) try { const saved = global.localStorage.getItem(markerKey); if (saved === "true" || saved === "false") markersOn = saved === "true"; } catch (_) {}
  for (const side of laneLabels) {
    $("markers" + side).checked = markersOn;
    $("markers" + side).addEventListener("change", requestDraw);
  }
  $("markersA").addEventListener("change", () => {
    const enabled = $("markersA").checked;
    if (global.LapScopeApp?.saveDrivingZones) global.LapScopeApp.saveDrivingZones(enabled).catch(() => {
      $("mapStatus").textContent = tr("Не удалось сохранить выбор маркеров.", "Could not save the marker selection.");
    });
    else try { global.localStorage.setItem(markerKey, String(enabled)); } catch (_) {}
  });
  function drawDrivingZones() {
    const canvas = $("zoneCanvas");
    canvas.hidden = false;
    const {ctx, w, h} = dimensions(canvas);
    const style = getComputedStyle(canvas);
    const inks = {braking: style.getPropertyValue("--marker-braking").trim(), pickup: style.getPropertyValue("--marker-pickup").trim()};
    // Back-to-front along the track, independent of A/B and of the chart axis.
    for (const event of zones) {
      if (!$("markers" + event.side).checked) continue;
      const lap = lanes.find(lane => lane.label === event.side)?.lap;
      if (!lap) continue;
      const index = event.index, last = lap.latitude_deg.length - 1;
      const project = i => screenPoint(lap.latitude_deg[i], lap.longitude_deg[i], camera, w, h);
      const [x, y] = project(index);
      let dx = 0, dy = 0, length = 0;
      // Stationary GPS samples can repeat. Look past them for a local heading.
      for (let radius = 1; radius <= 5 && length < 1e-6; radius++) {
        const before = project(Math.max(0, index - radius)), after = project(Math.min(last, index + radius));
        dx = after[0] - before[0]; dy = after[1] - before[1];
        length = Math.hypot(dx, dy);
      }
      if (length < 1e-6) continue;
      const tx = dx / length, ty = dy / length;
      // Canvas Y increases downwards, so the driver's left normal is (ty, -tx).
      const {style: shape, side, gap} = markerPlacement(event.side);
      const nx = side * ty, ny = -side * tx;
      const halfStroke = appearance.width / 2 + gap;
      const tipX = x + halfStroke * nx, tipY = y + halfStroke * ny;
      const filled = shape === "filled";
      const depth = filled ? 9 : 10, halfWidth = filled ? 4.5 : 5;
      const baseX = tipX + depth * nx, baseY = tipY + depth * ny;
      const triangle = () => {
        ctx.beginPath();
        ctx.moveTo(tipX, tipY);
        ctx.lineTo(baseX + halfWidth * tx, baseY + halfWidth * ty);
        ctx.lineTo(baseX - halfWidth * tx, baseY - halfWidth * ty);
        ctx.closePath();
      };
      const ink = inks[event.kind];
      ctx.lineJoin = "round";
      triangle();
      ctx.strokeStyle = markerHalo; ctx.lineWidth = filled ? 2 : 3;
      ctx.stroke();
      // A dark interior keeps the outlined B, C and D legible over satellite imagery
      // and masks any earlier event underneath it.
      ctx.fillStyle = filled ? ink : markerHalo;
      ctx.fill();
      if (filled) continue;
      ctx.fillStyle = ink;
      if (shape === "half") {
        // Half is filled in the direction of travel: apex, middle of the base, front corner.
        ctx.beginPath(); ctx.moveTo(tipX, tipY); ctx.lineTo(baseX, baseY);
        ctx.lineTo(baseX + halfWidth * tx, baseY + halfWidth * ty); ctx.closePath(); ctx.fill();
      } else if (shape === "dot") {
        ctx.beginPath(); ctx.arc(tipX + depth * 2 / 3 * nx, tipY + depth * 2 / 3 * ny, 1.7, 0, 2 * Math.PI); ctx.fill();
      }
      triangle();
      ctx.strokeStyle = ink; ctx.lineWidth = 1.5; ctx.stroke();
    }
  }

  function drawMap() {
    drawDrivingZones();
    const {ctx, w, h} = dimensions($("mapCanvas"));
    if(state.mapMode==="satellite")satellite?.render(camera,w,h);
    if (state.mapMode === "tracks") {
      ctx.strokeStyle = "#232225"; ctx.lineWidth = 1;
      for (let x = 0; x < w; x += 50) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke(); }
      for (let y = 0; y < h; y += 50) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke(); }
    }
    const paths = lanes.map(({lap:l}) => l.latitude_deg.map((lat, i) => screenPoint(lat, l.longitude_deg[i], camera, w, h)));
    mapPoints = paths[0];
    mapStrokes.forEach(({side, start, end, color}) => {
      const points = paths[side];
      ctx.lineWidth = state.viewMode === "single" ? 3 : appearance.width;
      ctx.strokeStyle = color;
      ctx.lineJoin = "round";
      ctx.beginPath();
      ctx.moveTo(...points[start]);
      for (let i = start + 1; i <= end; i++) ctx.lineTo(...points[i]);
      ctx.stroke();
    });
    drawStartLine(ctx, paths[0]);
    if (pair.eligible) {
      const r = currentReading();
      lanes.map(lane => lane.label).forEach((key, i) => {
        if (!Number.isFinite(r[key].lat) || !Number.isFinite(r[key].lon)) return;
        const p = screenPoint(r[key].lat, r[key].lon, camera, w, h);
        ctx.fillStyle = colors[key]; ctx.strokeStyle = "#04040b"; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(p[0], p[1], 7, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        const labelX = p[0] + 11, labelY = p[1] + (i ? 16 : -12);
        ctx.lineWidth = 4; const label = key + (r[key].finished ? tr(" · финиш", " · finished") : ""); ctx.strokeText(label, labelX, labelY); ctx.fillText(label, labelX, labelY);
      });
    }
    const metersPerPixel = 40075016.686 * Math.cos(a.latitude_deg[0] * Math.PI / 180) / (256 * 2 ** camera.zoom);
    const scaleMeters = 10 ** Math.floor(Math.log10(90 * metersPerPixel));
    const scaleWidth = scaleMeters / metersPerPixel, yy = h - 60;
    ctx.strokeStyle = "#eeeef0"; ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(15, yy); ctx.lineTo(15 + scaleWidth, yy); ctx.stroke();
    ctx.fillStyle = "#eeeef0"; ctx.font = '11px "Red Hat Mono", monospace'; ctx.fillText(`${scaleMeters} ${tr("м", "m")}`, 15, yy - 7);
  }
  function draw() {
    if (!a || !b || !pair || $("workspace").hidden) return;
    $("cursor").value = Math.round(state.cursorU * 1000);
    const r = currentReading();
    $("reset").hidden = state.viewportU[0] === 0 && state.viewportU[1] === 1;
    if (mapLayout.visible && followOnDraw && following && pair.eligible) {
      const map = $("map");
      const next = followCamera(camera, map.clientWidth, map.clientHeight, r.A, state.viewMode === "single" ? null : r.B);
      if (next !== camera) {
        camera = next;
      }
    }
    followOnDraw = false;
    const ghost = state.comparisonMode === "ghost";
    $("cursorPosition").textContent = pair.eligible ? (ghost ? time(r.elapsed) : `${r.distance.toFixed(1)} ${tr("м", "m")}`) : "—";
    // Cursor bar: units only on A so that the strip stays short; Δ = X − A, "−" means X is faster than A.
    const accel = value => Number.isFinite(value) ? `${value >= 0 ? "+" : ""}${value.toFixed(2)} g` : "—";
    const locale = global.LapScopeI18n?.language === "en" ? "en-GB" : "ru-RU";
    lanes.forEach((lane, i) => {
      const label = lane.label, v = r[label], first = i === 0, segment = $("cursorLap" + label);
      const unmatched = pair.eligible && !v.finished && !Number.isFinite(v.time);
      const shown = pair.eligible && !unmatched;
      segment.title = unmatched ? tr("Нет совпадающей точки трассы", "No matching track position")
        : shown ? `${tr("прод.", "long.")} ${accel(v.longitudinal)} · ${tr("попер.", "lat.")} ${accel(v.lateral)}` : "";
      if (unmatched) segment.dataset.unmatched = ""; else delete segment.dataset.unmatched;
      const speed = Number.isFinite(v.speed) ? v.speed.toFixed(1) : "—";
      $("cursorSpeed" + label).textContent = !shown ? "—" : v.finished ? tr("финиш", "finished") : speed + (first ? " " + tr("км/ч", "km/h") : "");
      $("cursorTime" + label).textContent = shown ? time(v.time) : "";
      const rpm = Number.isFinite(v.rpm) ? Math.round(v.rpm).toLocaleString(locale) : "—";
      $("cursorRpm" + label).textContent = shown ? rpm + (first ? " " + tr("об/мин", "RPM") : "") : "";
      $("cursorRpm" + label).title = shown && !Number.isFinite(v.rpm) ? tr("RPM — нет данных", "RPM — no data") : "";
      if (first) return;
      const delta = r.deltas[i], node = $("cursorDelta" + label);
      node.textContent = !shown ? "" : Number.isFinite(delta) ? signedValue(delta) : "—";
      node.title = shown ? `Δt = ${label} − A ${Number.isFinite(delta) ? signed(delta) : "—"} · ${tr("− быстрее A · + медленнее A", "− faster than A · + slower than A")}` : "";
    });
    // The slider is an accessible way to move the cursor: VoiceOver reads the position and deltas, not 0…1000.
    $("cursor").setAttribute("aria-valuetext", pair.eligible ? [$("cursorPosition").textContent, ...lanes.slice(1).map(lane => `${lane.label} − A ${$("cursorDelta" + lane.label).textContent || "—"}`)].join(" · ") : "—");
    // Time difference over the range only while the charts are zoomed by a selection; X − A, "−" means X is faster than A.
    // The difference of official lap times is in the chips, mode explanations are in "?".
    const [u0, u1] = state.viewportU, rangeNode = $("section");
    rangeNode.hidden = !pair.eligible || (u0 <= 0 && u1 >= 1);
    if (rangeNode.hidden) { rangeNode.textContent = ""; rangeNode.title = ""; }
    else {
      const begin = currentReading(u0), end = currentReading(u1);
      const span = ghost ? `${(u0 * commonDuration / 1000).toFixed(1)}–${(u1 * commonDuration / 1000).toFixed(1)} ${tr("с", "s")}` : `${(u0 * a.length_m).toFixed(0)}–${(u1 * a.length_m).toFixed(0)} ${tr("м", "m")}`;
      const rangeTime = label => Number.isFinite(begin[label]?.time) && Number.isFinite(end[label]?.time) ? `${label} ${(end[label].time - begin[label].time).toFixed(3)} ${tr("с", "s")}` : `${label} —`;
      const rangeDeltas = lanes.slice(1).map((lane, i) => Number.isFinite(begin.deltas[i + 1]) && Number.isFinite(end.deltas[i + 1]) ? end.deltas[i + 1] - begin.deltas[i + 1] : null);
      rangeNode.textContent = `${tr("Участок", "Range")} ${span} · ` + (state.viewMode === "single" ? rangeTime("A")
        : lanes.slice(1).map((lane, i) => `${lane.label} − A ${rangeDeltas[i] === null ? "—" : signedValue(rangeDeltas[i])}`).join(" · "));
      rangeNode.title = lanes.map(lane => rangeTime(lane.label)).join(" · ") + (state.viewMode === "single" ? ""
        : " · " + tr("Δ = X − A на участке: «−» — X быстрее A, «+» — медленнее", "Δ = X − A over the range: − means X is faster than A, + slower")
          + (rangeDeltas.includes(null) ? ". " + tr("«—»: разница недоступна — нет общего сечения на границе участка", "“—”: unavailable, no matched track position at a range boundary") : ""));
    }
    for (const id of Object.keys(temperatureCharts)) {
      $(id + "Reading").textContent = lanes.map((lane, i) => {
        const value = pair.eligible ? sampleRpm(plots[i].temperatures?.[id], state.cursorU) : null;
        return `${lane.label}: ${Number.isFinite(value) ? value.toFixed(1) + " °C" : "—"}`;
      }).join(" · ");
    }
    let firstVisibleChart=true;
    for (const {id} of chartLayout) {
      if (!$(id + "Panel").hidden) {
        drawPlot($(id + "Plot"), id, firstVisibleChart);
        firstVisibleChart=false;
      }
    }
    if (mapLayout.visible) drawMap();
  }
  async function changeLayer(mode) {
    const generation=++layerGeneration;
    satellite?.hide();$("mapAttribution").hidden=true;
    $("mapStatus").classList.remove("warning");$("mapRetry").hidden=true;
    state.mapMode=mode==="satellite"?"satellite":"tracks";
    $("mapMode").value=state.mapMode;$("tracks").hidden=state.mapMode==="tracks";
    $("alignment").hidden=state.mapMode!=="satellite";
    if(state.mapMode==="tracks") {
      $("mapStatus").textContent="";
      requestDraw();return;
    }
    try {
      if(!satellite)throw Error('service');
      const ready=await satellite.show(mapConfig.arcgis_api_key);
      if(!ready||generation!==layerGeneration)return;
      $("mapAttribution").hidden=false;requestDraw();
    } catch(error) {
      if(generation!==layerGeneration)return;
      satellite?.hide();
      $("mapStatus").textContent=error.message==='missing-key'
        ? tr("В этой сборке не настроен ключ ArcGIS. Траектории доступны без подложки.","This build has no ArcGIS key configured. Racing lines remain available.")
        : tr("ArcGIS недоступен. Проверь интернет; также возможны ограничения или истечение срока ключа. Траектории остаются доступны.","ArcGIS is unavailable. Check your connection; the key may also be restricted or expired. Racing lines remain available.");
      $("mapStatus").classList.add("warning");$("mapRetry").hidden=false;requestDraw();
    }
  }
  function changedMap() { requestDraw(); }
  function zoomMap(delta) { camera.zoom = clamp(camera.zoom + delta, 10, 20); changedMap(); }
  function reset() { stopPlayback(); state = resetView(state); selection = null; requestDraw(); }
  $("reset").addEventListener("click", reset);
  function changeAxis(mode) {
    if (mode === state.comparisonMode) return;
    stopPlayback(); selection = null; state = {...state, comparisonMode:mode === "ghost" ? "ghost" : "analysis", cursorU:0, viewportU:[0,1]};
    $("cursor").value = 0; updateMode();
  }
  for (const [mode, id] of Object.entries(axisButtons)) $(id).addEventListener("click", () => changeAxis(mode));
  $("smoothing")?.addEventListener("change", e => {
    const points = Number(e.target.value);
    state.smoothing = smoothingLevel(points);
    updateMode();
  });
  $("play").addEventListener("click", () => playing ? stopPlayback() : startPlayback());
  $("cursor").addEventListener("input", e => cursor(+e.target.value / 1000));
  function keyCursor(e) {
    if (e.key === "Escape") { reset(); return; }
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault(); if (pair.eligible) cursor(state.cursorU + (e.key === "ArrowLeft" ? -1 : 1) * (e.shiftKey ? .01 : .001));
  }
  $("plotHeight").addEventListener("input", e => {
    for (const row of chartLayout) {
      row.height = Number(e.target.value);
      sizeChart(row);
    }
    hideTooltip();
    requestDraw();
  });
  $("plotHeight").addEventListener("change", changedChartLayout);
  function setPlotLineWidth(value) {
    plotLineWidth = chartLineWidth(value);
    $("plotLineWidth").value = String(plotLineWidth);
    $("plotLineWidthValue").textContent = plotLineWidth + " px";
  }
  function saveLineWidth() {
    const failed = () => {
      $("chartLayoutStatus").hidden = false;
      $("chartLayoutStatus").textContent = tr("Толщина линий действует до закрытия страницы. Сохранение недоступно.", "Line width applies to this page. Saving is unavailable.");
    };
    if (global.LapScopeApp?.saveChartLineWidth) global.LapScopeApp.saveChartLineWidth(plotLineWidth).catch(failed);
    else try { global.localStorage.setItem(layoutKey + ".lineWidth", JSON.stringify(plotLineWidth)); } catch (_) { failed(); }
  }
  setPlotLineWidth(plotLineWidth);
  $("plotLineWidth").addEventListener("input", e => { setPlotLineWidth(Number(e.target.value)); hideTooltip(); requestDraw(); });
  $("plotLineWidth").addEventListener("change", saveLineWidth);
  global.addEventListener("scroll", hideTooltip, true);
  global.addEventListener("blur", hideTooltip);
  function bindPlot(canvas) {
    let drag = null;
    const uAt = e => { const r = canvas.getBoundingClientRect(); return state.viewportU[0] + clamp((e.clientX - r.left - 52) / Math.max(1, r.width - 68)) * (state.viewportU[1] - state.viewportU[0]); };
    canvas.addEventListener("pointerdown", e => { if (!pair.eligible || e.button !== 0) return; hideTooltip(); canvas.focus(); drag = {u: uAt(e), x: e.clientX}; selection = [drag.u, drag.u]; canvas.setPointerCapture(e.pointerId); cursor(drag.u); });
    canvas.addEventListener("pointermove", e => {
      if (!pair?.eligible) return;
      const u = uAt(e);
      if (drag) selection = [drag.u, u];
      else if (e.pointerType !== "touch") hover = {canvas, x: e.clientX, y: e.clientY};
      cursor(u);
    });
    canvas.addEventListener("pointerleave", hideTooltip);
    canvas.addEventListener("pointerup", e => {
      if (!drag) return;
      const next = viewport(drag.u, uAt(e));
      if (Math.abs(e.clientX - drag.x) >= 5 && next) { state.viewportU = next; state.cursorU = clamp(state.cursorU, ...next); }
      drag = null; selection = null; canvas.releasePointerCapture(e.pointerId); requestDraw();
    });
    canvas.addEventListener("pointercancel", () => { drag = null; selection = null; requestDraw(); });
    canvas.addEventListener("keydown", keyCursor);
  }
  chartLayout.forEach(row => bindPlot($(row.id + "Plot")));
  const map = $("mapCanvas"); let pan = null;
  map.addEventListener("pointerdown", e => { if (e.button !== 0) return; map.focus(); pan = {x: e.clientX, y: e.clientY, camera: {...camera}}; map.setPointerCapture(e.pointerId); });
  map.addEventListener("pointermove", e => {
    if (!pan) return; const scale = 256 * 2 ** camera.zoom;
    camera.x = clamp(pan.camera.x - (e.clientX - pan.x) / scale); camera.y = clamp(pan.camera.y - (e.clientY - pan.y) / scale); changedMap();
  });
  map.addEventListener("pointerup", e => {
    if (!pan) return;
    if (Math.hypot(e.clientX - pan.x, e.clientY - pan.y) < 5 && pair.eligible) {
      const r = map.getBoundingClientRect(), near = nearestU(mapPoints, e.clientX - r.left, e.clientY - r.top);
      if (near.pixels < 25) { mapCursor(near.u); }
    }
    pan = null; map.releasePointerCapture(e.pointerId);
  });
  map.addEventListener("pointercancel", () => { pan = null; });
  // Zoom step is proportional to the scroll (a trackpad sends many small events), at most 0.12 level per event.
  map.addEventListener("wheel", e => { e.preventDefault(); zoomMap(wheelZoomStep(e.deltaY, e.deltaMode)); }, {passive: false});
  map.addEventListener("keydown", e => { if (e.key === "+" || e.key === "=") zoomMap(.5); else if (e.key === "-") zoomMap(-.5); else keyCursor(e); });
  $("mapPlus").addEventListener("click", () => zoomMap(.5)); $("mapMinus").addEventListener("click", () => zoomMap(-.5));
  $("fit").addEventListener("click", fitMap); $("mapMode").addEventListener("change", e => changeLayer(e.target.value));
  $("tracks").addEventListener("click", () => changeLayer("tracks"));
  $("mapRetry")?.addEventListener("click",()=>changeLayer($("mapMode").value));
  global.addEventListener("resize", requestCursorDraw);
  // The sticky cursor bar can wrap; its height shifts the sticky map and chart panel below it.
  if (typeof global.ResizeObserver === "function") {
    const bar = $("cursorBar");
    new global.ResizeObserver(() => $("workspace").style.setProperty("--cursor-bar-height", bar.offsetHeight + "px")).observe(bar);
  }
  if (!global.LapScopeApp && $("standaloneSettings")) {
    $("standaloneSettings").hidden = false;
  }
  document.fonts?.ready.then(requestDraw);
  // The mode follows the number of selected laps; different track names do not change the selection.
  // Compatibility of each pair with A is checked by GPS in renderPair.
  state = withSelection(state, selectedIds(state));
  // Sessions marked in the library without an eligible lap or beyond the limit of four.
  showLapNotice(data.selection_notice);
  refreshPair();
})(typeof window !== "undefined" ? window : globalThis);

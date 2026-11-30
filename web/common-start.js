/* SPDX-License-Identifier: GPL-3.0-or-later */
/* Virtual laps use continuous source clocks, never a wrapped prepared lap. */
(function (global) {
  'use strict';
  const finite = Number.isFinite, R = 6371000, rad = Math.PI / 180;
  const fail = code => { throw Object.assign(new Error(code), {code}); };
  const messages = {
    source: ['Нет исходных данных соседних кругов. Для старого HTML нужен новый экспорт; для круга сообщества режим недоступен.', 'Neighbouring source samples are unavailable. Re-export an old HTML report; community laps cannot use this mode.'],
    crossing: ['Не найдено однозначное пересечение общей линии около границ выбранного круга.', 'No unambiguous common-line crossing near the selected lap boundaries.'],
    direction: ['Есть обратное или повторное пересечение общей линии.', 'The common line is crossed backwards or more than once.'],
    neighbour: ['Не хватает непрерывного участка соседнего круга для полного оборота от общей линии до неё же.', 'A continuous part of the neighbouring lap is missing; a full lap between common-line crossings is required.'],
    gps: ['В нужном участке или у его границы плохой GPS, разрыв либо неверный порядок времени.', 'Invalid GPS, a gap or non-increasing timestamps in the required section or its boundary neighbours.'],
    stopped: ['Остановка или нулевая дистанция мешает построить виртуальный круг.', 'A stop or zero distance prevents building a virtual lap.'],
    geometry: ['Пересчитанный круг не прошёл проверку длины или совместимости траекторий.', 'The virtual lap failed the length or racing-line compatibility checks.']
  };
  function message(code, language = 'en') { return (messages[code] || messages.source)[language === 'ru' ? 0 : 1]; }
  function upper(values, target) {
    let lo = 0, hi = values.length;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (values[mid] <= target) lo = mid + 1; else hi = mid; }
    return lo;
  }
  function gate(reference) {
    const lat = reference.latitude_deg?.[0], lon = reference.longitude_deg?.[0];
    const i = Math.max(1, Math.round((reference.latitude_deg?.length - 1) * .003));
    const dx = (reference.longitude_deg?.[i] - lon) * rad * R * Math.cos(lat * rad);
    const dy = (reference.latitude_deg?.[i] - lat) * rad * R;
    const norm = Math.hypot(dx, dy);
    if (![lat, lon, norm].every(finite) || norm < .01) fail('gps');
    return {lat, lon, dx:dx / norm, dy:dy / norm};
  }
  function point(gps, i, line) {
    return [(gps.longitude_deg[i] - line.lon) * rad * R * Math.cos(line.lat * rad),
      (gps.latitude_deg[i] - line.lat) * rad * R];
  }
  function crossings(source, line, begin, end) {
    const gps = source.gps, times = gps.time_ms, result = [];
    for (let i = 0; i < times.length - 1; i++) {
      if (!finite(times[i]) || !finite(times[i + 1]) || times[i + 1] < begin || times[i] > end) continue;
      if (![gps.latitude_deg[i], gps.longitude_deg[i], gps.latitude_deg[i+1], gps.longitude_deg[i+1]].every(finite)) continue;
      const p = point(gps, i, line), q = point(gps, i + 1, line);
      const a = p[0] * line.dx + p[1] * line.dy, b = q[0] * line.dx + q[1] * line.dy;
      // Include exact endpoints; neighbouring segments are deduplicated below.
      const forward = a <= 1e-7 && b >= -1e-7 && b-a > 1e-7, reverse = a >= -1e-7 && b <= 1e-7 && a-b > 1e-7;
      if (!forward && !reverse) continue;
      const f = Math.max(0, Math.min(1, -a / (b - a))), distance = Math.hypot(p[0] + f * (q[0]-p[0]), p[1] + f * (q[1]-p[1]));
      if (distance > 20) continue;
      const time = times[i] + f * (times[i+1] - times[i]);
      if (time >= begin && time <= end && !result.some(p => p.forward === forward && Math.abs(p.time-time) < 1e-5)) result.push({time, i, forward});
    }
    return result;
  }
  function sampleChannel(channel, targets) {
    const times = channel.time_ms, values = channel.values;
    if (!Array.isArray(times) || !Array.isArray(values) || times.length !== values.length || !finite(channel.gap_threshold_ms) || channel.gap_threshold_ms <= 0) return targets.map(() => null);
    const n = times.length;
    if (n < 2 || times.some((v, i) => !finite(v) || (i && v <= times[i-1]))) return targets.map(() => null);
    const broken = [0];
    for (let i = 1; i < n; i++) broken.push(broken[i-1] + (!finite(values[i-1]) || !finite(values[i]) || times[i]-times[i-1] > channel.gap_threshold_ms ? 1 : 0));
    let previous = null;
    return targets.map(t => {
      const i = Math.max(0, upper(times, t)-1), j = Math.min(i+1, n-1);
      const crossed = previous !== null && broken[i] > broken[previous]; previous = i;
      const supported = t >= times[0] && t <= times[n-1] && finite(values[i]) &&
        (t === times[i] || (finite(values[j]) && times[j]-times[i] <= channel.gap_threshold_ms));
      return supported && !crossed ? values[i] : null;
    });
  }
  function prepare(source, lap, first, last, count = 1001) {
    const gps = source.gps, t = gps.time_ms, start = first.time, end = last.time;
    const lo = first.i, hi = last.i + 1, threshold = source.gap_threshold_ms;
    if (!finite(threshold) || threshold <= 0 || end <= start) fail('gps');
    // Validate both boundary neighbours even when a boundary lands on a sample.
    for (let i = lo; i <= hi; i++) {
      if (!gps.valid[i] || ![t[i], gps.speed_m_s[i], gps.latitude_deg[i], gps.longitude_deg[i]].every(finite) ||
          gps.speed_m_s[i] < 0 || Math.abs(gps.latitude_deg[i]) > 90 || Math.abs(gps.longitude_deg[i]) > 180 ||
          (i > lo && (t[i] <= t[i-1] || t[i]-t[i-1] > threshold))) fail('gps');
    }
    const absolute = [start, ...t.slice(lo, hi+1).filter(v => v > start && v < end), end];
    const selectedTimes = t.slice(lo, hi+1);
    const interpolate = (values, target) => {
      const i = Math.min(hi-1, Math.max(lo, upper(selectedTimes, target)+lo-1));
      const f = (target-t[i]) / (t[i+1]-t[i]);
      return values[i] + f * (values[i+1]-values[i]);
    };
    const speed = absolute.map(v => interpolate(gps.speed_m_s, v)), distance = [0];
    for (let i = 1; i < absolute.length; i++) {
      const d = (speed[i-1]+speed[i]) / 2 * (absolute[i]-absolute[i-1]) / 1000;
      if (!(d > 0)) fail('stopped'); distance.push(distance[i-1]+d);
    }
    const length = distance.at(-1), targets = [], lat = [], lon = [], speeds = [];
    let j = 0;
    for (let i = 0; i < count; i++) {
      const d = i/(count-1)*length;
      while (j < distance.length-2 && distance[j+1] < d) j++;
      const f = (d-distance[j])/(distance[j+1]-distance[j]);
      const time = absolute[j]+f*(absolute[j+1]-absolute[j]); targets.push(time);
      // prepare_lap interpolates GPS on the distance grid, after inserting boundaries.
      lat.push(interpolate(gps.latitude_deg, absolute[j]) * (1-f) + interpolate(gps.latitude_deg, absolute[j+1]) * f);
      lon.push(interpolate(gps.longitude_deg, absolute[j]) * (1-f) + interpolate(gps.longitude_deg, absolute[j+1]) * f);
      speeds.push((speed[j]*(1-f)+speed[j+1]*f)*3.6);
    }
    const result = {...lap, virtual:true, official_duration_ms:lap.duration_ms,
      start_ms:start, end_ms:end, duration_ms:end-start, length_m:length,
      time_ms:targets.map(t => t-start), speed_kmh:speeds, latitude_deg:lat, longitude_deg:lon};
    // Existing sensor arrays and sector times refer to the official interval.
    for (const key of ['rpm','rpm_coverage','temperatures','temperature_coverage','sector_boundaries_ms','sector_names','longitudinal_g','lateral_g']) delete result[key];
    for (const [key, channel] of Object.entries(source.channels || {})) {
      const values = sampleChannel(channel, targets), coverage = values.filter(finite).length/count;
      if (key === 'rpm') { result.rpm = values; result.rpm_coverage = coverage; }
      else if (values.filter(finite).length >= 2) { (result.temperatures ||= {})[key] = values; (result.temperature_coverage ||= {})[key] = coverage; }
    }
    return result;
  }
  function virtualLap(source, lap, line, count) {
    if (!source || source.version !== 1 || !Array.isArray(source.gps?.time_ms) || !Array.isArray(source.laps)) fail('source');
    const n = source.gps.time_ms.length;
    if (n < 2 || !['speed_m_s','latitude_deg','longitude_deg','valid'].every(key => Array.isArray(source.gps[key]) && source.gps[key].length === n) ||
        ![lap.start_ms, lap.end_ms, lap.duration_ms].every(finite) || lap.end_ms <= lap.start_ms || lap.type !== 'full' || !Number.isInteger(count) || count < 2) fail('source');
    const margin = lap.duration_ms * .45;
    const all = crossings(source, line, lap.start_ms-margin, lap.end_ms+margin);
    const near = time => all.filter(p => p.forward && Math.abs(p.time-time) <= margin);
    const starts = near(lap.start_ms), ends = near(lap.end_ms);
    if (starts.length !== 1 || ends.length !== 1) fail('crossing');
    const first = starts[0], last = ends[0];
    if (last.time <= first.time || all.some(p => p.time > first.time && p.time < last.time)) fail('direction');
    // Partial neighbours are allowed only for their actual recorded part. The viewer
    // must also pass geometry/length checks for the complete gate-to-gate interval.
    const pieces = source.laps.filter(p => p.end_ms > first.time+1e-5 && p.start_ms < last.time-1e-5).sort((a,b) => a.start_ms-b.start_ms);
    let covered = first.time;
    for (const p of pieces) {
      if (!['full', 'out', 'in'].includes(p.type) || p.start_ms > covered + 1e-5) fail('neighbour');
      covered = Math.max(covered, p.end_ms);
    }
    if (covered < last.time-1e-5) fail('neighbour');
    return {...prepare(source, lap, first, last, count), common_start_gate:line};
  }
  // Each lap's line is taken from its first GPS points, so even for laps of the same
  // session it is shifted by meters. A line counts as common if the lap start lies within
  // a few meters of line A (along and across the direction of travel) and the direction is the same.
  const SAME_START = {along_m:10, across_m:20, cos:Math.cos(30 * rad)};
  function sameStart(laps) {
    const line = gate(laps[0]);
    return laps.slice(1).every(lap => {
      const other = gate(lap);
      const x = (other.lon - line.lon) * rad * R * Math.cos(line.lat * rad), y = (other.lat - line.lat) * rad * R;
      return Math.abs(x * line.dx + y * line.dy) <= SAME_START.along_m &&
        Math.abs(x * line.dy - y * line.dx) <= SAME_START.across_m &&
        other.dx * line.dx + other.dy * line.dy >= SAME_START.cos;
    });
  }
  function build(laps, sessions) {
    const line = gate(laps[0]);
    return laps.map((lap, index) => {
      try {
        if (lap.external) fail('source');
        return virtualLap(sessions.find(s => s.session_id === lap.session_id)?.common_start_source, lap, line, laps[0].time_ms.length);
      } catch (error) { error.lane = ['A','B','C','D'][index]; throw error; }
    });
  }
  const api = {gate, crossings, virtualLap, prepare, sampleChannel, sameStart, build, message};
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.PhastaCommonStart = api;
})(typeof window !== 'undefined' ? window : globalThis);

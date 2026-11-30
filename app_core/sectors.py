"""Local sector timing from unresampled, quality-checked GPS observations.

All coordinates are metres east/north about reference.origin. Gates belong to
one immutable reference, never percentages of each candidate lap. See
docs/SECTOR_CALIBRATION.md for the observed tolerances.
"""
import math

import numpy as np

ALGORITHM_VERSION = 1
EARTH_RADIUS_M = 6371000.0
START_TOLERANCE_M = 8.0
ROUTE_P95_M = 10.0
ROUTE_MAX_M = 20.0
RELATIVE_LENGTH_LIMIT = .03
MAX_GPS_SPEED_M_S = 60.0
MIN_GATE_SPACING_M = 20.0
DEFAULT_GATE_WIDTH_M = 24.0
MIN_GATE_WIDTH_M = 4.0
MAX_GATE_WIDTH_M = 80.0
MAX_GATE_ANGLE_DEG = 60.0

REASONS = {
    'partial_lap': 'Неполный круг',
    'invalid_boundaries': 'Некорректные официальные границы круга',
    'missing_boundary': 'Нет достоверных соседних GPS-отсчётов на границе круга',
    'invalid_gps': 'Недостоверный GPS-отсчёт внутри круга или у его границы',
    'gps_time': 'Дубликат или обратный ход времени GPS',
    'gps_gap': 'Разрыв GPS превышает допустимый интервал записи',
    'gps_jump': 'Скачок GPS: скорость перемещения превышает допустимую',
    'start_mismatch': 'Официальный старт/финиш несовместим с разметкой',
    'geometry_mismatch': 'Траектория несовместима с конфигурацией трассы',
    'reverse_direction': 'Обратное направление движения',
    'missing_gate': 'Нет пересечения границы в нужном участке трассы',
    'ambiguous_gate': 'Неоднозначное или повторное пересечение границы',
    'reverse_gate': 'Пересечение границы против направления движения',
    'gate_order': 'Нарушен порядок прохождения границ',
}


class SectorError(ValueError):
    def __init__(self, code):
        self.code = code
        super().__init__(REASONS[code])


def _number(value):
    return not isinstance(value, (bool, np.bool_)) and isinstance(value, (int, float, np.number)) and math.isfinite(value)


def _point(value):
    return isinstance(value, (list, tuple)) and len(value) == 2 and all(_number(v) for v in value)


def _id(lap):
    return str(lap.get('lap_id', lap.get('id', lap.get('lap', ''))))


def _boundary(times, boundary):
    exact = np.flatnonzero(times == boundary)
    if len(exact) == 1:
        return int(exact[0]), int(exact[0])
    if len(exact) > 1:
        raise SectorError('gps_time')
    pairs = np.flatnonzero((times[:-1] < boundary) & (times[1:] > boundary))
    if len(pairs) != 1:
        raise SectorError('missing_boundary')
    return int(pairs[0]), int(pairs[0] + 1)


def _raw_lap(gps, lap, gap_threshold_ms):
    if lap.get('invalid'):
        raise SectorError('invalid_boundaries')
    if lap.get('type') != 'full':
        raise SectorError('partial_lap')
    start, end, duration = (lap.get(k) for k in ('start_ms', 'end_ms', 'duration_ms'))
    if (not all(_number(v) for v in (start, end, duration, gap_threshold_ms))
            or end <= start or duration != end - start or gap_threshold_ms <= 0
            or any(v != int(v) for v in (start, end, duration))):
        raise SectorError('invalid_boundaries')
    try:
        times = np.asarray(gps['time_ms'], dtype=float)
        if times.ndim != 1 or len(times) < 2:
            raise SectorError('missing_boundary')
        first, _ = _boundary(times, start)
        _, last = _boundary(times, end)
        if last <= first:
            raise SectorError('gps_time')
        sl = slice(first, last + 1)
        t = times[sl]
        lat, lon = [np.asarray(gps[k], dtype=float)[sl] for k in ('latitude_deg', 'longitude_deg')]
        valid, flags = [np.asarray(gps[k])[sl] for k in ('valid_for_analysis', 'quality_flags')]
        if not all(len(col) == len(t) for col in (lat, lon, valid, flags)):
            raise SectorError('invalid_gps')
        if (not all(np.isfinite(col).all() for col in (t, lat, lon))
                or np.any(np.abs(lat) > 90) or np.any(np.abs(lon) > 180)
                or not np.all(valid == True) or np.any(flags != 0)):
            raise SectorError('invalid_gps')
        dt = np.diff(t)
        if np.any(dt <= 0):
            raise SectorError('gps_time')
        if np.any(dt > gap_threshold_ms):
            raise SectorError('gps_gap')
        # Check original pairs before clipping to the official interval.
        local = _project(lat, lon, (lat[0], lon[0]))
        if np.any(np.linalg.norm(np.diff(local, axis=0), axis=1) / dt * 1000 > MAX_GPS_SPEED_M_S):
            raise SectorError('gps_jump')
        target = np.r_[start, t[(t > start) & (t < end)], end]
        return target, np.interp(target, t, lat), np.interp(target, t, lon)
    except SectorError:
        raise
    except (KeyError, TypeError, IndexError, ValueError) as exc:
        raise SectorError('invalid_gps') from exc


def _project(lat, lon, origin):
    return np.column_stack((np.radians(np.asarray(lon) - origin[1]) * EARTH_RADIUS_M * math.cos(math.radians(origin[0])),
                            np.radians(np.asarray(lat) - origin[0]) * EARTH_RADIUS_M))


def _distance(points):
    return np.r_[0., np.cumsum(np.linalg.norm(np.diff(points, axis=0), axis=1))]


def _at(points, progress, position):
    return np.array([np.interp(position, progress, points[:, axis]) for axis in (0, 1)])


def build_reference(gps, lap, gap_threshold_ms):
    """Save source geometry independently of session/derived-file lifetime."""
    _, lat, lon = _raw_lap(gps, lap, gap_threshold_ms)
    origin = [float(lat[0]), float(lon[0])]
    points = _project(lat, lon, origin)
    # Repeated spatial observations carry no new reference geometry. This does
    # not delete observations from candidate timing or interpolate over bad data.
    keep = np.r_[True, np.linalg.norm(np.diff(points, axis=0), axis=1) > 1e-6]
    points = points[keep]
    progress = _distance(points)
    if len(points) < 4 or progress[-1] < 2 * MIN_GATE_SPACING_M:
        raise SectorError('geometry_mismatch')
    if np.linalg.norm(points[-1] - points[0]) > START_TOLERANCE_M:
        raise SectorError('start_mismatch')
    return {'origin': origin, 'points': points.tolist(), 'progress_m': progress.tolist(),
            'length_m': float(progress[-1]), 'start': points[0].tolist(), 'finish': points[-1].tolist(),
            'source_lap_id': _id(lap), 'source_lap': lap.get('lap')}


def _reference(reference):
    if not isinstance(reference, dict) or not _point(reference.get('origin')):
        raise ValueError('Некорректная опорная геометрия')
    origin = reference['origin']
    points = reference.get('points')
    if (abs(origin[0]) >= 85 or abs(origin[1]) > 180 or not isinstance(points, list)
            or not 4 <= len(points) <= 100000 or not all(_point(p) for p in points)):
        raise ValueError('Некорректная опорная геометрия')
    points = np.asarray(points, dtype=float)
    progress = _distance(points)
    if (np.any(np.diff(progress) <= 1e-6) or progress[-1] < 2 * MIN_GATE_SPACING_M
            or progress[-1] > 100000 or np.max(np.abs(points)) > 100000
            or np.linalg.norm(points[-1] - points[0]) > START_TOLERANCE_M):
        raise ValueError('Некорректная опорная геометрия или старт/финиш')
    # Derived coordinates are always recomputed, so hostile/obsolete fields
    # cannot turn gates into a different geometric configuration.
    result = {**reference, 'origin': list(origin), 'points': points.tolist(),
              'progress_m': progress.tolist(), 'length_m': float(progress[-1]),
              'start': points[0].tolist(), 'finish': points[-1].tolist()}
    return result, points, progress


def layout_preview(version, samples=96):
    """Mini-schematic of the layout for the track list: the reference line split into sectors.

    Points are normalized into a 0…1 square preserving proportions (north up, like
    Library.track_outline), about `samples` points over the whole line, proportional to the length of the
    sectors. For drawing only: sector times are not computed from it."""
    _, points, progress = _reference(version.get('reference'))
    length = float(progress[-1])
    bounds = [0.] + [float(gate['position_m']) for gate in version.get('gates') or []] + [length]
    xmin, ymin = points.min(axis=0)
    xmax, ymax = points.max(axis=0)
    size = max(xmax - xmin, ymax - ymin) or 1.
    cx, cy = (xmin + xmax) / 2, (ymin + ymax) / 2
    sectors = []
    for start, end in zip(bounds, bounds[1:]):
        count = max(3, round(samples * (end - start) / length))
        at = np.linspace(start, end, count)
        xs, ys = np.interp(at, progress, points[:, 0]), np.interp(at, progress, points[:, 1])
        sectors.append([[round(.5 + (x - cx) / size, 4), round(.5 - (y - cy) / size, 4)] for x, y in zip(xs, ys)])
    return {'sectors': sectors, 'sector_names': list(version.get('sector_names') or [])}


def default_gates(reference, count=3):
    if type(count) is not int or not 2 <= count <= 6:
        raise ValueError('Выберите от 2 до 6 секторов')
    reference, _, _ = _reference(reference)
    gates = [{'position_m': reference['length_m'] * i / count,
              'width_m': DEFAULT_GATE_WIDTH_M, 'angle_deg': 0.} for i in range(1, count)]
    return validate_layout({'reference': reference, 'gates': gates})['gates']


def validate_layout(version):
    if not isinstance(version, dict):
        raise ValueError('Разметка должна быть объектом')
    reference, points, progress = _reference(version.get('reference'))
    gates = version.get('gates')
    if not isinstance(gates, list) or not 1 <= len(gates) <= 5:
        raise ValueError('Выберите от 2 до 6 секторов')
    normalized, previous = [], 0.
    for gate in gates:
        if not isinstance(gate, dict):
            raise ValueError('Некорректная граница сектора')
        pos, width, angle = (gate.get(k, default) for k, default in
                             (('position_m', None), ('width_m', DEFAULT_GATE_WIDTH_M), ('angle_deg', 0.)))
        if (not all(_number(v) for v in (pos, width, angle))
                or not MIN_GATE_WIDTH_M <= width <= MAX_GATE_WIDTH_M or abs(angle) > MAX_GATE_ANGLE_DEG
                or pos - previous < MIN_GATE_SPACING_M or reference['length_m'] - pos < MIN_GATE_SPACING_M):
            raise ValueError('Границы должны идти по порядку с интервалом не менее 20 м; ширина 4–80 м, угол ±60°')
        center = _at(points, progress, pos)
        # A local 6m chord keeps gates stable at noisy source vertices.
        tangent = _at(points, progress, min(pos + 3, progress[-1])) - _at(points, progress, max(pos - 3, 0))
        norm = np.linalg.norm(tangent)
        if norm < 1e-3:
            raise ValueError('Неоднозначное направление границы')
        tangent /= norm
        radians = math.radians(angle)
        direction = np.array([tangent[0] * math.cos(radians) - tangent[1] * math.sin(radians),
                              tangent[0] * math.sin(radians) + tangent[1] * math.cos(radians)])
        normal = np.array([-direction[1], direction[0]])
        normalized.append({'position_m': float(pos), 'width_m': float(width), 'angle_deg': float(angle),
                           'center': center.tolist(), 'tangent': tangent.tolist(), 'direction': direction.tolist(),
                           'a': (center + normal * width / 2).tolist(), 'b': (center - normal * width / 2).tolist()})
        previous = pos
    names = version.get('sector_names', [f'S{i + 1}' for i in range(len(gates) + 1)])
    if (not isinstance(names, list) or len(names) != len(gates) + 1
            or any(not isinstance(name, str) or not name.strip() or len(name) > 40 for name in names)):
        raise ValueError('Укажите названия всех секторов (до 40 символов)')
    return {**version, 'reference': reference, 'gates': normalized, 'sector_names': [s.strip() for s in names]}


def _compatible(points, reference, ref_points, ref_progress):
    if max(np.linalg.norm(points[0] - ref_points[0]), np.linalg.norm(points[-1] - ref_points[-1])) > START_TOLERANCE_M:
        raise SectorError('start_mismatch')
    progress = _distance(points)
    length = progress[-1]
    if length <= 0 or abs(length - ref_progress[-1]) / max(length, ref_progress[-1]) > RELATIVE_LENGTH_LIMIT:
        raise SectorError('geometry_mismatch')
    # Check both heading and the complete ordered path, never a nearest-point
    # match that might silently jump to an adjacent hairpin or another loop.
    for pos in (0., 1.):
        lo, hi = (0., 10.) if pos == 0 else (length - 10., length)
        a = _at(points, progress, hi) - _at(points, progress, lo)
        rlo, rhi = (0., 10.) if pos == 0 else (ref_progress[-1] - 10., ref_progress[-1])
        b = _at(ref_points, ref_progress, rhi) - _at(ref_points, ref_progress, rlo)
        if np.dot(a, b) <= 0:
            raise SectorError('reverse_direction')
    expected_progress = progress / length * ref_progress[-1]
    expected = np.column_stack([np.interp(expected_progress, ref_progress, ref_points[:, axis]) for axis in (0, 1)])
    separation = np.linalg.norm(points - expected, axis=1)
    if np.percentile(separation, 95) > ROUTE_P95_M or np.max(separation) > ROUTE_MAX_M:
        raise SectorError('geometry_mismatch')
    return expected_progress


def reference_mismatch(first, second):
    """Code of incompatibility of two reference trajectories, or None if they match.

    The same tolerances as for a lap against the reference line: start/finish, length,
    direction and the whole ordered path. The second trajectory is converted
    into the first one's metric system through its own origin point.
    """
    first, ref_points, ref_progress = _reference(first)
    second, points, _ = _reference(second)
    origin, other = first['origin'], second['origin']
    lat = other[0] + np.degrees(points[:, 1] / EARTH_RADIUS_M)
    lon = other[1] + np.degrees(points[:, 0] / (EARTH_RADIUS_M * math.cos(math.radians(other[0]))))
    try:
        _compatible(_project(lat, lon, origin), first, ref_points, ref_progress)
    except SectorError as error:
        return error.code
    return None


def _crossing(times, points, progress, gate, length):
    center, direction = np.asarray(gate['center']), np.asarray(gate['direction'])
    normal = np.array([-direction[1], direction[0]])
    signed = (points - center) @ direction
    # A sample exactly on the line is owned by one sign transition, not by
    # both incident edges. Touching and returning to the same side is no pass.
    signs = np.where(np.abs(signed) <= 1e-7, 0, np.sign(signed)).astype(int)
    nonzero = np.flatnonzero(signs)
    events = []
    window = max(MIN_GATE_SPACING_M, length * RELATIVE_LENGTH_LIMIT)
    for left, right in zip(nonzero[:-1], nonzero[1:]):
        if signs[left] == signs[right]:
            continue
        if right - left > 2:
            # A trajectory along the line has no unique crossing instant.
            if np.any(np.abs(progress[left:right + 1] - gate['position_m']) <= window):
                raise SectorError('ambiguous_gate')
            continue
        fraction = -signed[left] / (signed[right] - signed[left])
        if right - left == 2:
            crossing = points[left + 1]
            time = times[left + 1]
            where = progress[left + 1]
        else:
            crossing = points[left] + fraction * (points[right] - points[left])
            time = times[left] + fraction * (times[right] - times[left])
            where = progress[left] + fraction * (progress[right] - progress[left])
        if abs(np.dot(crossing - center, normal)) > gate['width_m'] / 2 + 1e-7:
            continue
        if abs(where - gate['position_m']) > window:
            continue  # A physical crossing on another ordered branch.
        events.append((float(time), signs[right] > signs[left]))
    if not events:
        raise SectorError('missing_gate')
    if len(events) != 1:
        raise SectorError('ambiguous_gate')
    if not events[0][1]:
        raise SectorError('reverse_gate')
    return events[0][0]


def calculate_laps(gps, laps, version, gap_threshold_ms, *, on_progress=None):
    """Every eligible row has all sectors, using one version and official ends."""
    version = validate_layout(version)
    reference = version['reference']
    ref_points, ref_progress = np.asarray(reference['points']), np.asarray(reference['progress_m'])
    result = []
    if on_progress:
        on_progress(0, len(laps))
    for lap in laps:
        row = {'lap_id': _id(lap), 'lap': lap.get('lap'), 'type': lap.get('type'),
               'duration_ms': lap.get('duration_ms'), 'invalid': bool(lap.get('invalid')),
               'eligible': False, 'reason': '',
               'reason_code': '', 'sector_ms': [], 'crossing_ms': []}
        try:
            times, lat, lon = _raw_lap(gps, lap, gap_threshold_ms)
            points = _project(lat, lon, reference['origin'])
            progress = _compatible(points, reference, ref_points, ref_progress)
            crossing = [_crossing(times, points, progress, gate, reference['length_m']) for gate in version['gates']]
            if any(b <= a for a, b in zip([times[0], *crossing], [*crossing, times[-1]])):
                raise SectorError('gate_order')
            # Round moments once. Integer differences telescope exactly, including
            # official milliseconds; sector rounding never accumulates drift.
            endpoints = [int(times[0]), *(int(math.floor(t + .5)) for t in crossing), int(times[-1])]
            sectors = [b - a for a, b in zip(endpoints[:-1], endpoints[1:])]
            if min(sectors) <= 0 or sum(sectors) != lap['duration_ms']:
                raise SectorError('gate_order')
            row.update(eligible=True, sector_ms=sectors, crossing_ms=endpoints)
        except SectorError as exc:
            row.update(reason=str(exc), reason_code=exc.code)
        result.append(row)
        if on_progress:
            on_progress(len(result), len(laps))
    return result


def summarize(results, excluded_lap_ids=()):
    """Minima use the same all-sectors-valid set; exclusions never change GPS."""
    excluded = set(excluded_lap_ids)
    eligible = [row for row in results if row['eligible']]
    active = [row for row in eligible if row['lap_id'] not in excluded]
    full = [row for row in results if row.get('type', 'full') == 'full']
    official_rows = [row for row in full if not row.get('invalid')
                     and row.get('reason_code') != 'invalid_boundaries'
                     and _number(row.get('duration_ms')) and row['duration_ms'] > 0]
    official = min((row['duration_ms'] for row in official_rows), default=None)
    sources = []
    if active:
        for i in range(len(active[0]['sector_ms'])):
            minimum = min(row['sector_ms'][i] for row in active)
            winners = [row for row in active if row['sector_ms'][i] == minimum]
            sources.append({'name': f'S{i + 1}', 'sector_ms': minimum,
                            'lap_ids': [row['lap_id'] for row in winners], 'laps': [row['lap'] for row in winners]})
    theoretical = sum(item['sector_ms'] for item in sources) if active else None
    best = min((row['duration_ms'] for row in active), default=None)
    selected = [row['lap_id'] for row in active]
    return {'theoretical_best_ms': theoretical, 'best_lap_ms': best,
            'gap_ms': best - theoretical if best is not None else None,
            'eligible_count': len(eligible), 'active_count': len(active), 'full_count': len(full),
            'sources': sources, 'active_lap_ids': selected, 'official_best_ms': official,
            'official_best_lap_ids': [row['lap_id'] for row in official_rows if row['duration_ms'] == official],
            'theoretical_ms': theoretical, 'best_ms': best, 'selected_count': len(active),
            'selected_lap_ids': selected,
            'minima': [{'sector': i + 1, 'duration_ms': source['sector_ms'],
                        'lap_ids': source['lap_ids'], 'laps': source['laps']} for i, source in enumerate(sources)]}

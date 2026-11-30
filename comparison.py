"""Strict offline lap preparation; spatial and common-time comparison in the viewer."""
import base64
import html
import json

import numpy as np
from rpm import sample_rpm
from temperatures import sample_temperature
from app_core.viewer_settings import CHART_LINE_WIDTH_DEFAULT, SMOOTHING_DEFAULT, TRAJECTORY_COLORS, current_trajectory_colors, valid_trajectory_colors, valid_trajectory_width, valid_chart_layout, valid_chart_line_width, valid_map_split, valid_smoothing
from app_core.session_info import recording_start_time, recording_sort_key
from app_core.viewer_page import WEB, render_app_viewer

GRID_POINTS = 1001
PAIR_LIMITS = {"absolute_length_m": 20.0, "relative_length": 0.03, "p95_m": 20.0, "max_m": 50.0}
METHOD = "Анализ по общим поперечным сечениям трассы; призраки по одинаковому времени после старта. Точность ограничена GPS."


def _boundary(times, boundary):
    exact = np.flatnonzero(times == boundary)
    if len(exact) == 1:
        return int(exact[0]), int(exact[0])
    if len(exact) > 1:
        raise ValueError("Дубликат времени на границе круга")
    brackets = np.flatnonzero((times[:-1] < boundary) & (times[1:] > boundary))
    if len(brackets) != 1:
        raise ValueError("Нет однозначных соседних отсчётов для границы; экстраполяция запрещена")
    return int(brackets[0]), int(brackets[0] + 1)


def prepare_lap(gps, lap, gap_threshold_ms=200, grid_points=GRID_POINTS):
    """Never skip bad source rows to obtain a plausible boundary or integral."""
    if lap["type"] != "full":
        raise ValueError("Неполный круг: " + lap["type"])
    start, end = float(lap["start_ms"]), float(lap["end_ms"])
    if not np.isfinite([start, end, gap_threshold_ms]).all() or end <= start or gap_threshold_ms <= 0:
        raise ValueError("Некорректные границы круга")
    if lap["duration_ms"] != end - start:
        raise ValueError("Длительность не соответствует границам")
    if grid_points < 2:
        raise ValueError("Недостаточная сетка сравнения")
    times = np.asarray(gps["time_ms"], dtype=float)
    first, _ = _boundary(times, start)
    _, last = _boundary(times, end)
    if last <= first:
        raise ValueError("Неверный порядок границ")
    sl = slice(first, last + 1)
    t = times[sl]
    columns = [np.asarray(gps[k], dtype=float)[sl] for k in
               ("speed_m_s", "latitude_deg", "longitude_deg")]
    if not np.isfinite(t).all() or not all(np.isfinite(v).all() for v in columns):
        raise ValueError("Неконечное значение GPS")
    if np.any(np.asarray(gps["quality_flags"])[sl] != 0) or not np.all(np.asarray(gps["valid_for_analysis"])[sl]):
        raise ValueError("Невалидный GPS-отсчёт внутри круга или у его границы")
    dt = np.diff(t)
    if np.any(dt <= 0):
        raise ValueError("Время не возрастает: дубликат или обратный ход")
    if np.any(dt > gap_threshold_ms):
        raise ValueError("Разрыв GPS превышает допустимый интервал")
    if np.any(columns[0] < 0) or np.any(np.abs(columns[1]) > 90) or np.any(np.abs(columns[2]) > 180):
        raise ValueError("Значения GPS вне допустимого диапазона")
    # Boundary neighbours are checked above BEFORE interpolation.
    target = np.r_[start, t[(t > start) & (t < end)], end]
    speed, lat, lon = [np.interp(target, t, values) for values in columns]
    distance = np.r_[0.0, np.cumsum((speed[:-1] + speed[1:]) / 2 * np.diff(target) / 1000)]
    if distance[-1] <= 0 or np.any(np.diff(distance) <= 0):
        raise ValueError("Нулевая дистанция или остановка: время по расстоянию неоднозначно")
    u = distance / distance[-1]
    grid = np.linspace(0, 1, grid_points)
    arrays = {"time_ms": target - start, "speed_kmh": speed * 3.6,
              "latitude_deg": lat, "longitude_deg": lon}
    result = {**lap, "eligible": True, "length_m": float(distance[-1]),
              "boundary_interpolated": [not np.any(times == start), not np.any(times == end)]}
    result.update({key: np.interp(grid, u, values).tolist() for key, values in arrays.items()})
    return result


def pair_metrics(a, b):
    lat_a, lat_b = np.array(a["latitude_deg"]), np.array(b["latitude_deg"])
    north = np.radians(lat_b - lat_a) * 6371000
    east = np.radians(np.array(b["longitude_deg"]) - a["longitude_deg"]) * 6371000 * np.cos(np.radians((lat_a + lat_b) / 2))
    separation = np.hypot(north, east)
    metrics = {"relative_length": abs(a["length_m"] - b["length_m"]) / max(a["length_m"], b["length_m"]),
               "p95_m": float(np.percentile(separation, 95)), "max_m": float(np.max(separation))}
    metrics["length_difference_m"] = abs(a["length_m"] - b["length_m"])
    metrics["length_limit_m"] = max(PAIR_LIMITS["absolute_length_m"], PAIR_LIMITS["relative_length"] * max(a["length_m"], b["length_m"]))
    metrics["eligible"] = (metrics["length_difference_m"] <= metrics["length_limit_m"]
                           and metrics["p95_m"] <= PAIR_LIMITS["p95_m"] and metrics["max_m"] <= PAIR_LIMITS["max_m"])
    return metrics


def build_payload(summary, gps, rpm=None, on_progress=None, *, temperatures=None):
    laps = []
    for index, lap in enumerate(summary["laps"]):
        try:
            laps.append(prepare_lap(gps, lap, summary["quality"]["gap_threshold_ms"]))
        except ValueError as exc:
            laps.append({**lap, "eligible": False, "reason": str(exc)})
        if on_progress:
            on_progress(.8 * (index + 1) / len(summary["laps"]))
    rpm_info = summary.get("rpm", {"available": False, "reason": "Датчик оборотов не подключён"})
    for index, lap in enumerate(laps):
        if lap["eligible"] and rpm is not None and rpm_info["available"]:
            values = sample_rpm(rpm, np.array(lap["time_ms"]) + lap["start_ms"], rpm_info["gap_threshold_ms"])
            lap["rpm"] = [float(v) if np.isfinite(v) else None for v in values]
            lap["rpm_coverage"] = float(np.isfinite(values).mean())
        if lap["eligible"]:
            for key, channel in (temperatures or {}).items():
                info = summary.get("temperatures", {}).get(key, {})
                if not info.get("available"):
                    continue
                values = sample_temperature(channel, np.array(lap["time_ms"]) + lap["start_ms"], info["gap_threshold_ms"])
                if np.count_nonzero(np.isfinite(values)) < 2:
                    continue
                lap.setdefault("temperatures", {})[key] = [float(v) if np.isfinite(v) else None for v in values]
                lap.setdefault("temperature_coverage", {})[key] = float(np.isfinite(values).mean())
        if on_progress:
            on_progress(.8 + .2 * (index + 1) / len(laps))
    good = sorted((lap for lap in laps if lap["eligible"]), key=lambda v: (v["duration_ms"], v["lap"]))
    defaults = [good[0]["lap"], good[min(1, len(good) - 1)]["lap"]] if good else [None, None]
    official = summary.get("best_full_lap")
    warning = ""
    if official and defaults[0] != official["lap"]:
        bad = next(lap for lap in laps if lap["lap"] == official["lap"])
        warning = f"Официальный лучший круг №{official['lap']} недоступен: {bad['reason']}."
    if len(good) == 1:
        warning += " Пригоден только один круг: доступно сравнение с самим собой."
    attributes = summary.get("attributes", summary.get("attrs", {}))
    if not isinstance(attributes, dict):
        attributes = {}
    metadata = summary.get("metadata") or {}
    if not isinstance(metadata, dict):
        metadata = {}
    display = {name + "_display": attributes.get(name + "_name") or summary.get(name + "_display") or metadata.get(source) or ""
               for name, source in (("driver", "Driver"), ("vehicle", "Vehicle"), ("event", "Session"))}
    return {**display, "version": 1, "session_id": summary.get("sha256", summary["source_name"] + ":" + str(summary["date"])), "track": summary["track"], "date": summary["date"],
            "source_name": summary["source_name"], "start_time": recording_start_time(summary), "recording_sort_key": recording_sort_key(summary),
            "attributes": attributes, "configuration": summary.get("configuration", ""), "method": METHOD, "grid_points": GRID_POINTS,
            "limits": PAIR_LIMITS, "gap_threshold_ms": summary["quality"]["gap_threshold_ms"],
            "laps": laps, "defaults": defaults, "warning": warning, "rpm": rpm_info,
            "temperatures": summary.get("temperatures", {}),
            "eligible_count": len(good), "full_lap_count": summary["full_lap_count"]}


def safe_json(payload):
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False).replace("&", "\\u0026").replace("<", "\\u003c").replace(">", "\\u003e")


def group_locations(payloads):
    """Conservative venue grouping; pair geometry still guards configurations."""
    def center(p):
        good = [lap for lap in p["laps"] if lap["eligible"]]
        if not good:
            return None
        return np.array([np.median([l[k] for l in good]) for k in ("latitude_deg", "longitude_deg")])

    def nearby(a, b):
        ca, cb = center(a), center(b)
        if ca is None or cb is None:
            return False
        delta = np.radians(cb - ca) * 6371000
        delta[1] *= np.cos(np.radians((ca[0] + cb[0]) / 2))
        return np.linalg.norm(delta) <= 1000

    groups = []
    for payload in payloads:
        name = " ".join(str(payload["track"]).casefold().split())
        group = next((g for g in groups if name and
                      all(" ".join(str(p["track"]).casefold().split()) == name and nearby(payload, p) for p in g)), None)
        if group is None:
            groups.append([payload])
        else:
            group.append(payload)
    return groups


def location_payload(payloads, reference_id):
    reference = next(p for p in payloads if p["session_id"] == reference_id)
    laps = [{**lap, "id": p["session_id"] + ":" + str(lap["lap"]), "session_id": p["session_id"]}
            for p in payloads for lap in p["laps"]]
    good = sorted((l for l in laps if l["eligible"]), key=lambda l: (l["duration_ms"], l["id"]))
    a = next((l for l in good if l["session_id"] == reference_id), good[0] if good else None)
    # Prefer a compatible lap from a different recording; do not silently relax checks.
    b = next((l for l in good if a and l["session_id"] != a["session_id"] and pair_metrics(a, l)["eligible"]), None)
    if b is None:
        b = next((l for l in good if a and l["id"] != a["id"] and pair_metrics(a, l)["eligible"]), a)
    return {**{key: value for key, value in reference.items() if key != "common_start_source"}, "version": 2, "laps": laps,
            "sessions": [{"common_start_source": p.get("common_start_source"), "temperatures": p.get("temperatures", {}), **{k: p[k] for k in ("session_id", "date", "source_name", "eligible_count", "warning", "gap_threshold_ms", "rpm")},
                          "start_time": p.get("start_time", ""), "recording_sort_key": p.get("recording_sort_key", ""), "attributes": p.get("attributes", p.get("attrs", {})), "driver_display": p.get("driver_display", ""), "vehicle_display": p.get("vehicle_display", ""), "event_display": p.get("event_display", ""), "track_display": p.get("track_display", ""), "track": p.get("track", ""), "configuration": p.get("configuration", "")} for p in payloads],
            "defaults": [a["id"], b["id"]] if a else [None, None],
            "eligible_count": len(good), "full_lap_count": sum(p["full_lap_count"] for p in payloads)}


def write_comparison(summary, gps, output, rpm=None, on_progress=None, *, temperatures=None):
    payload = build_payload(summary, gps, rpm, on_progress=on_progress, temperatures=temperatures)
    from app_core.common_start import build_source
    payload["common_start_source"] = build_source(summary, gps, rpm, temperatures)
    write_payload(payload, output)
    return {"eligible_laps": payload["eligible_count"], "full_laps": payload["full_lap_count"],
            "defaults": payload["defaults"], "method": METHOD,
            "excluded": [{"lap": l["lap"], "reason": l["reason"]} for l in payload["laps"] if not l["eligible"]]}


def standalone_styles():
    theme = (WEB / 'depot.css').read_text(encoding='utf-8')
    logo = base64.b64encode((WEB / 'phasta-logo.png').read_bytes()).decode('ascii')
    theme = theme.replace('url("phasta-logo.png")', f'url("data:image/png;base64,{logo}")')
    for font in (WEB / 'fonts').glob('*.ttf'):
        encoded = base64.b64encode(font.read_bytes()).decode('ascii')
        theme = theme.replace(f'url("fonts/{font.name}")', f'url("data:font/ttf;base64,{encoded}")')
    license_text = (WEB / 'fonts/OFL.txt').read_text(encoding='utf-8')
    return (WEB / 'comparison.css').read_text(encoding='utf-8') + f'\n/* {license_text} */\n' + theme


def render_payload(payload, map_config=None, display_settings=None, *, back_to_index=True):
    """Standalone export never reads local secrets; a key requires explicit input."""
    map_config = map_config or {}
    preferences = display_settings if isinstance(display_settings, dict) else {}
    payload = {**payload, 'display_settings': {
        'language': 'ru' if preferences.get('language') == 'ru' else 'en',
        'smoothing': preferences['smoothing'] if valid_smoothing(preferences.get('smoothing')) else SMOOTHING_DEFAULT,
        'driving_zones': preferences.get('driving_zones') is not False,
        'follow_cursor': preferences.get('follow_cursor') is not False,
        'trajectory_colors': current_trajectory_colors(preferences['trajectory_colors']) if valid_trajectory_colors(preferences.get('trajectory_colors')) else list(TRAJECTORY_COLORS),
        'trajectory_width': preferences['trajectory_width'] if valid_trajectory_width(preferences.get('trajectory_width')) else 2,
        'chart_line_width': preferences['chart_line_width'] if valid_chart_line_width(preferences.get('chart_line_width')) else CHART_LINE_WIDTH_DEFAULT}}
    layout = preferences.get('chart_layout')
    if layout and valid_chart_layout(layout):
        payload['display_settings']['chart_layout'] = layout
    if valid_map_split(preferences.get('map_split')):
        payload['display_settings']['map_split'] = preferences['map_split']
    template = (WEB / "comparison.html").read_text(encoding="utf-8")
    if not back_to_index:
        template = template.replace('id="backLink"', 'id="backLink" hidden')
    replacements = {"TITLE": html.escape(str(payload["track"])), "PAYLOAD": safe_json(payload),
                    "CSS": standalone_styles(),
                    "MASTHEAD": '<div class="masthead"><div class="masthead-inner"><span class="brand"><span class="brand-mark" aria-hidden="true"></span>Phasta</span></div></div>',
                    "JS": (WEB / "comparison.js").read_text(encoding="utf-8"),
                    "COMMON_START_JS": (WEB / "common-start.js").read_text(encoding="utf-8"),
                    "MAP_CONFIG": safe_json(map_config),
                    "I18N_JS": (WEB / "i18n.js").read_text(encoding="utf-8"),
                    "VIEWER_I18N_JS": (WEB / "i18n-viewer.js").read_text(encoding="utf-8"),
                    "TILES_JS": (WEB / "map-tiles.js").read_text(encoding="utf-8")}
    # Single pass: data containing template tokens cannot become HTML/code.
    import re
    document = re.sub(r"@@(TITLE|PAYLOAD|CSS|JS|COMMON_START_JS|MAP_CONFIG|TILES_JS|I18N_JS|VIEWER_I18N_JS|MASTHEAD)@@", lambda m: replacements[m[1]], template)
    return document


def write_payload(payload, output, map_config=None):
    (output / "compare.html").write_text(render_payload(payload, map_config), encoding="utf-8")

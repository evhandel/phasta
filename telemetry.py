#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""Local libxrk adapter: validated laps/GPS exports and static previews.

No binary telemetry parser here. Originals are never modified. RPM is detected
from each recording's signal, as are external temperature channels.
"""
import argparse
import contextlib
import csv
import hashlib
import html
import importlib.metadata
import io
import json
import os
from pathlib import Path
import tempfile
import warnings

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
# Reproducible backend: do not silently select the preview Rust implementation.
from libxrk.aim_xrk import aim_xrk
from libxrk import ChannelMetadata

from mychron import inflate_file
from comparison import write_comparison, build_payload, group_locations, location_payload, write_payload
from rpm import extract_rpm
from temperatures import extract_temperatures, load_temperatures, lap_temperature_ranges

ROOT = Path(__file__).resolve().parent
GPS_CHANNELS = {
    "GPS Latitude": ("latitude_deg", "deg"),
    "GPS Longitude": ("longitude_deg", "deg"),
    "GPS Speed": ("speed_m_s", "m/s"),
    "GPS_Fix": ("fix_type", ""),
    "GPS_Satellites": ("satellites", ""),
    "GPS_Position_Accuracy": ("position_accuracy_m", "m"),
    "GPS_Velocity_Accuracy": ("velocity_accuracy_m_s", "m/s"),
}


def write_json(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8")


def time_text(milliseconds):
    if milliseconds is None:
        return "—"
    minutes, remainder = divmod(int(milliseconds), 60000)
    return f"{minutes}:{remainder / 1000:06.3f}"


def read_log(source, output, on_progress=None):
    """Validate compressed stream before giving it to libxrk's permissive reader."""
    captured = io.StringIO()
    with tempfile.TemporaryDirectory() as tmp, contextlib.redirect_stdout(captured), contextlib.redirect_stderr(captured), warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        parse_path = source
        if source.suffix.lower() in (".xrz", ".hrz"):
            parse_path = Path(tmp) / "validated.xrk"
            inflate_file(source, parse_path)
        elif source.suffix.lower() != ".xrk":
            raise ValueError("Поддерживаются .xrk, .xrz и .hrz")
        if on_progress:
            on_progress(.05)
        log = aim_xrk(str(parse_path), progress=(
            lambda done, total: on_progress(.05 + .85 * done / total)
        ) if on_progress else None)
        if on_progress:
            on_progress(1)
    diagnostics = captured.getvalue().splitlines() + [f"{w.category.__name__}: {w.message}" for w in caught]
    (output / "parser.log").write_text("\n".join(diagnostics) + "\n", encoding="utf-8")
    return log, diagnostics


def extract_gps(log):
    arrays = {}
    times = None
    for name, (column, units) in GPS_CHANNELS.items():
        table = log.channels.get(name)
        if table is None:
            if name in ("GPS Latitude", "GPS Longitude", "GPS Speed"):
                raise ValueError(f"Отсутствует канал {name}")
            continue
        meta = ChannelMetadata.from_channel_table(table)
        if meta.units != units:
            raise ValueError(f"Неизвестные единицы {name}: {meta.units!r}; ожидались {units!r}")
        t = table["timecodes"].to_numpy()
        if times is None:
            times = t
        elif not np.array_equal(times, t):
            raise ValueError(f"Временная сетка {name} отличается; автоматическая интерполяция не применяется")
        arrays[column] = table[name].to_numpy()
    if times is None or len(times) < 2:
        raise ValueError("Недостаточно GPS-отсчётов")
    arrays["time_ms"] = times
    arrays["speed_kmh"] = arrays["speed_m_s"] * 3.6
    return arrays


def quality_flags(gps):
    """Conservative display policy, not an attempted repair of source records."""
    t = gps["time_ms"]
    lat, lon, speed = (gps[key] for key in ("latitude_deg", "longitude_deg", "speed_m_s"))
    flags = np.zeros(len(t), dtype=np.uint16)
    flags[~(np.isfinite(lat) & np.isfinite(lon) & np.isfinite(speed))] |= 1
    flags[(np.abs(lat) > 90) | (np.abs(lon) > 180) | (speed < 0)] |= 2
    if "fix_type" in gps:
        # Only type 3 has been validated on these sessions. Other types are
        # retained but excluded until their behavior is checked separately.
        flags[gps["fix_type"] != 3] |= 4
    flags[np.r_[False, np.diff(t) <= 0]] |= 8
    # A local kart session cannot move >5 km from its median location. This
    # heuristic is reported explicitly and never deletes or rewrites samples.
    finite = np.isfinite(lat) & np.isfinite(lon) & (np.abs(lat) <= 90) & (np.abs(lon) <= 180)
    if finite.any():
        midlat, midlon = np.median(lat[finite]), np.median(lon[finite])
        north = np.radians(lat - midlat) * 6371000
        east = np.radians(lon - midlon) * 6371000 * np.cos(np.radians(midlat))
        flags[np.hypot(north, east) > 5000] |= 16
    return flags


FLAG_NAMES = {1: "nonfinite_value", 2: "invalid_range", 4: "unvalidated_fix_type",
              8: "nonincreasing_time", 16: "over_5km_from_session_median"}


def laps_and_validation(table, listing):
    laps = []
    previous_end = None
    for row in table.to_pylist():
        start, end = int(row["start_time"]), int(row["end_time"])
        if end <= start or (previous_end is not None and start < previous_end):
            raise ValueError("Некорректные или перекрывающиеся границы кругов")
        previous_end = end
        laps.append({"lap": int(row["num"]) + 1, "parser_index": int(row["num"]),
                     "type": row.get("lap_type", "unknown"), "start_ms": start,
                     "end_ms": end, "duration_ms": end - start, "time": time_text(end - start)})
    full = [lap for lap in laps if lap["type"] == "full"]
    best = min(full, key=lambda lap: lap["duration_ms"]) if full else None
    checks = {}
    if listing:
        checks["lap_count_matches"] = len(laps) == int(listing["nlap"])
        if listing.get("best"):
            checks["best_time_matches_ms"] = best is not None and best["duration_ms"] == int(listing["best"])
        if listing.get("nbest"):
            checks["best_index_matches"] = best is not None and best["lap"] == int(listing["nbest"])
    return laps, best, checks


def assign_laps(times, laps):
    """Half-open intervals: a boundary sample belongs to the following lap."""
    assigned = np.full(len(times), -1, dtype=np.int32)
    for lap in laps:
        mask = (times >= lap["start_ms"]) & (times < lap["end_ms"])
        assigned[mask] = lap["lap"]
    return assigned


def load_manifest(source, digest):
    candidates = [source.parent.parent / (source.name + ".json")]
    if source.suffix.lower() == ".xrk":
        candidates += [source.parent.parent / (source.stem + ext + ".json") for ext in (".xrz", ".hrz")]
    for candidate in candidates:
        if candidate.exists():
            manifest = json.loads(candidate.read_text())
            original = manifest.get("original", {})
            derived = manifest.get("xrk", {})
            if digest not in (original.get("sha256"), derived.get("sha256")):
                raise ValueError(f"SHA-256 не совпадает с манифестом {candidate}")
            return manifest
    return {}


def plot_session(summary, gps, laps, flags, output, lap_number=None, rpm=None):
    cache = Path.home() / "Library" / "Caches" / "org.local.lapscope"
    os.environ.setdefault("MPLCONFIGDIR", str(cache / "matplotlib"))
    os.environ.setdefault("XDG_CACHE_HOME", str(cache))
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    from matplotlib.collections import LineCollection

    best = summary["best_full_lap"]
    chosen = next((lap for lap in laps if lap["lap"] == lap_number), None) if lap_number else best
    if chosen is None:
        raise ValueError("Нет выбранного или полного круга для графика")
    t = gps["time_ms"]
    selected = (t >= chosen["start_ms"]) & (t < chosen["end_ms"])
    indexes = np.flatnonzero(selected)
    if len(indexes) < 2:
        raise ValueError("Недостаточно GPS на выбранном круге")
    valid = flags[indexes] == 0
    if np.count_nonzero(valid) < 2:
        raise ValueError("На выбранном круге нет достоверных GPS-отсчётов")
    lat, lon = gps["latitude_deg"][indexes], gps["longitude_deg"][indexes]
    lat0, lon0 = np.median(lat[valid]), np.median(lon[valid])
    north = np.radians(lat - lat0) * 6371000
    east = np.radians(lon - lon0) * 6371000 * np.cos(np.radians(lat0))
    speed = gps["speed_kmh"][indexes]
    elapsed = (t[indexes] - chosen["start_ms"]) / 1000
    gaps = np.diff(t[indexes]) > summary["quality"]["gap_threshold_ms"]
    pair_ok = valid[:-1] & valid[1:] & ~gaps
    points = np.column_stack([east, north])
    segments = np.stack([points[:-1], points[1:]], axis=1)[pair_ok]
    if not len(segments):
        raise ValueError("Нет непрерывных GPS-отрезков для графика")
    plt.rcParams.update({"font.family": "DejaVu Sans", "font.size": 10,
                         "axes.spines.top": False, "axes.spines.right": False})
    has_rpm = rpm is not None and summary.get("rpm", {}).get("available", False)
    fig = plt.figure(figsize=(14, 10 if has_rpm else 8), facecolor="#f7f8fa", layout="constrained")
    grid = fig.add_gridspec(3 if has_rpm else 2, 2, width_ratios=[1, 1.3])
    ax_map = fig.add_subplot(grid[:, 0])
    ax_speed = fig.add_subplot(grid[0, 1])
    ax_laps = fig.add_subplot(grid[-1, 1])
    axes = [ax_map, ax_speed, ax_laps]
    if has_rpm:
        ax_rpm = fig.add_subplot(grid[1, 1], sharex=ax_speed)
        rt, rv = rpm["time_ms"], rpm["rpm"]
        ok = rpm["valid_for_analysis"] & (rpm["quality_flags"] == 0)
        keep = (rt[:-1] >= chosen["start_ms"]) & (rt[1:] <= chosen["end_ms"]) & ok[:-1] & ok[1:]
        keep &= (np.diff(rt) > 0) & (np.diff(rt) <= summary["rpm"]["gap_threshold_ms"])
        # Steps preserve recorded values; invalid intervals remain gaps.
        x0 = (rt[:-1][keep] - chosen["start_ms"]) / 1000
        x1 = (rt[1:][keep] - chosen["start_ms"]) / 1000
        y0, y1 = rv[:-1][keep], rv[1:][keep]
        segments_rpm = np.stack([np.column_stack([x0, y0]), np.column_stack([x1, y0]), np.column_stack([x1, y1])], axis=1)
        ax_rpm.add_collection(LineCollection(segments_rpm, colors="#b85e24", linewidth=1.3))
        ax_rpm.autoscale(); ax_rpm.set_ylim(bottom=0)
        ax_rpm.set_title("Обороты двигателя · исходные отсчёты", loc="left", fontweight="bold")
        ax_rpm.set_xlabel("От начала круга, с"); ax_rpm.set_ylabel("об/мин")
        if not keep.any():
            ax_rpm.text(.5, .5, "Нет RPM на выбранном круге", transform=ax_rpm.transAxes, ha="center")
        axes.append(ax_rpm)
    line = LineCollection(segments, cmap="viridis", linewidth=3)
    line.set_array(((speed[:-1] + speed[1:]) / 2)[pair_ok])
    ax_map.add_collection(line)
    ax_map.autoscale()
    ax_map.set_aspect("equal", adjustable="datalim")
    ax_map.set_title(f"GPS · круг {chosen['lap']} · {chosen['time']}", loc="left", fontweight="bold")
    ax_map.set_xlabel("Восток, м"); ax_map.set_ylabel("Север, м")
    first = np.flatnonzero(valid)[0]
    ax_map.scatter([east[first]], [north[first]], color="#e7474f", s=55, zorder=5)
    ax_map.annotate("Начало", (east[first], north[first]), xytext=(8, 8), textcoords="offset points", fontsize=9)
    fig.colorbar(line, ax=ax_map, location="bottom", label="GPS-скорость, км/ч", shrink=0.85)
    # Separate segments ensure no line is drawn across rejected records/gaps.
    speed_points = np.column_stack([elapsed, speed])
    speed_segments = np.stack([speed_points[:-1], speed_points[1:]], axis=1)[pair_ok]
    ax_speed.add_collection(LineCollection(speed_segments, colors="#126c78", linewidth=1.7))
    ax_speed.autoscale()
    ax_speed.set_title("Скорость по времени круга", loc="left", fontweight="bold")
    ax_speed.set_xlabel("От начала круга, с"); ax_speed.set_ylabel("км/ч")
    full = [lap for lap in laps if lap["type"] == "full"]
    if full:
        ax_laps.plot([lap["lap"] for lap in full], [lap["duration_ms"] / 1000 for lap in full],
                     "o-", color="#83929c", markersize=4, linewidth=1)
    if best:
        ax_laps.scatter(best["lap"], best["duration_ms"] / 1000, color="#126c78", s=75, zorder=3)
        ax_laps.set_title(f"Полные круги · лучший №{best['lap']}: {best['time']}", loc="left", fontweight="bold")
    ax_laps.set_xlabel("Номер в списке прибора"); ax_laps.set_ylabel("Время, с")
    for ax in axes:
        ax.set_facecolor("white"); ax.grid(alpha=0.16)
    quality = summary["quality"]
    fig.suptitle(f"{summary['track']}  /  {summary['source_name']}  /  {summary['date']}\n"
                 f"GPS {quality['nominal_hz']:g} Гц · исключено {quality['rejected_samples']} отсч. · "
                 + (f"RPM {summary['rpm']['nominal_hz']:g} Гц" if has_rpm else "RPM недоступен"), fontsize=15, fontweight="bold")
    fig.savefig(output / "preview.png", dpi=150)
    plt.close(fig)
    return chosen["lap"]


# analyze() stages and their shares of the overall 0..1 scale, measured on 1-8 MB recordings
# (see docs/LOCAL_APP.md, "Ход анализа"). They only affect progress, not results.
ANALYZE_STAGES = {
    "read": (0, .22),       # SHA-256, XRZ/HRZ unpacking and libxrk parsing
    "channels": (.22, .24),  # GPS, RPM, temperatures, laps and validation against the device list
    "export": (.24, .46),    # laps.csv, gps.parquet/csv, rpm and temperatures
    "preview": (.46, .90),   # track outline preview.png (matplotlib import and rendering)
    "laps": (.90, 1),        # lap data for the viewer (compare.html)
}


def analyze(source, destination, lap_number=None, include_rpm=None, manifest=None, on_progress=None, on_stage=None):
    # include_rpm is accepted for older callers; RPM detection is always automatic.
    report = on_progress or (lambda value: None)

    def stage(name, fraction=0.0):
        """Start of a stage: name goes to on_stage, share to on_progress; returns the in-stage progress callback."""
        start, end = ANALYZE_STAGES[name]
        within = lambda value: report(start + (end - start) * min(1, max(0, value)))
        within(fraction)
        if on_stage:
            on_stage(name)  # after the value: the stage change is written together with it
        return within

    read = stage("read")
    source = source.resolve()
    digest = hashlib.sha256(source.read_bytes()).hexdigest()
    output = destination / f"{source.stem}-{digest[:10]}"
    output.mkdir(parents=True, exist_ok=True)
    manifest = load_manifest(source, digest) if manifest is None else manifest
    listing = manifest.get("listing", {})
    read(.05)
    log, diagnostics = read_log(source, output, on_progress=(
        lambda value: read(.05 + .95 * value)) if on_progress else None)
    channels = stage("channels")
    rpm, rpm_info = extract_rpm(log)
    temperatures, temperature_info = extract_temperatures(log)
    channels(.5)
    if not rpm_info["available"]:
        rpm = None
    gps = extract_gps(log)
    flags = quality_flags(gps)
    valid = flags == 0
    if np.count_nonzero(valid) < 2:
        raise ValueError("Недостаточно валидных GPS-отсчётов")
    laps, best, checks = laps_and_validation(log.laps, listing)
    for lap in laps:
        ranges = lap_temperature_ranges(temperatures, lap)
        if ranges:
            lap["temperature_ranges"] = ranges
    gps["lap"] = assign_laps(gps["time_ms"], laps)
    gps["quality_flags"] = flags
    gps["valid_for_analysis"] = valid
    positive_dt = np.diff(gps["time_ms"])
    positive_dt = positive_dt[positive_dt > 0]
    if not len(positive_dt):
        raise ValueError("GPS-время не увеличивается")
    median_dt = float(np.median(positive_dt))
    gap_threshold = max(200.0, median_dt * 3)
    rejected = [{"sample_index": int(i), "time_ms": int(gps["time_ms"][i]),
                 "reasons": [name for bit, name in FLAG_NAMES.items() if int(flags[i]) & bit]}
                for i in np.flatnonzero(~valid)]
    quality = {"samples": len(flags), "valid_samples": int(np.count_nonzero(valid)),
               "rejected_samples": len(rejected), "nominal_hz": 1000 / median_dt,
               "median_interval_ms": median_dt, "max_interval_ms": int(positive_dt.max()),
               "gap_threshold_ms": gap_threshold, "large_gaps": int(np.count_nonzero(positive_dt > gap_threshold)),
               "rejected": rejected, "policy": FLAG_NAMES}
    temperature_names = {temperature_info[key]["source_name"] for key in temperatures}
    inventory = [{"name": name, "units": ChannelMetadata.from_channel_table(table).units,
                  "samples": table.num_rows, "exported": name in GPS_CHANNELS or (name == "RPM" and rpm is not None) or name in temperature_names}
                 for name, table in log.channels.items()]
    summary = {"source": str(source), "source_name": source.name, "sha256": digest,
               "parser": {"name": "libxrk", "version": importlib.metadata.version("libxrk"), "backend": "cython"},
               "track": log.metadata.get("Venue") or listing.get("track_name") or "Без названия",
               "date": listing.get("date") or log.metadata.get("Log Date", ""),
               "metadata": log.metadata, "listing": listing, "lap_count": len(laps),
               "device_model": manifest.get("user_reported_device") or log.metadata.get("Logger Model"),
               "device_model_source": "user" if manifest.get("user_reported_device") else "parser",
               "full_lap_count": sum(lap["type"] == "full" for lap in laps), "best_full_lap": best,
               "validation": checks, "validation_passed": all(checks.values()) if checks else None,
               "max_gps_speed_kmh": float(np.max(gps["speed_kmh"][valid])),
               "quality": quality, "laps": laps, "channels": inventory,
               "rpm": rpm_info, "temperatures": temperature_info,
               "excluded_sensors": {"RPM": rpm_info["reason"]} if not rpm_info["available"] else {},
               "parser_diagnostics": diagnostics,
               "notes": ["Типы out/in определены эвристиками libxrk; не включены в поиск лучшего полного круга.",
                         "Номер круга = индекс libxrk + 1; на этих файлах сверяется с nbest из списка.",
                         "GPS Speed вычислен libxrk из вектора скорости GPS; переведён из м/с в км/ч.",
                         "Некорректные GPS-отсчёты сохранены с флагами; на графике разрывы не соединяются.",
                         "Времена каналов и кругов — миллисекунды относительно начала записи, по libxrk."]}
    if listing.get("test_dur") and laps:
        summary["session_end_difference_ms"] = laps[-1]["end_ms"] - int(listing["test_dur"])
    export = stage("export")
    with (output / "laps.csv").open("w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, extrasaction="ignore", fieldnames=["lap", "parser_index", "type", "start_ms", "end_ms", "duration_ms", "time"])
        writer.writeheader(); writer.writerows(laps)
    columns = ["time_ms", "lap", "latitude_deg", "longitude_deg", "speed_m_s", "speed_kmh",
               "fix_type", "satellites", "position_accuracy_m", "velocity_accuracy_m_s",
               "quality_flags", "valid_for_analysis"]
    columns = [name for name in columns if name in gps]
    pq.write_table(pa.table({name: gps[name] for name in columns}), output / "gps.parquet")
    export(.2)
    with (output / "gps.csv").open("w", newline="", encoding="utf-8") as f:
        writer = csv.writer(f); writer.writerow(columns)
        writer.writerows(zip(*(gps[name] for name in columns)))
    export(.7)
    if rpm is not None:
        rpm["lap"] = assign_laps(rpm["time_ms"], laps)
        pq.write_table(pa.table(rpm), output / "rpm.parquet")
        with (output / "rpm.csv").open("w", newline="", encoding="utf-8") as f:
            writer = csv.writer(f); writer.writerow(rpm.keys()); writer.writerows(zip(*rpm.values()))
    else:
        for name in ("rpm.csv", "rpm.parquet"):
            (output / name).unlink(missing_ok=True)
    # Re-analysis of a CLI destination must not retain old sensor exports.
    for path in output.glob("temperature_*.parquet"):
        path.unlink()
    for key, channel in temperatures.items():
        channel["lap"] = assign_laps(channel["time_ms"], laps)
        pq.write_table(pa.table(channel), output / (key + ".parquet"))
    write_json(output / "summary.json", summary)
    stage("preview")
    summary["preview_lap"] = plot_session(summary, gps, laps, flags, output, lap_number, rpm)
    comparison_progress = stage("laps")
    try:
        summary["comparison"] = write_comparison(summary, gps, output, rpm, temperatures=temperatures,
                                                on_progress=lambda value: comparison_progress(.9 * value))
    except Exception as exc:
        # Comparison is an additional view; preserve valid exports and preview.
        summary["comparison"] = {"error": f"{type(exc).__name__}: {exc}"}
        (output / "compare.html").unlink(missing_ok=True)
    write_json(output / "summary.json", summary)
    report(1)
    return output, summary


def report(destination, results, errors):
    esc = lambda value: html.escape(str(value), quote=True)
    payloads, folders = [], {}
    for folder, s in results:
        if "error" in s.get("comparison", {}):
            continue
        gps = {k: np.asarray(v) for k, v in pq.read_table(folder / "gps.parquet").to_pydict().items()}
        rpm = ({k: np.asarray(v) for k, v in pq.read_table(folder / "rpm.parquet").to_pydict().items()}
               if s.get("rpm", {}).get("available") and (folder / "rpm.parquet").exists() else None)
        from app_core.common_start import build_source
        temperatures = load_temperatures(folder, s)
        payload = build_payload(s, gps, rpm, temperatures=temperatures)
        payload["common_start_source"] = build_source(s, gps, rpm, temperatures)
        payloads.append(payload)
        folders[payload["session_id"]] = folder
    location_sizes = {}
    for group in group_locations(payloads):
        for p in group:
            folder = folders[p["session_id"]]
            write_payload(location_payload(group, p["session_id"]), folder)
            location_sizes[folder.name] = len(group)
    cards = []
    table_rows = []
    for folder, s in results:
        rel = folder.name
        best = s["best_full_lap"]
        best_text = best["time"] if best else "—"
        status = "совпало" if s["validation_passed"] else "есть расхождения" if s["validation_passed"] is False else "нет списка для сверки"
        table_rows.append(f"<tr><td><a href='#{esc(rel)}'>{esc(s['source_name'])}</a></td><td>{esc(s['track'])}</td><td>{s['lap_count']} / {s['full_lap_count']}</td><td>{best_text}</td><td>{status}</td></tr>")
        lap_rows = "".join(f"<tr><td>{lap['lap']}</td><td>{esc(lap['type'])}</td><td>{lap['time']}</td></tr>" for lap in s["laps"])
        comparison = s.get("comparison", {})
        rpm_info = s.get("rpm", {})
        rpm_note = (f"RPM {rpm_info['nominal_hz']:g} Гц · максимум {rpm_info['max_rpm']:,.0f} об/мин"
                    if rpm_info.get("available") else "RPM недоступен")
        rpm_links = (f" · <a href='{esc(rel)}/rpm.csv'>RPM CSV</a> · <a href='{esc(rel)}/rpm.parquet'>RPM Parquet</a>"
                     if (folder / "rpm.parquet").exists() else "")
        compare_link = (f"<p>Сравнение недоступно: {esc(comparison['error'])}</p>" if "error" in comparison else
                        f"<p><a class='compare' href='{esc(rel)}/compare.html'>Сравнить круги →</a> · "
                        f"{comparison.get('eligible_laps', 0)} полных кругов в этом заезде · "
                        f"заездов этой локации для сравнения: {location_sizes.get(rel, 1)}</p>")
        cards.append(f"<article id='{esc(rel)}'><h2>{esc(s['track'])} · {esc(s['source_name'])}</h2>"
                     f"<p>{esc(s['date'])} · GPS {s['quality']['nominal_hz']:g} Гц · максимум {s['max_gps_speed_kmh']:.1f} км/ч · "
                     f"исключено GPS-точек: {s['quality']['rejected_samples']} · {esc(rpm_note)}"
                     f"{(' · ' + esc(s['device_model'])) if s.get('device_model') else ''}</p>"
                     + compare_link +
                     f"<a href='{esc(rel)}/preview.png'><img src='{esc(rel)}/preview.png' alt='Траектория, скорость и времена кругов'></a>"
                     f"<p><a href='{esc(rel)}/laps.csv'>Круги CSV</a> · <a href='{esc(rel)}/gps.csv'>GPS CSV</a> · "
                     f"<a href='{esc(rel)}/gps.parquet'>GPS Parquet</a> · <a href='{esc(rel)}/summary.json'>Проверки JSON</a> · "
                     f"<a href='{esc(rel)}/parser.log'>Журнал парсера</a>{rpm_links}</p>"
                     f"<details><summary>Все круги</summary><table><tr><th>№</th><th>Тип libxrk</th><th>Время</th></tr>{lap_rows}</table></details></article>")
    error_html = "".join(f"<p>{esc(e['file'])}: {esc(e['error'])}</p>" for e in errors)
    document = """<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Phasta · Проверка телеметрии MyChron</title><style>
body{font:16px/1.6 -apple-system,BlinkMacSystemFont,sans-serif;background:#f4f6f8;color:#152d3b;max-width:1200px;margin:auto;padding:36px}h1{font-size:36px;line-height:1.2}h2{font-size:24px}a{color:#116c79}article{background:white;padding:24px;margin:28px 0;border-radius:16px}img{width:100%;height:auto}table{border-collapse:collapse;width:100%;margin:16px 0}th,td{text-align:left;padding:10px;border-bottom:1px solid #dde4e8}summary{cursor:pointer}header p{max-width:900px}.note{background:#e6eef2;padding:18px;border-radius:10px}</style>
<header><p>PHASTA / ЛОКАЛЬНЫЙ ОТЧЁТ</p><h1>Круги, GPS, скорость и обороты</h1>
<p>Локальные файлы MyChron, прочитанные libxrk 0.13.0. RPM определяется автоматически и показан для записей с пригодным сигналом. Внешние температуры автоматически включаются в анализ кругов при наличии пригодного сигнала.</p>
<p class="note">В таблице: все интервалы / полные круги. Out и in — классификация парсера; они не участвуют в выборе лучшего круга.
Сверяем число интервалов, номер и время лучшего круга со списком прибора. Это не сверка с Race Studio.
Аномальные GPS-записи остаются в экспорте с флагами и исключаются из графиков. Предупреждения о неизвестных единицах других каналов сохранены в журнале.</p></header>
<table><tr><th>Файл</th><th>Трасса</th><th>Все / полные</th><th>Лучший</th><th>Сверка</th></tr>""" + "".join(table_rows) + "</table>" + error_html + "".join(cards) + "</html>"
    (destination / "index.html").write_text(document, encoding="utf-8")
    write_json(destination / "validation.json", {"sessions": [{"file": s["source_name"], "folder": p.name,
        "checks": s["validation"], "quality": s["quality"]} for p, s in results], "errors": errors})


def find_downloads():
    sources = []
    seen = set()
    for path in sorted((ROOT / "runs").glob("*/downloads/*")):
        if path.suffix.lower() not in (".xrz", ".hrz", ".xrk"):
            continue
        if path.suffix.lower() == ".xrk" and any(path.with_suffix(ext).exists() for ext in (".xrz", ".hrz")):
            continue
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        if digest not in seen:
            sources.append(path); seen.add(digest)
    return sources


def main(argv=None):
    parser = argparse.ArgumentParser(description="Чтение локальных заездов через libxrk: круги/GPS/скорость")
    parser.add_argument("files", nargs="*", type=Path)
    parser.add_argument("--all", action="store_true", help="все скачанные оригиналы из runs/")
    parser.add_argument("--output", type=Path, default=ROOT / "analysis")
    parser.add_argument("--lap", type=int, help="номер круга для графика; по умолчанию лучший полный")
    parser.add_argument("--rpm", action="store_true", help="совместимость со старыми командами; RPM всегда определяется автоматически")
    args = parser.parse_args(argv)
    if args.all and args.files:
        parser.error("Укажи --all или пути к файлам")
    sources = find_downloads() if args.all else args.files
    if not sources:
        parser.error("Укажи файл или --all")
    if args.lap is not None and (args.lap < 1 or len(sources) != 1):
        parser.error("--lap применяется к одному файлу; номера начинаются с 1")
    destination = args.output.resolve()
    destination.mkdir(parents=True, exist_ok=True)
    results, errors = [], []
    for source in sources:
        print(f"Читаю {source.name}…", flush=True)
        try:
            folder, summary = analyze(source, destination, args.lap)
            results.append((folder, summary))
            best = summary["best_full_lap"]
            print(f"  {summary['track']}: {summary['lap_count']} интервалов, "
                  f"лучший {best['time'] if best else '—'}, GPS {summary['quality']['nominal_hz']:g} Гц; "
                  f"исключено точек: {summary['quality']['rejected_samples']}")
            if summary["validation_passed"] is False:
                print("  ВНИМАНИЕ: есть расхождение со списком прибора; см. summary.json")
        except Exception as exc:
            errors.append({"file": str(source), "error": f"{type(exc).__name__}: {exc}"})
            print(f"  ОШИБКА: {exc}")
    report(destination, results, errors)
    print(f"Отчёт: {destination / 'index.html'}")
    return 1 if errors or any(s["validation_passed"] is False for _, s in results) else 0


if __name__ == "__main__":
    raise SystemExit(main())

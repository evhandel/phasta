"""Optional engine RPM, kept on its native clock and aligned without smoothing."""
import numpy as np
from libxrk import ChannelMetadata


def extract_rpm(log):
    """Inspect each recording for a usable signal, independent of sensor opt-ins."""
    table = log.channels.get("RPM")
    if table is None or not table.num_rows:
        return None, {"enabled": True, "available": False, "reason": "Канал RPM отсутствует или пуст"}
    meta = ChannelMetadata.from_channel_table(table)
    if meta.units != "rpm":
        return None, {"enabled": True, "available": False, "reason": f"Неизвестные единицы RPM: {meta.units!r}"}
    times = np.asarray(table["timecodes"].to_numpy(), dtype=float)
    values = np.asarray(table["RPM"].to_numpy(), dtype=float)
    flags = np.zeros(len(times), dtype=np.uint16)
    flags[~np.isfinite(values) | ~np.isfinite(times)] |= 1
    flags[values < 0] |= 2
    flags[np.r_[False, np.diff(times) <= 0]] |= 4
    monotonic = bool(np.isfinite(times).all() and np.all(np.diff(times) > 0))
    valid = flags == 0
    dt = np.diff(times); positive = dt[np.isfinite(dt) & (dt > 0)]
    median = float(np.median(positive)) if len(positive) else None
    threshold = max(200., 3 * median) if median else 200.
    available = bool(monotonic and np.count_nonzero(valid) >= 2 and np.any(values[valid] > 0))
    reason = "" if available else ("Время RPM не возрастает однозначно" if not monotonic else "Нет достаточного ненулевого сигнала RPM")
    info = {"enabled": True, "available": available, "reason": reason, "units": "rpm",
            "samples": len(values), "valid_samples": int(valid.sum()), "rejected_samples": int((~valid).sum()),
            "nominal_hz": 1000 / median if median else None, "gap_threshold_ms": threshold,
            "large_gaps": int(np.count_nonzero(dt > threshold)),
            "min_rpm": float(values[valid].min()) if valid.any() else None,
            "max_rpm": float(values[valid].max()) if valid.any() else None,
            "alignment": "previous_sample", "parser_interpolate": bool(meta.interpolate),
            "policy": {1: "nonfinite_value_or_time", 2: "negative_rpm", 4: "nonincreasing_time"}}
    return {"time_ms": times, "rpm": values, "quality_flags": flags, "valid_for_analysis": valid}, info


def sample_rpm(rpm, targets, gap_threshold_ms=200):
    """Hold previous sample, only inside supported valid intervals, never extrapolate.

    Every target has its own absolute recording timestamp, derived from the GPS
    distance-to-time curve. RPM and GPS need not have matching sample clocks.
    """
    values = np.asarray(rpm["rpm"])
    valid = np.asarray(rpm["valid_for_analysis"]) & (np.asarray(rpm["quality_flags"]) == 0) & np.isfinite(values) & (values >= 0)
    return sample_previous(rpm["time_ms"], values, valid, targets, gap_threshold_ms)


def sample_previous(times, values, valid, targets, gap_threshold_ms):
    """Align a native sensor clock without extrapolation or bridging bad intervals."""
    times, values, valid = np.asarray(times), np.asarray(values), np.asarray(valid)
    targets = np.asarray(targets)
    result = np.full(targets.shape, np.nan)
    if len(times) < 2 or not np.isfinite(times).all() or np.any(np.diff(times) <= 0):
        return result
    index = np.searchsorted(times, targets, side="right") - 1
    left = np.clip(index, 0, len(times) - 1); right = np.minimum(left + 1, len(times) - 1)
    exact = targets == times[left]
    supported = np.isfinite(targets) & (targets >= times[0]) & (targets <= times[-1]) & valid[left]
    supported &= exact | (valid[right] & (times[right] - times[left] <= gap_threshold_ms))
    result[supported] = values[left[supported]]
    # If the output grid jumps across a bad record or long source gap, break
    # the plotted line too instead of silently joining the surrounding points.
    broken = ~valid[1:] | ~valid[:-1] | (np.diff(times) > gap_threshold_ms)
    cumulative = np.r_[0, np.cumsum(broken)]
    if len(targets) > 1:
        crossed = cumulative[left[1:]] > cumulative[left[:-1]]
        result[1:][crossed] = np.nan
    return result

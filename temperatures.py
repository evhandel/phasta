"""Optional external temperature channels, automatically detected per recording."""
import hashlib
import re

import numpy as np
import pyarrow.parquet as pq
from libxrk import ChannelMetadata
from rpm import sample_previous

TEMPERATURE_ID = re.compile(r'temperature_[a-f0-9]{16}\Z')


def extract_temperatures(log):
    channels, metadata = {}, {}
    for name, table in log.channels.items():
        meta = ChannelMetadata.from_channel_table(table)
        # The logger's internal sensor is not an engine/water/exhaust sensor.
        if meta.function == 'Device Temperature' or name == 'Logger Temperature':
            continue
        if 'temperature' not in meta.function.lower() and not re.search(r'temp|\bEGT\b|\bCHT\b', name, re.I):
            continue
        key = 'temperature_' + hashlib.sha256((name + '\0' + meta.function).encode()).hexdigest()[:16]
        info = {'source_name': name, 'function': meta.function, 'source_units': meta.units,
                'units': 'C', 'available': False}
        metadata[key] = info
        if not table.num_rows:
            info['reason'] = 'empty_channel'
            continue
        conversions = {'C': (1, 0), '°C': (1, 0), 'F': (5 / 9, -32 * 5 / 9),
                       '°F': (5 / 9, -32 * 5 / 9), 'K': (1, -273.15)}
        if meta.units not in conversions:
            info['reason'] = 'unknown_units'
            continue
        scale, offset = conversions[meta.units]
        times = np.asarray(table['timecodes'].to_numpy(), dtype=float)
        values = np.asarray(table[name].to_numpy(), dtype=float) * scale + offset
        flags = np.zeros(len(times), dtype=np.uint16)
        flags[~np.isfinite(times) | ~np.isfinite(values)] |= 1
        # Broad sanity bounds, not the configurable display scale of the logger.
        flags[(values < -273.15) | (values > 2000)] |= 2
        flags[np.r_[False, np.diff(times) <= 0]] |= 4
        valid = flags == 0
        monotonic = bool(np.isfinite(times).all() and np.all(np.diff(times) > 0))
        dt = np.diff(times)
        positive = dt[np.isfinite(dt) & (dt > 0)]
        median = float(np.median(positive)) if len(positive) else None
        threshold = max(200., 3 * median) if median else 200.
        available = bool(monotonic and np.count_nonzero(valid) >= 2)
        info.update(available=available, reason='' if available else 'nonincreasing_time' if not monotonic else 'no_valid_signal',
                    samples=len(values), valid_samples=int(valid.sum()), rejected_samples=int((~valid).sum()),
                    nominal_hz=1000 / median if median else None, gap_threshold_ms=threshold,
                    large_gaps=int(np.count_nonzero(dt > threshold)),
                    min_c=float(values[valid].min()) if valid.any() else None,
                    max_c=float(values[valid].max()) if valid.any() else None,
                    alignment='previous_sample',
                    policy={1: 'nonfinite_value_or_time', 2: 'outside_temperature_range', 4: 'nonincreasing_time'})
        if available:
            channels[key] = {'time_ms': times, 'temperature_c': values,
                             'quality_flags': flags, 'valid_for_analysis': valid}
    return channels, metadata


def sample_temperature(channel, targets, gap_threshold_ms):
    values = np.asarray(channel['temperature_c'])
    valid = (np.asarray(channel['valid_for_analysis']) & (np.asarray(channel['quality_flags']) == 0)
             & np.isfinite(values) & (values >= -273.15) & (values <= 2000))
    return sample_previous(channel['time_ms'], values, valid, targets, gap_threshold_ms)


def load_temperatures(folder, summary):
    result = {}
    for key, info in summary.get('temperatures', {}).items():
        if TEMPERATURE_ID.fullmatch(key) and info.get('available'):
            table = pq.read_table(folder / (key + '.parquet'))
            result[key] = {name: table[name].to_numpy() for name in table.column_names}
    return result


def lap_temperature_ranges(channels, lap):
    """Extrema of valid native samples inside the official half-open lap interval."""
    result = {}
    for key, channel in channels.items():
        times, values = channel['time_ms'], channel['temperature_c']
        valid = (channel['valid_for_analysis'] & (channel['quality_flags'] == 0)
                 & np.isfinite(values) & (times >= lap['start_ms']) & (times < lap['end_ms']))
        if valid.any():
            result[key] = {'min_c': float(values[valid].min()), 'max_c': float(values[valid].max()),
                           'samples': int(valid.sum())}
    return result

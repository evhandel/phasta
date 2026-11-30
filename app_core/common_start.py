"""Minimal, read-only recording data for virtual laps in the shared viewer.

One source per session, loaded on demand or embedded once in an offline export.
No paths, original files, arbitrary metadata or user settings leave this module.
"""
import numpy as np


def _numbers(values):
    return [float(value) if np.isfinite(value) else None for value in values]


def build_source(summary, gps, rpm=None, temperatures=None):
    result = {
        'version': 1,
        'gap_threshold_ms': summary['quality']['gap_threshold_ms'],
        'laps': [{key: lap[key] for key in ('lap', 'type', 'start_ms', 'end_ms')}
                 for lap in summary['laps']],
        'gps': {key: _numbers(gps[key]) for key in
                ('time_ms', 'speed_m_s', 'latitude_deg', 'longitude_deg')},
        'channels': {},
    }
    result['gps']['valid'] = (np.asarray(gps['valid_for_analysis'], dtype=bool)
                              & (np.asarray(gps['quality_flags']) == 0)).tolist()
    channels = [('rpm', rpm, summary.get('rpm', {}), 'rpm', 0, float('inf'))]
    channels += [(key, channel, summary.get('temperatures', {}).get(key, {}), 'temperature_c', -273.15, 2000)
                 for key, channel in (temperatures or {}).items()]
    for key, channel, info, column, minimum, maximum in channels:
        if channel is None or not info.get('available'):
            continue
        values = np.asarray(channel[column], dtype=float)
        valid = (np.asarray(channel['valid_for_analysis'], dtype=bool)
                 & (np.asarray(channel['quality_flags']) == 0)
                 & np.isfinite(values) & (values >= minimum) & (values <= maximum))
        result['channels'][key] = {
            'time_ms': _numbers(channel['time_ms']),
            'values': [float(value) if ok else None for value, ok in zip(values, valid)],
            'gap_threshold_ms': info['gap_threshold_ms'],
        }
    return result


def read_source(folder):
    import json
    import pyarrow.parquet as pq
    from temperatures import load_temperatures

    def read(name):
        table = pq.read_table(folder / name)
        return {key: table[key].to_numpy() for key in table.column_names}

    summary = json.loads((folder / 'summary.json').read_text())
    return build_source(summary, read('gps.parquet'),
                        read('rpm.parquet') if (folder / 'rpm.parquet').exists() else None,
                        load_temperatures(folder, summary))

# SPDX-License-Identifier: GPL-3.0-or-later
"""Маркеры торможения по GPS — копия правил просмотрщика для редактора секторов.

Повторяет estimateAcceleration → drivingPhases → drivingEvents из web/comparison.js
(те же окна, пороги и гистерезис), чтобы маркеры в редакторе секторов совпадали с
маркерами «торможение / переход к разгону» в анализе круга. Это оценка по скорости
GPS, а не педаль и не акселерометр; на секторы и времена не влияет. Совпадение с JS
проверяет tests/test_driving_events.py.
"""
import math

GRAVITY = 9.80665
ENTER_G = .12
EXIT_G = .06
MINIMUM_MS = 350


def _finite(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _number(value):
    return float(value) if _finite(value) else math.nan


def longitudinal_g(lap):
    """Продольное ускорение (g) по окну ±200 мс; недостоверные точки — None."""
    t = [_number(v) for v in lap['time_ms']]
    speed = [_number(v) for v in lap['speed_kmh']]
    lat = [_number(v) for v in lap['latitude_deg']]
    lon = [_number(v) for v in lap['longitude_deg']]
    n = len(t)
    result = [None] * n

    def valid(i):
        return all(math.isfinite(v) for v in (t[i], speed[i], lat[i], lon[i])) and 0 <= speed[i] <= 220

    for i in range(1, n - 1):
        if not valid(i):
            continue
        lo, hi = i - 1, i + 1
        while lo > 0 and t[i] - t[lo] < 200:
            lo -= 1
        while hi < n - 1 and t[hi] - t[i] < 200:
            hi += 1
        if t[i] - t[lo] < 100 or t[hi] - t[i] < 100:
            continue
        if any(not valid(j) or (j > lo and (t[j] <= t[j - 1] or t[j] - t[j - 1] > 500)) for j in range(lo, hi + 1)):
            continue
        dt = (t[hi] - t[lo]) / 1000
        along = (speed[hi] - speed[lo]) / 3.6 / dt / GRAVITY
        if abs(along) <= 4:
            result[i] = along
    return result


def _phases(lap, values):
    times = [_number(v) for v in lap['time_ms']]
    speed = [_number(v) for v in lap['speed_kmh']]
    phases = []
    state = {'kind': 0, 'start': -1, 'segment': 0}

    def finish(end):
        if state['start'] >= 0 and times[end] - times[state['start']] >= MINIMUM_MS:
            phases.append({'kind': state['kind'], 'start': state['start'], 'end': end, 'segment': state['segment']})
        state['start'] = -1

    for i, value in enumerate(values):
        value = math.nan if value is None else value
        valid = (math.isfinite(value) and abs(value) <= 4 and math.isfinite(times[i])
                 and math.isfinite(speed[i]) and speed[i] >= 10)
        if not valid or (i and (times[i] <= times[i - 1] or times[i] - times[i - 1] > 500)):
            finish(i - 1)
            state['segment'] += 1
            state['kind'] = 0
            if not valid:
                continue
        kind = state['kind']
        if kind and value * kind >= EXIT_G:
            following = kind
        else:
            following = 1 if value >= ENTER_G else -1 if value <= -ENTER_G else 0
        if following != kind or state['start'] < 0:
            finish(i - 1)
            state['kind'] = following
            state['start'] = i
    finish(len(times) - 1)
    return phases


def driving_events(lap):
    """События круга: braking — начало замедления после разгона, pickup — переход к разгону."""
    events, previous, last_motion = [], None, None
    for phase in _phases(lap, longitudinal_g(lap)):
        if previous is not None and previous['segment'] != phase['segment']:
            previous, last_motion = None, None
        braking = phase['kind'] == -1 and last_motion == 1
        pickup = phase['kind'] == 1 and previous is not None and previous['kind'] != 1
        if braking or pickup:
            events.append({'kind': 'braking' if braking else 'pickup', 'index': phase['start'],
                           'time_ms': lap['time_ms'][phase['start']]})
        if phase['kind']:
            last_motion = phase['kind']
        previous = phase
    return events

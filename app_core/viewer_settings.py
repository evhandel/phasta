"""Shared validation for chart preferences stored locally and embedded in HTML."""
import math
import re

CHART_IDS = ('delta', 'speed', 'longitudinal', 'lateral', 'rpm')
TRAJECTORY_COLORS = ['#71d083', '#f07474', '#6ca8ff', '#f2d35e']


def valid_trajectory_colors(value):
    return (isinstance(value, list) and len(value) == 4
            and all(isinstance(color, str) and re.fullmatch(r'#[0-9a-fA-F]{6}', color) for color in value))


def valid_trajectory_width(value):
    return (type(value) in (int, float) and math.isfinite(value)
            and .5 <= value <= 6 and value * 2 == round(value * 2))


def valid_smoothing(points):
    return type(points) is int and 1 <= points <= 8


def valid_chart_layout(layout):
    if not isinstance(layout, list) or len(layout) > len(CHART_IDS):
        return False
    seen = set()
    for row in layout:
        if not isinstance(row, dict) or row.keys() not in ({'id', 'visible'}, {'id', 'visible', 'height'}):
            return False
        chart = row['id']
        if chart not in CHART_IDS or chart in seen or type(row['visible']) is not bool:
            return False
        if 'height' in row and (type(row['height']) is not int or not 80 <= row['height'] <= 900):
            return False
        seen.add(chart)
    return True


def valid_map_split(value):
    return (isinstance(value, dict) and value.keys() == {'visible', 'width', 'height'}
            and type(value['visible']) is bool
            and type(value['width']) in (int, float) and 25 <= value['width'] <= 65
            and type(value['height']) in (int, float) and 160 <= value['height'] <= 640)

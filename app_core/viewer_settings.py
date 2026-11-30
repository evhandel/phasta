"""Shared validation for chart preferences stored locally and embedded in HTML."""
import math
import re

CHART_IDS = ('delta', 'speed', 'rpm', 'longitudinal', 'lateral')
# Default lap colors A–D: green, blue, yellow, reddish — without «red = bad» for B.
TRAJECTORY_COLORS = ['#71d083', '#6fa8ff', '#f0d267', '#f06a5f']
# Previous default palettes: before 26.11.2026 and 26–28.11.2026 (pink D). The library writes
# settings as a whole, so many users have them saved even though nobody chose them: such a
# color in its slot is treated as the default and replaced by the new one; any other stays.
LEGACY_TRAJECTORY_COLORS = (
    ['#71d083', '#f07474', '#6ca8ff', '#f2d35e'],
    ['#71d083', '#6fa8ff', '#f0d267', '#f08fc0'],
)


def current_trajectory_colors(colors):
    return [TRAJECTORY_COLORS[i] if any(color.lower() == legacy[i] for legacy in LEGACY_TRAJECTORY_COLORS) else color
            for i, color in enumerate(colors)]


def valid_trajectory_colors(value):
    return (isinstance(value, list) and len(value) == 4
            and all(isinstance(color, str) and re.fullmatch(r'#[0-9a-fA-F]{6}', color) for color in value))


def valid_trajectory_width(value):
    return (type(value) in (int, float) and math.isfinite(value)
            and .5 <= value <= 6 and value * 2 == round(value * 2))


def valid_chart_line_width(value):
    return (type(value) in (int, float) and math.isfinite(value)
            and .5 <= value <= 5 and value * 2 == round(value * 2))


CHART_LINE_WIDTH_DEFAULT = 1
LEGACY_CHART_LINE_WIDTH_DEFAULT = 2


def current_chart_line_width(stored):
    """Chart line width from the saved library settings.

    As with smoothing: earlier versions wrote settings as a whole, so the former default
    value (2 px) is saved even for those who did not choose it. The replacement is one-time: every write
    after the transition is marked `chart_line_width_default`, and a value with that mark stays.
    """
    width = stored.get('chart_line_width')
    if not valid_chart_line_width(width):
        return CHART_LINE_WIDTH_DEFAULT
    if stored.get('chart_line_width_default') != CHART_LINE_WIDTH_DEFAULT and width == LEGACY_CHART_LINE_WIDTH_DEFAULT:
        return CHART_LINE_WIDTH_DEFAULT
    return width


def valid_smoothing(points):
    return type(points) is int and 1 <= points <= 8


# Default chart smoothing is a moving average of 4 points (since 26.11.2026; before that 1 — «Off»).
SMOOTHING_DEFAULT = 4
LEGACY_SMOOTHING_DEFAULT = 1


def current_smoothing(stored):
    """Smoothing from the saved library settings.

    Earlier versions wrote settings as a whole, so «Off» (1) is saved even for those who did not
    choose it. As with lap colors, such a value is treated as the former default.
    But «Off» is a meaningful choice, so the replacement is one-time: every write after the transition
    is marked `smoothing_default`, and a value saved with that mark (including 1) stays.
    """
    points = stored.get('smoothing')
    if not valid_smoothing(points):
        return SMOOTHING_DEFAULT
    if stored.get('smoothing_default') != SMOOTHING_DEFAULT and points == LEGACY_SMOOTHING_DEFAULT:
        return SMOOTHING_DEFAULT
    return points


def valid_chart_layout(layout):
    if not isinstance(layout, list) or len(layout) > 128:
        return False
    seen = set()
    for row in layout:
        if not isinstance(row, dict) or row.keys() not in ({'id', 'visible'}, {'id', 'visible', 'height'}):
            return False
        chart = row['id']
        if (not isinstance(chart, str) or (chart not in CHART_IDS and not re.fullmatch(r'temperature_[a-f0-9]{16}', chart))) or chart in seen or type(row['visible']) is not bool:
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

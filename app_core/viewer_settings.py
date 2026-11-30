"""Shared validation for chart preferences stored locally and embedded in HTML."""
import math
import re

CHART_IDS = ('delta', 'speed', 'rpm', 'longitudinal', 'lateral')
# Цвета кругов A–D по умолчанию: зелёный, синий, жёлтый, красноватый — без «красный = плохо» у B.
TRAJECTORY_COLORS = ['#71d083', '#6fa8ff', '#f0d267', '#f06a5f']
# Прежние палитры по умолчанию: до 26.11.2026 и 26–28.11.2026 (розовый D). Библиотека записывает
# настройки целиком, поэтому у многих пользователей они сохранены, хотя никто их не выбирал: такой
# цвет в своём слоте считается значением по умолчанию и заменяется новым; любой другой остаётся.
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
    """Толщина линий графиков из сохранённых настроек библиотеки.

    Как и у сглаживания: прежние версии записывали настройки целиком, поэтому прежнее значение
    по умолчанию (2 px) сохранено и у тех, кто его не выбирал. Замена одноразовая: каждая запись
    после перехода помечается `chart_line_width_default`, и значение с этой меткой остаётся.
    """
    width = stored.get('chart_line_width')
    if not valid_chart_line_width(width):
        return CHART_LINE_WIDTH_DEFAULT
    if stored.get('chart_line_width_default') != CHART_LINE_WIDTH_DEFAULT and width == LEGACY_CHART_LINE_WIDTH_DEFAULT:
        return CHART_LINE_WIDTH_DEFAULT
    return width


def valid_smoothing(points):
    return type(points) is int and 1 <= points <= 8


# Сглаживание графиков по умолчанию — скользящее среднее 4 точек (с 26.11.2026; прежде 1 — «Выкл.»).
SMOOTHING_DEFAULT = 4
LEGACY_SMOOTHING_DEFAULT = 1


def current_smoothing(stored):
    """Сглаживание из сохранённых настроек библиотеки.

    Прежние версии записывали настройки целиком, поэтому «Выкл.» (1) сохранено и у тех, кто его
    не выбирал. Как и у цветов кругов, такое значение считается прежним значением по умолчанию.
    Но «Выкл.» — осмысленный выбор, поэтому замена одноразовая: каждая запись после перехода
    помечается `smoothing_default`, и сохранённое с этой меткой значение (в том числе 1) остаётся.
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

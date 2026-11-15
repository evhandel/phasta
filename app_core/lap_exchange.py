"""Version 1 of the public lap format, shared by the desktop app and service."""

import gzip
import json
from uuid import UUID
import zlib


POINTS = 1001
MAX_PACKAGE_BYTES = 256 * 1024
MAX_JSON_BYTES = 512 * 1024
SAMPLE_FIELDS = ("time_ms", "speed_kmh", "latitude_deg", "longitude_deg")
REQUIRED_FIELDS = {"version", "lap", "duration_ms", "length_m", *SAMPLE_FIELDS}


def _integer(value, low, high):
    return type(value) is int and low <= value <= high


def _number(value, low, high):
    # Bounds also exclude non-finite values and JSON booleans.
    return type(value) in (int, float) and low <= value <= high


def _validate(data):
    if not isinstance(data, dict) or set(data) not in (REQUIRED_FIELDS, REQUIRED_FIELDS | {"rpm"}):
        raise ValueError("Неверный набор полей пакета круга")
    if not _integer(data["version"], 1, 1):
        raise ValueError("Неизвестная версия пакета круга")
    if not _integer(data["lap"], 1, 2**31 - 1) or not _integer(data["duration_ms"], 1, 2**31 - 1):
        raise ValueError("Некорректное официальное время или номер круга")
    if not _number(data["length_m"], 0, 1e9) or data["length_m"] <= 0:
        raise ValueError("Некорректная длина круга")
    limits = {"time_ms": (0, data["duration_ms"]), "speed_kmh": (0, 1e6),
              "latitude_deg": (-90, 90), "longitude_deg": (-180, 180), "rpm": (0, 1e8)}
    for field, (low, high) in limits.items():
        if field == "rpm" and field not in data:
            continue
        samples = data[field]
        if not isinstance(samples, list) or len(samples) != POINTS:
            raise ValueError(f"Некорректная сетка поля {field}")
        if any(not (field == "rpm" and point is None) and not _number(point, low, high) for point in samples):
            raise ValueError(f"Недопустимое значение поля {field}")
    times = data["time_ms"]
    if times[0] != 0 or times[-1] != data["duration_ms"] or any(a >= b for a, b in zip(times, times[1:])):
        raise ValueError("Время отсчётов не согласуется с границами круга")


def encode_lap(prepared_lap):
    """Export only the public fields of a complete lap accepted by prepare_lap."""
    if prepared_lap.get("eligible") is not True or prepared_lap.get("type") != "full":
        raise ValueError("Для публикации нужен пригодный полный круг")
    data = {"version": 1}
    for field in ("lap", "duration_ms", "length_m", *SAMPLE_FIELDS, "rpm"):
        if field in prepared_lap:
            data[field] = prepared_lap[field]
    _validate(data)
    raw = json.dumps(data, allow_nan=False, separators=(",", ":")).encode("ascii")
    if len(raw) > MAX_JSON_BYTES:
        raise ValueError("Слишком большой пакет круга")
    blob = gzip.compress(raw, compresslevel=6, mtime=0)
    if len(blob) > MAX_PACKAGE_BYTES:
        raise ValueError("Слишком большой пакет круга")
    return blob


def _unique_fields(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("Повторяющиеся поля пакета круга")
    return result


def decode_lap(blob):
    """Accept one complete size-bounded gzip member, with no filename or comments."""
    if not isinstance(blob, bytes) or len(blob) > MAX_PACKAGE_BYTES or blob[:4] != b"\x1f\x8b\x08\x00":
        raise ValueError("Неверный формат или размер файла круга")
    inflater = zlib.decompressobj(wbits=31)
    try:
        raw = inflater.decompress(blob, MAX_JSON_BYTES + 1)
    except zlib.error as exc:
        raise ValueError("Повреждённый файл круга") from exc
    if len(raw) > MAX_JSON_BYTES or not inflater.eof or inflater.unused_data:
        raise ValueError("Повреждённый или слишком большой файл круга")
    try:
        data = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_fields)
    except (ValueError, RecursionError) as exc:
        raise ValueError("Некорректный JSON пакета круга") from exc
    _validate(data)
    return data


def external_session(blob, publication_id, nickname):
    """Adapt a verified public lap to the metadata and sample shape used by the viewer."""
    session_id = "community-" + str(UUID(str(publication_id)))
    data = decode_lap(blob)
    duration = data["duration_ms"]
    minutes, remainder = divmod(duration, 60_000)
    lap = {**data, "id": f"{session_id}:{data['lap']}", "session_id": session_id,
           "eligible": True, "type": "full", "time": f"{minutes}:{remainder // 1000:02}.{remainder % 1000:03}"}
    if "rpm" in lap:
        lap["rpm_coverage"] = sum(v is not None for v in lap["rpm"]) / len(lap["rpm"])
    return {"session_id": session_id, "external": True, "source_name": nickname,
            "eligible_count": 1, "full_lap_count": 1, "laps": [lap], "warning": "",
            "rpm": {"available": "rpm" in lap}}

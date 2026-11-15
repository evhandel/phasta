"""Display metadata from a recording, never from the library import clock."""
import re
from datetime import datetime


def recording_start_time(summary):
    """Return a validated device-local start clock, retaining source precision."""
    listing = summary.get('listing') or {}
    metadata = summary.get('metadata') or {}
    candidates = (summary.get('start_time'),
                  listing.get('hour') if isinstance(listing, dict) else None,
                  metadata.get('Log Time') if isinstance(metadata, dict) else None)
    for value in candidates:
        if not isinstance(value, str):
            continue
        match = re.fullmatch(r'\s*(\d{1,2}):(\d{2})(?::(\d{2}))?\s*', value)
        if not match:
            continue
        hour, minute, second = match.groups()
        if int(hour) > 23 or int(minute) > 59 or second is not None and int(second) > 59:
            continue
        return hour.zfill(2) + ':' + minute + (':' + second if second is not None else '')
    return ''


def recording_sort_key(summary):
    """Sortable device-local date/time, using each source's date convention.

    Device listings use D/M/Y; libxrk's Log Date uses M/D/Y. A date with
    unknown time retains date precision. Import timestamps are never consulted.
    """
    listing = summary.get('listing') or {}
    metadata = summary.get('metadata') or {}
    candidates = []
    if isinstance(listing, dict):
        candidates.append((listing.get('date'), ('%d/%m/%Y', '%Y-%m-%d')))
    if isinstance(metadata, dict):
        candidates.append((metadata.get('Log Date'), ('%m/%d/%Y', '%Y-%m-%d')))
    candidates.append((summary.get('date'), ('%Y-%m-%d', '%d/%m/%Y', '%m/%d/%Y')))
    for value, formats in candidates:
        if not isinstance(value, str):
            continue
        for date_format in formats:
            try:
                date = datetime.strptime(value.strip(), date_format).date().isoformat()
            except ValueError:
                continue
            clock = recording_start_time(summary)
            return date + ('T' + clock if clock else '')
    return ''

# Third-party source

Phasta's protocol codec and transfer sequence are adapted from:

- Project: https://github.com/TheAngryRaven/mychron-wifi-spec
- Author/copyright: Copyright (C) 2026 TheAngryRaven
- Revision: `99a1efb4c46f50b2f64489434f1d2e99e94db56f`
- Retrieved: 2026-10-27
- License: GPL-3.0-or-later; full license in `LICENSE` and
  `vendor/mychron_wifi/LICENSE`.

The upstream files in `vendor/mychron_wifi/` are unmodified. The local derivative
`mychron.py` and its tests are GPL-3.0-or-later. The local Phasta application,
Swift shell, backend, and build scripts use GPL-3.0-or-later too.
Dependency notices are collected into the app's licenses folder.

Local changes: read-only command allowlist; no device-clock synchronization;
strict frame/trailer/checksum and offset validation; bounded transfer sizes;
per-frame deadlines; original-file preservation; partial-file handling; local
SHA-256 manifests; diagnostic TCP/UDP logs; interactive download and batch
commands; bounded zlib decompression; offline tests and Russian instructions.

Upstream verification concerns MyChron 5S 2T. On 2026-10-27 the user ran this
derivative against their MyChron 6: discovery, session listing and seven complete
downloads were verified from local artifacts (not distributed in this repository).
GPS/lap parsing is verified on
the seven downloaded samples using libxrk below. MyChron 5S remains untested
with this derivative.

SHA-256 of the vendored files:

```text
3972dc9744f6499f0f9b2dbf76696f2ae7ad8af9b23dde66d6af86c9dfb36986  LICENSE
cad4b42687f99b3d787704c42f49acb669397f03c3f80c0dd3f2bad843cbf5e9  README.md
39dbe3c1c258d422279206c5ddfbb221904eedf2c084a47e01e36b7dbf6c4539  mychron_full_api_guide.md
66e35a9a07110a5d24f99e8c8e667fbeb060ef44d2b181986f36b2f14b35cf52  mychron_wifi.py
```

## libxrk

- Project: https://github.com/m3rlin45/libxrk
- Installed release: `libxrk==0.13.0`, CPython 3.14 macOS arm64 wheel from PyPI.
- License: MIT; copyright 2024 Scott Smith (TrackDataAnalysis components),
  2025 Christopher Dewan. Copy in `vendor/libxrk/LICENSE`.
- Upstream README snapshot: commit `4e44d38debc9445b8e5446c9b7a241f5730ac920`.
- Parser is used unmodified, Cython backend, via `telemetry.py`. HRZ and XRZ
  are validated/decompressed first, then passed to libxrk as temporary XRK.
- The adapter excludes temperatures. RPM is enabled per recording through its
  manifest or an explicit user selection; known disconnected sensors stay
  disabled. It flags and preserves anomalous GPS rows rather than changing the
  original or silently substituting values.
- Complete tested Python dependency versions: `requirements-telemetry.lock.txt`.

## ArcGIS World Imagery (updated 2026-11-14)

The optional satellite basemap requests visible World Imagery raster tiles
from `ibasemaps-api.arcgis.com` using the app's distributable API key. Service
metadata supplies the current data-provider attribution; the map displays it
alongside “Powered by Esri”. No imagery or ArcGIS SDK is bundled. No bulk
prefetch, offline download, proxy or imagery archive is implemented. Telemetry
lines and markers are drawn locally on the shared Mercator canvas. Browser
HTTP caching is left intact. Standalone exports omit the application key.
Google Maps and OpenStreetMap tile integrations have been removed.

Primary references:
- World Imagery tile workflow: https://developers.arcgis.com/maplibre-gl-js/maps/raster-tile-basemaps/display-multiple-basemap-layers/
- Service data: https://developers.arcgis.com/rest/basemap-styles/service-data/
- Attribution: https://developers.arcgis.com/documentation/glossary/data-attribution/
- Client API keys: https://developers.arcgis.com/documentation/mapping-apis-and-services/security/security-best-practices/

Red Hat Display, Red Hat Text, and Red Hat Mono are distributed under the SIL Open Font License 1.1. The bundled license is in `web/fonts/OFL.txt` and is included in standalone HTML exports.

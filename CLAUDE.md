# Phasta — карта для Claude

macOS (Apple Silicon) приложение для телеметрии MyChron 6/5S: скачивание по Wi-Fi,
локальная библиотека SQLite, анализ и сравнение до 4 кругов, секторы/theoretical best,
опциональный облачный обмен кругами. Писал Codex; полные правила — в [AGENTS.md](AGENTS.md)
(читать перед нетривиальными правками). Документация — на русском; комментарии и docstring
в коде — на английском. Русский в коде только там, где он нужен пользователю: тексты UI и ключи
переводов (`t('…')`, `data-i18n`, `l("ru", "en")`, сообщения ошибок, которые переводит web-слой).

## Как устроено

```
AppKit + WKWebView (macos/Phasta/*.swift)
  └─ запускает Python backend (app_backend/__main__.py, секрет сессии через stdin)
       ├─ локальный HTTP API: app_backend/api.py  (/api/v1/...)  + раздача web/
       ├─ worker-процессы разбора/прибора: app_backend/worker.py
       └─ app_core/*  → SQLite-библиотека, задания, анализ, секторы
  UI: web/*.html|js|css — чистый JS, без npm/сборки
  Разбор записей XRZ/HRZ/XRK: telemetry.py (libxrk), comparison.py, rpm.py, temperatures.py
```

Просмотрщик (`web/comparison.*`) общий для приложения и автономных HTML-отчётов CLI —
правки проверять в обоих путях.

## Где что

| Область | Файлы |
| --- | --- |
| Нативная оболочка, меню, пути | `macos/Phasta/App.swift`, `AppPaths.swift` |
| Refresh token в Keychain (через оболочку) | `macos/Phasta/KeychainStore.swift`, `app_backend/native.py` |
| Нативный «Вход с Apple» (лист → Auth0 token exchange) | `macos/Phasta/AppleSignIn.swift`, `app_core/community_auth.py` |
| Wi-Fi к прибору (CoreWLAN), проба «Локальной сети» | `macos/Phasta/WiFiSetup.swift`, `LocalNetworkProbe.swift`, `docs/WIFI_SETUP.md` |
| HTTP API / протокол запуска | `app_backend/api.py`, `app_backend/__main__.py` |
| Библиотека, пути, миграция со старого ID | `app_core/library.py`, `paths.py`, `library_migration.py` |
| Импорт/анализ/задания/прибор | `app_core/analysis_service.py`, `jobs.py`, `device_service.py` |
| Секторы, трассы, theoretical best | `app_core/sectors.py`, `track_sectors.py`, `web/tracks.js` |
| Экран библиотеки/сессии/настроек | `web/app.{html,js,css}`, `app_core/viewer_settings.py` |
| Карта, графики, сравнение, призраки | `web/comparison.js` (самый большой), `map-tiles.js` |
| Подложка ArcGIS (ключ при сборке) | `app_core/imagery.py`, `packaging/macos/backend.spec` |
| Переводы RU/EN | `web/i18n*.js` |
| Сообщество (клиент) | `web/community.js`, `app_backend/community.py`, `app_core/community_auth.py`, `lap_exchange.py` |
| Облако (сервер, Railway) | закрытый соседний репозиторий `~/dev/phasta-cloud`, только HTTP; см. AGENTS.md |
| CLI MyChron | `mychron.py`, `vendor/mychron_wifi/`, `docs/CLI.md` |
| «Сообщить о проблеме» (отчёт, очистка, буферы ошибок, контакт) | `app_core/diagnostics.py`, `support.py`, `web/diagnostics.js`, `macos/Phasta/Diagnostics.swift` |
| Сборка/подпись/DMG/UI-smoke | `scripts/`, `packaging/macos/` |

## Команды

```sh
.venv/bin/python -m unittest discover -s tests -p 'test_*.py'   # Python-тесты
node --test tests/test_*.js                                      # JS-тесты
./scripts/test-wifi-setup.sh                                     # Swift Wi-Fi
./scripts/build-macos.sh --arch arm64 && open dist/Phasta.app    # сборка (.venv-build, гоняет все тесты)
```

UI-проверки — `scripts/ui-smoke-*.js`, запускаются собранным приложением через
`--ui-smoke-script/--ui-smoke-output` (не Node). Облачные тесты — в закрытом
репозитории `~/dev/phasta-cloud`.

## Важно не сломать

- Старые имена `LAPSCOPE_*`, `LapScope*`, `org.local.lapscope` — намеренно, для совместимости
  с данными. Keychain — только из Swift (`KeychainStore.swift`), не из Python. Bundle ID: `io.github.evhandel.phasta` (`packaging/macos/identity.json`).
- Тестовые запуски — только с `LAPSCOPE_DATA_DIR` на временный каталог; рабочую библиотеку
  и `runs/` (исходные записи пользователя) не трогать.
- Отсутствующий/плохой канал ≠ нулевая кривая; GPS-пропуски не заполнять.
- Дельта круга X (B/C/D) к опорному A — X − A по накопленному времени на том же сечении: «−» — X
  быстрее A, «+» — отстаёт (как разница времени круга в чипе). Сглаживание не меняет GPS, времена и дельту.
- Секторы считаются в Python по исходному `gps.parquet`; сумма секторов = время круга.
- Wi-Fi-клиент только читает прибор — никаких записей настроек/часов/прошивки.
- Секреты (ArcGIS, токены) не логировать и не класть в исходники/доки.
- `dist/Phasta.app` — ссылка на последнюю `dist/release.*`; не править упакованные ресурсы.
- После изменения поведения — обновить соответствующий doc и пункт в `FEATURES.md`.
- `app_core/lap_exchange.py` копируется в серверный образ phasta-cloud — менять совместимо
  и прогонять облачные тесты там. Серверный код в этот (публичный) репозиторий не возвращать.

## Документы

`FEATURES.md` — бэклог и статусы (не поручение делать всё) · `docs/LOCAL_APP.md` — поведение UI ·
`docs/TRACK_SECTORS_PLAN.md` — секторы · `docs/LAP_SHARING.md` — обмен кругами/Auth0 ·
`docs/MACOS_RELEASE.md` — сборка и приёмка · `docs/MAC_APP_STORE_CHECKLIST.md` — релиз в MAS ·
`CONTRIBUTING.md` — git-процесс. Прод облака — в phasta-cloud.
`reports/`, `analysis/`, `runs/`, `build/`, `dist/` — вне Git.

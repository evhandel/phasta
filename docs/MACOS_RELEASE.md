# Phasta: local builds and a future public release

The current deliverable is an Apple Silicon, locally ad-hoc-signed application
and DMG. See [LOCAL_APP.md](LOCAL_APP.md) for use and
[the repository README](../README.md) for a clean checkout setup.
Generated acceptance evidence stays in the ignored `reports/` directory.

For the first Mac App Store release, use the living
[publication checklist](MAC_APP_STORE_CHECKLIST.md). It tracks licensing,
Sandbox, store packaging, product readiness, App Review, and release verification.
The Developer ID/notarization workflow below is for distribution outside the
store; it does not replace the Mac App Store workflow.

Apple Developer Program оформлена 22.11.2026: Individual, Team `D432VT9UNX`,
App ID `io.github.evhandel.phasta` (Sign in with Apple включён). Созданы
сертификаты Apple Development, Apple Distribution и Mac Installer Distribution
(в связке ключей — «3rd Party Mac Developer Installer»), профили
«Phasta Development» (этот Mac) и «Phasta App Store». Профили, скачанные
кнопкой Xcode → Settings → Apple Accounts → Download Manual Profiles, лежат в
`~/Library/Developer/Xcode/UserData/Provisioning Profiles/`.

## Подпись с профилем: dev и Mac App Store — 22.11.2026

Сертификаты команды выпущены промежуточным центром Apple WWDR G3. Если в связке
ключей его нет, `security find-identity -v -p codesigning` показывает
«0 valid identities» при существующих сертификатах. Решение — установить
`AppleWWDRCAG3.cer` со страницы [Apple PKI](https://www.apple.com/certificateauthority/)
в связку login.

```sh
# Dev-сборка для этого Mac: Sandbox + application-identifier, запускается локально
./scripts/build-macos.sh --arch arm64 \
  --profile ~/Library/Developer/Xcode/UserData/Provisioning\ Profiles/<Phasta Development>.provisionprofile \
  --identity 'Apple Development: Evgenii Gendel (38TH6L3WTH)'
# Магазинный пакет: подпись Apple Distribution + .pkg для загрузки (локально не запускается)
./scripts/build-macos.sh --arch arm64 \
  --profile ~/Library/Developer/Xcode/UserData/Provisioning\ Profiles/<Phasta App Store>.provisionprofile \
  --identity 'Apple Distribution: Evgenii Gendel (D432VT9UNX)' \
  --installer-identity '3rd Party Mac Developer Installer: Evgenii Gendel (D432VT9UNX)'
```

Сборка с профилем попадает в `dist/signed.*` и не заменяет рабочий
`dist/Phasta.app`: у неё App Sandbox и свой контейнер
`~/Library/Containers/io.github.evhandel.phasta`. `sign-macos.sh --profile`
проверяет, что App ID профиля совпадает с `TEAM.CFBundleIdentifier`, а сертификат
входит в профиль; вкладывает профиль как `Contents/embedded.provisionprofile`.
Оболочка получает права Sandbox из `sandbox-audit-app.plist` плюс
`com.apple.application-identifier` и `com.apple.developer.team-identifier`;
`phasta-backend` — только `app-sandbox` + `inherit`. Hardened runtime и timestamp
в этом режиме не включаются: магазинную сборку Apple переподписывает сама.
С 30.11.2026 добавляется и `com.apple.developer.applesignin`, если его даёт профиль:
по нему оболочка показывает нативный лист «Вход с Apple» (`AppleSignIn.swift`) вместо
веб-окна Auth0 ([подробности](LAP_SHARING.md#вход-и-apple-48)). Без профиля права нет,
и вход через Apple идёт через ASWebAuthenticationSession.
В Info.plist добавлена `LSApplicationCategoryType` (`public.app-category.sports`),
обязательная для магазина; категорию карточки можно выбрать отдельно.

`Phasta.app/Contents/MacOS/Phasta --keychain-self-test` пишет, читает и удаляет
временную запись и печатает выбранное хранилище (`dataProtection=true` ожидается
у dev/Store-подписи) и коды Security; значение не выводится.

Проверено 22.11.2026:

- Dev-сборка `dist/signed.KYYfT4/Phasta.app` (Apple Development, профиль
  «Phasta Development»): `--keychain-self-test` — `dataProtection=true`, все
  операции 0, системных запросов нет. В Sandbox с тестовой библиотекой
  `~/Library/Containers/io.github.evhandel.phasta/Data/signed-check-20261122-235528/`
  прошли `ui-smoke-sandbox-audit.js` (health, сеть), `ui-smoke-local-empty.js`
  и запрос `/api/v1/community/auth` через мост Keychain; `phasta-backend`
  после выхода не остаётся. Импорт и разбор записей на этой подписи не повторялись.
- Магазинная сборка `dist/signed.Bn4lPQ/Phasta.app` и `Phasta.pkg` (67 МБ):
  подпись Apple Distribution, entitlements с App ID и Team, `codesign --verify
  --deep --strict` и `pkgutil --check-signature` прошли. Валидацию Apple пакет
  ещё не проходил: в Xcode 27.1 нет `altool`, проверка — приложением Transporter
  (Verify) после создания карточки в App Store Connect.

## Sandbox на коде сборки 1.0 (15) — 01.12.2026

Магазинная сборка (Apple Distribution) локально не запускается, поэтому проверялась
dev-копия того же кода: `build-macos.sh --version 1.0 --build-number 15 --profile
<Phasta Development> --identity 'Apple Development: …'` → `dist/signed.jq9m5b/Phasta.app`.
Код совпадает со сборкой 15 (`aefc218`; после неё менялись только документы и скрипт
скриншотов); entitlements оболочки и `phasta-backend` совпадают с магазинным
`dist/signed.PfEdtP` за вычетом ключей профиля. При сборке прошли 294 Python-теста,
JS-тесты и нативные Wi-Fi-проверки без радио; `codesign --verify --deep --strict` — ok.
macOS 26.6.2.

| Проверка | Результат |
| --- | --- |
| Запуск, health, сеть | HTTP 200, en0 определён; после выхода `phasta-backend` не остаётся |
| Повторный разбор демо (worker + libxrk) | `completed` за 15,7 с, 13 кругов без изменений |
| Пересчёт секторов | `ready`; theoretical 0:54.738, best 0:54.878 — как в эталоне демо |
| Облако | `community/auth`, `policy`, `tracks` — 200 (3 трассы), нативный «Вход с Apple» включён |
| Подложка ArcGIS | `ui-smoke-arcgis-live.js` в просмотрщике: тайлы, зум, атрибуция Esri, телеметрия поверх |
| Keychain | `--keychain-self-test`: `dataProtection=true`, все операции 0, без запросов |
| Первый запуск (LaunchServices) | Лист «Настроить библиотеку» → «Начать с новой» |
| Импорт NSOpenPanel | Внешний `a_0252.xrz` без манифеста — `ready`, SHA-256 совпал |
| Экспорт NSSavePanel | HTML-отчёт сохранён вне контейнера |
| Разрешения | Появились запросы Location и Local Network; при отключённой Location окно Wi-Fi объясняет, что делать, после включения работает |
| CoreWLAN | Окно Wi-Fi Phasta показало сети и подключило Mac к Wi-Fi MyChron |
| Настоящий MyChron | Поиск: `10.0.0.1`, `aim_hello`; список; скачан `a_0251.xrz` (1 165 613 байт = размер в списке), SHA-256 совпал с манифестом, сессия `ready` |

Автоматические проверки запускались из Terminal (Local Network для них разрешена
автоматически, TN3179); ручные — пользователем через `open -n --env LAPSCOPE_DATA_DIR=…`,
то есть с обычными системными запросами. Обе библиотеки — новые, в контейнере
`io.github.evhandel.phasta/Data/{sandbox,manual}-15-*`; рабочая библиотека не использовалась.

Позже в тот же день пользователь выполнил «Сохранить оригинал» на этой подписи и Verify
магазинной сборки 15 в Transporter. Не проверено: отказ и повтор Local Network (на macOS 26.6
разрешение не сбрасывается — нужна чистая учётная запись или VM), Keychain при обновлении
поверх магазинной версии и реальный вход, бинарник после переподписи Apple (только из
TestFlight/App Store). `community/policy` из production отдавал пустой `support_email`, и в разделе сообщества
показывалось «Публичный контакт поддержки ещё не настроен»; в тот же день переменная
`SUPPORT_EMAIL` задана на сервере, ответ совпадает с адресом приложения. Доказательства: `reports/sandbox-15-2026-12-01/`
(`acceptance.json`, снимки, JSON проверок, entitlements, журнал сборки).

## Версия и номер сборки — 23.11.2026

Маркетинговая версия и последний номер сборки, загруженный в App Store Connect,
хранятся в `packaging/macos/version.json` (под Git):
`{"version": "0.3.3", "last_store_build": 9}`. `build-macos.sh` пишет их в
Info.plist как `CFBundleShortVersionString` и `CFBundleVersion`; правила — в
`scripts/build-version.py`.

- Без параметров любая сборка получает `last_store_build + 1` и версию из файла.
  `--version X.Y.Z` и `--build-number N` задают значения явно (версия — 1–3 целых
  через точку, Apple рекомендует три; номер — целое > 0).
- Номер — сквозное целое, не сбрасывается при смене версии: Apple для macOS
  требует увеличивать [CFBundleVersion](https://developer.apple.com/documentation/bundleresources/information-property-list/cfbundleversion)
  перед каждой поставкой, а App Store Connect принимает только номер больше прежнего.
- Магазинный пакет (`--installer-identity`) ещё до тестов отказывает, если номер
  ≤ `last_store_build` или версия ниже записанной. Режим определяется и по
  профилю (`build-version.py profile-kind`: `security cms -D`, ключ
  `ProvisionedDevices` → development): магазинный профиль без
  `--installer-identity` — отказ (такое приложение не запускается локально и
  загружается только пакетом), `--installer-identity` с dev- или Developer ID-
  профилем — тоже отказ. После `productbuild` и
  `pkgutil --check-signature` скрипт записывает версию и номер в `version.json`;
  этот файл коммитится вместе с исходниками выпуска.
- Локальные, `--sandbox-audit` и dev-сборки с профилем файл не меняют, поэтому
  не расходуют номера: несколько локальных сборок подряд получают один и тот же
  «следующий» номер. Явный меньший номер для них разрешён с предупреждением.
- Номер записывается при сборке пакета, а не при загрузке (Transporter вручную).
  Если пакет так и не загрузили, пропуск в номерах допустим; чтобы повторно
  использовать номер, уменьшите `last_store_build` в файле вручную.

```sh
# Следующая сборка для App Store Connect (версия из файла, номер = последний + 1)
./scripts/build-macos.sh --arch arm64 --profile … --identity … --installer-identity …
# Новая версия с явным номером
./scripts/build-macos.sh --arch arm64 --version 1.0.0 --build-number 10 --profile … --identity … --installer-identity …
```

Стандартная панель «О Phasta» (`orderFrontStandardAboutPanel(options:)` из
`showAbout()` в `App.swift`) показывает «Версия 0.3.3 (10)» из этих ключей Info.plist,
`NSHumanReadableCopyright` и в credits — RU/EN-уведомление о независимости от AiM. WKWebView представляется как
`Phasta/<версия>`. Backend читает `Contents/Info.plist` своего бандла
(`app_core/app_version.py`, `app_version()` → `{'version', 'build', 'source'}`;
из исходников — версия из `version.json`, `build` = `None`) и отдаёт
`version`/`build` в `GET /api/v1/health`; в веб-интерфейсе — `await api('health')`.
Результат `--ui-smoke-output` содержит `version` и `build` оболочки.

`PrivacyInfo.xcprivacy` из `packaging/macos/` копируется в `Contents/Resources`
до подписи; исходник и копия проверяются `plutil -lint`. Обоснование —
[PRIVACY_MANIFEST.md](PRIVACY_MANIFEST.md).

## Постоянный ID и перенос библиотеки — 2026-11-18

Пользователь выбрал `io.github.evhandel.phasta`. Единственный источник ID для
сборки — `packaging/macos/identity.json`: обычный пакет, runtime и подпись
вложенных Mach-O используют этот префикс. Audit ID остаётся
`org.local.lapscope.sandbox-audit`. App ID в Apple ещё не зарегистрирован.

`macos/Phasta/AppPaths.swift` получает Application Support/Caches через
[FileManager](https://developer.apple.com/documentation/security/protecting-user-data-with-app-sandbox)
и передаёт backend `LAPSCOPE_DATA_DIR`/`LAPSCOPE_CACHE_DIR`. Python не угадывает
контейнер по домашнему каталогу. CLI сохраняет прежний путь `org.local.lapscope`;
явный тестовый override продолжает работать. При override журнал оболочки
находится рядом с библиотекой (`<data-dir>.controller.log`), поэтому запись
журнала не создаёт целевой каталог до переноса.

При первом запуске до создания SQLite пользователь выбирает новую библиотеку
или прежнюю папку через
[NSOpenPanel](https://developer.apple.com/documentation/appkit/nsopenpanel).
Нативная оболочка удерживает доступ к выбранной папке до завершения дочернего
процесса `phasta-backend --migrate-library`; этот helper запускается оболочкой,
наследуя Sandbox. HTTP API для передачи произвольного пути переноса нет.

Перенос реализован в `app_core/library_migration.py`: все пользовательские
файлы (включая originals/manifests/derived, staging восстановления и конфигурацию
сообщества) копируются в закрытую временную папку рядом с будущей библиотекой.
Кэши и журналы пропускаются. SQLite, включая очередь сообщества, копируется
через backup с учётом committed WAL; выполняется integrity_check. Изменение
источника во время переноса, ссылки, неподдерживаемая схема, неверный SHA
оригинала или отсутствующие пути отклоняются. Восстановление незавершённых
операций и обновление схемы выполняются только на копии. Публикация папки —
атомарный `renamex_np(RENAME_EXCL)`, без замены существующей библиотеки.
Новые backend-процессы удерживают эксклюзивный lock библиотеки до выхода.

После обычной ошибки временная папка удаляется. Принудительное завершение
может оставить скрытую `.имя.migration-*` рядом с назначением; она не становится
рабочей библиотекой и не мешает повтору. Исходная папка не удаляется. Для отката
можно открыть её прежним приложением; изменения новой библиотеки обратно не
синхронизируются. Слияние двух библиотек и перенос поверх существующей не
поддерживаются. До копирования следует закрыть прежнюю Phasta.

Токен в файлы переноса не попадает. Auth0 callback остаётся
`http://127.0.0.1:43821/callback`, audience — `https://api.phasta.local`: они не
зависят от Bundle ID. Разрешения macOS для нового
ID также требуют отдельной приёмки. Регистрация Apple, Store signing и перенос
рабочей пользовательской библиотеки этим изменением не выполняются.

### Refresh token в Keychain — 21.11.2026

Связку ключей вызывает только Swift-оболочка (`macos/Phasta/KeychainStore.swift`,
современный `SecItem` API). Backend просит прочитать, записать или удалить токен
событием `keychain` в приватном stdout и получает `keychain_result` через stdin
(`app_backend/native.py`). Значение не пишется в журнал; ожидание ограничено 60 с,
при выходе оболочки ожидающие запросы завершаются ошибкой. Контроллер без поля
`"keychain": 1` в первом сообщении (проверочные скрипты) получает токен только
в памяти процесса.

Хранилище выбирается один раз при запуске. При наличии application-identifier
из provisioning-профиля используется data protection keychain: доступ привязан
к Team/App ID, а не к подписи конкретного бинарника, поэтому обновление не должно
вызывать системный запрос; запись `ThisDeviceOnly`, без синхронизации iCloud.
Без профиля (ad-hoc, Developer ID без entitlements) используется login keychain;
его ACL привязан к подписи оболочки, и ad-hoc-обновление по-прежнему может
спросить пароль. Для магазинной подписи entitlements должны содержать
`com.apple.application-identifier` и `com.apple.developer.team-identifier`
из профиля; сама Store-подпись ещё не реализована.

Сервис — `io.github.evhandel.phasta.refresh`. Прежнюю запись Python-backend
`org.local.lapscope.phasta.refresh` приложение намеренно не читает и не удаляет:
её ACL выдан другому бинарнику, обращение вызвало бы тот самый системный запрос.
После обновления пользователь один раз входит в сообщество заново; старую запись
можно удалить в «Связке ключей». Обе ветки `KeychainStore` (login keychain
напрямую, выбор data protection по ответу Security) проверены временной записью
21.11.2026; data protection с настоящим профилем ещё не проверен.

Проверено 18.11.2026: `dist/sandbox-audit.DJ1m0Y/Phasta.app` и обычная сборка
`dist/release.O6ltM7/Phasta.app` (публичный локальный путь `dist/Phasta.app`
переключён на неё). Обе сборки прошли 155 Python-тестов, 93 JS-теста, нативные
Wi-Fi проверки без радио, строгую проверку подписи и inventory лицензий.
12 тестов переноса проверяют WAL обеих SQLite-баз, настройки/заметки/версии
секторов, dedup, закрытый неизменяемый источник, ошибки копирования/схемы/SHA,
изменяющийся источник, ссылки, защиту назначения и блокировку второго процесса.

В реальном Sandbox/WKWebView подтверждены перенос тестовой библиотеки,
системный NSOpenPanel с папкой вне контейнера, отмена и повтор выбора,
повторное открытие перенесённой библиотеки. Внешний источник остался побайтно
тем же. Без переменных окружения библиотека и кэш созданы в правильных каталогах
контейнера audit ID. Обычная сборка с постоянным ID проверена на отдельной
тестовой библиотеке. Рабочая библиотека пользователя не открывалась и не
переносилась; устройство и облако в этой приёмке не использовались.
Результаты: `reports/identity-2026-11-18/acceptance.json`, логи сборок,
JSON/PNG нативных проверок. Снимки просмотрены. Первый прогон выявил создание
пустого WAL при read-only чтении закрытой базы; исправление проверено отдельным
тестом неизменности источника и повторной сборкой.

## Офлайн-приёмка: анализ без аккаунта и интернета — 24.11.2026

Сетевые обращения по коду (для пункта этапа 4 чек-листа MAS):

- WKWebView обращается наружу только к ArcGIS World Imagery
  (`ibasemaps-api.arcgis.com`, metadata и тайлы, `web/map-tiles.js`) и только после
  выбора слоя «Спутник»; при открытии анализа слой всегда «Траектории», выбор не
  сохраняется. Скрипты, стили, шрифты (`web/fonts`) и логотип — с локального
  backend. Meta-CSP `app.html` — `connect-src 'self'`, просмотрщика — `'self'` и
  ArcGIS; ссылка «Powered by Esri» открывается только нажатием. HTTP-заголовок CSP
  в `app_backend/api.py` шире (Google Fonts, `img-src https:`), но действует
  пересечение с meta-CSP страниц; ресурсов Google Fonts в `web/` нет.
- Backend выходит в сеть только для сообщества (`app_backend/community.py`,
  `app_core/community_auth.py`: API сообщества и Auth0), и только из диалогов
  «Аккаунт», «Сессии сообщества», «Опубликовать» и загрузки чужого круга.
  Таймауты: каталог и политика — 6 с, обмен токена — 15 с, остальное — 30 с;
  ошибка сети — понятное сообщение, каталог трасс — сохранённый или встроенный.
  Без входа (нет refresh token) `community/auth` в сеть не обращается. HTTP-сервер
  многопоточный, поэтому долгий запрос сообщества не задерживает локальные.
- Импорт, разбор в worker, круги, отсчёты и сектора сеть не используют.

Проверки:

- `tests/test_offline_analysis.py` (входит в обычный набор): подменяет
  `socket.connect/connect_ex/sendto`, `getaddrinfo`, `gethostbyname` и отказывает
  во всём, кроме loopback, в процессе теста и в настоящем worker-процессе
  (тот же `AnalysisService.worker`, команда запуска подменяется обёрткой с запретом).
  Копия `a_0251.xrz` импортируется, разбирается, читаются метаданные и отсчёты
  круга, создаётся разметка и считаются сектора (сумма = время круга);
  попыток сети — ноль. Обращения нативного кода в обход `socket` тест не ловит.
- `scripts/ui-smoke-offline.js` — UI-smoke в собранном приложении, два прохода
  одного сценария; подготовка библиотеки упакованным backend и все команды —
  в шапке скрипта. Сценарий подменяет `fetch`, `XMLHttpRequest`, `Image.src`,
  `setAttribute('src')`, `WebSocket`, `EventSource`, `sendBeacon`: всё, что не
  к `127.0.0.1:<порт>`, сразу падает и записывается в `blocked` (хост и путь, без
  query с ключом). Уже загруженное проверяется по resource timing. Сервис
  сообщества недоступен через `community.json` библиотеки с адресами `.invalid`
  (это также отдельная запись Keychain, то есть «без аккаунта»).
  Проход «/»: библиотека без ошибок, «Аккаунт» показывает приглашение войти,
  «Сессии сообщества» — встроенный каталог с «Повторить» и сообщение о
  недоступности публикаций, сессия не затронута; разметка секторов создаётся
  через интерфейс и считается. Возвращает `viewerPath`. Проход «/viewer»:
  сравнение двух кругов и один круг, непустые графики, траектории на карте;
  «Спутник» без сети — предупреждение и «Повторить загрузку», подложки нет,
  траектории и графики остаются, курсор работает, возврат к «Траекториям»;
  снимок оставляется в состоянии отказа подложки.

Результат 24.11.2026 на `dist/release.c2PziD/Phasta.app` (0.3.3 (10), интерфейс EN),
свежая библиотека из копий `a_0252.xrz` и `a_0251.xrz`: оба прохода `ok`,
`remoteResources` пусты. Библиотека: аккаунт и каталог сообщества — за 0,1 с,
каталог `bundled`, 3 сектора посчитаны за 0,8 с. Просмотрщик: единственная
заблокированная попытка — `fetch ibasemaps-api.arcgis.com/…/MapServer` (metadata
после выбора спутника), отказ показан за 0,08 с, фон карты `rgb(16, 21, 17)`.
Снимки просмотрены. Повторный проход на той же библиотеке тоже `ok`.

Границы: сеть Mac не отключалась (WebView — подмена JS и CSP, backend — адрес
`.invalid` и тест сокетов). Сеть, которая молча теряет пакеты, не проверялась:
по коду индикатор загрузки сообщества может держаться до 30 с, спутника — до
15 с (metadata) и 20 с (тайл), локальная работа при этом доступна. Вход с
сохранённым refresh token без сети не запускался: по коду статус аккаунта до 15 с
показывает «Проверка входа…», затем «Не удалось связаться с провайдером входа».
Подписанная Sandbox-сборка этим сценарием не проверялась.

## Mac App Store readiness audit — 2026-11-15

**Результат: основная архитектура работает в Sandbox, но прямой путь к загрузке
в магазин пока не подтверждён.** 18.11.2026 выбран open source под GPL;
оставшиеся вопросы совместимости с Store отложены пользователем, запросы
правообладателям не выполняются.
Дефект внешнего импорта и обнаруженный затем дефект экспорта оригинала
исправлены и проверены в ad-hoc Sandbox 18.11.2026 (подробности ниже). Базовый сценарий
с настоящим MyChron 6 подтверждён 18.11.2026; расширенная аппаратная приёмка
остаётся открытой. Выбран Bundle ID `io.github.evhandel.phasta`, рабочая
библиотека не переносилась, в App Store ничего не загружалось.

- [x] Проверить GPL-код и варианты поставки — [лицензионный аудит](MAC_APP_STORE_LICENSE_AUDIT.md).
  Это анализ публичных условий, а не разрешение правообладателей или Apple;
  полный inventory транзитивных лицензий ещё нужен.
- [x] Собрать из исходников отдельный ad-hoc Sandbox-прототип и проверить подпись.
- [x] Проверить запуск backend/WKWebView, системный диалог импорта, парсер и
  локальный симулятор MyChron; сохранить точные ошибки и успешные результаты.
- [x] На настоящем MyChron 6 проверить обнаружение, список, скачивание одной
  записи и её анализ после ручного подключения к Wi-Fi — 18.11.2026.
- [ ] Проверить Location/Local Network с чистым состоянием разрешений,
  CoreWLAN scan/join, DHCP, отказ/повтор разрешений, обрыв/повтор скачивания
  и MyChron 5S, если модель будет заявлена.
- [x] Составить список необходимых изменений и ограничений проверки ниже.

Уточнение 16.11.2026: по сообщению пользователя, подключение этого Mac к Wi-Fi
MyChron лишит чат доступа к интернету. Аппаратная проверка в текущем чате
отложена. Для неё нужен заранее подготовленный офлайн-сценарий с локальным
сохранением результатов и последующим разбором после восстановления интернета.
На тот момент сценарий не был подготовлен. Ниже зафиксирована подготовка
17.11.2026; результаты симулятора не закрывают аппаратную приёмку. Это
ограничение связи с чатом, а не выявленная потребность локального приложения
в интернете.

### Офлайн-тест MyChron подготовлен — 2026-11-17

- [x] Собрана свежая изолированная версия `dist/sandbox-audit.UA54Fe/Phasta.app`.
  Сборка: 132 Python, 85 JS, нативные Wi-Fi тесты без радио; подпись проверена.
  Обычный `dist/Phasta.app` не переключался этим сценарием.
- [x] Подготовлен запуск двойным щелчком
  `scripts/MyChron-Offline-Test.command`, управляющий сценарий
  `scripts/offline-mychron-test.py` и WKWebView-сценарий
  `scripts/ui-smoke-mychron-offline.js`. Закреплённый пакет и его хэши —
  `reports/offline-mychron-test/prepared.json`. Всё необходимое уже локально.
- [x] Проверены запуск native shell, чтение списка и скачивание одной записи
  с локального симулятора через наследующий sandbox backend/worker.
  Сессия `ready`, оригинал 7 851 886 байт, SHA-256
  `cb54455af93aeef6a1a902cd7c1024af1a86e5043b15d80058e26bb198a6e64f`.
  Снимок WKWebView проверен: видны запись, 34 полных круга и best 1:13.464.
- [x] Проверен недоступный peer после остановки симулятора: результат `failed`,
  исходная `ConnectionRefusedError` и JSON/снимок сохранены, код выхода 1.
  Дополнительно 8 JS-проверок сценария: быстрый discovery, отсутствие запроса
  к прибору при startup, ручной IP при ошибке определения сети, выбор одного
  файла, ошибка worker/polling, отмена по тайм-ауту и отказ ложного успеха
  без готовой сессии.
- [x] Пользователь выполнил тест на настоящем MyChron 6 после ручного
  подключения к его Wi-Fi — 18.11.2026. Discovery, список и скачивание
  подтверждены; подробности и границы проверки ниже.

**Инструкция для запуска без чата: [MYCHRON_OFFLINE_TEST.md](MYCHRON_OFFLINE_TEST.md).**
Сценарий спрашивает модель, ищет прибор либо принимает ручной IP, показывает
список и скачивает только выбранную пользователем запись. Новая библиотека,
отчёты и снимки находятся в отдельной папке контейнера для каждого запуска;
рабочая библиотека не используется. Поиск и список ограничены 90 секундами,
скачивание/анализ — 600; затем предусмотрены отмена и внешний предел ожидания
приложения. При каждом завершённом этапе результат записывается на диск.

Логи подготовки: `reports/offline-mychron-test/{build,simulation,no-peer}.log`.
Успешный симулятор: контейнер `offline-mychron-tests/20261117-235727-771610/`;
недоступный peer: `offline-mychron-tests/20261117-235826-690950/`.
Главный отчёт последнего пользовательского запуска доступен по ссылке
`reports/offline-mychron-test/latest/report.json`. После запуска 18.11.2026 она
указывает на аппаратную проверку. Оба теста симулятора помечены `simulation: true`.
Симулятор остановлен. Приём UDP-ответа, CoreWLAN scan/join, отказ/повтор
разрешений и внешний импорт остаются отдельными проверками.

### Настоящий MyChron 6: офлайн-тест пройден — 2026-11-18

Пользователь выполнил сценарий после ручного подключения Mac к Wi-Fi прибора.
Время по Asia/Tbilisi: 00:02:40–00:04:09. В отчёте `simulation: false`,
`model_note: "6"` (модель указана пользователем; parser её не определил).
Пакет — `dist/sandbox-audit.UA54Fe/Phasta.app`, временный Bundle ID
`org.local.lapscope.sandbox-audit`; native shell запускает наследующий backend
и worker с App Sandbox. Использована новая тестовая библиотека в контейнере.

| Проверка | Подтверждённый результат |
| --- | --- |
| Сеть | en0, Mac `10.0.0.2`, подсеть `10.0.0.0/24` |
| Автоматический поиск | Найден `10.0.0.1`, ответ `aim_hello`; задача 0,32 с |
| Список | Получены 60 записей; задача 0,43 с |
| Скачивание и анализ | Выбран `a_0225.xrz`, 2 927 441 байт; задача 26,32 с, весь этап с запуском/снимком 27,26 с; `completed`, сессия `ready` |
| Телеметрия | Pomposa K2, 13 кругов всего, 11 полных; лучший круг №2 — 1:14.210; совпали число кругов, номер и время лучшего круга со сведениями прибора |
| Целостность | Повторно вычисленные размер и SHA-256 оригинала совпали с отчётом и манифестом; SHA-256 `81b5068e27de736f5d6e517ede23fb8df197eec3674f218fa8488de140e1a491`; манифест фиксирует frame checksum, chunk offsets, transfer size, listing size |
| Интерфейс и завершение | На сохранённом снимке WKWebView видны запись, 11 полных кругов и best 1:14.210; все три запуска завершились с кодом 0, ошибок заданий нет |
| Системный запрос | По сообщению пользователя, в этом запуске запроса Local Network не было; возможно, он появлялся раньше. Проверка выполнена с существующим состоянием разрешений; первый запрос/отказ/повтор не проверены |

Неизменённые исходные результаты:
`~/Library/Containers/org.local.lapscope.sandbox-audit/Data/offline-mychron-tests/20261118-000240-560602/`:
`report.json`, `01-discovery*`, `02-list*`, `03-download*`, `library/`.
Компактная проверка артефактов — `reports/offline-mychron-test/hardware-review-2026-11-18.json`.

**Вывод:** базовый путь MyChron 6 → sandbox backend → parser worker → локальная
библиотека работает на этом Mac без участия чата. Сетевые исключения Sandbox
для этого сценария не понадобились. CoreWLAN scan/join внутри приложения,
чистое состояние разрешений, приём UDP-ответа, ручной IP как запасной путь,
обрыв/повтор и MyChron 5S этим запуском не проверены. Проблема внешнего импорта,
GPL-поставка, постоянный Bundle ID, миграция и Store-упаковка остаются открытыми.

### Проверенный прототип и результаты

Проверка на Apple Silicon, macOS 26.6.2 (25G83), Xcode 27.1 (27A9275), Python
3.14.2. Итоговый пакет: `dist/sandbox-audit.2zf0eH/Phasta.app`, временный ID
`org.local.lapscope.sandbox-audit`. Обычный `dist/Phasta.app` по-прежнему указывает
на `release.JygufE/Phasta.app`. Прототип не является магазинным кандидатом:
нет Store provisioning, магазинной подписи, pkg-валидации или решения App Review.

Оболочка подписана с `app-sandbox`, `network.client`, `network.server`,
`files.user-selected.read-write`, `personal-information.location`.
`phasta-backend` подписан только с `app-sandbox` + `inherit`; worker запускает
тот же executable и наследует ограничения. Временных sandbox-exceptions нет.
Схема соответствует [встраиванию helper по документации Apple](https://developer.apple.com/documentation/xcode/embedding-a-helper-tool-in-a-sandboxed-app).

| Проверка | Фактический результат |
| --- | --- |
| Сборка и подпись | `codesign --verify --deep --strict` прошёл; entitlements оболочки и helper извлечены в отчёт. Запреты файлового доступа наблюдались в работающем приложении |
| Исходные тесты | Обе сборки: 126 Python, 85 Node, нативные Wi-Fi проверки без радио. После добавления MIME-регрессии отдельно прошли 13 тестов `test_app_backend.py` |
| Первый запуск | Backend запустился, но `/` вернул ошибку доступа к `/etc/apache2/mime.types`; WKWebView показал её вместо библиотеки |
| Исправление запуска | В `app_backend/api.py` MIME-типы ограниченного набора ресурсов заданы явно. После пересборки `/health` HTTP 200, библиотека и ресурсы загрузились в WKWebView; smoke занял 0,68 с |
| Определение сети | `/api/v1/network` HTTP 200, интерфейс en0 и IPv4/подсеть определены. Shell-команды `wifi_network` не оказались блокером на этом Mac; это не проверка других macOS или разрешений |
| Внешний импорт | Реальный NSOpenPanel: выбран `runs/.../downloads/a_0250.xrz`. Чтение самой записи прошло, затем импорт упал с `Operation not permitted` на соседнем `.../a_0250.xrz.json`. Сессия не опубликована |
| Контейнерный импорт | Копия той же XRZ внутри тестового контейнера выбрана через NSOpenPanel. Worker/libxrk завершился, сессия ready: 34 полных круга, best 1:13.464. SHA-256 оригинала, список кругов и `gps.parquet` совпали с эталоном |
| Протокол MyChron — симулятор | Настоящий sandbox backend выполнил HELLO, список, TCP-скачивание 7 851 886 байт и анализ. SHA-256 совпал. Симулятор на адресе этого Mac принимал только соединения с того же адреса; настоящие приборы не опрашивались |
| UDP | Симулятор получил keepalive от sandbox worker. Приём UDP-ответа самим sandbox worker отдельно не доказан; успешная TCP-задача его не гарантирует |
| Повторный запуск/выход | Библиотека сохранилась между запусками; созданные оболочки/backend завершились. Аварийное завершение в этом Sandbox-аудите не инъецировалось |

Локальные доказательства: `reports/mas-audit-2026-11-15/`: `build*.log`,
`startup-before-fix.json`, `startup-fixed*` (JSON и PNG), `import-jobs.json`,
`evidence-summary.json` (хэши бинарников и оригинала), `*-entitlements.plist`,
`simulator*`, `api-regression.log`. Логи не входят в Git. Данные тестов находятся
в `~/Library/Containers/org.local.lapscope.sandbox-audit/Data/audit-2026-11-15/`.
Прототип, библиотека и evidence сохранены; локальный симулятор остановлен.

### Внешний импорт и экспорт исправлены — 2026-11-18

Пункт 2 подготовки релиза выполнен для локального ad-hoc Sandbox-прототипа.
Итоговая проверенная сборка — `dist/sandbox-audit.C7EIgj/Phasta.app`.
Состав 1.0 по решению пользователя — текущее приложение, включая аккаунты
и сообщество; решение записано в [чек-листе](MAC_APP_STORE_CHECKLIST.md).

Изменения:

- `app_core/library.py`: недоступный необязательный манифест пропускается
  только при `PermissionError` на проверке/чтении. Доступные манифесты
  продолжают проверяться: неверный JSON или SHA-256 не игнорируются.
  Если соседний манифест недоступен, поиск доступного родительского продолжается.
  Native staging и дополнительные права не потребовались для проверенных сценариев.
- `macos/Phasta/App.swift`: экспорт оригинала использует атомарную запись
  Foundation в выбранное назначение, как HTML-экспорт. Прежнее копирование
  во вручную созданный соседний `.phasta-UUID` воспроизводимо падало в Sandbox:
  разрешение NSSavePanel на выбранный файл не давало доступ к такому соседу.
  Для чтения временного download-файла используется `mappedIfSafe`.

Проверки через настоящие NSOpenPanel/NSSavePanel и WKWebView:

| Сценарий | Результат |
| --- | --- |
| Отдельный внешний XRZ с недоступным родительским sidecar | Импорт и анализ `a_0225.xrz` прошли, сессия ready; сохранён пустой manifest, сведения прочитаны из самой записи |
| Внешняя папка с настоящими манифестами | `a_0225.xrz` и `a_0250.xrz` готовы; доступные манифесты сохранены, соседний XRK при наличии XRZ не дал дополнительной сессии |
| Повторный импорт папки | Осталось ровно 2 сессии, первоначальные данные пилота сохранены, попытка заменить их при повторном импорте не сработала |
| Доступный манифест с неверным SHA | Задание отклонено с явной ошибкой SHA-256; готовые сессии не изменены, staging пуст |
| HTML-экспорт | Системный диалог сохранил HTML вне контейнера; встроенный JSON содержит обе сессии и 49 кругов |
| Экспорт оригинала: новый файл и замена | Оба варианта прошли; 7 851 886 байт и SHA-256 совпали с исходным `a_0250.xrz`. Перед заменой тестовое назначение содержало другие байты |
| Отмена диалогов | Отмена импорта не добавила задания/сессии; отмена экспорта не создала файл. Соседних `.phasta-*` не осталось |
| Повторный запуск | Обе сессии сохранились, startup smoke прошёл; сохранён снимок WKWebView. Тестовые процессы завершены |

Сборка запускает полный набор: **134 Python, 93 JavaScript и нативные Wi-Fi
проверки без радио**, подпись проверена. Новые Python-регрессии покрывают отказ
на stat/read sidecar, строгие ошибки доступных JSON/SHA, доступный родительский
манифест и уборку временных файлов. Рабочая библиотека не использовалась;
`dist/Phasta.app` не переключался, тестовый Bundle ID не менялся.

Доказательства: `reports/sandbox-import-2026-11-18/` (`build*.log`,
`acceptance.json`, `exports/`). Данные и снимок:
`~/Library/Containers/org.local.lapscope.sandbox-audit/Data/import-fix-2026-11-18/`.
Первый искусственный folder-fixture содержал неполный `listing` и дал
`KeyError: 'nlap'`; он заменён настоящими манифестами прибора, проверка повторена
в новой библиотеке. Этот предварительный результат сохранён отдельно и не
считается успешной проверкой папки.

Границы: это проверка на текущем Mac с ad-hoc-подписью, не Store provisioning.
Отдельные HRZ/XRK, drag/drop, долговременный доступ к папкам, сбой диска во время
записи и минимальная поддерживаемая macOS в этой задаче не проверялись.

### Необходимые изменения, в порядке принятия решений

1. **Выбран open source под GPL, 18.11.2026.** Готовить исходники конкретного
   выпуска и инструкции сборки. По решению пользователя остальные вопросы
   совместимости с Store отложены, запросы правообладателям не выполнять.
   Это решение о маршруте работы; юридическая совместимость не подтверждена.
2. **Постоянная идентичность и перенос библиотеки.** Пользователь выбрал
   `io.github.evhandel.phasta`; регистрация в Apple ещё нужна. Прежняя библиотека
   копируется по явному выбору папки до первого открытия новой библиотеки.
   CLI-пути `org.local.lapscope` сохранены; токены не экспортируются. Токен
   хранит оболочка под новым сервисом Keychain (см. «Refresh token в Keychain»);
   после перехода нужен один повторный вход.
3. **Внешние файлы — исправление проверено 18.11.2026.** Для выбранного файла
   пропускается только недоступный необязательный sidecar; доступный манифест
   с неверным SHA по-прежнему отклоняется. Папка, dedup, повторный импорт,
   HTML и экспорт оригинала проверены выше. Для магазинной подписи и остальных
   целевых macOS повторить проверку динамического доступа. Если чтение самого
   выбранного файла helper окажется недоступным, применить native staging
   либо передачу bookmark/data с корректным временем жизни доступа.
   [Apple описывает ограничения наследования динамических прав](https://developer.apple.com/library/archive/documentation/Miscellaneous/Reference/EntitlementKeyReference/Chapters/EnablingAppSandbox.html).
   На проверенной macOS сам выбранный файл оказался доступен helper, поэтому
   наблюдение не следует описывать как отказ чтения всего выбранного файла.
4. **Пути и магазинная упаковка.** Application Support/Caches получает нативная
   оболочка через FileManager и передаёт backend; проверить запуск без `LAPSCOPE_DATA_DIR`
   у отдельного пользователя/на чистом Mac. Тестовый override не доказывает
   корректность путей по умолчанию. Превратить audit-entitlements в конфигурацию
   реального Store-пакета, подписать вложенный код и provisioning, валидировать
   магазинный pkg после решения по ID. Прямой запуск helper из
   `verify-macos.py` не является тестом наследования Sandbox.
5. **Аппаратная приёмка сети.** Базовые discovery, список, download одной записи
   и анализ с MyChron 6 подтверждены 18.11.2026. Остались scan/join, чистые
   разрешения, DHCP, ручной IP, обрыв/повтор и отдельно 5S, если он будет заявлен.
   [CoreWLAN](https://developer.apple.com/documentation/CoreWLAN)
   поддерживает Sandbox через `CWWiFiClient`, используемый здесь; оснований
   заранее вырезать функцию или добавлять исключения нет. Если системные
   команды backend откажут на целевой ОС, заменить получение адреса/маски на
   CoreWLAN + `getifaddrs`, передавать сведения backend; не предлагать sudo.
6. **Лицензии конечного пакета.** Сбор уведомлений, очистка staging, инвентаризация
   Mach-O и офлайн-окно лицензий реализованы 18.11.2026; процедура ниже.
   До публичной поставки остаются соответствующие исходники конкретного
   GPL-бинарника, независимая проверка статически включённых компонентов
   и отложенные вопросы совместимости с Store.
7. **Приёмка настоящего кандидата.** После изменений проверить внешние файлы и
   папки, drag/drop, повторный импорт, NSSavePanel для HTML и оригинала, ошибки
   места/доступа, crash recovery, минимальную macOS, Keychain, privacy manifest
   и required reason APIs. Облако/карты и их разрешения в этом эксперименте не
   проверялись. Для включённого сообщества остаются отдельные Store-требования
   к аккаунту, удалению и UGC из публикационного чек-листа.

### Повторение минимального Sandbox-теста

```sh
./scripts/build-macos.sh --arch arm64 --sandbox-audit
# Подставить точный путь из последней строки сборки; не использовать обычный bundle.
audit_app='/absolute/path/to/dist/sandbox-audit.XXXXXX/Phasta.app'
audit_data="$HOME/Library/Containers/org.local.lapscope.sandbox-audit/Data/audit-repeat"
mkdir -p "$audit_data"
cp scripts/ui-smoke-sandbox-audit.js "$audit_data/probe.js"
LAPSCOPE_DATA_DIR="$audit_data/library" "$audit_app/Contents/MacOS/Phasta" \
  --ui-smoke-script "$audit_data/probe.js" --ui-smoke-output "$audit_data/startup"
cat "$audit_data/startup" "$audit_data/startup.checks.json"
```

Использовать новый каталог для каждой проверки. `probe.js` проверяет только
загрузку библиотеки, health и определение сети: он не импортирует файлы, не
сканирует подсеть и не проверяет прибор. Проверить оба JSON и PNG: smoke harness
использует `try?` для записи, поэтому путь evidence вне контейнера может молча
не сохраниться. Не запускать наследующий helper напрямую из терминала.

## License collection and package inventory

`backend.spec` invokes `scripts/collect-macos-licenses.py` after PyInstaller
analysis. It replaces `build/licenses` and selects distributions from actual
modules, runtime hooks, binaries and package data. Installed build-only tools
are not automatically included. Python's `lib/pythonX.Y/LICENSE.txt` is supported,
with framework-layout fallback; missing or empty notices fail the build.
Native Homebrew libraries are mapped through their installed receipts/formulae.
Version-pinned supplemental notices are in `packaging/macos/licenses/`.
Collection and ordinary builds require no network for these notices.

Before signing, `scripts/verify-macos-licenses.py --write` checks every physical
Mach-O and writes `Contents/Resources/licenses/inventory.json` and `inventory.md`.
The manifest contains component versions, source origins and SHA-256 of notices
and original native inputs, without developer paths. All supplier notices are
retained, including bundled-library notices in wheel licenses. Versions in native
rows identify the owning wheel/Homebrew package, not necessarily every embedded
library's own version. System libraries referenced from `/usr/lib` and
`/System/Library` are dependencies, not redistributed files.

After signing, the build checks the inventory and notice hashes again and writes
`license-verification.json` beside that versioned `Phasta.app`, including hashes
of final signed Mach-O files. Unknown native files, missing notices and external
non-system absolute library dependencies stop the build before publishing the alias.
Read-only repeat (also valid for the Sandbox audit package; does not launch a helper):

```sh
.venv-build/bin/python scripts/verify-macos-licenses.py --app dist/Phasta.app
```

Phasta → «Лицензии и исходники…» opens a separate offline WKWebView window with
RU/EN surrounding text and unmodified supplier notices. It works without backend,
account or internet; only an explicit click opens the project repository in the
system browser. `scripts/ui-smoke-licenses.js` is run by the native shell with
`--ui-smoke-licenses --ui-smoke-script ... --ui-smoke-output ...`; add
`--ui-smoke-english` for English. Sandbox smoke files/output belong in its container.

This mechanism is not a corresponding-source archive, an exhaustive independent
audit of static dependencies, or permission to distribute GPL code through the Store.
The remaining publication work is tracked in the license audit and Store checklist.

Acceptance on 18 November 2026: isolated ad-hoc Sandbox package
`dist/sandbox-audit.NhGZTu/Phasta.app`; 143 Python tests (including 9 license
regressions), 93 JavaScript tests and native Wi-Fi tests without radio passed.
All 159 Mach-O files mapped to the inventory; 26 components, 70 displayed notice
documents plus 2 provenance records. Post-signing inventory and
`codesign --verify --deep --strict` passed. Native RU/EN license smoke checks and
screenshots passed; normal Sandbox startup returned health/network/sessions HTTP
200 in a new empty test library. No physical MyChron/cloud flow was run.
Evidence: `reports/licenses-2026-11-18/acceptance.json`, `inventory.json`,
`inventory.md`, `license-verification.json`, `build-final.log`, `*-final*`.
The normal `dist/Phasta.app` alias was not switched.

## Проверка состава бандла — 24.11.2026

`scripts/check-bundle-contents.py --app <Phasta.app>` проверяет, что в бандл не
попали пользовательские данные, секреты и лишние файлы разработки. `build-macos.sh`
вызывает её во всех режимах после `verify-macos-licenses.py --write` и до подписи;
любая находка останавливает сборку до подписи и публикации `dist/Phasta.app`.
Повторить вручную (подходит и для подписанной сборки — `embedded.provisionprofile`
разрешён):

```sh
.venv-build/bin/python scripts/check-bundle-contents.py --app dist/Phasta.app
```

Сканируются все файлы (`MacOS`, `Resources`, `web/`, `Frameworks`), встроенный
PKG/PYZ PyInstaller в `phasta-backend` (разбирается самим скриптом, без
PyInstaller), `base_library.zip` и прочие zip/gz:

- имена: записи `*.xrz/*.hrz/*.xrk/*.drk`, `*.parquet`, `*.sqlite/*.db`, `.env*`,
  `*.local.json`, `races.json`, ключи и профили, журналы, `.DS_Store`; каталоги
  `runs/`, `reports/`, `analysis/`, `tests/`, `cloud/`, `.git`, `__pycache__`,
  `.cache`, `.venv*`, `sample_data`; модули PYZ `cloud`, `tests`, `scripts`;
  символические ссылки за пределы бандла;
- содержимое: приватные ключи PEM, ключи AWS/Google/Stripe, JWT, токены
  GitHub/Slack, ArcGIS-подобные ключи; личные пути `/Users/<имя>` (кроме
  `/Users/runner` сборочных машин в сторонних колёсах), путь проекта и домашний
  каталог сборщика;
- в собственном коде и ресурсах (модули проекта в PYZ, `web/`, оболочка, plist,
  JSON-конфигурации): e-mail, кроме `SUPPORT_EMAIL` из `app_core/support.py`, и
  строковые присваивания паролей/токенов/ключей (тестовые аккаунты).

Ключ ArcGIS проверяется по механизму, а не по значению: разрешён только
`Contents/Resources/arcgis.json` ровно с полем `arcgis_api_key` (так его пишет
`backend.spec`; пустой ключ — сборка без подложки), плюс ссылка PyInstaller из
`Frameworks`. Значение читается из бандла только для того, чтобы убедиться, что оно
не встречается в других файлах и модулях. `community-public.json` проходит тот же
allowlist `validate_public_config`, что и при сборке. Вывод — правило и место
находки, без значений; код возврата 1 при находке или нечитаемом архиве.
Тест — `tests/test_check_bundle_contents.py` (синтетический бандл).

Ручная проверка 24.11.2026 сборки `dist/release.c2PziD/Phasta.app` (1109 файлов,
956 модулей PYZ): записей, баз, облачного кода, тестов проекта, конфигураций,
секретов, личных путей и посторонних e-mail нет; ключ ArcGIS только в
`arcgis.json`, в `build-macos.sh` и журнале сборки не выводится. Найдены сторонние
тестовые данные `pyarrow/tests` (`*.parquet`, `*.orc`, `*.feather`) — исключены в
`backend.spec` — и примеры `matplotlib/mpl-data/sample_data`, которые исключает
`exclude_unused_data` сборщика лицензий. До пересборки эта сборка проверку не
проходит (7 находок, только эти каталоги). В бандле остаются заголовки C/C++
`pyarrow/include` и Cython — не секреты, отдельная оптимизация размера.

## Normal local build

Normal local build:

```sh
./scripts/build-macos.sh --arch arm64
./scripts/make-dmg.sh
```

ArcGIS imagery uses a deliberately distributable application API key. The
build reads `LAPSCOPE_ARCGIS_CONFIG` or `.cache/private/arcgis.json` (ignored,
mode 0600), selects only `arcgis_api_key`, and packages it as `arcgis.json`.
No key value belongs in source, documentation or logs. The app injects this
configuration into its authenticated local viewer; standalone HTML exports
never read it. A build without a credential retains offline trajectories and
shows a clear message if satellite is selected. To rotate an expired key,
replace the private configuration and rebuild. The distributed key is
extractable from the app; restrict its privileges and monitor ArcGIS usage.
The [2026-11-19 audit](ARCGIS_AUDIT.md) found unused Static Basemap Tiles and
Static Maps privileges in the current credential. PAYG is disabled; expiry is
2027-09-30. For privilege reduction, use separate credentials and distribute
the replacement build before invalidating the old key. Editing the existing
credential can invalidate keys used by installed copies. A secondary key in
the same credential shares its privileges. The audit did not rotate any key.

The Phasta icon is generated before PyInstaller packaging and supplied to the
runtime bundle as well as the native app, so Finder and the Dock use the same
icon. The packaged app has no generic `icon-windowed.icns`.

The build script runs the Python, Node and native Wi-Fi suites, packages the Python runtime,
compiles AppKit/WKWebView, signs nested code before the outer app and verifies
the result. It needs the pinned `.venv-build`, Node, and configured Xcode tools.
These tools are development dependencies; users of the app do not need them.
The canonical output is `dist/Phasta.app`; the DMG script packages it by default.
It is a symlink to a verified bundle in `dist/release.*/Phasta.app`, published
only after signing and the native self-test succeed. Each build has its own
directory so an open development copy keeps reading its original runtime.
The obsolete `Phasta-latest.app` symlink is removed after a successful build.
If `dist/Phasta.app` is an old physical bundle that is still running, quit it
before rebuilding; the script refuses to replace that running copy.
Old release directories are local artifacts, excluded from Git. Remove them
only after closing apps launched from them and retain the current symlink target.

For native interface checks, launch the bundle executable with
`LAPSCOPE_DATA_DIR` pointing to an isolated test library, `--ui-smoke-script`
pointing to a script in `scripts/`, and `--ui-smoke-output` to an output prefix.
The harness saves checks, page text and a WKWebView PNG snapshot. Optional
`--ui-smoke-size 800 850` sets the content viewport for responsive checks
(only when `--ui-smoke-output` is supplied; not below the 800×600 window
minimum); `--ui-smoke-path` selects the initial
local page. Never use the working library for scripts that change data.

The native Wi-Fi checks can also run independently with
`./scripts/test-wifi-setup.sh`. They exercise pure/injected behavior without
requesting Location permission, scanning networks or associating with a network.
The shell links CoreWLAN and CoreLocation, and its generated Info.plist includes
the Location purpose strings described in [WIFI_SETUP.md](WIFI_SETUP.md).

Packaged backend acceptance, using isolated test libraries and the nine existing
local recordings:

```sh
.venv-build/bin/python scripts/verify-macos.py
```

The verifier leaves evidence in `reports/macos-acceptance-results.json` and an
isolated `.cache/macos-acceptance-*` directory. It intentionally kills only
processes it creates to exercise crash recovery. It does not contact a MyChron.
Bundle contents use the same audit as the build, including the hash-checked
demo allowlist. Historical all-zero RPM exports are not required: unavailable
RPM must have matching diagnostic metadata and no CSV/Parquet output; usable
RPM and the remaining reference exports are still compared byte for byte.

## Developer ID and notarization

The following is an explicit **future release workflow**. It has not been run
with a Developer account. It uploads the requested artifact to Apple's Notary
service and attaches the accepted ticket in place. A configured Developer ID
Application identity and a Keychain profile are prerequisites; passwords and
private keys must not be placed in the repository or command arguments.

Configure credentials once using the interactive Apple command:

```sh
xcrun notarytool store-credentials 'lapscope-notary'
```

Build and validate first, then sign with the actual identity from Keychain:

```sh
./scripts/sign-macos.sh --app dist/Phasta.app \
  --identity 'Developer ID Application: YOUR NAME (TEAMID)'
./scripts/notarize-macos.sh --app dist/Phasta.app \
  --keychain-profile lapscope-notary
```

This script rejects ad-hoc signatures and apps without Hardened Runtime before
uploading. It records the structured submission response and only staples after
an explicit `Accepted` status. It validates the ticket and stops at any error.
Credentials are read from Keychain. Submission evidence remains under
`dist/notarization/`; the temporary upload ZIP is removed.

Only after the application has its ticket, package that application in the DMG:

```sh
./scripts/make-dmg.sh --app dist/Phasta.app
codesign --sign 'Developer ID Application: YOUR NAME (TEAMID)' --timestamp \
  dist/Phasta-arm64.dmg
./scripts/notarize-macos.sh --dmg dist/Phasta-arm64.dmg \
  --keychain-profile lapscope-notary
```

Do not rebuild or re-sign the app between its accepted submission and DMG
creation. App and DMG are submitted separately so each receives a ticket.
Signing and stapling the DMG changes its bytes: the final authoritative SHA-256
and byte count are written in the successful DMG submission's `artifact.json`.
`Phasta-build-manifest.json` describes the image before subsequent release
signing/stapling; regenerate final distribution metadata before publication.

The current `make-dmg.sh` labels its build manifest as an ad-hoc local build.
For a public release, update this metadata to describe the actual identity and
final notarized artifact. No Developer ID success is implied by local signing.

Before publication, validate the downloaded/quarantined DMG and app on a clean
Mac, including offline Gatekeeper behavior, the oldest supported macOS,
Local Network permissions and hardware transfers. Include corresponding source,
build scripts and bundled license notices as required by the project's GPL
distribution model. macOS 14 is presently a binary deployment floor, not a
tested compatibility promise; Intel is not included.

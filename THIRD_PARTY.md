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
Dependency notices are collected from the resolved PyInstaller graph into
`Contents/Resources/licenses` and are accessible offline from the native
Phasta → Licenses and Source Code menu. `manifest.json` records components,
versions, source origins and notice hashes; `inventory.json` / `inventory.md`
map every physical packaged Mach-O to its owning component. Post-signing hashes
are saved beside the app in `license-verification.json`.

The installed Cython 3.3.0 wheel omits license texts. Exact upstream texts and
their provenance/hashes are retained in `packaging/macos/licenses/cython-3.3.0`.
The zstd 1.5.7 divsufsort MIT notice is retained similarly; Homebrew's top-level
zstd notices alone omit it. Collection uses these files offline and rejects an
unreviewed version. Python's stdlib license and the notices of separately bundled
Homebrew libraries are collected from their installed packages. SQLite's notice
is taken from the copyright disclaimer at the beginning of its installed header.

Supplier notices for wheels include embedded libraries (for example Pillow,
NumPy and Matplotlib); they are retained in full. Owning wheel versions do not
claim to identify every static subcomponent's version. This inventory does not
establish Store licensing rights or supply the complete corresponding source
archive for a public GPL release.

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

Release audit, 2026-11-19: [ArcGIS account, terms, attribution and key rotation](docs/ARCGIS_AUDIT.md).
The actual credential currently permits Basemap Styles, Static Basemap Tiles
and Static Maps; the latter two services are not used by Phasta. It has no
item, analysis or administrative access. PAYG is disabled; the dashboard shows
expiry on 2027-09-30. Narrowing privileges and publishing user-facing map terms
remain open release actions. No remote credential or billing setting was changed.
The live service and attribution passed RU/EN checks in WKWebView.

Primary references:
- World Imagery tile workflow: https://developers.arcgis.com/maplibre-gl-js/maps/raster-tile-basemaps/display-multiple-basemap-layers/
- Service data: https://developers.arcgis.com/rest/basemap-styles/service-data/
- Attribution: https://developers.arcgis.com/documentation/glossary/data-attribution/
- Client API keys: https://developers.arcgis.com/documentation/mapping-apis-and-services/security/security-best-practices/
- Location Platform agreement: https://www.esri.com/content/dam/esrisites/en-us/media/legal/platform/platform-legal.pdf
- Pricing and free-tier billing: https://location.arcgis.com/pricing/ and https://location.arcgis.com/help/billing/

## Шрифты и изображения (проверено 24.11.2026)

Инвентаризация по исходникам (`web/`, `macos/`, `scripts/`, `packaging/`) и по
текущему бандлу `dist/release.c2PziD/Phasta.app` (до правки исключений ниже;
пересборка в рамках проверки не выполнялась). Вывод — инженерная сверка
лицензий, а не юридическое заключение.

| Ресурс | Где | Источник | Лицензия / условия | Уведомление в поставке |
| --- | --- | --- | --- | --- |
| Red Hat Display, Text, Mono 1.030 (variable TTF) | `web/fonts/*.ttf` → `Contents/Resources/web/fonts`; base64 в автономных HTML | [google/fonts](https://github.com/google/fonts/tree/main/ofl) `ofl/redhat{display,text,mono}`, upstream [RedHatOfficial/RedHatFont](https://github.com/RedHatOfficial/RedHatFont); SHA-256 совпадают с файлами google/fonts на 24.11.2026 — без изменений | SIL OFL 1.1, © 2024 The Red Hat Project Authors; Reserved Font Name не заявлен. Нельзя продавать шрифты отдельно; бесплатная поставка в составе ПО разрешена | `web/fonts/OFL.txt` (тот же SHA-256, что в google/fonts) — меню «Лицензии и исходники» (компонент Red Hat fonts) и автономные HTML-отчёты |
| Иконка приложения `Phasta.icns` (и PhastaRuntime) | `Contents/Resources/Phasta.icns` | Рисуется кодом при сборке: `scripts/make-app-icon.swift` (тёмный скруглённый квадрат, бирюзовая линия трассы, белая точка старта). Внешнего макета нет; образ логотипа сгенерирован пользователем в ChatGPT (OpenAI), см. [решение ниже](#логотип-и-иконка-решение-24112026) | Часть Phasta, GPL-3.0-or-later; сторонних изображений нет | `LICENSE` Phasta в меню лицензий |
| Логотип `web/phasta-logo.png` (64×64) | Шапка интерфейса, экран запуска, автономные отчёты | Попиксельно совпадает с 32 pt-вариантом того же `make-app-icon.swift`; происхождение образа — как у иконки | Как иконка | Как иконка |
| SVG-иконки навигации (Сессии, Трассы, Устройство, Настройки) | inline в `web/app.html` (просмотрщик берёт шапку оттуда) | Нарисованы в проекте: 2–3 примитива `rect`/`path`/`circle` на сетке 20×20; комментариев о наборах (Lucide, Material, SF Symbols и т. п.) нет, совпадений с их путями не найдено | Часть Phasta | — |
| Схемы трасс, графики, стрелки | SVG/Canvas, генерируются JS из данных | Phasta | Часть Phasta | — |
| Символы интерфейса (▶ ● ✓ ← → и др.) | текст в `web/*` | Обычные символы Unicode, рисуются шрифтами системы/Red Hat; символов Private Use Area (SF Symbols) нет | — | — |
| Системные шрифты (`-apple-system`, `BlinkMacSystemFont`, SF, `ui-monospace`, Menlo; в нативных окнах `NSFont.systemFont`) | CSS `font-family`, AppKit | macOS | Не распространяются Phasta: используются установленные шрифты ОС | Не требуется |
| Подложка ArcGIS World Imagery | Загружается по сети | Esri и поставщики данных | Условия ArcGIS, см. раздел выше | Атрибуция на карте |
| Matplotlib DejaVu Sans / Sans Mono / Serif | `Contents/Resources/matplotlib/mpl-data/fonts/ttf` | Wheel matplotlib 3.11.2. **Используется**: `telemetry.plot_session` задаёт `DejaVu Sans` для превью `preview.png` (кириллица в подписях) | Bitstream Vera license + public domain (изменения DejaVu) + Arev; переименование при модификации | `LICENSE_DEJAVU` в меню лицензий (matplotlib) |
| Matplotlib STIX, Computer Modern (BaKoMa `cm*.ttf`, `cm*.afm`), LastResortHE | там же | Wheel matplotlib; запасные шрифты mathtext и для отсутствующих глифов, загружаются по требованию | STIX — OFL 1.1 (RFN «STIX Fonts»), BaKoMa Fonts Licence, LastResort — OFL 1.1; файлы не изменены | `LICENSE_STIX` и разделы общего `LICENSE` matplotlib |
| Метрики 14 базовых PDF-шрифтов Adobe | `mpl-data/fonts/pdfcorefonts/*.afm` | Wheel matplotlib, загружены разработчиками matplotlib с сайта Adobe | Разрешение Adobe: копировать/распространять при сохранении уведомлений и только вместе с `readme.txt` | `readme.txt` лежит рядом с AFM; с 24.11.2026 добавлен и в меню лицензий (`EXTRA_NOTICES` в `scripts/collect-macos-licenses.py`) |
| Метрики остальных 35 PostScript-шрифтов Adobe (`afm/p*.afm`) | были в `mpl-data/fonts/afm` | Wheel matplotlib | «Copyright Adobe… All Rights Reserved» без текста разрешения в wheel | **Исключены из поставки** (нужны только PS-бэкенду с `ps.useafm`) |
| Иконки панели инструментов matplotlib | были в `mpl-data/images` (png/svg/pdf) | matplotlib; генерируются из Font Awesome 4.7 | matplotlib/OFL | **Исключены** (нужны только GUI-бэкендам; у Phasta только Agg) |
| Примеры matplotlib (`grace_hopper.jpg`, `Minduka_Present_Blue_Pack.png`, `logo2.png`, данные) | были в `mpl-data/sample_data` | matplotlib | Происхождение отдельных изображений в wheel не описано | **Исключены** (только для `cbook.get_sample_data` в примерах) |

Исключения задаёт `UNUSED_DATA` в `scripts/collect-macos-licenses.py`
(применяется в `packaging/macos/backend.spec` до сбора уведомлений; отдельный
фильтр `sample_data`/`pyarrow/tests` там же добавлен проверкой состава бандла).
Проверено 24.11.2026: на копии matplotlib 3.11.2 без этих каталогов и
`afm/p*.afm` проходят `tests/test_telemetry.py`, `tests/test_rpm.py`,
`tests/test_analysis_stages.py` (рисуют `preview.png`) и отрисовка mathtext/
кириллицы в Agg. В собранном пакете исключение подтверждается только следующей
сборкой. Других шрифтов и изображений в бандле нет (Pillow, NumPy, pyarrow и
Python stdlib изображений не поставляют; tkinter исключён).

`docs/` и `reports/` изображений в Git не содержат; `dist/LapScope-design-*`
и `.cache/…` — локальные артефакты вне поставки и вне Git.

Проверка названия «Phasta» по базам товарных знаков — в разделе
[«Название Phasta — предварительная проверка»](#название-phasta--предварительная-проверка-24112026).

### Логотип и иконка: решение 24.11.2026

Со слов пользователя (24.11.2026): внешнего макета, дизайнера или стока нет;
логотип сгенерирован самим пользователем в ChatGPT (OpenAI). В поставке иконка
`Phasta.icns` и `web/phasta-logo.png` получаются кодом `scripts/make-app-icon.swift`
(написан в проекте), готовых сторонних растров в репозитории и бандле нет.

- Условия OpenAI: [Terms of Use](https://openai.com/policies/terms-of-use/)
  (редакция от 01.01.2026, сверено 24.11.2026), раздел «Ownership of content»:
  в пределах, разрешённых законом, права на Input остаются за пользователем, а
  OpenAI передаёт пользователю все свои права на Output («We hereby assign to you
  all our right, title, and interest, if any, in and to Output»). Там же оговорено,
  что другие пользователи могут получить похожий Output, и передача не распространяется
  на чужой Output. Ограничений на использование Output как логотипа или иконки
  приложения в этом разделе нет.
- Оговорка: охраноспособность изображений, созданных ИИ без существенного
  творческого вклада человека, ограничена в ряде юрисдикций (например, позиция
  [U.S. Copyright Office](https://www.copyright.gov/ai/)). Это касается возможности
  запретить копирование другим, а не права самим использовать изображение. Для нашей
  цели — использовать как иконку и логотип бесплатного приложения — препятствий нет.
  Эксклюзивность образа не гарантируется; регистрация логотипа как товарного знака
  не планируется.

### Товарные знаки AiM (проверено 24.11.2026)

Phasta не использует логотипы, фирменные цвета или иконки AiM: иконка — линия
трассы бирюзового цвета на тёмном фоне. AiM, MyChron и Race Studio упоминаются
только описательно (совместимость, имена Wi-Fi-сетей прибора `AIM…`, названия
форматов). Уведомление о независимости RU/EN — в панели «О Phasta»,
в разделе «О Phasta» настроек и в README. Заголовок CLI-отчёта
«RACE STUDIO MAC / ЛОКАЛЬНЫЙ ПРОТОТИП» (наследие старого имени проекта)
заменён на «PHASTA / ЛОКАЛЬНЫЙ ОТЧЁТ»; запасной текст просмотрщика
«MYCHRON / АНАЛИЗ КРУГОВ» — на «Phasta / АНАЛИЗ КРУГОВ».

### Название Phasta — предварительная проверка, 24.11.2026

**Это не юридическое заключение и не полный поиск на свободу использования.**
Инженерный просмотр публичных баз, чтобы найти очевидные препятствия до выпуска.
Искали точное «PHASTA» и близкие написания и звучания (PHAST, PHASTAR, PHASTER,
FASTA, «ФАСТА») с упором на классы МКТУ 9 (ПО), 42 (SaaS, анализ данных),
12 (транспорт), 28 и 41.

Где искали:

- USPTO [Trademark Search](https://tmsearch.uspto.gov/) — `PHASTA`: 0 записей;
  `PHAST*` — 41; `FASTA` — 34. Карточка FASTA проверена в
  [TSDR](https://tsdr.uspto.gov/#caseNumber=88370673&caseSearchType=US_APPLICATION&caseType=DEFAULT&searchType=statusSearch).
- [TMview](https://www.tmdn.org/tmview/#/tmview/results?page=1&pageSize=100&criteria=C&basicSearch=PHASTA)
  (EUIPO и национальные ведомства ЕС, UKIPO, а также RU, GE, US, CN, WIPO и др.):
  «содержит PHASTA» — 261 запись (в основном PHASTAR, ALPHASTAR и т. п.); точное
  PHASTA — одна запись; слово FASTA — 206; «содержит PHAST» — первые 100 записей.
- [WIPO Global Brand Database](https://branddb.wipo.int/en/similarname) (77,7 млн
  записей из 90 источников): «содержит слово PHASTA» — 1 запись (тот же истёкший
  британский знак). Нечёткий и фонетический режимы дают тысячи совпадений с PASTA,
  их не разбирали.
- [WIPO Madrid Monitor, IR 1486024](https://www3.wipo.int/madrid/monitor/en/showData.jsp?ID=ROM.1486024) —
  территории действия знака FASTA.
- App Store (iTunes Search API, витрины US, DE, GB, RU; iOS и macOS), Google Play
  (веб-поиск), веб-поиск, WHOIS доменов.

| База / источник | Знак | Владелец | Классы | Статус | Ссылка / номер |
| --- | --- | --- | --- | --- | --- |
| UKIPO (через TMview, WIPO GBD) | PHASTA | Steven Anthony James Kent | 30, 43 | **Истёк** 01.08.2015 | UK00002398236 |
| USPTO, DPMA, WIPO (Madrid), UKIPO, CIPO, INPI BR | **FASTA** | Bayerische Motoren Werke AG (BMW) | 9, 35, 38, 42 | **Действует** | DE 302019101966 (базовый); IR 1486024 — охрана в EU, GB, RU, TR, CA, CN (частичный отказ), JE; US рег. 6040255 (сер. 88370673); BR 917697758/839/960 |
| EUIPO, UKIPO, CNIPA | PHASTAR | Vivos Technology Limited | 35, 42 | Действует | EU 013264254, UK00913264254, CN 45093959/45074516 |
| NIPO (NO), CNIPA | PHAST | DNV AS | 9, 35, 41, 42 | Действует | NO 202308665, CN 75928525/75945426 |
| UKIPO | PHAST | BAE Systems plc | 42 | Действует | UK00003241444 |
| UKIPO | PHAST | IngeniumAI Limited | 9, 42 | Действует (2025) | UK00004172944 |
| INPI (FR) | PHAST | PHAST SARL; PHAST-SERVICES SARL | 9, 35, 38, 42 | Действуют | FR 5162219 (2025), FR 3697845 |
| USPTO | PHAST | Phrontier Technologies, LLC | 9 (передача видео) | Действует | 86700325 |
| USPTO, WIPO и др. | PHASTER | Zephyros, Inc. | 1, 12, 17 | Действует | US 90680588, IR 1631597 |
| USPTO | PHASTEK | Phastek Performance, LLC | 7, 11, 12 | Действует | 88098005 |
| DPMA, EUIPO | Phastr / PHASTR | Resonanz Energy RE GmbH; Lukas Pfaffernoschke | 9, 35, 38, 39, 42, 44 / 35, 42, 44 | Действуют | DE 3020210184072, EU 018553692 |
| KIPO, CGDPTM (IN) | FASTA; FASTA LAB | Micro Digital Co.; частное лицо (IN) | 9, 10; 42 | Действуют | KR 4020190203385; IN 4423585 |
| Не знак (проверка по поиску) | PHASTA | Научный CFD-решатель (Parallel Hierarchic Adaptive Stabilized Transient Analysis), RPI / Univ. of Colorado | — | Открытый код, регистраций PHASTA не найдено | [описание](https://fluid.colorado.edu/wiki/index.php/PHASTA) |
| Не знак | FASTA | Формат последовательностей в биоинформатике | — | Общеупотребительный термин | — |
| App Store | «Phasta» | — | — | Не найдено (US, DE, GB, RU) | Ближайшие: «Phast» (Connectiva Tecnologia, физиотерапия; её BR-знаки Phast в 41/44 прекращены); «Fasta…» — трекеры голодания и еда |
| Google Play | «Phasta» | — | — | В видимой выдаче не найдено | — |
| Домены (WHOIS) | phasta.com, phasta.net | Неизвестно | — | Заняты (с 2005 и 2024); .com по HTTPS не отвечает, у .net нет DNS | phasta.io, phasta.org — свободны; phasta.app — не определено |

Оценка риска: **низкий по точному названию, средний из-за FASTA (BMW)**.

- Точного совпадения среди действующих знаков нет ни в одной просмотренной базе;
  единственный «PHASTA» — британский знак для еды/ресторанов, истёк в 2015 году.
  Приложений и компаний с этим именем в автоспорте и ПО не найдено.
- Главный фактор — **FASTA** компании BMW. «Phasta» и «FASTA» отличаются одной
  буквой и звучат одинаково в английском, немецком и русском («ph» = «f»).
  Перечни частично совпадают с нашей областью: «анализ технических данных
  транспортных средств» (42), «мониторинг данных транспортных средств» (35),
  в DE и по международной регистрации (EU, GB, RU, CA и др.) — ещё и ПО для
  обработки и анализа данных, в том числе данных ТС (9). Анализ телеметрии
  картинга — это и есть анализ данных транспортного средства.
  Смягчающие обстоятельства: в США при продлении (§ 8, принято 20.07.2026)
  BMW исключила из класса 9 «ПО для анализа данных ТС» и программы обработки
  данных, что косвенно говорит об отсутствии такого использования в США; публичного
  продукта BMW под именем FASTA поиск не нашёл (похоже на внутреннюю B2B-платформу);
  у Phasta другой рынок (любители картинга, бесплатное приложение), другое
  написание и оформление. Охрана в EU действует с 12.03.2020, поэтому после
  12.03.2025 знак уязвим к прекращению за неиспользование, но доказать
  неиспользование — задача юриста, а не наша.
- PHAST (DNV — ПО анализа промышленных рисков, BAE Systems, французские и британские
  ИТ-компании), PHASTAR (биостатистика), PHASTER/PHASTEK (детали и материалы
  для транспорта, класс 12), PHASTR — другие товары или рынки, а визуальное
  сходство с Phasta ниже. Риск низкий.
- CFD-решатель PHASTA и формат FASTA — не зарегистрированные знаки; риск путаницы
  у потребителей низкий, но поиск в интернете по названию будет зашумлён ими
  (и словом «pasta»: PHASTA произносится как «паста»).

Рекомендации:

1. До публичного выпуска в Mac App Store показать эту справку юристу по
   товарным знакам (желательно с практикой в EU/DE): оценить FASTA BMW
   (IR 1486024, DE 302019101966, US 6040255) применительно к ПО анализа
   телеметрии в классах 9 и 42.
2. Сейчас знак PHASTA не регистрировать. Заявка в классах 9 и 42 делает название
   заметнее и почти наверняка упрётся в FASTA: при экспертизе по относительным
   основаниям (US, CN, RU, TR и др.) или через возражение BMW (EUIPO, DPMA).
   Вернуться к вопросу, если юрист сочтёт риск приемлемым и понадобится защита имени.
3. В карточке и интерфейсе не писать имя через «F», не использовать сине-белую
   гамму и стилистику BMW, не упоминать BMW. Подзаголовок вида «Анализ телеметрии
   MyChron» оставляет имя и область описательно разными.
4. Доступность названия в App Store окончательно покажет только резервирование
   имени в App Store Connect (этап 2 чек-листа).
5. Держать запасное имя на случай претензии; переименование затронет bundle
   display name, `web/`, документацию и облачный клиент, но не Bundle ID.

Ограничения проверки:

- Не проверено напрямую (данные взяты только из TMview и WIPO GBD):
  - [UK IPO](https://trademarks.ipo.gov.uk/ipo-tmtext): сайт показал проверку
    браузера Cloudflare (HTTP 403), обходить её не стали.
  - [EUIPO eSearch plus](https://euipo.europa.eu/eSearch/): отдельно не открывали,
    данные EUIPO есть в TMview.
  - Роспатент/ФИПС ([поисковая платформа](https://searchplatform.rospatent.gov.ru/),
    [открытые реестры](https://www1.fips.ru/registers-web/)): для поиска по
    обозначению нужна учётная запись, открытые реестры ищут только по номеру.
    Данные RU есть в TMview, но полнота не гарантирована.
  - Сакпатенти (Грузия, [sakpatenti.gov.ge](https://www.sakpatenti.gov.ge/)):
    поисковый сервис из встроенного браузера не открылся; данные GE есть в TMview.
- В Global Brand Database фильтр по классам применить не удалось, нечёткую и
  фонетическую выдачу (18 тыс. и 255 тыс. записей) целиком не разбирали. Из TMview
  разобраны только первые 100 записей по PHAST и FASTA.
- Не охвачены: незарегистрированные права (common law, фирменные наименования),
  изобразительные знаки и сходство логотипа, заявки, ещё не попавшие в базы
  (обычно до нескольких месяцев), базы стран вне TMview/GBD, точное воспроизведение
  поиска с учётом транслитерации в каждой стране.
- Выводы о сходстве и о рисках — оценка инженера, а не юриста.

# Phasta 1.0: карточка App Store и инструкция для App Review

Черновик от 30.11.2026 для этапа 6 [чек-листа](MAC_APP_STORE_CHECKLIST.md). Тексты полей —
на английском, их копировать в App Store Connect как есть. Русская локализация — по
желанию (решение пользователя 30.11.2026), её тексты ниже. Пояснения — на русском.
Ограничения длины полей сверены скриптом; Apple может поменять их — перед вводом
App Store Connect сам покажет счётчик.

Правило товарных знаков ([THIRD_PARTY.md](../THIRD_PARTY.md)): AiM, MyChron и Race Studio
не используются в названии, подзаголовке и ключевых словах — только описательно в
описании, с оговоркой о независимости.

## Общие поля

| Поле | Значение |
| --- | --- |
| Name (≤ 30) | `Phasta – Lap Telemetry` |
| Primary category | Sports |
| Secondary category | Utilities |
| Price | Free (Tier 0), без встроенных покупок и подписок |
| Availability | Все страны и регионы, **кроме Франции** |
| Copyright | `2026 Evgenii Gendel` — имя как в аккаунте Apple Developer (магазин всё равно показывает его как продавца) |
| Support URL | https://evhandel.github.io/phasta/support/ |
| Marketing URL | https://evhandel.github.io/phasta/ |
| Privacy Policy URL | https://evhandel.github.io/phasta/privacy/ |
| Version / build | 1.0 / следующий номер из `packaging/macos/version.json` |
| Version release | Manually release this version |
| Trader status (EU) | Not a trader (см. этап 2 чек-листа) |

## English (primary)

**Subtitle** (≤ 30)

```
Kart telemetry & lap compare
```

**Promotional text** (≤ 170, можно менять без новой сборки)

```
See exactly where you gain and lose time. Download sessions over Wi-Fi or import files, compare up to four laps on the map and charts, and find your theoretical best.
```

**Keywords** (≤ 100 байт — кириллица занимает 2 байта; через запятую без пробелов; слова из названия и подзаголовка не повторяются)

```
karting,racing,laptimer,data,logger,gps,sectors,motorsport,track,speed,rpm,analysis,driver,coach
```

**Description** (≤ 4000)

```
Phasta turns your kart and race recordings into answers: where you were faster, where you lost time, and what your best possible lap looks like.

GET YOUR SESSIONS IN
• Download recordings straight from a MyChron over its Wi-Fi. No cables, no internet needed at the track.
• Or import XRZ, HRZ and XRK files, or drag whole folders into the window.
• No device with you? Open the built-in demo session and explore right away.

COMPARE LAPS
• Put up to four laps side by side, from the same session or from different days.
• Racing lines on the map, speed, RPM and temperatures on the charts, all linked to one cursor.
• A running time delta shows where each lap gains or loses against the reference.
• Braking and acceleration markers and replay with ghosts make the differences easy to see.

SECTORS AND THEORETICAL BEST
• Split the track into sectors once and Phasta reuses them for every session at that track.
• Sector times for every lap and the theoretical best lap built from your best sectors.
• Lap time chart for the whole session; laps you exclude are greyed out.

YOUR DATA STAYS YOURS
• Everything runs on your Mac, offline, with no account required.
• No ads, no analytics, no tracking.
• Phasta only reads from the device. It never changes its settings, clock or firmware.
• Missing GPS stays missing: Phasta doesn’t invent data.

OPTIONAL COMMUNITY
• Sign in with Apple to publish your best laps for a track and compare your line against other drivers.
• Published laps are public. You can withdraw them or delete your account at any time.

SATELLITE MAP
• Optional satellite imagery from Esri under your racing lines. It needs an internet connection; everything else works offline.

Free, with every feature included. Requires a Mac with Apple silicon.

Downloading over Wi-Fi is tested with MyChron 6. Phasta is an independent app and is not affiliated with or endorsed by AiM Tech. AiM, MyChron and Race Studio are trademarks of their owners and are mentioned only to describe compatibility.

Phasta is open source under the GNU GPL.
```

## Русский (по желанию)

**Subtitle**

```
Телеметрия и сравнение кругов
```

**Promotional text**

```
Смотрите, где вы выигрываете и теряете время. Скачивайте заезды по Wi-Fi или импортируйте файлы, сравнивайте до четырёх кругов и находите теоретически лучший круг.
```

**Keywords**

```
картинг,гонки,круги,сектора,трасса,gps,karting,laptimer,rpm
```

**Description**

```
Phasta превращает записи заездов в ответы: где вы были быстрее, где потеряли время и каким мог бы быть ваш лучший круг.

ЗАЕЗДЫ — В ПРИЛОЖЕНИЕ
• Скачивайте записи прямо с MyChron по его Wi-Fi. Без кабелей, интернет на трассе не нужен.
• Или импортируйте файлы XRZ, HRZ и XRK, в том числе целыми папками.
• Прибора нет под рукой? Откройте встроенную демо-сессию.

СРАВНЕНИЕ КРУГОВ
• До четырёх кругов рядом — из одной сессии или из разных дней.
• Траектории на карте, скорость, обороты и температуры на графиках с общим курсором.
• Накопленная дельта показывает, где каждый круг выигрывает или проигрывает опорному.
• Маркеры торможений и разгонов и воспроизведение с призраками делают разницу наглядной.

СЕКТОРЫ И ТЕОРЕТИЧЕСКИ ЛУЧШИЙ КРУГ
• Разметьте трассу на секторы один раз — Phasta применит их ко всем сессиям на ней.
• Время секторов на каждом круге и теоретически лучший круг из лучших секторов.
• График времени кругов по всей сессии; исключённые круги — серым.

ДАННЫЕ ОСТАЮТСЯ У ВАС
• Всё работает на вашем Mac, без интернета и без аккаунта.
• Без рекламы, аналитики и отслеживания.
• Phasta только читает прибор и никогда не меняет его настройки, часы и прошивку.
• Пропуски GPS остаются пропусками: Phasta не выдумывает данные.

СООБЩЕСТВО — ПО ЖЕЛАНИЮ
• Войдите через Apple, чтобы опубликовать лучшие круги на трассе и сравнить свою траекторию с другими пилотами.
• Опубликованные круги публичны. Снять их или удалить аккаунт можно в любой момент.

СПУТНИКОВАЯ КАРТА
• Спутниковые снимки Esri под траекториями — по желанию. Им нужен интернет, всё остальное работает офлайн.

Бесплатно, все функции включены. Нужен Mac на Apple silicon.

Скачивание по Wi-Fi проверено на MyChron 6. Phasta — независимое приложение, не связанное с AiM Tech и не одобренное ею. AiM, MyChron и Race Studio — товарные знаки их правообладателей и упоминаются только для описания совместимости.

Phasta — открытое приложение под лицензией GNU GPL.
```

## Скриншоты

Mac: 16:10, один из размеров 1280×800, 1440×900, 2560×1600 или 2880×1800; от 1 до 10.
Снимать из собранного кандидата на демо-сессии (`Открыть демо`), язык интерфейса — EN
(для RU-локализации — отдельный набор или те же EN). На кадрах с картой атрибуция Esri
должна быть видна. Без личных данных, без несуществующих функций.

1. Сравнение двух–трёх кругов: карта с траекториями, графики скорости и дельты.
2. Страница сессии: таблица кругов с секторами и theoretical best, график времени кругов.
3. Анализ одного круга: карта с градиентом скорости и маркерами торможений.
4. Библиотека с несколькими сессиями (только демо; при необходимости — копии демо с другими метаданными в тестовой библиотеке).
5. Экран «Устройство» / «Sessions on device» — только если удастся снять без реальных персональных данных; иначе спутниковая подложка в сравнении.

**Снято 01.12.2026 из локальной сборки 1.0 (15)** командой
`scripts/app-store-screenshots.sh [Phasta.app] [папка]` (по умолчанию `dist/Phasta.app` →
`dist/app-store-screenshots/`, вне Git). Скрипт создаёт временную библиотеку, открывает демо,
включает EN и снимает WKWebView окна 1440×900 pt в 2× — ровно 2880×1800, без системного
разрешения на запись экрана. Порядок для карточки:

1. `1-compare-satellite.png` — сравнение трёх кругов на спутниковой подложке, атрибуция Esri видна.
2. `2-session.png` — сессия: лучший и теоретический круг, график времени кругов, секторы.
3. `3-lap-analysis.png` — анализ одного круга: траектория с градиентом скорости, торможения/разгоны.
4. `4-compare.png` — сравнение двух кругов без подложки (по желанию: близко к первому кадру).

Библиотека (п. 4 списка выше) не снята: с одной демо-сессией экран пустоват.
Экран прибора — не снят (нужен настоящий MyChron, без личных данных).

## App Review Information

**Sign-in required:** No. Всё основное работает без входа. Для проверки сообщества ревьюер
входит своим Apple ID через Sign in with Apple — демо-аккаунт не нужен.

**Contact:** имя, телефон и e-mail владельца — заполняет пользователь в App Store Connect
(в репозиторий не записывать).

**Notes** (≤ 4000)

```
Thank you for reviewing Phasta. It is a free app made by one independent developer, with no in-app purchases, ads or analytics.

WHAT IT DOES
Phasta analyses lap telemetry from MyChron data loggers (used in karting): it downloads recordings over the device's own Wi-Fi or imports recording files, then compares laps, sectors and theoretical best lap. All analysis runs locally and offline.

HOW TO REVIEW WITHOUT THE HARDWARE
1. Launch Phasta. The library is empty on first launch.
2. Click "Open Demo". A real sample session is added and opened.
3. On the session page, select two or three laps in the table and click "Compare" (it reads "Compare 3 and 5" with the chosen laps): map, speed, delta and RPM charts, cursor and replay.
4. In the comparison, set "Map layer" to "Racing line + ArcGIS Satellite" to see Esri imagery (needs internet).
5. "＋ Import files" accepts XRZ/HRZ/XRK recordings; the demo covers the same analysis.

HARDWARE (MYCHRON)
Downloading requires a MyChron with Wi-Fi (tested with MyChron 6). The app joins the device's Wi-Fi network, finds the device on the local network and reads the list of recordings and selected files. It never writes anything to the device. A video recorded with a phone camera shows a physical Mac running Phasta 1.0 (17) from TestFlight with a real MyChron 6: Phasta joins the device's Wi-Fi network, finds the device, lists its 60 recordings and downloads one while the device shows "DATA DOWNLOAD"; the session is then analysed. Lap comparison is shown on the demo session. Video (iCloud Drive, MOV, about 250 MB, opens without sign-in): https://www.icloud.com/iclouddrive/0a2qVx-r9XntZtbzjUxY7y_GA#IMG_7334

PERMISSIONS
- Location: macOS only reveals Wi-Fi network names to apps with Location access. Phasta uses it solely to list the device's Wi-Fi network in "Set Up Wi-Fi". Coordinates are never read. Declining it still lets the user join the network from the menu bar.
- Local Network: required to find the device on its Wi-Fi network.

COMMUNITY (OPTIONAL) AND SIGN IN WITH APPLE
- Account → Sign in with Apple. Phasta does not request name or email.
- Publish: open a session, select laps → "Publish" (opens the "Publish laps" window). Published laps (nickname, lap times and GPS line) are public.
- Community sessions: pick a track to see other drivers' laps and compare with your own.
- Report and block: the "Report" button next to an author's nickname lets a signed-in user report a publication and block its author. Reports are reviewed by the developer within 24 hours; offending nicknames or publications are hidden and authors can be blocked.
- Account deletion: Account → "Delete account…" deletes the account, its publications and related data on the server and in Auth0. The local library is kept.

EXTERNAL SERVICES
- Our server (Railway, EU) for the optional community; Auth0 for sign-in.
- Esri ArcGIS imagery, only when the user turns on the satellite map.
- No data leaves the Mac otherwise. Problem reports are saved to a file and never sent automatically.

Support: https://evhandel.github.io/phasta/support/
Privacy: https://evhandel.github.io/phasta/privacy/
```

Ссылка на видео вставлена 01.12.2026 (iCloud Drive, «Все, у кого есть ссылка», только просмотр; открывается без входа — проверено). Перед отправкой: убедиться, что подписи
кнопок в заметках совпадают с собранной версией («Open Demo», «Compare», «Map layer», «Publish»,
«Report», «Delete account…»; сверено с 1.0 (16) 01.12.2026). Срок разбора жалоб — 24 часа, подтверждён пользователем 30.11.2026
(обещание Apple по правилу 1.2).

## Ответы анкет (подсказка)

- **Age rating.** Отвечать по фактам: насилия, азартных игр, медицинских и прочих тем нет;
  есть пользовательский контент (ник и публикуемые круги) с жалобами и блокировкой; доступ
  к произвольному вебу из приложения отсутствует (только ссылки на свои страницы и Esri).
  Итоговую категорию рассчитает App Store Connect.
- **Encryption (export compliance).** Использует стандартные алгоритмы шифрования
  (HTTPS через встроенный OpenSSL в Python-части) — «Standard encryption algorithms instead
  of, or in addition to, Apple’s OS». Франция исключена из доступности, поэтому на вопрос
  о распространении во Франции — «No».
- **App Privacy.** Черновик ответов — [NETWORK_MAP.md, раздел 7](NETWORK_MAP.md#7-черновик-ответов-app-privacy);
  заполнять по собранному кандидату.

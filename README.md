# Phasta

Приложение для macOS Apple Silicon: загрузка записей MyChron 6/5S по Wi-Fi,
локальная библиотека, анализ телеметрии и сравнение до четырёх кругов.
Импортирует XRZ, HRZ и XRK; показывает GPS, скорость, пригодный RPM и внешние температуры,
секторные времена и theoretical best. Локальный анализ работает без аккаунта
и интернета. Публикация выбранных кругов использует отдельный облачный сервис.

> Phasta — независимое приложение. Оно не связано с AiM Tech и не одобрено ею.
> AiM, MyChron и Race Studio — товарные знаки их правообладателей; названия
> указывают только на совместимость.
>
> Phasta is an independent app, not affiliated with or endorsed by AiM Tech.
> AiM, MyChron and Race Studio are trademarks of their respective owners and are
> used only to describe compatibility.

Стек: AppKit/WKWebView → локальный Python API → SQLite. Интерфейс написан на
HTML/CSS/JavaScript без npm-сборки; записи разбирает libxrk. Общий просмотрщик
используется в приложении и автономных HTML-отчётах.

## Сборка из исходников

Нужны Mac с Apple Silicon, настроенные инструменты Xcode, Python 3.14 и Node.js
с поддержкой `node --test`. Закреплённые зависимости рассчитаны на CPython 3.14
arm64. macOS 14 — deployment target; совместимость с ней отдельно не подтверждена.

```sh
git clone git@github.com:evhandel/phasta.git
cd phasta
python3.14 -m venv .venv-build
.venv-build/bin/python -m pip install --only-binary=:all: -r requirements-build-macos.lock.txt
./scripts/build-macos.sh --arch arm64
open dist/Phasta.app
```

Скрипт запускает Python-, JavaScript- и нативные Wi-Fi-тесты, собирает приложение,
подписывает его ad-hoc и выполняет self-test. Готовое приложение доступно по
единственному пути `dist/Phasta.app`. Он указывает на проверенную сборку в
`dist/release.*/Phasta.app`: это позволяет пересобирать проект, пока предыдущая
копия ещё работает. Старые каталоги сборок не входят в Git.

```sh
./scripts/make-dmg.sh
```

DMG: `dist/Phasta-arm64.dmg`. Это локальная сборка без публичной нотарификации.
Установка, подпись, ArcGIS и проверки пакета описаны в
[MACOS_RELEASE.md](docs/MACOS_RELEASE.md). Ключ ArcGIS необязателен для сборки
и хранится вне Git; без него доступны офлайн-траектории и анализ.

## Разработка и проверки

Для CLI-анализа и Python-тестов можно использовать отдельное окружение:

```sh
python3.14 -m venv .venv
.venv/bin/python -m pip install --only-binary=:all: -r requirements-telemetry.lock.txt
.venv/bin/python -m unittest discover -s tests -p 'test_*.py'
node --test tests/test_*.js
./scripts/test-wifi-setup.sh
```

Эти проверки не требуют пользовательских записей или подключения к MyChron.
Проверки WKWebView запускаются собранным приложением. Серверная часть сообщества
и её тесты находятся в отдельном закрытом репозитории; приложение работает с ней
только по HTTP API. Команды и границы проверок — в [AGENTS.md](AGENTS.md) и
[MACOS_RELEASE.md](docs/MACOS_RELEASE.md).

Новая локальная сборка хранит библиотеку в
`~/Library/Application Support/io.github.evhandel.phasta/`; в Sandbox путь
определяет macOS внутри контейнера. При первом запуске доступно копирование
прежней библиотеки `org.local.lapscope` с сохранением исходной папки
([подробности](docs/LOCAL_APP.md)). CLI сохраняет прежний путь по умолчанию.
Для тестовых запусков задавайте `LAPSCOPE_DATA_DIR` на отдельный временный каталог. Внутренние имена
`LAPSCOPE_*`, `LapScope*` и `org.local.lapscope` сохранены для совместимости
с существующей библиотекой.

В Git входят исходники, тесты, актуальная документация, лицензии, шрифты и
закреплённые зависимости. Записи `runs/`, отчёты `analysis/` и `reports/`,
сборки, окружения, кэши и локальные конфигурации исключены через `.gitignore`.
Исторические прототипы и планы не нужны для сборки.

## Документация

- [Возможности и использование приложения](docs/LOCAL_APP.md)
- [CLI: скачивание, анализ и автономные отчёты](docs/CLI.md)
- [Wi-Fi и разрешения macOS](docs/WIFI_SETUP.md)
- [Секторы и правила расчёта](docs/TRACK_SECTORS_PLAN.md)
- [Обмен кругами и вход](docs/LAP_SHARING.md)
- [Приоритеты и статусы функций](FEATURES.md)
- [Первый выпуск в Mac App Store](docs/MAC_APP_STORE_CHECKLIST.md)
- [Работа с Git и откат изменений](CONTRIBUTING.md)

Код распространяется по GPL-3.0-or-later. Лицензии и происхождение зависимостей:
[LICENSE](LICENSE), [THIRD_PARTY.md](THIRD_PARTY.md).

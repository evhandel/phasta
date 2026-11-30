# Phasta: privacy manifest и required reason API

Проверено 23.11.2026 по официальной документации Apple (ссылки ниже) и по
фактическому бандлу `dist/release.*/Phasta.app` (оболочка, PyInstaller-runtime,
159 Mach-O). Пункт этапа 3 [чек-листа Mac App Store](MAC_APP_STORE_CHECKLIST.md).

## Вывод

- **Для macOS-приложения манифест с required reason API не обязателен.** Apple
  требует описывать required reason API «on iOS, iPadOS, tvOS, visionOS, and
  watchOS» — macOS в перечне нет ни на странице
  [Privacy manifest files](https://developer.apple.com/documentation/bundleresources/privacy-manifest-files),
  ни в [Describing use of required reason API](https://developer.apple.com/documentation/bundleresources/describing-use-of-required-reason-api)
  (там же — отказ App Store Connect с 1 мая 2024 для этих платформ).
  Сведения о собираемых данных в манифесте Apple описывает как нужные «on all platforms».
- **Манифест всё равно добавлен** (`packaging/macos/PrivacyInfo.xcprivacy`): он
  дешёвый, формат ключей уже поддерживает macOS 14+
  ([NSPrivacyAccessedAPIType](https://developer.apple.com/documentation/bundleresources/app-privacy-configuration/nsprivacyaccessedapitypes/nsprivacyaccessedapitype)),
  фиксирует результат аудита и защищает от расширения требования на macOS.
  Главный риск — недействительный манифест: App Store Connect отклоняет сборки с
  неожиданными ключами или значениями
  ([Adding a privacy manifest](https://developer.apple.com/documentation/bundleresources/adding-a-privacy-manifest-to-your-app-or-third-party-sdk),
  [TN3181](https://developer.apple.com/documentation/technotes/tn3181-debugging-invalid-privacy-manifest)).
  Поэтому в нём только проверенные ключи и коды, без комментариев.
- Расположение для macOS — `Phasta.app/Contents/Resources/PrivacyInfo.xcprivacy`
  (там же, раздел «Add a privacy manifest to your app»). `build-macos.sh` копирует
  файл туда до подписи и проверяет `plutil -lint` исходник и копию в бандле;
  `tests/test_privacy_manifest.py` проверяет ключи и коды по таблице Apple.

## Что объявлено и почему

| Категория | Код | Кто вызывает |
| --- | --- | --- |
| `NSPrivacyAccessedAPICategoryFileTimestamp` | `C617.1` — метаданные файлов в контейнере приложения | `stat`/`fstat`/`lstat` в Python runtime, `phasta-backend`, SQLite, Arrow, OpenSSL: библиотека, кэш, ресурсы бандла, проверка замены бандла (`app_backend/api.py`) |
| | `3B52.1` — файлы и папки, к которым пользователь дал доступ | импорт записей и перенос библиотеки через NSOpenPanel/перетаскивание |
| `NSPrivacyAccessedAPICategorySystemBootTime` | `35F9.1` — интервалы между событиями и таймеры внутри приложения | `mach_absolute_time` в Python (`time.monotonic`, таймауты потоков): таймауты MyChron, частота прогресса, срок access token |

`NSPrivacyTracking` = `false`, `NSPrivacyTrackingDomains` нет: отслеживания в
смысле ATT нет. Ограничения кодов: метки времени и время загрузки не уходят с
устройства (исключение `35F9.1` — только длительности событий внутри приложения).

Не объявлено:

- `NSPrivacyAccessedAPICategoryUserDefaults` — Swift-оболочка `UserDefaults` не
  использует (`nm -u` без `NSUserDefaults`); внутреннее использование AppKit/WebKit
  относится к системным фреймворкам, а не к коду приложения.
- `NSPrivacyAccessedAPICategoryDiskSpace` — свободное место наш код не запрашивает
  (`shutil.disk_usage`/`os.statvfs` не вызываются). `statfs`/`fstatfs` импортируют
  только SQLite (определение типа файловой системы для блокировок) и Python; ни
  один разрешённый код не описывает это. **Если появится проверка места перед
  скачиванием** — добавить `E174.1`.
- `NSPrivacyAccessedAPICategoryActiveKeyboards` — не используется.
- `getattrlist*`, `NSFileModificationDate`, `volumeAvailableCapacity*`,
  `systemUptime` в бандле не найдены.
- `NSPrivacyCollectedDataTypes` — пока опущен (ключ необязателен). Его содержимое
  должно совпадать с ответами App Privacy, а карта сетевых передач (Auth0,
  сообщество, ArcGIS) — открытый пункт этапа 5. После ответов App Privacy можно
  продублировать типы данных здесь; авторитетны ответы в App Store Connect.

«Сообщить о проблеме» (23.11.2026, [LOCAL_APP.md](LOCAL_APP.md)) время работы
системы и свободное место не собирает — `tests/test_diagnostics.py` проверяет,
что `app_core/diagnostics.py`, `web/diagnostics.js` и `Diagnostics.swift` их не
запрашивают. Если они понадобятся, сначала добавить `3D61.1` / `7D9E.1` и
показывать эти значения пользователю в составе отчёта до сохранения.

## Сторонние SDK

В [списке Apple](https://developer.apple.com/support/third-party-SDK-requirements/)
(манифест и подпись обязательны для новых приложений с 12.02.2025) из нашего
бандла есть только **OpenSSL** (`libssl.3.dylib`, `libcrypto.3.dylib` из Python
runtime); остальные позиции (Firebase, Flutter, GoogleSignIn и т. п.) не
используются — вход только с Apple (AuthenticationServices; Google-вход удалён 30.11.2026). Список
не называет платформы. OpenSSL у нас — голые dylib, а не framework с собственным
манифестом, и добавить ему «манифест SDK» по правилам Apple нельзя (манифест
лежит внутри бандла SDK). Подтверждение на практике: 0.3.3 (9) загружена и
обработана для TestFlight 23.11.2026, Transporter Verify сборки 8 — без
предупреждений. **Открыто:** проверить почту App Store Connect на письма
ITMS-91061/91053 по сборке 9; если придут — разбирать до отправки на ревью.

`Python.framework` — вложенный framework без собственного манифеста; для macOS
это не требуется, его API (метки времени, время загрузки) учтены в манифесте приложения.

## Как повторить аудит

```sh
app=$(readlink -f dist/Phasta.app)
find "$app" -type f -print0 | xargs -0 file | grep Mach-O | cut -d: -f1 > /tmp/machos.txt
for sym in _stat _fstat _lstat _statfs _fstatfs _statvfs _getattrlist _mach_absolute_time '_OBJC_CLASS_$_NSUserDefaults'; do
  echo "$sym: $(while read f; do nm -u "$f" 2>/dev/null | grep -qx "$sym" && basename "$f"; done < /tmp/machos.txt | tr '\n' ' ')"
done
```

После изменения состава зависимостей или нативного кода повторить и обновить
манифест, этот файл и `tests/test_privacy_manifest.py` вместе.

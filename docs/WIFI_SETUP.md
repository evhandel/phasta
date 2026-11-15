# Wi-Fi MyChron из Phasta

Исследование требований macOS выполнено 14 ноября 2026 года. Реализация использует
нативный CoreWLAN и CoreLocation главного приложения, без shell-команд и sudo-helper.

## Разрешения и системная политика

- На macOS 14 получение SSID/названий сетей требует Location Services. Разрешение
  запрашивается только после действия пользователя в диалоге Wi-Fi. Приложению
  не требуется получать координаты Mac.
  [Apple DTS о macOS 14](https://developer.apple.com/forums/thread/732431),
  [публичный API сканирования](https://developer.apple.com/forums/thread/748161).
- В Info.plist нужны описания причины доступа к геолокации. Phasta использует
  `NSLocationUsageDescription` и `NSLocationWhenInUseUsageDescription` для явного
  запроса. При отказе/отключённых службах нужен переход в настройки macOS,
  а не сообщение «сетей нет».
  [Ключ macOS](https://developer.apple.com/documentation/bundleresources/information-property-list/nslocationusagedescription).
- Сканирование и подключение выполняются вне main thread. Обычное подключение
  использует `CWInterface.associate(to:password:)`; этот API может требовать
  администратора в зависимости от политики Mac. Настройка «Require administrator
  authorization to change networks» не меняется приложением.
  [Association](https://developer.apple.com/documentation/corewlan/cwinterface/associate(to:password:)),
  [CoreWLAN policy](https://developer.apple.com/documentation/corewlan/cwconfiguration/requireadministratorforassociation),
  [Wi-Fi Advanced](https://support.apple.com/en-mide/guide/mac-help/mh11935/mac).
- Local Network — отдельное разрешение для дальнейшего обмена с MyChron,
  в частности на macOS 15+. Оно не заменяется разрешением Location.
  `NSLocalNetworkUsageDescription` сохраняется. Ad-hoc-сборка не гарантирует
  устойчивую идентификацию приложения между обновлениями.
  [Apple TN3179](https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy).

Пароль Wi-Fi — пароль выбранной сети; системный запрос администратора — отдельное
действие macOS. Phasta не собирает пароль администратора и не меняет политику доступа.
Подключение к сети прибора может отключить интернет. Успешная association ещё не
подтверждает DHCP или доступность MyChron: поиск прибора остаётся отдельным действием.

Пароль сети вводится в нативное защищённое поле, передаётся CoreWLAN и очищается
после операции/закрытия. Он не передаётся в JavaScript, HTTP API, SQLite, журналы
или аргументы команд. Enterprise-сети и системные ограничения обслуживаются
через настройки macOS. AiM/MyChron в названии — подсказка, не проверка подлинности.

Локальные проверки компиляции, состояний и интерфейса не заменяют отдельную
проверку реального Location prompt, сканирования и подключения к MyChron.

## Следующий шаг на экране устройства

Оболочка передаёт текущие SSID, интерфейс и состояние Wi-Fi через отдельное
сообщение `wifiStatus` → `lapscope-wifi-status`. Чтение CoreWLAN выполняется вне
главного потока, без сканирования, запроса Location-разрешения и подключения.
Экран устройства обновляет состояние при входе, возврате фокуса и раз в три
секунды, пока он видим. SSID не сохраняется в библиотеку или журнал.

Для сети с префиксом AIM (без учёта регистра) следующим шагом становится поиск;
найденный прибор открывает шаг подключения. При смене сети результаты старого
поиска/подключения не возвращают устаревший прибор. Если SSID недоступен,
«Дополнительно» позволяет явно запустить поиск или подключиться по IP.

При нескольких AiM-сетях список сохраняет все варианты. После сканирования
выбор пуст: пользователь выбирает имя своего прибора и явно подключается.
Уровень сигнала влияет только на порядок списка, а не на автоматическое подключение.

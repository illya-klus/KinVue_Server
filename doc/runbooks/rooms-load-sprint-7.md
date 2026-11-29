# KIN-262: локальне навантаження Rooms

Потрібні Node 24, pnpm workspace install/build:shared і Docker. Запуск з кореня: `pnpm --filter @kinvue/rooms load:realtime`. Тест створює та прибирає лише власний Redis 7 container; порт за замовчуванням 56381 (`ROOMS_LOAD_REDIS_PORT`). Звіт: `reports/rooms-websocket.json`, перевизначення `ROOMS_LOAD_REPORT`. Exit 1 означає невиконання latency/delivery checks.

1000 одночасних сокетів, 50 кімнат по 20, 2 реальні Rooms listeners, real JWT/JWKS, 65 секунд вимірювання після підключення всіх. Кожні 5 с усі кімнати одночасно виконують playback і chat. Heartbeat усіх клієнтів кожні 30 с, включно з двома одночасними burst. По 13000 delivery samples кожного каналу. Межі p95: playback 200 мс, chat 500 мс.

Це локальна діагностика: обидва сервери та всі клієнти працюють в одному Node process на Windows. Не є доказом production throughput/latency. CPU/event-loop contention спільний; наступна перевірка має відділити генератор навантаження від серверів. Порогів і профілю між прогонами не змінювали.

| Прогін              | Playback p95 |    Chat p95 | Втрати / дублі / errors | Результат |
| ------------------- | -----------: | ----------: | ----------------------- | --------- |
| До heartbeat fix    |  1671.907 мс | 1671.903 мс | 0 / 0 / 0               | Fail      |
| Після heartbeat fix |   499.158 мс |  618.472 мс | 0 / 0 / 0               | Fail      |

В обох прогонах 1000 sockets на початку та в кінці. JSON у `doc/verification/2026-11-29-rooms-load-*.json`. Оптимізація прибирає ONLINE→ONLINE broadcast, зберігає timestamp/TTL та справжні переходи presence. Regression: `pnpm --filter @kinvue/rooms test:realtime`. KIN-262 не переводити в Done за цими результатами. Хмарні задачі користувач відклав.

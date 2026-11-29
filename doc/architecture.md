# Архітектура

Знімок коду з оновленням Users/Movie на 2026-11-01. Цільовий план, з якого зібрані тікети, лежить у [design/](design/README.md). Оновлюй цей файл, коли змінюється картина системи, а не після кожного дрібного коміту.

## Ціль, якої ще немає в коді

HTTP API лишається на gateway. WebSocket кімнат іде прямо в Rooms. Відео віддає сховище і CDN, не сервіси. Чат у v1 живе в Rooms, не в `services/chat`. Профіль і друзі — у Users на MongoDB, каталог — у Movie на PostgreSQL, живий стан кімнати — у Redis. Пошук і картка опублікованого фільму — анонімні. Див. [0008](decisions/0008-target-ingress-and-plan.md) і [0011](decisions/0011-anonymous-published-movie-reads.md).

Rooms має погоджену власну PostgreSQL для довговічних запрошень/outbox і розкладів; живий стан і чат залишаються в Redis ([0022](decisions/0022-room-policy-gates.md), [0023](decisions/0023-rooms-durable-storage.md)). Це цільове рішення, не вже підключена база.

## Форма репозиторію

Це бекенд. Фронтенд — окремий репозиторій. Монорепозиторій pnpm на Node 24. Пакети: `services/*` і `packages/*`. Менеджер пакетів зафіксований у кореневому `package.json` (`pnpm@10.34.4`). Turborepo немає. Див. [0001](decisions/0001-pnpm-monorepo.md) і [0010](decisions/0010-v1-stack-backend-repo.md).

## Публічний край

Зараз клієнтський HTTP входить у `@kinvue/gateway` (NestJS). Окремого WebSocket і CDN у репозиторії ще немає.

- Префікс маршрутів: `api`. Порт береться з `PORT`.
- Тіло запиту перевіряє `ValidationPipe` (`whitelist`, `forbidNonWhitelisted`, `transform`).
- CORS зі списку `ORIGINS`, увімкнені credentials. Додатково підключений helmet.
- Swagger збирається в `services/gateway/src/config/swagger`.
- На всі маршрути висять request id і логер запитів.

Див. [0002](decisions/0002-gateway-http-edge.md).

`POST /api/auth/google` передає Google token у Auth по gRPC. У Gateway також є маршрути HTTP-проксі, зокрема для профілю, пошуку й дружби Users.

## Сервіси

| Пакет                  | Роль зараз                                                                                   |
| ---------------------- | -------------------------------------------------------------------------------------------- |
| `@kinvue/gateway`      | Публічний HTTP                                                                               |
| `@kinvue/auth`         | HTTP :4001 (health/metrics) і gRPC `auth.v1` на `0.0.0.0:50051`                              |
| `@kinvue/contracts`    | Proto і згенеровані типи (`packages/shared-protos`)                                          |
| `@kinvue/rooms`        | HTTP :4004 (health/metrics), Redis readiness і зарезервований WebSocket :4014 `/rooms`       |
| `@kinvue/users`        | `services/user`, приватний HTTP :4002; профілі, пошук і дружба на MongoDB                    |
| `@kinvue/movie`        | `services/movie`, HTTP-діагностика :4003, readiness власної PostgreSQL, без продуктового API |
| `chat`, `notification` | Порожній каркас Nest, ім'я пакета `application`, `PORT ?? 3000`                              |

Між сервісами — gRPC, контракт у `@kinvue/contracts`. Див. [0003](decisions/0003-grpc-between-services.md) і [0004](decisions/0004-shared-contracts.md).

## Автентифікація

Auth перевіряє Google ID token (`GOOGLE_CLIENT_ID`), заводить рядок `AuthUser` і віддає пару JWT.

- Access живе 15 хвилин, секрет `JWT_ACCESS_SECRET`.
- Refresh живе 7 днів, секрет `JWT_REFRESH_SECRET`.
- У claims є `sub` і `role` (`USER` або `ADMIN`).
- Окремого сховища refresh-токенів немає: підпис без збереження.

Сховище auth — PostgreSQL через Prisma Next, не через класичну Prisma schema. Модель `AuthUser`: `id` (uuid), унікальний `email`, `role` за замовчуванням `USER`, унікальна пара `provider` + `providerUserId`.

Це поточна реалізація, а не нова політика. [0020](decisions/0020-auth-password-rs256-and-sessions.md) замінило 0005: Google зберігається, додаються парольний вхід, RS256 access 15 хв та refresh-сесії 30 днів із ротацією/відкликанням. [0021](decisions/0021-auth-policy-gates.md) визначає Argon2id, компенсацію та admin; [0025](decisions/0025-browser-session-storage.md) — cookie браузера. Реалізація цих змін ще не є частиною цього PR. Поля відповіді `user_auth_id` і те, що саме писати в `providerUserId`, ще не узгоджені — див. [status.md](status.md).

## Дані й перевірка

Локальний стек — один файл `docker-compose.yml`, [0019](decisions/0019-one-local-compose.md). База auth у ньому — Postgres 16, сервіс `postgres`, база `kinvue`, порт 5432, [0006](decisions/0006-postgres-16.md). У тому самому файлі є Postgres каталогу на 5434, MongoDB replica set для Users, один Redis, RabbitMQ, Meilisearch, PGSTY Silo (S3/MinIO-compatible), Prometheus і Grafana. Порти стенда не є прийнятою картою портів. Як дивитись: [runbooks/local-dev.md](runbooks/local-dev.md).

CI на pull request і на push у `main` та `dev` ставить Node 24 на `ubuntu-24.04`, залежності з lockfile, ганяє `pnpm format:check`, `pnpm typecheck:contracts` і `pnpm test`. Окремого кроку `pnpm build` немає. Крок лінта закоментований: `typescript-eslint` 8.x не підтримує TypeScript 7, [0018](decisions/0018-shared-typescript-and-checks.md). Husky на коміті запускає lint-staged (Prettier для змінених JS/TS) і `pnpm typecheck`, потім commitlint. Повний тест і збірка на коміт не йдуть. Сервіси розширюють кореневий `tsconfig.base.json`.

Документообіг описаний у [0007](decisions/0007-document-workflow.md). Здавання змін — гілка від `dev` і pull request, [0009](decisions/0009-pull-request-from-dev.md). CI/CD як шлюз злиття ще не налаштований; наявний workflow перевіряє формат, типи контрактів і юніт-тести.

## Спільний фундамент першого спринту

Пакети config/logger/errors/JWT/testing незалежні від Nest. Config перевіряє поля до запуску listener; помилка містить лише назви полів. JWT verifier приймає готовий JWKS і не виконує мережевих запитів. `@kinvue/contracts` містить DTO та Zod-валідатори разом із наявним auth proto. Чат лишається частиною Rooms; API окремих Chat/Streaming не додається. Інструкція: [shared-packages](runbooks/shared-packages.md).

Каркаси Auth і Rooms використовують спільні JSON-логи та безпечний формат HTTP-помилок, `/health/live`, `/health/ready` і `/metrics`. Auth readiness перевіряє власну PostgreSQL через `SELECT 1`, Rooms — Redis. Rooms приймає WebSocket-з'єднання на окремому резервному порту, але поки закриває його кодом 1003; функціонального WebSocket-протоколу ще немає. Dockerfiles працюють на Node 24 без root. Auth лишає gRPC на 50051 для наявного Google-входу. Локальний Docker image smoke не пройшов через нестачу місця на диску C; CI контейнерів не збирає.

Rooms створює та закриває кімнати, показує публічний список, керує запрошеннями й ролями, а також зберігає розклад у власній PostgreSQL та живий стан у Redis. Автентифікований Gateway проксить ці HTTP-маршрути. `GET /api/rooms/:id/members` повертає учасників і їхні ролі лише члену активної кімнати; присутність визначається за heartbeat із порогом 75 секунд. Власницькі зміни ролей і запрошення додатково авторизуються Rooms.

## Політики Users і Movie першого спринту

Рішення [0026](decisions/0026-sprint-1-users-movie-policies.md) погоджене 2026-11-01: watchlist належить Movie PostgreSQL; публікація та медіа мають незалежні стани; пошук бачить опубліковані фільми, media-access потребує PUBLISHED + READY та автентифікації. Погоджено Mongo-пошук користувачів і курсори, версії відтворення, debounce/мінімум запиту та HLS-політику. Це контракти для наступних спринтів, а не наявні продуктові API.

Каркаси Users і Movie мають safe errors, JSON-логи, live/ready/metrics; інструкція — [users-movie-scaffolds](runbooks/users-movie-scaffolds.md). Docker build/run підтверджено в тимчасовому Linux-середовищі 2026-11-01: Node 24, USER node/uid 1000, ready з живими MongoDB 7 і PostgreSQL 16 та відновлення після відмови БД. Users явно повторює connect перед ping, тому відновлюється навіть після невдалого першого підключення. Звіт — [перевірка контейнерів](verification/2026-11-01-users-movie.md).

## Movie у Sprint 3

Movie має окремий Prisma Next graph для PostgreSQL 16, admin metadata create/read/edit, незалежні publication/media states, публічні published-only read/search та caller-only watchlist із live join metadata. Публікація спочатку комітить PostgreSQL, потім ставить upsert у Meilisearch; збої наздоганяє reconcile. Scheduled worker раз на 60 секунд умовно публікує due READY записи. Gateway перевіряє admin GET і перезаписує caller context. Деталі контрактів, міграцій і запуску: [Movie Sprint 3](runbooks/movie-sprint-3.md). Це ще не реалізація S3/FFmpeg playback чи Rooms.

## Users у Sprint 2

Gateway передає HTTP запити профілю, пошуку та дружби в приватний Users. Users зберігає профілі, канонічні пари дружби й події outbox у власній MongoDB. Створення та прийняття запиту пишуть подію в тій самій транзакції; воркер передає її в RabbitMQ і позначає опублікованою після підтвердження. Профільний bootstrap лишається внутрішнім. Вказівки щодо replica set, індексів і запуску: [Users Sprint 2](runbooks/users-sprint-2.md).

## Rooms realtime у Sprint 4

Rooms WS на 4014 /rooms перевіряє access через JWKS Auth, авторизує membership і надсилає першим state_sync. Lua у Redis атомарно перевіряє роль, змінює playback/version або chat/dedup і розсилає room events. Кожен інстанс підписаний тільки на кімнати з локальними sockets. Presence: ONLINE/DISCONNECTED/LEFT, heartbeat 30 s, stale 75 s. Chat і dedup не переживають TTL кімнати. Web керування залежить від ролі та sync, відкидає старі versions, реконект читає актуальний стан. Резервний WS із першого спринту замінено функціональним протоколом; історичний опис каркаса вище не є поточним WS станом. Див. runbooks/rooms-sprint-4.md.

## Приватне медіа у Sprint 5

Джерело: стан репозиторію 2026-11-25. Movie серіалізує multipart lifecycle у власній PostgreSQL, зберігає transcode job у наявному outbox і публікує з RabbitMQ confirm. Maintenance прибирає multipart старше 24 годин. Наявний catalog media-access доповнений приватними session manifests із підписами master, variant і segment URI на 600 секунд. HTTP API повертає JSON, медіабайти віддає S3. Web зберігає завершені частини, поновлює URL і HLS access та звільняє player при виході. Див. [runbook Sprint 5](runbooks/media-sprint-5.md). Хмарний CDN і декодування FFmpeg цим етапом не підтверджені.

### Heartbeat, 2026-11-29

ONLINE→ONLINE heartbeat оновлює Redis liveness timestamp і TTL без `room.presence_changed`. Перехід DISCONNECTED→ONLINE та leave продовжують публікувати presence; інтервал 30 с і політика рішення 0022 незмінні.

# Стан робіт

Оновлюй цей файл, коли роботу завершено, покинуто або свідомо не зроблено. Журнал чатів при цьому не чисть.

## Публічне демо — 2026-12-14

Підготовлено конфігурацію для Oracle Always Free з Server `dev` та Client `main`. [Runbook](runbooks/oracle-always-free.md) описує міграції, HTTPS, прямий ingress до Rooms WebSocket і підписані медіазапити до S3. Очікуємо доступ до OCI для розгортання й перевірки публічного URL.

OCI у Frankfurt відповів Out of host capacity в усіх зонах. Додано `infra/hosted/oci-launch-retry.mjs`, який повторює створення VM. Проти OCI його ще не запускали: потрібен API ключ оператора, VM в OCI немає. Демо розгорнуто на VM Azure for Students у Sweden Central: `https://kinvue-demo.swedencentral.cloudapp.azure.com`. `infra/hosted/bootstrap-vm.sh` підняв увесь стек; контейнери healthy, HTTPS, Gateway, WebSocket Rooms і приватне S3 відповідають ззовні як очікується. 2026-12-15 демо перезібрано з кодом Server `dev` на `05c21a4` і Client `main` на `efcaec1` (інтерфейс R3); після нових комітів VM треба перезбирати вручну. Файл середовища демо лежить в Azure Key Vault (`infra/hosted/keyvault-env.sh`). Тікети розгортання KIN-285, KIN-286, KIN-295, KIN-302, KIN-305, KIN-314 і KIN-347 закрито рішенням оператора; CDN, тега `v0.1.0-mvp`, запису вендора в рішенні 0015 і резервних копій немає. Не перевірено з браузера: реєстрацію, вхід, upload і транскодування, HLS та синхронізацію кімнати. Перший admin на демо — службовий акаунт `kinvue_admin` (2026-12-15), каталог порожній, `GOOGLE_CLIENT_ID` — заглушка. Кредиту Azure вистачить приблизно на п'ять тижнів; автоповтор OCI не запущено.

## Поточний зріз — 2026-11-27

Jira показує призначені Богдану задачі в усіх спринтах. Історичні розділи нижче описують попередню роботу, а актуальні PR та блокери наведено тут.

- Server PR #65–#75 змерджені в `dev`; серед них #67 private multipart/HLS, #68 Rooms Pub/Sub recovery, #74 Silo object store і #75 безпечне логування причин refresh відмови. Client PR #13–#16 та #18–#19 змерджені в `main`; Client PR #17 відкритий. Його CI виправлено: live workflow тепер перевіряє актуальну Server `dev`, а не однойменну застарілу гілку; новий run перевіряє всі live journeys і bounded load.
- KIN-264 переведений у `Done`: live E2E підтвердив підписаний 600-секундний HLS URL і відсутність Rooms WebSocket. Фактичне відтворення HLS bytes та start/stop лишаються поза перевіреним ticket scope і входять до ширшого KIN-344 acceptance.
- KIN-285 лишається `To Do`: зовнішню базу Auth не створювали, бо для неї потрібні погоджені кошторис, вендор і менеджер секретів; платні ресурси не замовляли.
- KIN-344 лишається `In Progress`: Client PR #18 і #19 змерджені; попередні live E2E підтверджують owner-close, refresh/logout, profile, users/friends, notifications і watchlist. `pnpm --filter @kinvue/movie test:media` пройшов у CI на Silo: multipart upload, transcode-job enqueue, підписані manifest/variant/segment та приватна S3 доставка. Client PR #17 містить live acceptance для admin catalog, FFmpeg/HLS, playback, chat/reactions і reconnect; перевірка оновленого workflow та bounded load іще виконується.
- KIN-347 лишається `To Do`: тег `v0.1.0-mvp` не створювати, доки приймання не пройдене повністю.
- Server PR #71 і #72 змерджені в `dev`: перший вирівняв шлях HttpOnly refresh-cookie на `/api/auth`, другий дозволив refresh для активного password `AuthIdentity` без legacy `AuthUser`. PR #75 додав санітизовані причини відмови refresh без логування секретів. Client PR #19 змерджений у `main`; CI run 45930331064: smoke і live-auth пройшли. Refresh тести 7/7, auth HTTP 14/14, typecheck пройшов.
- Локальний `pgsty/minio:RELEASE.2026-08-04T00-00-00Z` має нульові server/entrypoint binaries та падає з `exec format error`. Заміна на pinned `pgsty/silo` у Server PR #74 змерджена; CI пройшов health/private-bucket smoke та `pnpm --filter @kinvue/movie test:media`. Жоден user volume не видалявся.

## Демо-деплой на AWS — 2026-12-11

- Демо на одному EC2 описане кодом на AWS SDK: Spot-інстанс, бюджет $2 задає час життя, медіа в приватному S3 через роль інстансу, CD через GitHub OIDC і SSM. Див. [runbook](runbooks/ec2-demo-deploy.md), [журнал](log/2026-12-11.md).
- Демо на 4–5 днів: пресет `KINVUE_PRESET=demo-5d` (On-Demand 4 vCPU / 16 ГБ, $40, 120 год), `pnpm demo:aws preflight` лише на читання, запуск із запушених feature-гілок. Реальний запуск в AWS ще не виконувався. Див. [журнал](log/2026-12-13.md).
- У реальному AWS ще не запускалось: потрібні `aws login` і approve користувача. S3-режим сервісів перевірено тестами конфігу; живий бакет не перевірявся.

## Зроблено

- Монорепозиторій pnpm, gateway і auth як окремі пакети.
- Вхід `POST /api/auth/google`: gateway приймає HTTP, auth перевіряє Google ID token по gRPC.
- Контракт `packages/shared-protos/proto/auth.proto` і генерація типів у `@kinvue/contracts`.
- Модель `AuthUser` у Prisma Next, міграції в `services/auth/migrations`.
- Пара JWT (access 15 хв, refresh 7 днів) без таблиці сесій.
- Один локальний Compose: кореневий `docker-compose.yml`, [0019](decisions/0019-one-local-compose.md). База auth — сервіс `postgres`, порт 5432. У тому самому файлі каталог, Mongo, Redis, RabbitMQ, Meilisearch, MinIO, Prometheus і Grafana. Інструкція: `doc/runbooks/local-dev.md`. Другої бази auth немає. Увесь стенд, включно з Meilisearch, піднятий і healthy.
- CI у файлі workflow: format check, typecheck контрактів і юніт-тести на `ubuntu-24.04`. На коміті lint-staged (Prettier) і `pnpm typecheck`. Повний тест і `nest build` на коміт не йдуть.
- Документообіг у `doc/` і однакові правила для Cursor, Claude та Codex.
- План розкладений на `doc/design/`, `doc/plan/`, `doc/backlog/`. Імпорт Jira прибраний в `doc/archive/jira-import/`.
- Правило здачі: гілка від `dev` і pull request. Прямий пуш у `dev` або `main` не є здачею.
- Стек цього репо: TypeScript, Node 24, pnpm, NestJS, `services/*`. Фронтенд в іншому репозиторії. CI runner — `ubuntu-24.04`. Сервіси розширюють `tsconfig.base.json`, [0018](decisions/0018-shared-typescript-and-checks.md).
- Анонімний пошук і картка опублікованих фільмів. In-app сповіщення в Postgres Notifications, дедуп за `eventId`, справжній push відкладений.
- Звіряння пошуку: 5 хв, перекриття 24 год, воркер публікації 60 с.
- Хостинг MVP: ≤ $300/міс, без Kubernetes. Нецілі v1 записані як заборона.
- Кореневий `.gitignore` ігнорує залежності, збірку, coverage, env-файли (крім `.env.example`), логи, звіти тестів і uploads.

## Не зроблено

- Приймання Users у Sprint 2 ще попереду. Реалізація й перевірки описані нижче; підключення внутрішнього створення профілю до реальної саги Auth залишається окремою інтеграцією.
- Перший спринт Богдана: PR #10, #11 і #12 змерджені в `dev`; CI PR #12 пройшов. KIN-54 і KIN-228 лишаються в In Testing (by agent), доки не завершено Docker image build/run smoke. Попередня спроба була зупинена через нестачу місця на диску C; на 2026-11-21 лишалося 632 MB.
- Збереження, ротація і відкликання refresh-токенів.
- Інші RPC і proto, крім `SignInWithGoogle`.
- ESLint у CI і на коміті вимкнений, доки `typescript-eslint` не підтримає TypeScript 7. Парсер зараз падає до перегляду файлів. Вимикати лінт назавжди не вирішували.
- CI/CD як шлюз злиття. Поки його немає, pull request усе одно обов'язковий.
- Решта плану: Users, Rooms, Movie, Notifications, медіа. Веб-клієнт — не цей репозиторій.
- Свідомо не робимо: Node 20 (лишається 24, KIN-131 відхилено), окремий runbook встановлення pnpm і Docker (уже є pnpm 10.34.4 і Docker, KIN-135 і KIN-137 відхилено), FFmpeg на хост ([0017](decisions/0017-no-host-ffmpeg.md), KIN-140 відхилено), Turborepo (KIN-159 відхилено), порожні каталоги `apps/` і чернетки структури з плану (KIN-157 відхилено, workspace уже `services/*` і `packages/*`).

## Відкладено

- Sprint 2 (Auth, Богдан): KIN-291 та KIN-296 у [PR #16](https://github.com/illya-klus/KinVue_Server/pull/16): обов'язковий RSA signing key, публічний JWKS endpoint, RS256 access токени з `sub/iss/aud/iat/exp/userId/scopes`. JWKS/access-token тести, повний root `pnpm test`, typecheck і форматування проходять локально. Перша CI перевірка виявила застарілі fixtures після вимоги нових env keys; виправлено конфіг тест, CI має перезапуститися.
- Sprint 2 (Auth, Богдан): KIN-289 реалізовано в [PR #15](https://github.com/illya-klus/KinVue_Server/pull/15), статус `In Testing (by agent)`: Argon2id функції hash/verify використовують узгоджені параметри з рішення 0021; локальні unit-тести та Auth typecheck проходять. CI PR очікує завершення.
- Sprint 2 (Auth, Богдан): KIN-271 реалізовано та передано в `Verifying (by developer)` у [PR #14](https://github.com/illya-klus/KinVue_Server/pull/14); перевірки PR пройшли. Для KIN-276/280/284 додано `auth_identities`, `refresh_sessions`, `auth_outbox_events` через Prisma Next міграцію: PK і email/status constraints, refresh hash/expiry/revocation/rotation, потрібні індекси, JSONB outbox payload. KIN-287 автоматизовано disposable Docker PostgreSQL тестом. Усі чотири задачі пройшли локальний integration test на свіжій PostgreSQL 15, повний `pnpm typecheck` і форматування; вони передані в `In Testing (by agent)` у PR #14. Тест за замовчуванням налаштований на PostgreSQL 16:5433, але локально використано вже наявний образ PostgreSQL 15 та порт 55433, бо 5433 зайнятий контейнером користувача. Перевірку на дефолтних PG16/5433 ще треба зробити.

- Відкриті дірки плану: `doc/backlog/engineering/09-gaps-and-unknowns.md`. Їх не закривають побіжно. G-07 закрита [0011](decisions/0011-anonymous-published-movie-reads.md). FR-09 не реалізують, доки продукт не відповість, [0014](decisions/0014-defer-fr09-activity.md).
- Політику JWT погоджено у 0020: access 15 хв, refresh 30 днів з ротацією. Реалізація поки лишається старою (refresh 7 днів без сховища).
- Карта портів як архітектурне рішення. Порти в `docker-compose.yml` — локальний приклад. Auth лишається на порту 5432, [0006](decisions/0006-postgres-16.md).
- Turborepo. `pnpm -r` вистачає, поки пакетів мало. KIN-159 закрито.

## Помічено, ще не вирішено

Це не контракт. Наступний агент не копіює цю поведінку в нові місця і не описує її як прийняте рішення.

- `services/auth` у `createIfNotExists` чекає ідентифікатор провайдера, а контролер передає сирий Google token.
- У відповідь `user_auth_id` контролер кладе запасне значення-заглушку, якщо немає id з токена. Не вирішено, чим є це поле: `AuthUser.id` чи Google `sub`.

## Перший спринт Богдана, 2026-10-28

Погоджено 25 призначених тікетів KIN Sprint 1 (sprint 1), три PR у dev: рішення 0020–0025; shared-пакети й DTO; каркаси Auth/Rooms із діагностикою, Docker та резервним WS-портом. Парольний Auth, бізнес-логіка Rooms і решта наступних спринтів не входять у ці три PR. Попередню ширшу незакомічену роботу збережено у backup ref `refs/backup/sprint-1-full-20261028` і локальному архіві. Веб відкладено до отримання репозиторію.

Рішення задокументовано; це не свідчення завершення продуктових реалізацій. Тікети проходять In Progress → In Testing (by agent) → Verifying (by developer) за фактичними перевірками та PR. Done потребує приймання.

Shared-поставка першого спринту: `@kinvue/config`, `@kinvue/logger`, `@kinvue/errors`, `@kinvue/jwt`, `@kinvue/testing` і DTO-схеми `@kinvue/contracts`. Продуктовий Auth лишається Google/HMAC; нові пакети не означають виконання наступних спринтів.

## Перший спринт Анатолія, 2026-11-01

Обсяг: 13 призначених задач активного KIN Sprint 1. Зміни запушені окремою гілкою від dev та передані через [PR #13 у dev](https://github.com/illya-klus/KinVue_Server/pull/13).

| Задачі                                                 | Результат                                                                                                                                                                  |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| KIN-40, KIN-44, KIN-48, KIN-67, KIN-75, KIN-81, KIN-87 | Користувач явно погодив пакет; політики записані як прийняте [0026](decisions/0026-sprint-1-users-movie-policies.md), username збережений за 0024. G-06/C-02/C-08 закриті. |
| KIN-61, KIN-64                                         | @kinvue/users у services/user: HTTP 4002, конфіг, JSON-логи, safe errors, live/ready/metrics, MongoDB ping; відновлює підключення після початкової відмови БД.             |
| KIN-70, KIN-74                                         | @kinvue/movie у services/movie: HTTP 4003, конфіг, JSON-логи, safe errors, live/ready/metrics; SELECT 1 у власній PostgreSQL.                                              |
| KIN-68, KIN-77                                         | Docker build/run пройшли в тимчасовому Linux Sandbox: Node 24, USER node/uid 1000, production deploy, HEALTHCHECK, відсутні .env у /app.                                   |

Пройдено shared/Nest build, workspace typecheck, повний набір тестів (44 після регресійного тесту), Users/Movie HTTP e2e і процесні smoke, форматування та frozen lockfile. CI коду 29f2ace пройшов. Справжні MongoDB 7/PostgreSQL 16 підтвердили ready=503 → 200 → 503 → 200 без перезапуску сервісів; live лишався 200 при відмові БД. Виправлено виявлене контейнерним тестом зависання Users у 503 після першого невдалого неявного підключення MongoDB. [Звіт перевірки](verification/2026-11-01-users-movie.md).

У Jira всі 13 задач проведені через In Progress та In Testing (by agent) до Verifying (by developer), із посиланням на PR. KIN-61/64 додатково поверталися на тестування після знайденої помилки й знову передані на рев'ю після виправлення. Done потребує приймання.

Блокери push і Docker усунуті: після підтвердження користувача використано GitHub CLI та тимчасовий непостійний Vercel Sandbox. Docker/WSL на Windows не встановлювали. Попередні невдалі спроби та їх причини лишаються в журналі дня.

Наявне обмеження lint підтверджене: typescript-eslint 8.64.0 падає на TypeScript 7 до аналізу файлів (0018). CI, версії TypeScript і політику build scripts не змінювали. Продуктові API, репозиторії даних та медіаворкер залишаються задачами наступних спринтів. Runbook: [users-movie-scaffolds](runbooks/users-movie-scaffolds.md).

## Sprint 3: Movie і Web, 2026-11-21

Реалізовано каталог, versioned Prisma Next міграції Movie, admin draft/edit, publish/schedule/worker, caller-only watchlist і відповідні клієнтські сценарії. Обсяг — 25 задач Анатолія Sprint 3. Server оновлено до dev 6c80caf із уже злитим Sprint 2 PR #27; Client залежить від PR #1. Перевірено реальну PostgreSQL 16, Meilisearch, Gateway і веб-сценарій із тестовим Auth/JWKS. Клієнт узгоджено з cookie refresh нового Auth за 0025; Gateway переписує cookie path для refresh/logout. [Runbook](runbooks/movie-sprint-3.md), [докази](verification/2026-11-21-sprint-3.md), [журнал](log/2026-11-21.md). Приймання PR ще потрібне; медіапайплайн, Rooms і cloud не входять у цей результат.

## Sprint 2: Users, 2026-11-16

Реалізовано профілі, пошук, дружбу та транзакційний outbox для KIN-29, KIN-32, KIN-35, KIN-38, KIN-41, KIN-45, KIN-49, KIN-53, KIN-331, KIN-333, KIN-335, KIN-337, KIN-339, KIN-341, KIN-343, KIN-345. Клієнт отримує наступні сторінки пошуку й списків дружби через Gateway. Виправлено старт і передачу JSON-запитів через наявний middleware Gateway. Див. [runbook](runbooks/users-sprint-2.md) і [журнал](log/2026-11-16.md).

Sprint 2 Users здано: [Server PR #27 у dev](https://github.com/illya-klus/KinVue_Server/pull/27) і [Client PR #1 у main](https://github.com/illya-klus/KinVue_Client/pull/1) змерджені 2026-11-21. Обмеження авторизації Git та історія публікації описані в [журналі](log/2026-11-19.md).

## Sprint 4: Rooms, 2026-11-21

Реалізовано KIN-101, KIN-105, KIN-109 і KIN-134 у гілці `feat/sprint-4-rooms`: Redis-модель кімнати/учасників, створення приватної чи публічної кімнати, список активних публічних кімнат і закриття лише власником. Застосовано TTL 6 годин, після закриття — 15 хвилин; створений власник має `OWNER/ONLINE`, відтворення — `PAUSED` на позиції 0. Валідація, Lua-атомарні операції та тести є в коді. Redis 7 HTTP smoke пройшов на одноразовому контейнері; root `pnpm format:check`, `pnpm typecheck`, `pnpm test` і PR CI (compose-health, форматування, unit-тести, typecheck) пройшли. [PR #28](https://github.com/illya-klus/KinVue_Server/pull/28) очікує рев’ю/злиття; ці чотири задачі в `Verifying (by developer)`. Клієнтський KIN-243 (сторінка публічних кімнат і перехід до кімнати) вже в `main`, build та Playwright CI пройшли; тікет у `In Testing (by agent)` до інтеграції API з PR #28. Docker image build окремо не запускався через 632 MB вільного місця на C:. Запрошення/outbox, місткість 20, WebSocket, KIN-147 повний lifecycle і решта клієнтських задач залишаються відкритими.

## Sprint 4: realtime, 2026-11-22

Реалізовано 14 задач Анатолія KIN-150/153/186/187/189/193/197/202/207/212/230/235/255/257: WS auth/access/sync, playback/version/PubSub, presence/leave, chat/dedup/reactions і web-керування. Перевірено двома інстансами з Redis 7, реальним browser WS smoke, unit/Playwright/typecheck. Це доповнює злиті HTTP Rooms/invite/schedule компоненти. Медіапайплайн не входить у доказ. Runbook: runbooks/rooms-sprint-4.md; звіт: verification/2026-11-22-sprint-4.md. Здавання йде окремими PR; Done після приймання. Sprint 3 вже зданий через merged Server #55 і Client #6, 25 задач у Done.

## Sprint 5 Анатолія: медіа, 2026-11-25

Реалізовано KIN-110/113/117/303/306/310/312/315/317 в окремих Server/Client гілках. Multipart напряму до S3, decimal bounds рішення 0026, повтор тільки невдалих частин, renewal, атомарний DB outbox, cleanup і приватний HLS graph. Інтеграція враховує вже злитий Server PR #66: media-access має один маршрут у Catalog. Runbook: [media-sprint-5](runbooks/media-sprint-5.md). Приймання через PR; задачі не оголошуються Done до приймання. Sprint 4 Server #56 і Client #8 злиті, усі 14 задач цього обсягу переведені в Done.

## Sprint 6: живе приймання Анатолія

Джерело: стан репозиторіїв 2026-11-25. Підготовлено paired live Playwright suite для 14 задач, cleanup власних fixture, Pub/Sub fault/restart regression та worker corrections для прийнятої HLS ladder. Залежності Sprint 5 лишаються окремими PR. Приймання потребує успішного CI, не лише наявності тестів. Див. [runbook](runbooks/sprint-6-acceptance.md).

## Sprint 7: локальна перевірка, 2026-11-29

Sprint 5 (#67/#16) і Sprint 6 (#68/#17) злиті в Server/Client, CI базових гілок успішні. Додано 1000-socket навантажувальний сценарій KIN-262 і regression для heartbeat без зайвих presence broadcasts. p95 після виправлення: playback 499 мс / межа 200; chat 618 мс / межа 500. KIN-262 лишається відкритою. Cloud PG/MongoDB/bucket/CDN/signing відкладено користувачем; ресурсів не створювали. [Runbook](runbooks/rooms-load-sprint-7.md).

## KIN-262, 2026-12-13

У [Server PR #79](https://github.com/illya-klus/KinVue_Server/pull/79) увімкнено групування Redis-команд. Два локальні прогони на 1 000 сокетів вклались у 200/500 мс для всіх доставок. У повторному прогоні максимуми 197,7 мс playback і 274,4 мс chat. Докази та команда запуску в [runbook](runbooks/rooms-load-sprint-7.md).

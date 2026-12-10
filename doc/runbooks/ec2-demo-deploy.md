# Демо на одному EC2

Тимчасовий показ усього KinVue на одній машині AWS за мінімальні гроші: 1–2 дні, потім знесення. Це не production-хостинг з [0015](../decisions/0015-mvp-hosting-class.md): Redis без HA, бази на диску інстансу, бекапів немає, Spot-інстанс можуть забрати.

Уся інфраструктура описана кодом на AWS SDK v3: [`deploy/ec2/aws/kinvue-ec2.mjs`](../../deploy/ec2/aws/kinvue-ec2.mjs). Ні CloudFormation, ні Terraform, ні консолі.

## Що створюється і скільки коштує

| Ресурс                                                    | Навіщо                                                 | Ціна, `us-east-1`                                                       |
| --------------------------------------------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------- |
| EC2 Spot, 2 vCPU / 8 ГБ (найдешевший з `m5/m6/m7 .large`) | весь стек у Docker Compose, Caddy з TLS                | ~$0.02–0.04/год; запасний варіант On-Demand `m7i-flex.large` $0.096/год |
| Публічна IPv4                                             | адреса для sslip.io                                    | $0.005/год                                                              |
| EBS gp3 30 ГБ                                             | Docker-образи й бази                                   | ~$0.003/год                                                             |
| S3 бакет `kinvue-demo-<акаунт>-<регіон>`                  | відео й HLS; браузер ходить напряму за підписаними URL | центи; об'єкти живуть 7 днів                                            |
| IAM роль інстансу, security group, параметри SSM          | доступ до S3 і SSM без ключів, порти 80/443            | безкоштовно                                                             |
| Роль `kinvue-demo-deploy` + GitHub OIDC (опційно)         | CI/CD без AWS-ключів у GitHub                          | безкоштовно                                                             |
| AWS Budget (опційно, `KINVUE_BUDGET_EMAIL`)               | лист, коли витрати акаунта підходять до бюджету        | безкоштовно (перші два бюджети)                                         |

Чого немає навмисно: RDS, ElastiCache, Amazon MQ, ALB, NAT Gateway, ECR, CloudWatch-агента — кожне коштує більше, ніж увесь інстанс.

**Бюджет керує часом життя.** `KINVUE_BUDGET_USD` (типово $2) ділиться на погодинну ціну обраного інстансу з IP і диском; 10 % лишається в запасі. Виходить TTL (не більше `KINVUE_TTL_HOURS`, типово 48 год), після якого інстанс сам вимикається і знищується разом із диском. Приклад: Spot $0.03/год + $0.008 → ~$0.038/год → $2 вистачає на 46 год. Spot має стелю ціни 1,5× від поточної: якщо ціна злетить, AWS забере інстанс, а не виставить рахунок.

Вихідний трафік із AWS безкоштовний до 100 ГБ на місяць; для демо цього досить.

**Spot чи On-Demand.** `KINVUE_CAPACITY=auto` (типово) бере найдешевшу Spot-пропозицію серед `m5.large`, `m5a.large`, `m6i.large`, `m6a.large`, `m7i.large`, `m7a.large` в усіх зонах регіону; якщо Spot недоступний (ліміт, ємність, акаунт на безкоштовному плані AWS), запускає On-Demand `m7i-flex.large`, який дозволений на безкоштовному плані й оплачується з кредитів. Бурст-інстанси `t3`/`t4g` не беремо: збірка образів або впирається в кредити CPU, або доплачує за них.

## Що піднімається на інстансі

Ubuntu 24.04 з Docker. Кореневий `docker-compose.yml` плюс `deploy/ec2/compose.demo.yml`, `compose.demo.ec2.yml` і, для медіа в S3, `compose.demo.s3.yml`:

- усі сервіси, 4 Postgres, Mongo, Redis, RabbitMQ, Meilisearch;
- `auth` і веб (`KinVue_Client`, `next start`) як контейнери;
- Caddy — єдиний публічний вхід, порти 80/443, сертифікати Let's Encrypt;
- медіа в S3 (`KINVUE_STORAGE=s3`, типово) або в Silo на самому хості (`KINVUE_STORAGE=silo`).

У режимі S3 movie і transcode-worker не мають жодних ключів: беруть тимчасові облікові дані ролі інстансу через IMDS (hop limit 2, щоб контейнери до нього діставали). Бакет приватний, CORS дозволяє лише адресу застосунку.

Адреси без домену, через sslip.io:

| Хост                           | Що                                                  |
| ------------------------------ | --------------------------------------------------- |
| `app-<ip-з-дефісами>.sslip.io` | веб, `/api/*` → Gateway, WebSocket `/rooms` → Rooms |
| `s3-<ip-з-дефісами>.sslip.io`  | лише в режимі `silo`: підписані URL до Silo         |

Назовні відкриті лише 80 і 443. SSH немає: shell через SSM Session Manager. Prometheus і Grafana не запускаються (профіль `observability`).

[`bootstrap.sh`](../../deploy/ec2/bootstrap.sh) (user data) ставить Docker, swap 4 ГБ, клонує `KinVue_Server@dev` і `KinVue_Client@main`, генерує всі паролі та RSA-ключ JWT (`/opt/kinvue/demo.env`, лише на інстансі) і викликає [`deploy.sh`](../../deploy/ec2/deploy.sh): збірка образів по черзі, міграції, старт. Потім створює адміна. Хід і пароль адміна — в SSM Parameter Store `/kinvue-demo/*`.

## Команди

Потрібні облікові дані AWS у стандартному ланцюжку (`AWS_PROFILE`, змінні середовища, SSO або `aws login`) з правами на EC2, IAM, SSM, S3, STS і, для алерту, Budgets.

```powershell
pnpm demo:aws cost      # що скільки коштуватиме, нічого не створює
pnpm demo:aws up        # бакет, роль, security group, інстанс
pnpm demo:aws status    # стан, крок bootstrap, URL, логін і пароль адміна, коміти
pnpm demo:aws deploy    # перезібрати й перезапустити на інстансі
pnpm demo:aws ci-role   # роль для GitHub Actions (OIDC)
pnpm demo:aws down      # знищити все, що створив інструмент
```

- `up` триває ~1 хв; bootstrap на інстансі — ~15–25 хв.
- `deploy [server-ref] [client-ref]` — гілка, тег або SHA; порожнє значення лишає поточний код. Те саме робить CD.
- `down` видаляє інстанс, security group, ролі, instance profile, GitHub OIDC provider (якщо його створив цей інструмент), бакет з усім вмістом (`KINVUE_KEEP_MEDIA=1` — лишити), бюджет і параметри SSM.

Змінні: `AWS_REGION` (типово `us-east-1`, найдешевший), `KINVUE_BUDGET_USD`, `KINVUE_TTL_HOURS`, `KINVUE_CAPACITY` (`auto|spot|on-demand`), `KINVUE_INSTANCE_TYPE`, `KINVUE_STORAGE` (`s3|silo`), `KINVUE_DISK_GB`, `KINVUE_BUDGET_EMAIL`, `KINVUE_KEEP_MEDIA`, `KINVUE_SERVER_REF`, `KINVUE_CLIENT_REF`, `KINVUE_ADMIN_EMAIL`, `KINVUE_GITHUB_REPOS`. Ціни в оцінці — `us-east-1`; в інших регіонах дорожче на 10–20 %.

Логи на інстансі: `aws ssm start-session --target <instance-id>`, потім `sudo tail -f /var/log/kinvue-bootstrap.log` або `/var/log/kinvue-deploy.log`.

## CI/CD

CI — наявні `ci.yml` (сервер) і `playwright.yml` (клієнт). CD — `deploy-demo.yml` в обох репозиторіях:

- сервер: після зеленого CI на push у `dev` розгортає саме перевірений коміт;
- клієнт: після зеленого Playwright на push у `main` розгортає перевірений коміт вебу;
- обидва можна запустити вручну (`workflow_dispatch`) з будь-якою гілкою, тегом або SHA.

CD нічого не збирає в GitHub і не має реєстру образів: через SSM викликає `deploy.sh` на інстансі, той підтягує коміт і перезбирає лише змінене (кеш Docker). Два одночасні деплої чекають один одного (`flock`). Якщо інстансу немає, job завершується без помилки.

Налаштування один раз:

1. `pnpm demo:aws ci-role` — створює GitHub OIDC provider і роль `kinvue-demo-deploy`, яку можуть брати лише гілки `dev` і `main` двох репозиторіїв. Права: `ssm:SendCommand` тільки на інстанси з тегом `Project=kinvue-demo`, читання `/kinvue-demo/*`.
2. У кожному репозиторії: Settings → Secrets and variables → Actions → Variables: `AWS_DEPLOY_ROLE_ARN` (команда його друкує) і `AWS_REGION`.
3. `workflow_run` спрацьовує лише тоді, коли `deploy-demo.yml` є в типовій гілці (`main`).

Без змінної `AWS_DEPLOY_ROLE_ARN` job пропускається, тож пайплайн безпечно мати в репозиторії до налаштування AWS.

## Перевірка після `ready`

З кореня репозиторію, будь-яке mp4 більше 1 МБ:

```powershell
$env:BASE_URL="https://app-<ip>.sslip.io"; $env:ADMIN_EMAIL="admin@kinvue.test"; $env:ADMIN_PASSWORD="<зі status>"; $env:VIDEO="..\test-video.mp4"; node deploy/ec2/smoke.mjs
```

Смоук логіниться адміном, вантажить відео підписаними частинами, чекає транскод, публікує фільм і тягне підписані HLS manifest/variant/segment.

## Той самий стек локально

Локально медіа лишаються в Silo. Caddy слухає `http://localhost:8080` (застосунок) і `http://localhost:8090` (S3). Локальні змінні — `deploy/ec2/demo-local.env.example`; ключ JWT — з `.auth-jwt-private.pem` ([auth-jwks-local](auth-jwks-local.md)).

```bash
export AUTH_JWT_PRIVATE_KEY="$(cat .auth-jwt-private.pem)"
C="docker compose -f docker-compose.yml -f deploy/ec2/compose.demo.yml -f deploy/ec2/compose.demo.local.yml --env-file .env.example --env-file deploy/ec2/demo-local.env.example"
$C --profile apps up -d --wait
$C run --rm minio-init
$C --profile tools run --rm tools                                   # міграції
DEMO_ADMIN_PASSWORD=... $C --profile tools run --rm tools node deploy/ec2/create-admin.mjs
```

Контейнери мають ті самі `container_name`, що й звичайний локальний стек, тому одночасно обидва не запускаються.

## Перевірено

- 2026-12-06, локально: демо-стек на Docker Desktop, `smoke.mjs` через Caddy, відтворення в браузері, кімната через `/rooms`.
- 2026-12-11, локально (режим Silo, нові спільні S3-налаштування): усі контейнери healthy, `up --wait` проходить, `smoke.mjs` — PASS (3 частини, транскод READY, publish, підписаний HLS-сегмент 2,6 МБ). Повні `pnpm test`, `pnpm typecheck`, `pnpm format:check` пройшли.
- Не перевірено: `up`, режим S3 і CD у реальному AWS.

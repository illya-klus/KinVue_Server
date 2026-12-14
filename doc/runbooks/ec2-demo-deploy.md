# Демо на одному EC2

Тимчасовий показ усього KinVue на одній машині AWS за мінімальні гроші: від 1–2 днів на Spot до 4–5 днів на On-Demand, потім знесення. Це не production-хостинг з [0015](../decisions/0015-mvp-hosting-class.md): Redis без HA, бази на диску інстансу, бекапів немає, Spot-інстанс можуть забрати (тому для довшого показу — On-Demand, див. нижче).

Уся інфраструктура описана кодом на AWS SDK v3: [`deploy/ec2/aws/kinvue-ec2.mjs`](../../deploy/ec2/aws/kinvue-ec2.mjs). Ні CloudFormation, ні Terraform, ні консолі.

## Швидкий деплой демо на 4–5 днів (On-Demand)

Один набір змінних — пресет `KINVUE_PRESET=demo-5d`: On-Demand `m7i-flex.xlarge` (4 vCPU / 16 ГБ, без переривань Spot), бюджет $40, самознищення через 120 год. Ціна в `us-east-1`: $0.19152/год інстанс + $0.005 IPv4 + ~$0.003 диск ≈ **$0.20/год, ~$24 за 120 год**; решта бюджету — запас. Будь-яка явна змінна `KINVUE_*` перекриває пресет (наприклад, `KINVUE_TTL_HOURS=96`).

Що потрібно заздалегідь:

- AWS CLI v2 і облікові дані з правами на EC2, IAM, SSM, S3, STS (і Budgets, якщо є `KINVUE_BUDGET_EMAIL`). Акаунт на безкоштовному плані AWS може не дозволити `xlarge`: тоді `up` впаде з «not eligible» — перейдіть на платний план або візьміть `KINVUE_INSTANCE_TYPE=m7i-flex.large`.
- Гілки, з яких запускається демо, **запушені** в публічні репозиторії: інстанс клонує `KINVUE_SERVER_REF` і `KINVUE_CLIENT_REF` з GitHub без облікових даних. Підходять гілка або тег (`feat/aws-cheap-demo`, `feat/r3-redesign-demo-deploy`), але не SHA. `preflight` і `up` перевіряють це до створення будь-чого.
- Інструмент запускається з KinVue_Server на гілці, де він є (до злиття — `feat/aws-cheap-demo`), після `pnpm install --frozen-lockfile`.

Послідовність (PowerShell, з кореня KinVue_Server):

```powershell
aws login                                   # або: $env:AWS_PROFILE="..."; aws sso login
$env:AWS_REGION="us-east-1"
$env:KINVUE_PRESET="demo-5d"
$env:KINVUE_SERVER_REF="feat/aws-cheap-demo"            # до злиття; після — dev
$env:KINVUE_CLIENT_REF="feat/r3-redesign-demo-deploy"   # до злиття; після — main
$env:KINVUE_BUDGET_EMAIL="<ваша пошта>"                 # необов'язково: лист від AWS Budgets

pnpm demo:aws preflight     # лише читає: AWS identity, регіон, VPC, AMI, чи немає вже демо, обидві гілки на GitHub, бюджет→TTL, план up
pnpm demo:aws up            # ~1 хв; далі bootstrap на інстансі 15–25 хв
pnpm demo:aws status        # повторювати, доки status: ready; друкує URL, admin email і пароль, коміти, час самознищення
```

Адмін створюється автоматично (крок bootstrap «creating admin»), логін і пароль — у `status` (пароль у SSM SecureString, лише на інстансі й у вашому терміналі). Якщо `status` показує `failed at: creating admin`, повторіть на інстансі через SSM:

```powershell
aws ssm start-session --region $env:AWS_REGION --target <instance-id>
# в сесії:
sudo bash -c 'cd /opt/kinvue/KinVue_Server && docker compose -f docker-compose.yml -f deploy/ec2/compose.demo.yml -f deploy/ec2/compose.demo.ec2.yml -f deploy/ec2/compose.demo.s3.yml --env-file .env.example --env-file /opt/kinvue/demo.env --profile tools run --rm tools node deploy/ec2/create-admin.mjs'
```

Смоук (будь-яке mp4 > 1 МБ; лишає один опублікований фільм «Smoke …» для показу):

```powershell
$env:BASE_URL="https://app-<ip-з-дефісами>.sslip.io"; $env:ADMIN_EMAIL="admin@kinvue.test"; $env:ADMIN_PASSWORD="<зі status>"; $env:VIDEO="..\test-video.mp4"
node deploy/ec2/smoke.mjs
```

Оновити код під час показу: `pnpm demo:aws deploy <server-ref> <client-ref>` (гілка, тег або SHA; порожній рядок `""` лишає поточний). CD з GitHub працює лише після злиття (роль довіряє тільки `dev` і `main`, а клієнтський workflow бере інструмент з `KinVue_Server@dev`).

Після показу — обов'язково:

```powershell
pnpm demo:aws down          # інстанс, диск, SG, ролі, бакет з медіа, бюджет, параметри SSM
pnpm demo:aws status        # має бути "No demo instance."
```

Якщо `down` забули, інстанс вимкнеться і знищиться сам після TTL (разом із диском). Бакет, роль і SG при цьому лишаються (вони безкоштовні або центові) — `down` прибирає їх будь-коли пізніше.

## Що створюється і скільки коштує

| Ресурс                                                          | Навіщо                                                 | Ціна, `us-east-1`                                                       |
| --------------------------------------------------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------- |
| EC2 Spot, 2 vCPU / 8 ГБ (найдешевший з `m5/m6/m7 .large`)       | весь стек у Docker Compose, Caddy з TLS                | ~$0.02–0.04/год; запасний варіант On-Demand `m7i-flex.large` $0.096/год |
| або EC2 On-Demand 4 vCPU / 16 ГБ (`demo-5d`: `m7i-flex.xlarge`) | те саме, без переривань Spot                           | $0.19152/год; таблиця цін `xlarge` у `deploy/ec2/aws/plan.mjs`          |
| Публічна IPv4                                                   | адреса для sslip.io                                    | $0.005/год                                                              |
| EBS gp3 30 ГБ                                                   | Docker-образи й бази                                   | ~$0.003/год                                                             |
| S3 бакет `kinvue-demo-<акаунт>-<регіон>`                        | відео й HLS; браузер ходить напряму за підписаними URL | центи; об'єкти живуть 7 днів                                            |
| IAM роль інстансу, security group, параметри SSM                | доступ до S3 і SSM без ключів, порти 80/443            | безкоштовно                                                             |
| Роль `kinvue-demo-deploy` + GitHub OIDC (опційно)               | CI/CD без AWS-ключів у GitHub                          | безкоштовно                                                             |
| AWS Budget (опційно, `KINVUE_BUDGET_EMAIL`)                     | лист, коли витрати акаунта підходять до бюджету        | безкоштовно (перші два бюджети)                                         |

Чого немає навмисно: RDS, ElastiCache, Amazon MQ, ALB, NAT Gateway, ECR, CloudWatch-агента — кожне коштує більше, ніж увесь інстанс.

**Бюджет керує часом життя.** `KINVUE_BUDGET_USD` (типово $2) ділиться на погодинну ціну обраного інстансу з IP і диском; 10 % лишається в запасі. Виходить TTL (не більше `KINVUE_TTL_HOURS`, типово 48 год), після якого інстанс сам вимикається і знищується разом із диском. Приклад: Spot $0.03/год + $0.008 → ~$0.038/год → $2 вистачає на 46 год. Spot має стелю ціни 1,5× від поточної: якщо ціна злетить, AWS забере інстанс, а не виставить рахунок.

Вихідний трафік із AWS безкоштовний до 100 ГБ на місяць; для демо цього досить.

**Spot чи On-Demand.** `KINVUE_CAPACITY=auto` (типово) бере найдешевшу Spot-пропозицію серед `m5.large`, `m5a.large`, `m6i.large`, `m6a.large`, `m7i.large`, `m7a.large` в усіх зонах регіону; якщо Spot недоступний (ліміт, ємність, акаунт на безкоштовному плані AWS), запускає On-Demand `m7i-flex.large`, який дозволений на безкоштовному плані й оплачується з кредитів. Бурст-інстанси `t3`/`t4g` не беремо: збірка образів або впирається в кредити CPU, або доплачує за них.

## Що піднімається на інстансі

Ubuntu 24.04 з Docker. Самознищення: `shutdown` за TTL плюс cron, що відновлює його після перезавантаження і перевіряє щогодини (`/etc/kinvue-expires-at`). Кореневий `docker-compose.yml` плюс `deploy/ec2/compose.demo.yml`, `compose.demo.ec2.yml` і, для медіа в S3, `compose.demo.s3.yml`:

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

### Ліміти запитів на демо

Gateway рахує спроби входу й реєстрації за IP (ключ: перша адреса `X-Forwarded-For`, яку ставить Caddy), вікно 60 с; невдалі спроби теж рахуються. Типові значення лишаються безпечними: реєстрація 3/хв, вхід 5/хв. На демо глядачі часто сидять за однією Wi-Fi/NAT, тому `compose.demo.yml` ставить реєстрацію 30/хв і вхід 60/хв. Змінити без правки файлу (у `/opt/kinvue/demo.env` або в оточенні локального стека) і перезапустити лише gateway:

| Змінна                                | Типово | Демо |
| ------------------------------------- | ------ | ---- |
| `RATE_LIMIT_REGISTER_PER_MINUTE`      | 3      | 30   |
| `RATE_LIMIT_LOGIN_PER_MINUTE`         | 5      | 60   |
| `RATE_LIMIT_SEARCH_PER_MINUTE`        | 60     | —    |
| `RATE_LIMIT_ROOMS_PER_MINUTE`         | 30     | —    |
| `RATE_LIMIT_AUTHENTICATED_PER_MINUTE` | 300    | —    |

Значення — ціле від 1 до 100000; інше значення зупиняє старт gateway (ліміт не вимикається тихо). Після реєстрації клієнт одразу входить тим самим паролем, тож одна реєстрація витрачає і одну спробу входу.

[`bootstrap.sh`](../../deploy/ec2/bootstrap.sh) (user data) ставить Docker, swap 4 ГБ, клонує `KINVUE_SERVER_REF` (типово `dev`) і `KINVUE_CLIENT_REF` (типово `main`) з репозиторіїв `KINVUE_GITHUB_REPOS`, генерує всі паролі та RSA-ключ JWT (`/opt/kinvue/demo.env`, лише на інстансі) і викликає [`deploy.sh`](../../deploy/ec2/deploy.sh): збірка образів по черзі, міграції, старт. Потім створює адміна. Хід і пароль адміна — в SSM Parameter Store `/kinvue-demo/*`.

## Команди

Потрібні облікові дані AWS у стандартному ланцюжку (`AWS_PROFILE`, змінні середовища, SSO або `aws login`) з правами на EC2, IAM, SSM, S3, STS і, для алерту, Budgets.

```powershell
pnpm demo:aws preflight # перевірки лише на читання і план up; --no-aws — без AWS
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

Змінні: `KINVUE_PRESET` (`demo-5d`), `AWS_REGION` (типово `us-east-1`, найдешевший), `KINVUE_BUDGET_USD`, `KINVUE_TTL_HOURS`, `KINVUE_CAPACITY` (`auto|spot|on-demand`), `KINVUE_INSTANCE_TYPE`, `KINVUE_ON_DEMAND_PRICE` (USD/год для типу чи регіону поза таблицею; без ціни On-Demand інструмент не вгадує, а зупиняється), `KINVUE_STORAGE` (`s3|silo`), `KINVUE_DISK_GB`, `KINVUE_BUDGET_EMAIL`, `KINVUE_KEEP_MEDIA`, `KINVUE_SERVER_REF`, `KINVUE_CLIENT_REF`, `KINVUE_ADMIN_EMAIL`, `KINVUE_GITHUB_REPOS` (`owner/name` сервера, потім клієнта; звідси клонує інстанс). Гілки й email перевіряються до запуску: у user data потрапляють лише безпечні імена. Ціни в оцінці — `us-east-1`; в інших регіонах дорожче на 10–20 %.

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
- 2026-12-13, локально (режим Silo, окремий compose-проєкт і порти 18080/18090, клієнт R3 з `feat/r3-redesign-demo-deploy`): зібрано всі 9 образів (`gateway users movie rooms notification transcode-worker auth web tools`), стек healthy, міграції, `create-admin.mjs`, `smoke.mjs` — PASS (3 частини, транскод READY, publish, підписаний HLS-сегмент 2,6 МБ). Live Playwright-специфікації клієнта проти цього стеку. `preflight --no-aws` для `dev`/`main` — ok; для незапушених feature-гілок — FAIL, як і має бути. Юніт-тести інструмента: `pnpm test:deploy`.
- Не перевірено: `preflight` з AWS, `up`, режим S3, `xlarge` і CD у реальному AWS.

// Pure planning logic of the demo tool: configuration, prices, budget -> TTL,
// git ref checks. No AWS calls here, so it is unit-tested offline
// (plan.test.mjs, `pnpm test:deploy`).

// x86, 2 vCPU, 8 GiB, not burstable (T-family "unlimited" credits cost extra
// during image builds; "standard" credits throttle them to a crawl).
export const SPOT_CANDIDATES = [
  "m5.large",
  "m5a.large",
  "m6i.large",
  "m6a.large",
  "m7i.large",
  "m7a.large",
];
// On-Demand fallback of `auto`. m7i-flex.large is allowed on the AWS Free
// plan, where it is paid from the sign-up credits.
export const ON_DEMAND_TYPE = "m7i-flex.large";

// us-east-1 Linux On-Demand list prices, USD/hour. Used for the estimate, the
// budget -> TTL math and the Spot price cap. Within one family the price is
// linear in size: xlarge (4 vCPU / 16 GiB) = 2 x large. Other regions cost
// 10-20 % more: set KINVUE_ON_DEMAND_PRICE there.
export const ON_DEMAND_PRICE = {
  "m5.large": 0.096,
  "m5a.large": 0.086,
  "m6i.large": 0.096,
  "m6a.large": 0.0864,
  "m7i.large": 0.1008,
  "m7a.large": 0.11592,
  "m7i-flex.large": 0.09576,
  "c7i-flex.large": 0.08479,
  "t3.large": 0.0832,
  "m5.xlarge": 0.192,
  "m5a.xlarge": 0.172,
  "m6i.xlarge": 0.192,
  "m6a.xlarge": 0.1728,
  "m7i.xlarge": 0.2016,
  "m7a.xlarge": 0.23184,
  "m7i-flex.xlarge": 0.19152,
};
export const IPV4_PER_HOUR = 0.005;
export const GP3_PER_GB_MONTH = 0.08;
export const S3_ALLOWANCE = 0.02; // a few GB for a few days plus requests
// Below this the bootstrap (15-25 min) plus a demo does not fit.
export const MIN_TTL_HOURS = 4;

// Named setups. Explicit KINVUE_* variables win over the preset.
export const PRESETS = {
  // A 4-5 day demo: 4 vCPU / 16 GiB On-Demand (no Spot interruptions),
  // 120 h self-destruct, about $24 of a $40 budget in us-east-1.
  "demo-5d": {
    KINVUE_CAPACITY: "on-demand",
    KINVUE_INSTANCE_TYPE: "m7i-flex.xlarge",
    KINVUE_BUDGET_USD: "40",
    KINVUE_TTL_HOURS: "120",
  },
};

export const DEFAULT_REPOS = [
  "illya-klus/KinVue_Server",
  "illya-klus/KinVue_Client",
];

const positive = (name, raw) => {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0)
    throw new Error(`${name} must be a positive number, got "${raw}"`);
  return value;
};

// A branch or tag name that is safe to paste into the bootstrap script and
// that `git clone --branch` accepts. Commit SHAs are not: clone needs a name.
export function validateRef(name, ref) {
  if (
    typeof ref !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(ref) ||
    ref.includes("..") ||
    ref.includes("//") ||
    ref.endsWith("/") ||
    ref.endsWith(".lock") ||
    ref.endsWith(".")
  )
    throw new Error(
      `${name} must be a branch or tag name (letters, digits, . _ / -), got "${ref}"`,
    );
  if (/^[0-9a-f]{7,40}$/.test(ref))
    throw new Error(
      `${name}="${ref}" looks like a commit SHA; the instance clones a branch or tag. Use a branch, then \`pnpm demo:aws deploy <sha>\` if needed.`,
    );
  return ref;
}

export function resolveConfig(env = {}) {
  const presetName = env.KINVUE_PRESET ?? "";
  if (presetName && !PRESETS[presetName])
    throw new Error(
      `KINVUE_PRESET must be one of: ${Object.keys(PRESETS).join(", ")}`,
    );
  const merged = { ...(PRESETS[presetName] ?? {}) };
  for (const [key, value] of Object.entries(env))
    if (value !== undefined && value !== "") merged[key] = value;

  const capacity = merged.KINVUE_CAPACITY ?? "auto";
  if (!["auto", "spot", "on-demand"].includes(capacity))
    throw new Error("KINVUE_CAPACITY must be auto, spot or on-demand");
  const storage = merged.KINVUE_STORAGE ?? "s3";
  if (!["s3", "silo"].includes(storage))
    throw new Error("KINVUE_STORAGE must be s3 or silo");
  const adminEmail = merged.KINVUE_ADMIN_EMAIL ?? "admin@kinvue.test";
  if (!/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(adminEmail))
    throw new Error(`KINVUE_ADMIN_EMAIL is not an email: "${adminEmail}"`);
  const repos = (merged.KINVUE_GITHUB_REPOS ?? DEFAULT_REPOS.join(","))
    .split(",")
    .map((repo) => repo.trim())
    .filter(Boolean);
  for (const repo of repos)
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo))
      throw new Error(`KINVUE_GITHUB_REPOS: "${repo}" is not owner/name`);
  if (repos.length < 2)
    throw new Error(
      "KINVUE_GITHUB_REPOS needs the server repo, then the client repo",
    );

  return {
    preset: presetName || null,
    region: merged.AWS_REGION ?? merged.AWS_DEFAULT_REGION ?? "us-east-1",
    budgetUsd: positive("KINVUE_BUDGET_USD", merged.KINVUE_BUDGET_USD ?? 2),
    maxTtlHours: positive("KINVUE_TTL_HOURS", merged.KINVUE_TTL_HOURS ?? 48),
    capacity,
    forcedType: merged.KINVUE_INSTANCE_TYPE || null,
    onDemandPriceOverride:
      merged.KINVUE_ON_DEMAND_PRICE !== undefined
        ? positive("KINVUE_ON_DEMAND_PRICE", merged.KINVUE_ON_DEMAND_PRICE)
        : null,
    storage,
    diskGb: positive("KINVUE_DISK_GB", merged.KINVUE_DISK_GB ?? 30),
    budgetEmail: merged.KINVUE_BUDGET_EMAIL || null,
    keepMedia: merged.KINVUE_KEEP_MEDIA === "1",
    serverRef: validateRef(
      "KINVUE_SERVER_REF",
      merged.KINVUE_SERVER_REF ?? "dev",
    ),
    clientRef: validateRef(
      "KINVUE_CLIENT_REF",
      merged.KINVUE_CLIENT_REF ?? "main",
    ),
    adminEmail,
    serverRepo: repos[0],
    clientRepo: repos[1],
    githubRepos: repos,
  };
}

// On-Demand USD/hour for a type, or an error: a silent guess would make the
// budget -> TTL math wrong.
export function onDemandPrice(config, type) {
  if (config.onDemandPriceOverride) return config.onDemandPriceOverride;
  const price = ON_DEMAND_PRICE[type];
  if (price === undefined)
    throw new Error(
      `No On-Demand price for ${type}. Add it to ON_DEMAND_PRICE or set KINVUE_ON_DEMAND_PRICE (USD/hour).`,
    );
  return price;
}

export function onDemandType(config) {
  return config.forcedType ?? ON_DEMAND_TYPE;
}

export function fixedHourly(config) {
  return IPV4_PER_HOUR + (config.diskGb * GP3_PER_GB_MONTH) / 730;
}

// Budget -> TTL: 10 % of the budget stays in reserve, S3 gets its allowance,
// the rest buys whole hours of instance + IPv4 + disk, capped by the TTL.
export function ttlFor(config, computePerHour) {
  const hourly = computePerHour + fixedHourly(config);
  const affordable = Math.floor(
    (config.budgetUsd * 0.9 - S3_ALLOWANCE) / hourly,
  );
  const ttl = Math.max(0, Math.min(config.maxTtlHours, affordable));
  const total = hourly * ttl + (config.storage === "s3" ? S3_ALLOWANCE : 0);
  return {
    hourly,
    ttl,
    total,
    limitedBy: ttl < config.maxTtlHours ? "budget" : "ttl",
  };
}

// `git ls-remote <url> refs/heads/<ref> refs/tags/<ref>` output -> found?
export function refInLsRemote(output, ref) {
  return output
    .split("\n")
    .map((line) => line.trim().split(/\s+/)[1])
    .some(
      (name) => name === `refs/heads/${ref}` || name === `refs/tags/${ref}`,
    );
}

export const usd = (value) => `$${value.toFixed(2)}`;

// What `up` will create, in order, for the preflight report.
export function upSteps(config, { perHour, label }) {
  const { ttl, total } = ttlFor(config, perHour);
  return [
    `security group kinvue-demo in the default VPC of ${config.region}: inbound 80/443 only, no SSH`,
    config.storage === "s3"
      ? "private S3 bucket kinvue-demo-<account>-<region> (objects expire after 7 days, CORS = app origin)"
      : "no bucket: media in Silo on the instance",
    "IAM role + instance profile kinvue-demo (SSM shell, /kinvue-demo/* parameters, its bucket only)",
    config.budgetEmail
      ? `AWS Budget kinvue-demo ${usd(config.budgetUsd)}/month with email alerts`
      : "no AWS Budget alert (set KINVUE_BUDGET_EMAIL to add one)",
    `${label}, Ubuntu 24.04, ${config.diskGb} GB gp3 encrypted, public IPv4`,
    `bootstrap clones ${config.serverRepo}@${config.serverRef} and ${config.clientRepo}@${config.clientRef}, builds all images on the host (15-25 min)`,
    `self-destruct after ${ttl} h (shutdown = terminate; re-armed after a reboot), about ${usd(total)}`,
  ];
}

// Fill the bootstrap.sh placeholders. A Windows checkout (core.autocrlf) has
// CRLF line ends: "#!/bin/bash\r" does not run on the instance, so they are
// normalised here. A placeholder left unfilled is a launcher bug: fail early.
export function renderBootstrap(raw, values) {
  let text = raw.replaceAll("\r\n", "\n");
  for (const [key, value] of Object.entries(values))
    text = text.replaceAll(`__${key}__`, String(value));
  const left = [...new Set(text.match(/__[A-Z0-9_]+__/g) ?? [])];
  if (left.length)
    throw new Error(`bootstrap.sh placeholders not filled: ${left.join(", ")}`);
  return text;
}

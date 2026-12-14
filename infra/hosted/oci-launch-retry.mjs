#!/usr/bin/env node
// Keeps asking OCI for the Always Free Ampere A1 VM until capacity appears.
// No dependencies: signs OCI REST requests with the API key from ~/.oci/config.
// Usage: node infra/hosted/oci-launch-retry.mjs [--check]
import { createHash, createPrivateKey, createSign } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:https";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const API_VERSION = "20160918";
const SHAPE = "VM.Standard.A1.Flex";
const LIVE_STATES = [
  "PROVISIONING",
  "STARTING",
  "RUNNING",
  "STOPPING",
  "STOPPED",
];
// Upper bounds of the documented Always Free A1 allotment.
const FREE_LIMITS = { ocpus: 4, memoryGb: 24, bootGb: 200 };

export function expandHome(path) {
  return path.startsWith("~") ? join(homedir(), path.slice(1)) : path;
}

export function parseOciConfig(text, profile = "DEFAULT") {
  const values = {};
  let current = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const section = /^\[(.+)\]$/.exec(line);
    if (section) {
      current = section[1].trim();
      continue;
    }
    const at = line.indexOf("=");
    if (current !== profile || at < 1) continue;
    values[line.slice(0, at).trim()] = line
      .slice(at + 1)
      .replace(/\s+#.*$/, "")
      .trim();
  }
  for (const field of ["user", "fingerprint", "tenancy", "region", "key_file"])
    if (!values[field])
      throw new Error(`OCI config profile [${profile}] has no "${field}"`);
  return values;
}

export function loadCredentials(env = process.env) {
  const file = expandHome(env.OCI_CLI_CONFIG_FILE ?? "~/.oci/config");
  if (!existsSync(file)) throw new Error(`OCI config not found: ${file}`);
  const config = parseOciConfig(
    readFileSync(file, "utf8"),
    env.OCI_CLI_PROFILE ?? "DEFAULT",
  );
  const keyFile = expandHome(config.key_file);
  if (!existsSync(keyFile))
    throw new Error(`OCI private key not found: ${keyFile}`);
  // The console appends a label after the PEM block; keep only the block.
  const pem = /-----BEGIN [^-]+-----[\s\S]+?-----END [^-]+-----/.exec(
    readFileSync(keyFile, "utf8"),
  );
  if (!pem) throw new Error(`No PEM private key in ${keyFile}`);
  return {
    tenancy: config.tenancy,
    region: config.region,
    keyId: `${config.tenancy}/${config.user}/${config.fingerprint}`,
    privateKey: createPrivateKey(pem[0]),
  };
}

export function signRequest(
  creds,
  { method, host, path, body, date = new Date() },
) {
  const headers = { date: date.toUTCString(), host };
  const signed = ["(request-target)", "date", "host"];
  if (body !== undefined) {
    headers["x-content-sha256"] = createHash("sha256")
      .update(body)
      .digest("base64");
    headers["content-type"] = "application/json";
    headers["content-length"] = String(Buffer.byteLength(body));
    signed.push("x-content-sha256", "content-type", "content-length");
  }
  const signingString = signed
    .map((name) =>
      name === "(request-target)"
        ? `(request-target): ${method.toLowerCase()} ${path}`
        : `${name}: ${headers[name]}`,
    )
    .join("\n");
  const signature = createSign("RSA-SHA256")
    .update(signingString)
    .sign(creds.privateKey, "base64");
  headers.authorization = `Signature version="1",keyId="${creds.keyId}",algorithm="rsa-sha256",headers="${signed.join(" ")}",signature="${signature}"`;
  return { headers, signingString };
}

function httpsTransport({ method, host, path, headers, body }) {
  return new Promise((resolve, reject) => {
    const req = request({ method, host, path, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () =>
        resolve({
          status: res.statusCode,
          text: Buffer.concat(chunks).toString(),
        }),
      );
    });
    req.setTimeout(60_000, () => req.destroy(new Error("request timed out")));
    req.on("error", reject);
    req.end(body);
  });
}

// Returns { status, data }. Never throws on an HTTP error status.
export function createApi(creds, transport = httpsTransport) {
  return async function api(service, method, path, { query, body } = {}) {
    const search = Object.entries(query ?? {})
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
      .join("&");
    const fullPath = `/${API_VERSION}${path}${search ? `?${search}` : ""}`;
    const host = `${service}.${creds.region}.oraclecloud.com`;
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const { headers } = signRequest(creds, {
      method,
      host,
      path: fullPath,
      body: payload,
    });
    const res = await transport({
      method,
      host,
      path: fullPath,
      headers,
      body: payload,
    });
    let data = null;
    try {
      data = res.text ? JSON.parse(res.text) : null;
    } catch {
      data = { message: res.text.slice(0, 300) };
    }
    return { status: res.status, data };
  };
}

function describe(res) {
  return `HTTP ${res.status} ${res.data?.code ?? ""}: ${res.data?.message ?? ""}`.trim();
}

async function must(promise, what) {
  const res = await promise;
  if (res.status >= 200 && res.status < 300) return res.data;
  throw new Error(`${what} failed: ${describe(res)}`);
}

export function readSettings(creds, env = process.env) {
  const number = (name, fallback) => {
    const value = Number(env[name] ?? fallback);
    if (!Number.isFinite(value) || value <= 0)
      throw new Error(`${name} must be a positive number`);
    return value;
  };
  const settings = {
    compartmentId: env.KINVUE_OCI_COMPARTMENT_ID ?? creds.tenancy,
    name: env.KINVUE_OCI_INSTANCE_NAME ?? "kinvue-demo",
    ocpus: number("KINVUE_OCI_OCPUS", 2),
    memoryGb: number("KINVUE_OCI_MEMORY_GB", 12),
    bootGb: number("KINVUE_OCI_BOOT_GB", 100),
    retrySeconds: number("KINVUE_OCI_RETRY_SECONDS", 180),
    ubuntu: env.KINVUE_OCI_UBUNTU_VERSION ?? "24.04",
    sshCidr: env.KINVUE_OCI_SSH_CIDR,
    sshKeyFile: expandHome(
      env.KINVUE_OCI_SSH_PUBLIC_KEY_FILE ?? "~/.ssh/kinvue-oci-ed25519.pub",
    ),
    stateFile: expandHome(
      env.KINVUE_OCI_STATE_FILE ?? "~/.oci/kinvue-instance.json",
    ),
  };
  for (const [field, limit] of Object.entries(FREE_LIMITS))
    if (settings[field] > limit)
      throw new Error(
        `${field}=${settings[field]} is above the Always Free limit ${limit}`,
      );
  return settings;
}

// "capacity" and "retry" are worth another attempt; "fatal" never is.
export function classifyLaunchFailure(res) {
  const message = res.data?.message ?? "";
  const code = res.data?.code ?? "";
  if (/out of (host )?capacity/i.test(message)) return "capacity";
  if (res.status === 429 || code === "TooManyRequests") return "throttled";
  if (res.status >= 500 || res.status === 409) return "retry";
  return "fatal";
}

async function waitForState(api, path, state, sleep) {
  for (let attempt = 0; attempt < 90; attempt++) {
    const item = await must(api("iaas", "GET", path), `GET ${path}`);
    if (item.lifecycleState === state) return item;
    await sleep(10_000);
  }
  throw new Error(`${path} did not reach ${state} in time`);
}

function tcpRule(port, source = "0.0.0.0/0") {
  return {
    protocol: "6",
    source,
    sourceType: "CIDR_BLOCK",
    isStateless: false,
    tcpOptions: { destinationPortRange: { min: port, max: port } },
  };
}

const rulePort = (rule) =>
  rule.protocol === "6" ? rule.tcpOptions?.destinationPortRange?.min : null;

const withoutNulls = (rule) =>
  Object.fromEntries(Object.entries(rule).filter(([, value]) => value != null));

// Opens 80/443 and optionally narrows SSH. Returns null when nothing changes.
export function planIngress(rules, sshCidr) {
  let changed = false;
  const next = rules.map((rule) => {
    if (sshCidr && rulePort(rule) === 22 && rule.source !== sshCidr) {
      changed = true;
      return { ...withoutNulls(rule), source: sshCidr };
    }
    return withoutNulls(rule);
  });
  for (const port of [80, 443])
    if (!next.some((rule) => rulePort(rule) === port)) {
      next.push(tcpRule(port));
      changed = true;
    }
  return changed ? next : null;
}

// Creates the public network once; later runs reuse it by display name.
export async function ensureNetwork(api, settings, { log, sleep }) {
  const { compartmentId, name } = settings;
  const list = (path, query) =>
    must(
      api("iaas", "GET", path, { query: { compartmentId, ...query } }),
      `list ${path}`,
    );
  const alive = (item) => item.lifecycleState === "AVAILABLE";

  let vcn = (await list("/vcns", { displayName: `${name}-vcn` })).find(alive);
  if (!vcn) {
    log(`Creating VCN ${name}-vcn`);
    const created = await must(
      api("iaas", "POST", "/vcns", {
        body: {
          compartmentId,
          displayName: `${name}-vcn`,
          cidrBlocks: ["10.0.0.0/16"],
          dnsLabel: "kinvue",
        },
      }),
      "create VCN",
    );
    vcn = await waitForState(api, `/vcns/${created.id}`, "AVAILABLE", sleep);
  }

  let gateway = (await list("/internetGateways", { vcnId: vcn.id })).find(
    alive,
  );
  if (!gateway) {
    log("Creating internet gateway");
    gateway = await must(
      api("iaas", "POST", "/internetGateways", {
        body: {
          compartmentId,
          vcnId: vcn.id,
          isEnabled: true,
          displayName: `${name}-igw`,
        },
      }),
      "create internet gateway",
    );
  }

  const routePath = `/routeTables/${vcn.defaultRouteTableId}`;
  const routes = await must(api("iaas", "GET", routePath), "read route table");
  if (!routes.routeRules.some((rule) => rule.destination === "0.0.0.0/0")) {
    log("Adding default route to the internet gateway");
    await must(
      api("iaas", "PUT", routePath, {
        body: {
          routeRules: [
            ...routes.routeRules.map(withoutNulls),
            {
              destination: "0.0.0.0/0",
              destinationType: "CIDR_BLOCK",
              networkEntityId: gateway.id,
            },
          ],
        },
      }),
      "update route table",
    );
  }

  const securityPath = `/securityLists/${vcn.defaultSecurityListId}`;
  const security = await must(
    api("iaas", "GET", securityPath),
    "read security list",
  );
  const ingress = planIngress(security.ingressSecurityRules, settings.sshCidr);
  if (ingress) {
    log("Opening TCP 80 and 443 in the security list");
    await must(
      api("iaas", "PUT", securityPath, {
        body: { ingressSecurityRules: ingress },
      }),
      "update security list",
    );
  }

  let subnet = (await list("/subnets", { vcnId: vcn.id })).find(alive);
  if (!subnet) {
    log("Creating public subnet");
    const created = await must(
      api("iaas", "POST", "/subnets", {
        body: {
          compartmentId,
          vcnId: vcn.id,
          cidrBlock: "10.0.0.0/24",
          displayName: `${name}-public`,
          dnsLabel: "public",
          prohibitPublicIpOnVnic: false,
        },
      }),
      "create subnet",
    );
    subnet = await waitForState(
      api,
      `/subnets/${created.id}`,
      "AVAILABLE",
      sleep,
    );
  }
  return subnet.id;
}

export async function findImage(api, settings) {
  const images = await must(
    api("iaas", "GET", "/images", {
      query: {
        compartmentId: settings.compartmentId,
        operatingSystem: "Canonical Ubuntu",
        operatingSystemVersion: settings.ubuntu,
        shape: SHAPE,
        sortBy: "TIMECREATED",
        sortOrder: "DESC",
      },
    }),
    "list images",
  );
  if (!images.length)
    throw new Error(`No Ubuntu ${settings.ubuntu} image for ${SHAPE}`);
  return images[0];
}

export async function findInstance(api, settings) {
  const instances = await must(
    api("iaas", "GET", "/instances", {
      query: {
        compartmentId: settings.compartmentId,
        displayName: settings.name,
      },
    }),
    "list instances",
  );
  return (
    instances.find((item) => LIVE_STATES.includes(item.lifecycleState)) ?? null
  );
}

// One request per availability domain per round, then a pause.
export async function launchUntilCapacity(
  api,
  settings,
  { domains, imageId, subnetId, sshKey },
  { log, sleep, random = Math.random },
) {
  for (let round = 1; ; round++) {
    const existing = await findInstance(api, settings);
    if (existing) {
      log(`Instance ${settings.name} already exists: ${existing.id}`);
      return existing;
    }
    let pause = settings.retrySeconds;
    for (const availabilityDomain of domains) {
      let res;
      try {
        res = await api("iaas", "POST", "/instances", {
          body: {
            availabilityDomain,
            compartmentId: settings.compartmentId,
            displayName: settings.name,
            shape: SHAPE,
            shapeConfig: {
              ocpus: settings.ocpus,
              memoryInGBs: settings.memoryGb,
            },
            sourceDetails: {
              sourceType: "image",
              imageId,
              bootVolumeSizeInGBs: settings.bootGb,
            },
            createVnicDetails: { subnetId, assignPublicIp: true },
            metadata: { ssh_authorized_keys: sshKey },
          },
        });
      } catch (error) {
        // The request may have reached OCI; the next round checks for it.
        log(`Round ${round}, ${availabilityDomain}: ${error.message}`);
        break;
      }
      if (res.status >= 200 && res.status < 300) {
        log(`Round ${round}: OCI accepted the launch in ${availabilityDomain}`);
        return res.data;
      }
      const kind = classifyLaunchFailure(res);
      log(`Round ${round}, ${availabilityDomain}: ${kind}, ${describe(res)}`);
      if (kind === "fatal")
        throw new Error(`OCI refused the launch: ${describe(res)}`);
      if (kind === "throttled") {
        pause *= 3;
        break;
      }
      await sleep(5_000);
    }
    await sleep(Math.round(pause * 1000 * (0.8 + random() * 0.4)));
  }
}

async function publicIp(api, settings, instanceId) {
  const attachments = await must(
    api("iaas", "GET", "/vnicAttachments", {
      query: { compartmentId: settings.compartmentId, instanceId },
    }),
    "list VNIC attachments",
  );
  if (!attachments.length) return null;
  const vnic = await must(
    api("iaas", "GET", `/vnics/${attachments[0].vnicId}`),
    "read VNIC",
  );
  return vnic.publicIp ?? null;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const checkOnly = argv.includes("--check");
  const creds = loadCredentials(env);
  const settings = readSettings(creds, env);
  const logFile = expandHome(
    env.KINVUE_OCI_LOG_FILE ?? "~/.oci/kinvue-launch.log",
  );
  const log = (message) => {
    const line = `[${new Date().toISOString()}] ${message}`;
    console.log(line);
    try {
      appendFileSync(logFile, `${line}\n`);
    } catch {
      // Console output is enough when the log file is not writable.
    }
  };
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  if (!existsSync(settings.sshKeyFile))
    throw new Error(`SSH public key not found: ${settings.sshKeyFile}`);
  const sshKey = readFileSync(settings.sshKeyFile, "utf8").trim();

  const api = createApi(creds);
  const domains = (
    await must(
      api("identity", "GET", "/availabilityDomains", {
        query: { compartmentId: creds.tenancy },
      }),
      "authenticate and list availability domains",
    )
  ).map((domain) => domain.name);
  log(`Signed in to ${creds.region}; availability domains: ${domains.length}`);
  const image = await findImage(api, settings);
  log(`Image: ${image.displayName}`);
  log(
    `Target: ${SHAPE}, ${settings.ocpus} OCPU, ${settings.memoryGb} GB RAM, ${settings.bootGb} GB disk`,
  );

  if (checkOnly) {
    const existing = await findInstance(api, settings);
    log(existing ? `Instance exists: ${existing.id}` : "No instance yet");
    log("Check passed. Nothing was created.");
    return null;
  }

  const subnetId = await ensureNetwork(api, settings, { log, sleep });
  log(`Retrying every ~${settings.retrySeconds}s until capacity appears`);
  const launched = await launchUntilCapacity(
    api,
    settings,
    { domains, imageId: image.id, subnetId, sshKey },
    { log, sleep },
  );
  const instance = await waitForState(
    api,
    `/instances/${launched.id}`,
    "RUNNING",
    sleep,
  );
  const ip = await publicIp(api, settings, instance.id);
  mkdirSync(dirname(settings.stateFile), { recursive: true });
  writeFileSync(
    settings.stateFile,
    `${JSON.stringify(
      {
        instanceId: instance.id,
        publicIp: ip,
        availabilityDomain: instance.availabilityDomain,
        shape: SHAPE,
        createdAt: instance.timeCreated,
      },
      null,
      2,
    )}\n`,
  );
  log(`VM is RUNNING. Public IP: ${ip ?? "unknown"}`);
  log(`SSH: ssh -i ${settings.sshKeyFile.replace(/\.pub$/, "")} ubuntu@${ip}`);
  return { instance, ip };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  main().catch((error) => {
    console.error(`[${new Date().toISOString()}] FAILED: ${error.message}`);
    process.exit(1);
  });

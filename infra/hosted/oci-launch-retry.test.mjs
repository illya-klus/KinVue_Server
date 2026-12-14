// Run: node --test infra/hosted/oci-launch-retry.test.mjs
import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { test } from "node:test";

import {
  classifyLaunchFailure,
  createApi,
  ensureNetwork,
  launchUntilCapacity,
  parseOciConfig,
  planIngress,
  readSettings,
  signRequest,
} from "./oci-launch-retry.mjs";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
const creds = {
  tenancy: "ocid1.tenancy.oc1..t",
  region: "eu-frankfurt-1",
  keyId: "ocid1.tenancy.oc1..t/ocid1.user.oc1..u/aa:bb",
  privateKey,
};
const settings = readSettings(creds, {});
const quiet = { log: () => {}, sleep: async () => {}, random: () => 0.5 };
const ok = (data) => ({ status: 200, data });
const capacity = {
  status: 500,
  data: { code: "InternalError", message: "Out of host capacity." },
};

test("parseOciConfig reads the chosen profile and drops inline comments", () => {
  const config = parseOciConfig(
    [
      "[OTHER]",
      "user=wrong",
      "[DEFAULT]",
      "user=ocid1.user.oc1..u",
      "fingerprint=aa:bb",
      "tenancy=ocid1.tenancy.oc1..t",
      "region=eu-frankfurt-1",
      "key_file=C:\\Users\\me\\.oci\\key.pem # TODO",
    ].join("\r\n"),
  );
  assert.equal(config.user, "ocid1.user.oc1..u");
  assert.equal(config.key_file, "C:\\Users\\me\\.oci\\key.pem");
  assert.throws(() => parseOciConfig("[DEFAULT]\nuser=x"), /fingerprint/);
});

test("signRequest signs the header set OCI requires", () => {
  const date = new Date("2026-12-14T20:00:00Z");
  const get = signRequest(creds, {
    method: "GET",
    host: "iaas.eu-frankfurt-1.oraclecloud.com",
    path: "/20160918/instances?compartmentId=x",
    date,
  });
  assert.equal(
    get.signingString,
    "(request-target): get /20160918/instances?compartmentId=x\n" +
      "date: Mon, 14 Dec 2026 20:00:00 GMT\n" +
      "host: iaas.eu-frankfurt-1.oraclecloud.com",
  );
  assert.match(
    get.headers.authorization,
    /headers="\(request-target\) date host"/,
  );

  const post = signRequest(creds, {
    method: "POST",
    host: "iaas.eu-frankfurt-1.oraclecloud.com",
    path: "/20160918/instances",
    body: '{"a":"ї"}',
    date,
  });
  assert.equal(post.headers["content-length"], "10");
  assert.match(
    post.headers.authorization,
    /headers="\(request-target\) date host x-content-sha256 content-type content-length"/,
  );
  const signature = /signature="([^"]+)"/.exec(post.headers.authorization)[1];
  assert.ok(
    createVerify("RSA-SHA256")
      .update(post.signingString)
      .verify(publicKey, signature, "base64"),
  );
});

test("createApi builds the signed path and tolerates non-JSON errors", async () => {
  const seen = [];
  const api = createApi(creds, async (req) => {
    seen.push(req);
    return { status: 502, text: "<html>bad gateway</html>" };
  });
  const res = await api("iaas", "GET", "/images", {
    query: { operatingSystem: "Canonical Ubuntu", skipped: undefined },
  });
  assert.equal(seen[0].host, "iaas.eu-frankfurt-1.oraclecloud.com");
  assert.equal(
    seen[0].path,
    "/20160918/images?operatingSystem=Canonical%20Ubuntu",
  );
  assert.equal(res.status, 502);
  assert.match(res.data.message, /bad gateway/);
});

test("classifyLaunchFailure separates capacity from fatal errors", () => {
  assert.equal(classifyLaunchFailure(capacity), "capacity");
  assert.equal(
    classifyLaunchFailure({ status: 429, data: { code: "TooManyRequests" } }),
    "throttled",
  );
  assert.equal(classifyLaunchFailure({ status: 503, data: null }), "retry");
  assert.equal(
    classifyLaunchFailure({
      status: 400,
      data: { code: "LimitExceeded", message: "service limits exceeded" },
    }),
    "fatal",
  );
  assert.equal(
    classifyLaunchFailure({ status: 401, data: { code: "NotAuthenticated" } }),
    "fatal",
  );
});

test("readSettings refuses sizes above Always Free", () => {
  assert.equal(settings.ocpus, 2);
  assert.equal(settings.memoryGb, 12);
  assert.throws(
    () => readSettings(creds, { KINVUE_OCI_OCPUS: "8" }),
    /Always Free/,
  );
});

test("planIngress opens 80 and 443 once and can narrow SSH", () => {
  const ssh = {
    protocol: "6",
    source: "0.0.0.0/0",
    icmpOptions: null,
    tcpOptions: { destinationPortRange: { min: 22, max: 22 } },
  };
  const first = planIngress([ssh], undefined);
  assert.deepEqual(
    first.map((rule) => rule.tcpOptions.destinationPortRange.min),
    [22, 80, 443],
  );
  assert.equal("icmpOptions" in first[0], false);
  assert.equal(planIngress(first, undefined), null);
  assert.equal(
    planIngress(first, "203.0.113.7/32")[0].source,
    "203.0.113.7/32",
  );
});

test("launchUntilCapacity walks every domain, waits, then succeeds", async () => {
  const launches = [];
  const sleeps = [];
  const answers = [capacity, capacity, ok({ id: "ocid1.instance.new" })];
  const api = async (service, method, path, options) => {
    if (method === "GET" && path === "/instances") return ok([]);
    launches.push(options.body);
    return answers.shift();
  };
  const result = await launchUntilCapacity(
    api,
    settings,
    {
      domains: ["AD-1", "AD-2"],
      imageId: "img",
      subnetId: "sub",
      sshKey: "ssh-ed25519 AAAA",
    },
    { ...quiet, sleep: async (ms) => void sleeps.push(ms) },
  );
  assert.equal(result.id, "ocid1.instance.new");
  assert.deepEqual(
    launches.map((body) => body.availabilityDomain),
    ["AD-1", "AD-2", "AD-1"],
  );
  assert.equal(launches[0].shape, "VM.Standard.A1.Flex");
  assert.deepEqual(launches[0].shapeConfig, { ocpus: 2, memoryInGBs: 12 });
  assert.equal(launches[0].metadata.ssh_authorized_keys, "ssh-ed25519 AAAA");
  assert.ok(sleeps.includes(settings.retrySeconds * 1000));
});

test("launchUntilCapacity never launches a second instance", async () => {
  let posts = 0;
  const api = async (service, method) => {
    if (method === "POST") posts++;
    return ok([
      { id: "old", lifecycleState: "TERMINATED" },
      { id: "live", lifecycleState: "RUNNING" },
    ]);
  };
  const result = await launchUntilCapacity(
    api,
    settings,
    { domains: ["AD-1"], imageId: "img", subnetId: "sub", sshKey: "k" },
    quiet,
  );
  assert.equal(result.id, "live");
  assert.equal(posts, 0);
});

test("launchUntilCapacity stops on a fatal answer", async () => {
  const api = async (service, method) =>
    method === "GET"
      ? ok([])
      : { status: 400, data: { code: "LimitExceeded", message: "limit" } };
  await assert.rejects(
    launchUntilCapacity(
      api,
      settings,
      { domains: ["AD-1"], imageId: "img", subnetId: "sub", sshKey: "k" },
      quiet,
    ),
    /LimitExceeded/,
  );
});

test("ensureNetwork creates the network once and reuses it afterwards", async () => {
  const store = { vcns: [], internetGateways: [], subnets: [] };
  const tables = { routeRules: [] };
  const security = { ingressSecurityRules: [] };
  const writes = [];
  const api = async (service, method, path, options = {}) => {
    const [, kind, id] = path.split("/");
    if (method !== "GET") writes.push(`${method} ${kind}`);
    if (kind === "routeTables") {
      if (method === "PUT") tables.routeRules = options.body.routeRules;
      return ok(tables);
    }
    if (kind === "securityLists") {
      if (method === "PUT")
        security.ingressSecurityRules = options.body.ingressSecurityRules;
      return ok(security);
    }
    if (method === "POST") {
      const item = {
        ...options.body,
        id: `${kind}-1`,
        lifecycleState: "AVAILABLE",
        defaultRouteTableId: "rt",
        defaultSecurityListId: "sl",
      };
      store[kind].push(item);
      return ok(item);
    }
    return ok(id ? store[kind].find((item) => item.id === id) : store[kind]);
  };

  assert.equal(await ensureNetwork(api, settings, quiet), "subnets-1");
  assert.deepEqual(writes, [
    "POST vcns",
    "POST internetGateways",
    "PUT routeTables",
    "PUT securityLists",
    "POST subnets",
  ]);
  assert.equal(tables.routeRules[0].networkEntityId, "internetGateways-1");
  writes.length = 0;
  assert.equal(await ensureNetwork(api, settings, quiet), "subnets-1");
  assert.deepEqual(writes, []);
});

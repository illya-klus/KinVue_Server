/* KIN-262: isolated local load; real Redis/JWT/Rooms, no production endpoints. */
const { createRequire } = require("node:module");
const { resolve, dirname } = require("node:path");
const { mkdir, writeFile } = require("node:fs/promises");
const { createServer } = require("node:http");
const { randomUUID } = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const { performance, monitorEventLoopDelay } = require("node:perf_hooks");
const root = resolve(__dirname, "../..");
const requireRoom = createRequire(resolve(root, "services/room/package.json"));
const requireJwt = createRequire(resolve(root, "packages/jwt/package.json"));
const Redis = requireRoom("ioredis").default;
const WebSocket = requireRoom("ws");
const { ConfigService } = requireRoom("@nestjs/config");
const { WebSocketReservation } = requireRoom("./dist/websocket-reservation");
const { RoomJwtService } = requireRoom("./dist/realtime/room-jwt.service");
const { RoomRealtimeStore } = requireRoom("./dist/realtime/room-store");
const { RoomsRedisReadiness } = requireRoom("./dist/health.controller");
const { RoomsService } = requireRoom("./dist/rooms.service");
const { generateKeyPair, exportJWK, SignJWT } = requireJwt("jose");
const CLIENTS = 1000,
  ROOM_SIZE = 20,
  HEARTBEAT_MS = 30_000;
const DURATION_MS = 65_000,
  ROUND_MS = 5000;
const docker = (args) =>
  spawnSync("docker", args, { encoding: "utf8", windowsHide: true });
const percentile = (values, p) =>
  values[Math.max(0, Math.ceil(values.length * p) - 1)] ?? null;
function stats(values, thresholdMs) {
  const sorted = values.slice().sort((a, b) => a - b);
  return {
    samples: sorted.length,
    thresholdMs,
    p50Ms: percentile(sorted, 0.5),
    p95Ms: percentile(sorted, 0.95),
    p99Ms: percentile(sorted, 0.99),
    maxMs: sorted.at(-1) ?? null,
    overThreshold: sorted.filter((value) => value >= thresholdMs).length,
    p95WithinThreshold:
      sorted.length > 0 && percentile(sorted, 0.95) < thresholdMs,
  };
}
async function until(check, timeoutMs = 10_000) {
  const deadline = performance.now() + timeoutMs;
  while (!check()) {
    if (performance.now() > deadline) throw new Error("Load barrier timed out");
    await delay(10);
  }
}
async function main() {
  if (Number(process.versions.node.split(".")[0]) < 24)
    throw new Error("Node 24 is required");
  const container = "kinvue-room-load-" + randomUUID().slice(0, 8);
  const port = Number(process.env.ROOMS_LOAD_REDIS_PORT ?? 56381);
  const reportPath = resolve(
    process.env.ROOMS_LOAD_REPORT ??
      resolve(root, "reports/rooms-websocket.json"),
  );
  const realtimeClients = [],
    instances = [],
    peers = [],
    rounds = new Map(),
    playback = [],
    chat = [],
    heartbeatTimes = [];
  let redis,
    jwks,
    heartbeat,
    jwksRequests = 0,
    protocolErrors = 0,
    duplicates = 0,
    missed = 0,
    ready = 0,
    expected = 0,
    roundsSent = 0;
  let result, failure;
  const eventLoop = monitorEventLoopDelay({ resolution: 10 });
  try {
    const started = docker([
      "run",
      "-d",
      "--rm",
      "--name",
      container,
      "-p",
      `127.0.0.1:${port}:6379`,
      "redis:7-alpine",
    ]);
    if (started.status !== 0)
      throw new Error("Could not start isolated Redis load fixture");
    redis = new Redis(`redis://127.0.0.1:${port}`, {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
    });
    redis.on("error", () => {});
    for (let attempt = 0; ; attempt++) {
      try {
        await redis.connect();
        await redis.ping();
        break;
      } catch {
        redis.disconnect();
        if (attempt >= 60) throw new Error("Redis did not start");
        await delay(250);
      }
    }
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const key = {
      ...(await exportJWK(publicKey)),
      kid: "isolated-load",
      alg: "RS256",
      use: "sig",
    };
    jwks = createServer((_req, res) => {
      jwksRequests++;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ keys: [key] }));
    });
    await new Promise((resolve) => jwks.listen(0, "127.0.0.1", resolve));
    const invites = {
      findDirectInvite: async () => null,
      markAccepted: async () => {},
      revokeForRoom: async () => {},
    };
    const rooms = new RoomsService(redis, invites);
    const realtime = new RoomsRedisReadiness(
      new ConfigService({ REDIS_URL: `redis://127.0.0.1:${port}` }),
    );
    realtime.client.on("error", () => {});
    realtimeClients.push(realtime);
    const store = new RoomRealtimeStore(realtime.client, invites);
    const token = async (user) =>
      new SignJWT({ scopes: [] })
        .setProtectedHeader({ alg: "RS256", kid: "isolated-load" })
        .setSubject(user)
        .setIssuedAt()
        .setIssuer("kinvue-load")
        .setAudience("kinvue")
        .setExpirationTime("15m")
        .sign(privateKey);
    for (let i = 0; i < 2; i++) {
      const config = new ConfigService({
        ROOMS_WS_PORT: 0,
        ROOMS_HTTP_HOST: "127.0.0.1",
        AUTH_SERVICE_URL: `http://127.0.0.1:${jwks.address().port}`,
        JWT_ISSUER: "kinvue-load",
        JWT_AUDIENCE: "kinvue",
      });
      const instance = new WebSocketReservation(
        config,
        new RoomJwtService(config),
        store,
        realtime,
      );
      await instance.onApplicationBootstrap();
      instances.push(instance);
    }
    const groups = [];
    const connect = async (roomId, userId, index) => {
      const signed = await token(userId);
      const peer = {
        roomId,
        userId,
        ws: new WebSocket(
          `ws://127.0.0.1:${instances[index % 2].address().port}/rooms?roomId=${roomId}&token=${signed}`,
        ),
        synced: false,
      };
      peers.push(peer);
      const synced = new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Socket did not receive state_sync")),
          15000,
        );
        peer.ws.on("error", () => reject(new Error("Socket transport failed")));
        peer.ws.on("message", (data) => {
          const event = JSON.parse(String(data));
          if (event.type === "room.state_sync" && !peer.synced) {
            peer.synced = true;
            ready++;
            clearTimeout(timer);
            resolve(peer);
          }
          if (event.type === "room.error") protocolErrors++;
          const id =
            event.type === "room.playback_state_changed"
              ? `${roomId}:${event.version}`
              : event.type === "chat.message_created"
                ? event.messageId
                : null;
          const round = id && rounds.get(id);
          if (!round) return;
          if (round.received.has(userId)) {
            duplicates++;
            return;
          }
          round.received.add(userId);
          round.values.push(performance.now() - round.sentAt);
        });
      });
      return synced;
    };
    // Fifty genuine rooms preserve the accepted 20-member capacity.
    for (let group = 0; group < CLIENTS / ROOM_SIZE; group++) {
      const owner = randomUUID(),
        room = (await rooms.createRoom(randomUUID(), "PUBLIC", owner)).id;
      const clients = await Promise.all(
        Array.from({ length: ROOM_SIZE }, (_, i) =>
          connect(room, i === 0 ? owner : randomUUID(), i),
        ),
      );
      groups.push({ room, owner: clients[0] });
    }
    if (
      ready !== CLIENTS ||
      peers.some((peer) => peer.ws.readyState !== WebSocket.OPEN)
    )
      throw new Error("Measurement must begin with all 1000 sockets synced");
    const start = performance.now();
    eventLoop.enable();
    heartbeat = setInterval(() => {
      heartbeatTimes.push(performance.now());
      for (const peer of peers)
        if (peer.ws.readyState === WebSocket.OPEN)
          peer.ws.send(
            JSON.stringify({ type: "room.heartbeat", roomId: peer.roomId }),
          );
    }, HEARTBEAT_MS);
    let sequence = 0;
    while (performance.now() - start < DURATION_MS) {
      sequence++;
      const batch = [];
      for (const group of groups) {
        const playbackId = `${group.room}:${sequence}`,
          messageId = randomUUID();
        const motion = {
          sentAt: performance.now(),
          received: new Set(),
          values: playback,
        };
        rounds.set(playbackId, motion);
        batch.push(motion);
        group.owner.ws.send(
          JSON.stringify({
            type: ["room.play", "room.pause", "room.seek"][(sequence - 1) % 3],
            roomId: group.room,
            eventId: randomUUID(),
            positionSeconds: sequence,
            clientSentAt: new Date().toISOString(),
          }),
        );
        const message = {
          sentAt: performance.now(),
          received: new Set(),
          values: chat,
        };
        rounds.set(messageId, message);
        batch.push(message);
        group.owner.ws.send(
          JSON.stringify({
            type: "chat.message",
            roomId: group.room,
            messageId,
            text: `isolated load sample ${sequence}`,
          }),
        );
      }
      roundsSent++;
      expected += CLIENTS;
      try {
        await until(() =>
          batch.every((round) => round.received.size === ROOM_SIZE),
        );
      } catch (error) {
        missed += batch.reduce(
          (sum, round) => sum + ROOM_SIZE - round.received.size,
          0,
        );
        throw error;
      }
      const remaining = start + sequence * ROUND_MS - performance.now();
      if (remaining > 0) await delay(remaining);
    }
    const connected = peers.filter(
      (peer) => peer.ws.readyState === WebSocket.OPEN,
    ).length;
    const heartbeatIntervals = heartbeatTimes
      .slice(1)
      .map((time, i) => time - heartbeatTimes[i]);
    result = {
      schemaVersion: 1,
      ticket: "KIN-262",
      recordedAt: new Date().toISOString(),
      environment: {
        platform: process.platform,
        node: process.version,
        topology:
          "one local Node process: 2 real Rooms listeners + 1000 load clients; isolated Redis 7; fixture JWKS",
        productionBenchmark: false,
      },
      clientsAtStart: ready,
      clientsAtEnd: connected,
      rooms: groups.length,
      membersPerRoom: ROOM_SIZE,
      durationMs: performance.now() - start,
      rounds: roundsSent,
      expectedSamplesPerChannel: expected,
      heartbeat: {
        configuredIntervalMs: HEARTBEAT_MS,
        emissionsPerClient: heartbeatTimes.length,
        measuredIntervalsMs: heartbeatIntervals,
      },
      playback: stats(playback, 200),
      chat: stats(chat, 500),
      missed,
      duplicates,
      protocolErrors,
      jwksRequests,
      eventLoopDelayMs: {
        p95: eventLoop.percentile(95) / 1e6,
        max: eventLoop.max / 1e6,
      },
      rssBytes: process.memoryUsage().rss,
    };
    result.passed =
      connected === CLIENTS &&
      heartbeatTimes.length >= 2 &&
      missed === 0 &&
      protocolErrors === 0 &&
      duplicates === 0 &&
      playback.length === expected &&
      chat.length === expected &&
      result.playback.overThreshold === 0 &&
      result.chat.overThreshold === 0;
    if (!result.passed)
      failure = new Error(
        "Local Rooms load thresholds or delivery checks failed; inspect the report",
      );
  } catch (error) {
    failure = error;
    result = {
      ...(result ?? {}),
      ticket: "KIN-262",
      passed: false,
      ready,
      missed,
      protocolErrors,
      error: String(error.message).replace(
        /token=[^&\s]+/g,
        "token=[redacted]",
      ),
    };
  } finally {
    clearInterval(heartbeat);
    eventLoop.disable();
    for (const peer of peers) peer.ws.terminate();
    for (const instance of instances) await instance.onApplicationShutdown();
    for (const realtime of realtimeClients) realtime.onApplicationShutdown();
    redis?.disconnect();
    if (jwks) await new Promise((resolve) => jwks.close(resolve));
    docker(["stop", container]);
  }
  await mkdir(dirname(reportPath), { recursive: true });
  await writeFile(reportPath, JSON.stringify(result, null, 2) + "\n");
  console.log(JSON.stringify({ report: reportPath, ...result }, null, 2));
  if (failure) process.exitCode = 1;
}
main().catch((error) => {
  console.error(
    String(error.message).replace(/token=[^&\s]+/g, "token=[redacted]"),
  );
  process.exitCode = 1;
});

// End-to-end smoke for a running demo stack, through its public entry point.
// Logs in as the demo admin, uploads a video with signed multipart URLs,
// waits for HLS transcoding, publishes the movie and fetches signed HLS bytes.
//
//   BASE_URL=http://localhost:8080 ADMIN_EMAIL=... ADMIN_PASSWORD=... \
//   VIDEO=../test-video.mp4 node deploy/ec2/smoke.mjs
//
// Leaves one published "Smoke <timestamp>" movie behind on purpose: it is
// something to click on in the UI.
import { readFile } from "node:fs/promises";
import { basename } from "node:path";

const base = (process.env.BASE_URL ?? "http://localhost:8080").replace(
  /\/$/,
  "",
);
const {
  ADMIN_EMAIL: email,
  ADMIN_PASSWORD: password,
  VIDEO: video,
} = process.env;
if (!email || !password || !video) {
  throw new Error("ADMIN_EMAIL, ADMIN_PASSWORD and VIDEO are required");
}
const PART_SIZE = 8 * 1024 * 1024;
const step = (message) => process.stdout.write(`- ${message}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let token;
async function api(path, init = {}) {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      origin: base,
      ...init.headers,
    },
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(
      `${init.method ?? "GET"} ${path} -> ${response.status} ${text.slice(0, 300)}`,
    );
  }
  return text ? JSON.parse(text) : undefined;
}

const login = await api("/api/auth/login", {
  method: "POST",
  body: JSON.stringify({ email, password }),
});
token = login.accessToken;
step("admin login ok");

const movie = await api("/api/admin/movies", {
  method: "POST",
  body: JSON.stringify({
    title: `Smoke ${new Date().toISOString().slice(0, 16).replace("T", " ")}`,
    description: "Uploaded by deploy/ec2/smoke.mjs to prove the demo pipeline.",
    genres: ["demo"],
  }),
});
const movieId = movie.movieId ?? movie.id;
step(`draft movie ${movieId}`);

const bytes = await readFile(video);
const partCount = Math.max(1, Math.ceil(bytes.length / PART_SIZE));
const init = await api(`/api/admin/movies/${movieId}/upload/init`, {
  method: "POST",
  body: JSON.stringify({
    fileName: basename(video),
    contentType: "video/mp4",
    fileSizeBytes: bytes.length,
    partCount,
  }),
});
const parts = [];
for (const part of init.parts) {
  const start = (part.partNumber - 1) * PART_SIZE;
  const response = await fetch(part.url, {
    method: "PUT",
    body: bytes.subarray(start, Math.min(start + PART_SIZE, bytes.length)),
    headers: { origin: base },
  });
  if (!response.ok)
    throw new Error(`part ${part.partNumber} -> ${response.status}`);
  parts.push({
    partNumber: part.partNumber,
    etag: response.headers.get("etag"),
  });
}
step(
  `uploaded ${parts.length} part(s) to ${new URL(init.parts[0].url).origin}`,
);
await api(`/api/admin/movies/${movieId}/upload/complete`, {
  method: "POST",
  body: JSON.stringify({ uploadId: init.uploadId, parts }),
});
step("upload complete, waiting for transcode");

const deadline = Date.now() + 15 * 60_000;
for (;;) {
  const current = await api(`/api/admin/movies/${movieId}`);
  const status = current.mediaStatus ?? current.media_status;
  if (status === "READY") break;
  if (status === "FAILED") throw new Error("transcode failed");
  if (Date.now() > deadline)
    throw new Error(`transcode timeout, status ${status}`);
  await sleep(5000);
}
step("transcode READY");

await api(`/api/admin/movies/${movieId}/publish`, { method: "POST" });
step("published");

const access = await api(`/api/movies/${movieId}/media-access`, {
  method: "POST",
});
const master = await fetch(access.url);
const masterText = await master.text();
if (!master.ok || !masterText.startsWith("#EXTM3U")) {
  throw new Error(`master playlist -> ${master.status}`);
}
const variantUrl = masterText
  .split("\n")
  .find((line) => line && !line.startsWith("#"));
const variant = await fetch(new URL(variantUrl, access.url));
const variantText = await variant.text();
const segmentUrl = variantText
  .split("\n")
  .find((line) => line && !line.startsWith("#"));
const segment = await fetch(
  new URL(segmentUrl, new URL(variantUrl, access.url)),
);
const segmentBytes = (await segment.arrayBuffer()).byteLength;
if (!segment.ok || segmentBytes === 0)
  throw new Error(`segment -> ${segment.status}`);
step(
  `signed HLS ok: master, variant and a ${segmentBytes}-byte segment from ${new URL(access.url).origin}`,
);
process.stdout.write(`PASS ${base}/movies/${movieId}\n`);

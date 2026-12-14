// Creates (or re-grants) the demo admin. Runs inside the `tools` container:
//   docker compose ... run --rm tools node deploy/ec2/create-admin.mjs
// Registers through the Gateway like a real user, then grants ADMIN with the
// same function as services/auth/scripts/grant-admin.mjs.
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { grantAdmin } from "../../services/auth/scripts/grant-admin.mjs";

const authRequire = createRequire(resolve("services/auth/package.json"));
const { Pool } = authRequire("pg");

const gateway = process.env.GATEWAY_URL ?? "http://gateway:4000";
const email = process.env.ADMIN_EMAIL;
const username = process.env.ADMIN_USERNAME;
const password = process.env.ADMIN_PASSWORD;
if (!email || !username || !password) {
  throw new Error(
    "ADMIN_EMAIL, ADMIN_USERNAME and ADMIN_PASSWORD are required",
  );
}

const response = await fetch(`${gateway}/api/auth/register`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    email,
    username,
    displayName: "KinVue Admin",
    password,
  }),
});
if (response.status !== 201 && response.status !== 409) {
  throw new Error(`Admin registration failed with HTTP ${response.status}`);
}

const pool = new Pool({
  connectionString: process.env.AUTH_DATABASE_URL ?? process.env.DATABASE_URL,
});
try {
  const row = await pool.query(
    "SELECT user_id FROM public.auth_identities WHERE email = $1 AND status = 'ACTIVE'",
    [email.trim().toLowerCase()],
  );
  if (!row.rows[0])
    throw new Error("Admin identity not found after registration");
  await grantAdmin(pool, row.rows[0].user_id);
  process.stdout.write(
    `Admin ${response.status === 409 ? "already existed" : "registered"} and granted: ${email}\n`,
  );
} finally {
  await pool.end();
}

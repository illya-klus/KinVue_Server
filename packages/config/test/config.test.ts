import { test } from "node:test";
import assert from "node:assert/strict";
import { inspect } from "node:util";
import {
  ConfigError,
  loadConfig,
  port,
  serviceSchemas,
  authConfigSchema,
  gatewayConfigSchema,
  usersConfigSchema,
  movieConfigSchema,
  transcodeWorkerConfigSchema,
  readS3Settings,
  s3ClientSettings,
  z,
} from "../src/index.ts";

test("all eight service schemas reject missing required configuration", () => {
  assert.equal(Object.keys(serviceSchemas).length, 8);
  for (const schema of Object.values(serviceSchemas))
    assert.throws(() => loadConfig(schema, {}), ConfigError);
});

test("Users and Movie diagnostics have distinct ports and reject invalid overrides", () => {
  const users = { USERS_MONGO_URL: "mongodb://localhost/kinvue_users" };
  const movie = {
    MOVIE_DATABASE_URL: "postgresql://user:password@localhost/kinvue_movies",
    MEILISEARCH_HOST: "http://localhost:7700",
    MEILISEARCH_MASTER_KEY: "test-key",
    S3_ENDPOINT: "http://localhost:9000",
    S3_ACCESS_KEY: "kinvue",
    S3_SECRET_KEY: "kinvue-secret",
    S3_BUCKET: "kinvue-media",
  };
  assert.equal(loadConfig(usersConfigSchema, users).USERS_HTTP_PORT, 4002);
  assert.equal(loadConfig(movieConfigSchema, movie).MOVIE_HTTP_PORT, 4003);
  assert.equal(
    loadConfig(usersConfigSchema, users).USERS_HTTP_HOST,
    "127.0.0.1",
  );
  assert.equal(
    loadConfig(movieConfigSchema, movie).MOVIE_HTTP_HOST,
    "127.0.0.1",
  );
  assert.equal(
    loadConfig(usersConfigSchema, { ...users, USERS_HTTP_PORT: "4102" })
      .USERS_HTTP_PORT,
    4102,
  );
  for (const invalid of ["0", "65536", "", "1.5"]) {
    assert.throws(
      () =>
        loadConfig(usersConfigSchema, { ...users, USERS_HTTP_PORT: invalid }),
      ConfigError,
    );
    assert.throws(
      () =>
        loadConfig(movieConfigSchema, { ...movie, MOVIE_HTTP_PORT: invalid }),
      ConfigError,
    );
  }
});
test("invalid config never retains rejected secrets, even custom Zod messages", () => {
  const secret = "unique-secret-value";
  const schema = z.object({
    SECRET: z.string().refine(() => false, { message: secret }),
  });
  try {
    loadConfig(schema, { SECRET: secret });
    assert.fail();
  } catch (error) {
    assert.ok(error instanceof ConfigError);
    assert.equal(inspect(error).includes(secret), false);
    assert.equal(JSON.stringify(error).includes(secret), false);
    assert.deepEqual(error.fields, ["SECRET"]);
  }
});
test("ports reject empty, zero, out-of-range and fractional values", () => {
  for (const value of ["", "0", "65536", "2.5", "abc", undefined])
    assert.equal(port.safeParse(value).success, false);
  assert.equal(port.parse("4001"), 4001);
});
test("auth validates database protocol and gateway parses CORS origins", () => {
  const env = {
    DATABASE_URL: "postgresql://user:password@localhost/kinvue",
    GOOGLE_CLIENT_ID: "google",
    JWT_ACCESS_SECRET: "test-access",
    JWT_REFRESH_SECRET: "test-refresh",
    AUTH_JWT_PRIVATE_KEY: "test-only-not-a-real-key",
    AUTH_JWT_KEY_ID: "test-key",
  };
  assert.equal(
    loadConfig(authConfigSchema, env).AUTH_GRPC_URL,
    "0.0.0.0:50051",
  );
  assert.equal(
    loadConfig(authConfigSchema, env).USERS_INTERNAL_URL,
    "http://127.0.0.1:4002",
  );
  assert.throws(
    () =>
      loadConfig(authConfigSchema, {
        ...env,
        USERS_INTERNAL_URL: "ftp://users:4002",
      }),
    ConfigError,
  );
  assert.throws(
    () =>
      loadConfig(authConfigSchema, {
        ...env,
        DATABASE_URL: "https://localhost/db",
      }),
    ConfigError,
  );
  assert.deepEqual(
    loadConfig(gatewayConfigSchema, {
      PORT: "3000",
      ORIGINS: "http://localhost:5173, https://kinvue.example",
    }).ORIGINS,
    ["http://localhost:5173", "https://kinvue.example"],
  );
  assert.throws(
    () =>
      loadConfig(gatewayConfigSchema, {
        PORT: "3000",
        ORIGINS: "http://localhost:5173,",
      }),
    ConfigError,
  );
});

test("S3: AWS mode needs only a bucket; keys go in pairs", () => {
  const worker = {
    RABBITMQ_URL: "amqp://localhost",
    MOVIE_SERVICE_URL: "http://movie:4003",
    S3_BUCKET: "kinvue-media",
  };
  const aws = loadConfig(transcodeWorkerConfigSchema, {
    ...worker,
    S3_ENDPOINT: "",
    S3_ACCESS_KEY: "",
    S3_SECRET_KEY: "",
    S3_REGION: "eu-central-1",
    S3_FORCE_PATH_STYLE: "false",
  });
  const awsClient = s3ClientSettings(
    readS3Settings((key) => (aws as Record<string, unknown>)[key]),
  );
  assert.deepEqual(awsClient, {
    region: "eu-central-1",
    forcePathStyle: false,
  });

  const local = loadConfig(transcodeWorkerConfigSchema, {
    ...worker,
    S3_ENDPOINT: "http://minio:9000",
    S3_PUBLIC_ENDPOINT: "http://localhost:9000",
    S3_ACCESS_KEY: "kinvue",
    S3_SECRET_KEY: "kinvue-secret",
  });
  const settings = readS3Settings(
    (key) => (local as Record<string, unknown>)[key],
  );
  assert.equal(s3ClientSettings(settings).endpoint, "http://minio:9000");
  assert.equal(
    s3ClientSettings(settings, true).endpoint,
    "http://localhost:9000",
  );
  assert.equal(s3ClientSettings(settings).forcePathStyle, true);
  assert.equal(s3ClientSettings(settings).region, "us-east-1");
  assert.deepEqual(s3ClientSettings(settings).credentials, {
    accessKeyId: "kinvue",
    secretAccessKey: "kinvue-secret",
  });

  assert.throws(
    () =>
      loadConfig(transcodeWorkerConfigSchema, {
        ...worker,
        S3_ACCESS_KEY: "only-one",
      }),
    (error: Error & { fields: string[] }) =>
      error.fields.includes("S3_ACCESS_KEY") &&
      error.fields.includes("S3_SECRET_KEY"),
  );
});

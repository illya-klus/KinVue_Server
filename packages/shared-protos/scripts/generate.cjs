const { mkdirSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const { resolve } = require("node:path");

const root = resolve(__dirname, "..");
const plugin =
  process.platform === "win32"
    ? "node_modules/.bin/protoc-gen-ts_proto.cmd"
    : "node_modules/.bin/protoc-gen-ts_proto";

mkdirSync(resolve(root, "src/generated"), { recursive: true });
const result = spawnSync(
  process.execPath,
  [
    require.resolve("protoc/protoc.cjs"),
    `--plugin=protoc-gen-ts_proto=${resolve(root, plugin)}`,
    "--ts_proto_out=./src/generated",
    "--ts_proto_opt=nestJs=true,outputServices=grpc-js,useOptionals=messages",
    "--proto_path=./proto",
    "./proto/auth.proto",
  ],
  { cwd: root, stdio: "inherit" },
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;

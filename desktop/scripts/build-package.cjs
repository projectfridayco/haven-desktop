const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "..", "..");
const stage = path.join(root, ".codex-tmp", "haven-package");
function run(args, cwd) {
  const result = spawnSync(process.execPath, args, { cwd, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status || 1);
}
if (!process.env.npm_execpath) throw new Error("Run this script using npm run desktop:package.");
run([path.join(__dirname, "prepare-package.cjs")], root);
run([process.env.npm_execpath, "ci", "--no-audit", "--no-fund"], stage);
run([path.join(stage, "node_modules", "electron-builder", "out", "cli", "cli.js"), "--publish", "never", ...process.argv.slice(2)], stage);

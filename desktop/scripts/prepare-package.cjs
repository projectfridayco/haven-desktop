const fs = require("node:fs/promises");
const path = require("node:path");

async function main() {
  const desktop = path.resolve(__dirname, "..");
  const stageName = process.argv.includes("--mac-arm64") ? "haven-mac-arm64-package" : "haven-package";
  const stage = path.resolve(desktop, "..", ".codex-tmp", stageName);
  await fs.mkdir(path.join(stage, "desktop"), { recursive: true });
  for (const name of ["main.cjs", "preload.cjs", "agent", "renderer", "assets", "models"]) {
    await fs.cp(path.join(desktop, name), path.join(stage, "desktop", name), { recursive: true, force: true });
  }
  await fs.copyFile(path.join(desktop, "packaging", "package.json"), path.join(stage, "package.json"));
  await fs.copyFile(path.join(desktop, "packaging", "package-lock.json"), path.join(stage, "package-lock.json"));
  console.log(`Prepared desktop package at ${stage}`);
}
main().catch(error => { console.error(error); process.exitCode = 1; });

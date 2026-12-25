import { copyFileSync, existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const dshHome = process.env.DSH_HOME || join(homedir(), ".dsh");
const profile = process.env.DSH_PROFILE || "desktop";
const targetLibDir = join(dshHome, "profiles", profile, "node_modules", pkg.name, "lib");

if (!existsSync(targetLibDir)) {
  console.error(`[dev:sync] 未找到已安装的插件目录: ${targetLibDir}`);
  console.error(`[dev:sync] 请先通过 DSH CLI 安装一次离线包，再使用 dev:sync 进行热更新同步。`);
  process.exit(1);
}

const startedAt = Date.now();
const buildRes = spawnSync(process.execPath, [join(root, "scripts", "build.mjs")], {
  cwd: root,
  stdio: "inherit",
});
if (buildRes.error) throw buildRes.error;
if (buildRes.status !== 0) process.exit(buildRes.status ?? 1);

const filesToSync = ["client.js", "host-runtime.js"];

for (const file of filesToSync) {
  const srcPath = join(root, "lib", file);
  const dstPath = join(targetLibDir, file);
  const tmpPath = join(targetLibDir, `.${file}.tmp.${process.pid}.${Date.now()}`);
  const content = readFileSync(srcPath);
  try {
    writeFileSync(tmpPath, content);
    try {
      renameSync(tmpPath, dstPath);
    } catch (renameErr) {
      if (
        process.platform === "win32" &&
        ["EPERM", "EACCES", "EBUSY"].includes(renameErr?.code)
      ) {
        copyFileSync(tmpPath, dstPath);
        try {
          unlinkSync(tmpPath);
        } catch {
          // Ignore cleanup error
        }
      } else {
        throw renameErr;
      }
    }
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
  const kb = (statSync(dstPath).size / 1024).toFixed(1);
  console.log(`[dev:sync] synced ${file} (${kb} KB) -> ${dstPath}`);
}

const elapsedMs = Date.now() - startedAt;
console.log(`[dev:sync] 完成 (${elapsedMs}ms)`);
console.log(`  - Host (host-runtime.js): 若插件 config 里设置了 hotReload: true 或 DSH_WEAVE_DEV_RELOAD=1，DSH 将在 ~200ms 内自动热重载`);
const refreshKey = process.platform === "darwin" ? "⌘R" : "Ctrl+R";
console.log(`  - Client (client.js):     在 DSH 桌面端按 ${refreshKey} 刷新窗口即可立即生效`);

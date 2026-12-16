// lib/daemon-client.mjs — 确保后台 daemon 在跑（单例、127.0.0.1 端口）。
// 插件宿主（Bun）加载时调用：能 ping 通就复用，否则 detached 启动 lib/daemon.mjs。
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ensureDir } from "./state.mjs";

export const DEFAULT_PORT = 47863;

export async function daemonPing(port, timeoutMs = 800) {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: ctrl.signal });
      if (!resp.ok) return null;
      return await resp.json();
    } finally { clearTimeout(timer); }
  } catch {
    return null;
  }
}

async function daemonPost(port, path, body, timeoutMs = 3000) {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const resp = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(body || {}), signal: ctrl.signal,
      });
      return await resp.json().catch(() => null);
    } finally { clearTimeout(timer); }
  } catch { return null; }
}

export async function ensureDaemon({ magpieDir, store, options = {}, providerId = "workbuddy", entry }) {
  // daemonPort: 0 明确表示禁用后台守护（测试/只读场景）
  if (Number(options.daemonPort) === 0) return { port: 0, running: false, disabled: true };
  const port = Number(options.daemonPort || process.env.WBPANEL_PORT || DEFAULT_PORT);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return { port, running: false };
  let ping = await daemonPing(port);
  if (ping?.ok) {
    await daemonPost(port, "/api/options", { options, magpieDir, providerId });
    return { port, running: true, reused: true };
  }
  // 启动 daemon（detached）
  const entryPath = fileURLToPath(entry);
  try {
    ensureDir(store.dir);
    const child = spawn(process.execPath, [entryPath], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: {
        ...process.env,
        WBP_MAGPIE_DIR: magpieDir || "",
        WBP_PORT: String(port),
        WBP_PROVIDER: providerId,
        WBP_OPTIONS: JSON.stringify(options || {}),
      },
    });
    child.unref();
  } catch {
    return { port, running: false };
  }
  for (let i = 0; i < 12; i++) {
    await new Promise((r) => setTimeout(r, 150));
    ping = await daemonPing(port, 500);
    if (ping?.ok) return { port, running: true, reused: false };
  }
  return { port, running: false };
}

export async function daemonCall(port, path, body, timeoutMs = 3000) {
  return daemonPost(port, path, body, timeoutMs);
}

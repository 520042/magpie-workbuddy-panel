// lib/daemon.mjs — 后台服务（detached 单例）：定时器 + 面板快照 + 本地 HTTP API。
// 唯一写者（P4）：宿主进程不再写 state.json / page/data.js，全部经 HTTP 交给这里。
// 由 index.mjs 的 ensureDaemon 启动；也可手动 `node lib/daemon.mjs`（env: WBP_MAGPIE_DIR/WBP_PORT）。
import { createServer } from "node:http";
import { join } from "node:path";
import { getRuntime } from "./runtime.mjs";
import { runAction } from "./page/actions.mjs";
import { writeSnapshot, collectSnapshot, VERSION } from "./page/snapshot.mjs";
import { ensureDir, writeJsonAtomic, readJson } from "./state.mjs";
import { DEFAULT_PORT } from "./daemon-client.mjs";

const magpieDir = process.env.WBP_MAGPIE_DIR || "";
const port = Number(process.env.WBP_PORT || DEFAULT_PORT);
let options = {};
try { options = process.env.WBP_OPTIONS ? JSON.parse(process.env.WBP_OPTIONS) : {}; } catch { options = {}; }
let providerId = process.env.WBP_PROVIDER || "workbuddy";

let rt = getRuntime({ magpieDir, options, providerId });
const { store } = rt;
const dataDir = ensureDir(store.dir);
const optionsFile = join(dataDir, "options.json");
const saved = readJson(optionsFile, null);
if (saved && typeof saved === "object") options = { ...options, ...saved };

// 宿主上报的模型清单缓存（落盘，daemon 重启不丢）
const modelsFile = join(dataDir, "models.json");
let modelsCache = readJson(modelsFile, {});
if (!modelsCache || typeof modelsCache !== "object") modelsCache = {};

function log(level, msg) {
  store.log("daemon", level, msg);
  try { console.log(`[daemon] ${level} ${msg}`); } catch { /* ignore */ }
}

function snapshot() {
  return writeSnapshot({ magpieDir, store, client: rt.client, options, providerId, models: modelsCache });
}

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

async function readBody(req) {
  return new Promise((resolve) => {
    let buf = "";
    req.on("data", (c) => { buf += c; if (buf.length > 1e6) req.destroy(); });
    req.on("end", () => { try { resolve(buf ? JSON.parse(buf) : {}); } catch { resolve({}); } });
    req.on("error", () => resolve({}));
  });
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  if (req.method === "GET" && url.pathname === "/api/ping") {
    return send(res, 200, { ok: true, version: VERSION, pid: process.pid, port });
  }
  if (req.method === "GET" && url.pathname === "/api/status") {
    return send(res, 200, {
      ok: true, version: VERSION, pid: process.pid, port,
      lastRuns: store.state.lastRuns, taskSweep: store.state.taskSweep, queue: store.state.queue,
    });
  }
  if (req.method === "POST" && url.pathname === "/api/options") {
    const body = await readBody(req);
    options = { ...options, ...(body.options || {}) };
    if (body.providerId) providerId = body.providerId;
    writeJsonAtomic(optionsFile, options);
    // 用 getRuntime 重新合并 options 并同步 scheduler.options 引用
    rt = getRuntime({ magpieDir, options, providerId });
    return send(res, 200, { ok: true });
  }
  // ---- 页面动作通道：宿主把 options.request 转交过来，这里执行 + 写回执 + 写快照（幂等） ----
  if (req.method === "POST" && url.pathname === "/api/request") {
    const body = await readBody(req);
    const id = String(body.id || "");
    if (!id) return send(res, 400, { ok: false, message: "missing request id" });
    const prev = store.state.receipts[id];
    if (prev) return send(res, 200, { ok: true, already: true, receipt: prev });
    let result;
    try {
      result = await runAction({ action: body.action, params: body.params || {} }, { magpieDir, options, providerId });
    } catch (e) {
      result = { ok: false, message: e?.message || String(e) };
    }
    store.setReceipt(id, { action: body.action, status: result?.ok ? "ok" : "error", message: result?.message || "" });
    await snapshot().catch(() => {});
    return send(res, 200, result || { ok: false });
  }
  // ---- 宿主日志（宿主进程不写 state.json） ----
  if (req.method === "POST" && url.pathname === "/api/log") {
    const body = await readBody(req);
    store.log(String(body.channel || "system"), String(body.level || "info"), String(body.msg || "").slice(0, 4000));
    return send(res, 200, { ok: true });
  }
  // ---- 6004 模型级冷却（宿主检测到 6004 → 这里落库；宿主再取全表做本地镜像） ----
  if (req.method === "POST" && url.pathname === "/api/model_rest") {
    const body = await readBody(req);
    if (body.key) { store.state.modelRest[String(body.key)] = Number(body.until) || 0; store.save(); }
    return send(res, 200, { ok: true });
  }
  if (req.method === "POST" && url.pathname === "/api/model_rest/list") {
    return send(res, 200, { ok: true, map: store.state.modelRest || {} });
  }
  // ---- 宿主上报模型清单（provider.models 钩子调用后） ----
  if (req.method === "POST" && url.pathname === "/api/models") {
    const body = await readBody(req);
    if (body.provider && Array.isArray(body.items)) {
      modelsCache[String(body.provider)] = { at: Date.now(), items: body.items };
      try { writeJsonAtomic(modelsFile, modelsCache); } catch { /* ignore */ }
      snapshot().catch(() => {});
    }
    return send(res, 200, { ok: true });
  }
  // ---- 强制重写快照 ----
  if (req.method === "POST" && url.pathname === "/api/refresh") {
    snapshot().catch(() => {});
    return send(res, 200, { ok: true });
  }
  // ---- 完整快照（MCP 工具 status 用） ----
  if (req.method === "POST" && url.pathname === "/api/snapshot") {
    return send(res, 200, { ok: true, snapshot: collectSnapshot({ magpieDir, options, providerId, models: modelsCache }) });
  }
  if (req.method === "POST" && url.pathname === "/api/action") {
    const body = await readBody(req);
    const result = await runAction({ action: body.action, params: body.params || {} }, { magpieDir, options, providerId });
    snapshot().catch(() => {});
    return send(res, 200, result);
  }
  if (req.method === "POST" && url.pathname === "/api/tick") {
    const body = await readBody(req);
    const resTick = await rt.scheduler.tick({ force: Boolean(body.force), kinds: body.kinds || null });
    snapshot().catch(() => {});
    return send(res, 200, { ok: true, ...resTick });
  }
  send(res, 404, { ok: false, error: "not found" });
});

server.listen(port, "127.0.0.1", () => {
  log("info", `daemon listening on 127.0.0.1:${port}`);
  snapshot().catch(() => {});
});

// 每 60 秒：定时任务 tick；每 20 秒：重写面板快照
setInterval(() => {
  rt.scheduler.tick({}).catch((e) => log("warn", "tick failed: " + (e?.message || e)));
}, 60_000);
setInterval(() => {
  snapshot().catch(() => {});
}, 20_000);

process.on("SIGTERM", () => { try { store.saveNow(); } catch { /* ignore */ } process.exit(0); });
process.on("SIGINT", () => { try { store.saveNow(); } catch { /* ignore */ } process.exit(0); });
process.on("uncaughtException", (e) => log("error", "uncaught: " + (e?.stack || e)));
process.on("unhandledRejection", (e) => log("error", "unhandled: " + (e?.stack || e)));

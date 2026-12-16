// lib/state.mjs — 插件状态文件：原子读写、数据目录解析、日志环、动作回执。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const STATE_VERSION = 1;

export function defaultDataDir(magpieDir) {
  if (magpieDir && existsSync(magpieDir)) return join(magpieDir, "workbuddy-panel");
  const base = process.env.MAGPIE_CONFIG_DIR || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "magpie");
  return join(base, "workbuddy-panel");
}

export function ensureDir(dir) {
  try { mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch { /* ignore */ }
  return dir;
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, file);
}

export function emptyState() {
  return {
    version: STATE_VERSION,
    createdAt: new Date().toISOString(),
    modelRest: {},        // "uid|model" -> resetAt (ms)
    creditHistory: [],    // [{t, uid, remain, total}]
    lastRuns: {},         // taskKind -> {at, results}
    receipts: {},         // requestId -> {at, action, status, message}
    logs: [],             // [{t, level, channel, msg}]
    queue: { seq: 0, status: "idle", items: [], startedAt: 0, finishedAt: 0 },
    taskSweep: { at: 0, stats: null },
    adoptTried: {},       // uid -> date
  };
}

export class Store {
  constructor(dir) {
    this.dir = ensureDir(dir);
    this.file = join(this.dir, "state.json");
    this.state = { ...emptyState(), ...(readJson(this.file) || {}) };
    this._saveTimer = null;
  }
  save() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      try { writeJsonAtomic(this.file, this.state); } catch { /* ignore */ }
    }, 50);
    this._saveTimer.unref?.();
  }
  saveNow() {
    if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = null; }
    try { writeJsonAtomic(this.file, this.state); } catch { /* ignore */ }
  }
  log(channel, level, msg) {
    const entry = { t: Date.now(), level, channel, msg: String(msg).slice(0, 500) };
    this.state.logs.push(entry);
    if (this.state.logs.length > 500) this.state.logs.splice(0, this.state.logs.length - 500);
    this.save();
  }
  setReceipt(id, receipt) {
    if (!id) return;
    this.state.receipts[id] = { ...receipt, at: Date.now() };
    const keys = Object.keys(this.state.receipts);
    if (keys.length > 100) {
      keys.sort((a, b) => (this.state.receipts[a].at || 0) - (this.state.receipts[b].at || 0));
      for (const k of keys.slice(0, keys.length - 100)) delete this.state.receipts[k];
    }
    this.save();
  }
}

const storeRegistry = new Map();

/** 进程内单例 Store（同一数据目录共享同一份内存状态，避免多实例互相覆盖）。 */
export function getStore(dir) {
  const d = ensureDir(dir);
  let s = storeRegistry.get(d);
  if (!s) {
    s = new Store(d);
    storeRegistry.set(d, s);
  }
  return s;
}

export function logsRing(store, limit = 200) {
  return store.state.logs.slice(-limit);
}

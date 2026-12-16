// lib/page/snapshot.mjs — 生成面板快照 page/data.js（沙箱页通过 <script src="data.js"> 读取）。
// 快照的唯一写者是 daemon 进程（P4）；宿主进程只在 daemonPort:0 的回退路径里写。
import { writeFileSync, renameSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readAccounts } from "../accounts.mjs";
import { getRuntime } from "../runtime.mjs";

export const VERSION = "0.2.0";

export function pageDataFile() {
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, "..", "..", "page", "data.js");
}

/**
 * @param {object} opts
 * @param {object} [opts.models] 宿主上报的模型清单缓存 { provider: { at, items: [...] } }
 */
export function collectSnapshot({ magpieDir, options = {}, providerId = "workbuddy", models = {} }) {
  const rt = getRuntime({ magpieDir, options, providerId });
  const { store } = rt;
  const accounts = readAccounts(magpieDir).map((a) => ({
    key: a.key, provider: a.provider, realm: a.realm, uid: a.uid, accountId: a.accountId,
    nickname: a.nickname, domain: a.domain, type: a.type,
    expires: a.expires || 0, expired: a.expires ? a.expires < Date.now() : false,
    enterprise: Boolean(a.enterpriseId),
  }));
  // 最新余额（按 uid 取 creditHistory 最后一条；含到期分桶 buckets）
  const credits = {};
  for (const h of store.state.creditHistory || []) {
    credits[h.uid] = {
      t: h.t, remain: h.remain, total: h.total,
      earliestAt: h.earliestAt || null,
      buckets: Array.isArray(h.buckets) ? h.buckets : [],
    };
  }
  return {
    generated: new Date().toISOString(),
    version: VERSION,
    accounts,
    credits,
    modelRest: store.state.modelRest || {},
    creditHistory: (store.state.creditHistory || []).slice(-200),
    lastRuns: store.state.lastRuns || {},
    queue: store.state.queue || { status: "idle", items: [] },
    taskSweep: store.state.taskSweep || { at: 0, stats: null },
    logs: (store.state.logs || []).slice(-200),
    receipts: store.state.receipts || {},
    options,
    models: models || {},
  };
}

export async function writeSnapshot({ magpieDir, store, client, options = {}, providerId = "workbuddy", site, models = {} }) {
  const data = collectSnapshot({ magpieDir, options, providerId, models });
  const file = pageDataFile();
  try { mkdirSync(dirname(file), { recursive: true }); } catch { /* ignore */ }
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `globalThis.WBPANEL = ${JSON.stringify(data)};\n`, "utf8");
  renameSync(tmp, file);
  return file;
}

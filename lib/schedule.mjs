// lib/schedule.mjs — daemon 内定时器：按北京时间小时表跑活跃/旅行/成长/保活/夜猫子/补偿/补领。
// 默认全部关闭（auto* = false），避免与已装的 wbkit / magpie-workbuddy-plus / tasks 重复调度。
import { readAccounts } from "./accounts.mjs";
import { makeApi } from "./tasks/api.mjs";
import { makeEngine } from "./tasks/engine.mjs";

function cstNow() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  return { date: d.toISOString().slice(0, 10), hour: d.getUTCHours() };
}

function hoursOf(v, def) {
  const s = Array.isArray(v) ? v.join(",") : String(v ?? def);
  return s.split(/[,，\s]+/).map((x) => Number(x)).filter((n) => Number.isInteger(n) && n >= 0 && n <= 23);
}

function truthy(v) {
  return v === true || v === "true" || v === 1 || v === "1";
}

export function scheduleSpec(options = {}) {
  return [
    { kind: "activity", enabled: truthy(options.autoActivity), hours: hoursOf(options.activityHours, "10") },
    { kind: "travel", enabled: truthy(options.autoTravel), hours: hoursOf(options.travelHours, "9,21") },
    { kind: "growth", enabled: truthy(options.autoGrowth), hours: hoursOf(options.growthHours, "1") },
    { kind: "keepalive", enabled: truthy(options.autoKeepalive), hours: hoursOf(options.keepaliveHours, "22") },
    { kind: "blackcat", enabled: truthy(options.autoBlackcat), hours: hoursOf(options.blackcatHours, "23") },
    { kind: "compensation", enabled: truthy(options.autoCompensation), hours: hoursOf(options.compensationHours, "9,21") },
    { kind: "sweep", enabled: truthy(options.autoSweep), hours: hoursOf(options.sweepHours, "9") },
  ];
}

export function makeScheduler({ magpieDir, store, client, options, log = () => {} }) {
  const api = makeApi(client);
  const engine = makeEngine({ client, store, api, log });
  let running = false;

  async function accounts() {
    return readAccounts(magpieDir).filter((a) => a.type === "oauth" && a.access);
  }

  async function runKind(kind, accts) {
    const results = [];
    for (const a of accts) {
      try {
        await client.ensureFresh(a);
        if (kind === "activity") results.push({ uid: a.uid, ...(await engine.activityReport(a)) });
        else if (kind === "travel") results.push({ uid: a.uid, ...(await engine.travelOne(a)) });
        else if (kind === "growth") results.push({ uid: a.uid, results: await engine.runAll(a) });
        else if (kind === "keepalive") { await client.refreshToken(a); results.push({ uid: a.uid, refreshed: true }); }
        else if (kind === "blackcat") results.push({ uid: a.uid, ...(await engine.runAction(a, "black_cat")) });
        else if (kind === "compensation") results.push({ uid: a.uid, ...(await engine.compensation(a)) });
        else if (kind === "sweep") results.push({ uid: a.uid, ...(await engine.sweep(a)) });
      } catch (e) {
        results.push({ uid: a.uid, error: e.message || String(e) });
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
    return results;
  }

  /** 每分钟调用：命中小时表且当日未跑过则执行。force=true 时无视小时表。 */
  async function tick({ force = false, kinds = null } = {}) {
    if (running) return { skipped: "busy" };
    running = true;
    const ran = [];
    try {
      const { date, hour } = cstNow();
      const accts = await accounts();
      if (!accts.length) return { ran };
      for (const spec of scheduleSpec(options)) {
        if (kinds && !kinds.includes(spec.kind)) continue;
        if (!force && (!spec.enabled || !spec.hours.includes(hour))) continue;
        const key = `${spec.kind}:${date}:${hour}`;
        if (!force && store.state.lastRuns[key]) continue;
        store.state.lastRuns[key] = Date.now();
        store.save();
        const results = await runKind(spec.kind, accts);
        store.state.lastRuns[spec.kind] = { at: Date.now(), date, hour, results };
        store.save();
        log("info", `schedule ${spec.kind}: ${results.length} account(s)`);
        ran.push({ kind: spec.kind, results });
      }
      // 清理 7 天前的 lastRuns 键
      const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
      for (const k of Object.keys(store.state.lastRuns)) {
        const v = store.state.lastRuns[k];
        const at = typeof v === "number" ? v : v?.at;
        if (at && at < cutoff) delete store.state.lastRuns[k];
      }
      return { ran };
    } finally {
      running = false;
    }
  }

  return { tick, runKind, accounts, api, engine };
}

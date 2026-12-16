// lib/page/actions.mjs — 面板动作与工具共用入口：按 action 名执行运维操作。
// 由 options.request（页面按钮）、daemon /api/request（host 转交）或 MCP 工具触发；返回 {ok, message, data?}。
import { readAccounts } from "../accounts.mjs";
import { getRuntime } from "../runtime.mjs";
import { isAlreadyCheckin, UpstreamError, ErrKind } from "../upstream/errors.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pickAccounts(magpieDir, uid) {
  const all = readAccounts(magpieDir).filter((a) => a.type === "oauth" && a.access);
  return uid ? all.filter((a) => a.uid === uid || a.key === uid || a.nickname === uid) : all;
}

/** 不写 lastRuns 的动作（只读/调度入口/保存配置）。 */
const NO_LAST_RUNS = new Set(["ping", "tick", "refresh_snapshot", "save_config"]);

export async function runAction(req, ctx) {
  const { action, params = {} } = req || {};
  const { magpieDir, options = {}, providerId = "workbuddy" } = ctx;
  const rt = getRuntime({ magpieDir, options, providerId });
  const { store, client, engine, api, scheduler } = rt;
  const log = (lv, m) => store.log("tasks", lv, m);

  const wrap = async (fn) => {
    try { return { ok: true, ...(await fn()) }; }
    catch (e) { return { ok: false, message: e?.message || String(e) }; }
  };

  const res = await dispatch(action, params, { store, client, engine, api, scheduler, wrap, log, magpieDir });

  // 手动动作也记一条 lastRuns（调度器用 "kind:date:hour" 键，手动用裸 action 键，不冲突）
  if (res && res.ok && action && !NO_LAST_RUNS.has(action)) {
    try {
      const d = new Date(Date.now() + 8 * 3600 * 1000);
      store.state.lastRuns[action] = {
        at: Date.now(),
        date: d.toISOString().slice(0, 10),
        hour: d.getUTCHours(),
        results: res.data === undefined ? [] : res.data,
        manual: true,
      };
      store.save();
    } catch { /* ignore */ }
  }
  return res;
}

async function dispatch(action, params, { store, client, engine, scheduler, wrap, log, magpieDir }) {
  switch (action) {
    case "ping":
      return { ok: true, message: "pong" };

    case "tick":
      return wrap(async () => {
        const res = await scheduler.tick({ force: Boolean(params.force), kinds: params.kinds || null });
        return { message: `tick 完成（${res.ran?.length || 0} 项）`, data: res };
      });

    case "checkin": {
      const accts = pickAccounts(magpieDir, params.uid);
      const results = [];
      for (const a of accts) {
        try {
          await client.ensureFresh(a);
          await client.dailyCheckin(a);
          results.push({ uid: a.uid, nickname: a.nickname, outcome: "claimed" });
        } catch (e) {
          results.push({ uid: a.uid, nickname: a.nickname, outcome: isAlreadyCheckin(e) ? "done" : "failed", message: e.message });
        }
        await sleep(400);
      }
      log("info", `checkin: ${results.map((r) => `${r.nickname}=${r.outcome}`).join(" ")}`);
      return { ok: true, message: `签到完成：${results.filter((r) => r.outcome === "claimed").length} 个新签，${results.filter((r) => r.outcome === "done").length} 个已签`, data: results };
    }

    case "balance": {
      const accts = pickAccounts(magpieDir, params.uid);
      const results = [];
      for (const a of accts) {
        try {
          await client.ensureFresh(a);
          const snap = await client.userResourceSnapshot(a, 0);
          results.push({ uid: a.uid, nickname: a.nickname, remain: snap.remain, total: snap.total, earliestAt: snap.earliestAt });
          store.state.creditHistory.push({
            t: Date.now(),
            uid: a.uid,
            remain: snap.remain,
            total: snap.total,
            earliestAt: snap.earliestAt ? new Date(snap.earliestAt).toISOString() : null,
            buckets: (snap.buckets || []).map((b) => ({
              date: b.date,
              expiresAt: b.expiresAt ? new Date(b.expiresAt).toISOString() : null,
              remain: b.remain,
            })),
          });
        } catch (e) {
          results.push({ uid: a.uid, nickname: a.nickname, error: e.message });
        }
        await sleep(300);
      }
      if (store.state.creditHistory.length > 2000) store.state.creditHistory.splice(0, store.state.creditHistory.length - 2000);
      store.save();
      return { ok: true, message: `余额刷新完成（${results.length} 个账号）`, data: results };
    }

    case "travel": {
      const accts = pickAccounts(magpieDir, params.uid);
      const results = [];
      for (const a of accts) {
        try { await client.ensureFresh(a); results.push({ uid: a.uid, nickname: a.nickname, ...(await engine.travelOne(a)) }); }
        catch (e) { results.push({ uid: a.uid, nickname: a.nickname, action: "error", message: e.message }); }
        await sleep(500);
      }
      log("info", `travel: ${results.map((r) => `${r.nickname}=${r.action}`).join(" ")}`);
      return { ok: true, message: `猫猫旅行完成（${results.length} 个账号）`, data: results };
    }

    case "activity": {
      const accts = pickAccounts(magpieDir, params.uid);
      const results = [];
      for (const a of accts) {
        try { await client.ensureFresh(a); results.push({ uid: a.uid, nickname: a.nickname, ...(await engine.activityReport(a)) }); }
        catch (e) { results.push({ uid: a.uid, nickname: a.nickname, error: e.message }); }
        await sleep(400);
      }
      return { ok: true, message: `活跃上报完成（${results.length} 个账号）`, data: results };
    }

    case "streak": {
      const accts = pickAccounts(magpieDir, params.uid);
      const results = [];
      for (const a of accts) {
        try { await client.ensureFresh(a); results.push({ uid: a.uid, nickname: a.nickname, results: await engine.streakBonus(a) }); }
        catch (e) { results.push({ uid: a.uid, nickname: a.nickname, error: e.message }); }
        await sleep(400);
      }
      return { ok: true, message: `连登兑换+抽奖完成（${results.length} 个账号）`, data: results };
    }

    case "growth": {
      const accts = pickAccounts(magpieDir, params.uid);
      const results = [];
      for (const a of accts) {
        try {
          await client.ensureFresh(a);
          if (params.code) results.push({ uid: a.uid, nickname: a.nickname, ...(await engine.runAction(a, params.code)) });
          else results.push({ uid: a.uid, nickname: a.nickname, results: await engine.runAll(a) });
        } catch (e) { results.push({ uid: a.uid, nickname: a.nickname, error: e.message }); }
        await sleep(500);
      }
      log("info", `growth: ${results.length} 个账号`);
      return { ok: true, message: `成长任务完成（${results.length} 个账号）`, data: results };
    }

    case "compensation": {
      const accts = pickAccounts(magpieDir, params.uid);
      const results = [];
      for (const a of accts) {
        try { await client.ensureFresh(a); results.push({ uid: a.uid, nickname: a.nickname, ...(await engine.compensation(a, { claim: params.claim !== false })) }); }
        catch (e) { results.push({ uid: a.uid, nickname: a.nickname, status: "query_failed", message: e.message }); }
        await sleep(300);
      }
      return { ok: true, message: `补偿检查完成（${results.length} 个账号）`, data: results };
    }

    case "sweep": {
      const accts = pickAccounts(magpieDir, params.uid);
      const results = [];
      for (const a of accts) {
        try { await client.ensureFresh(a); results.push({ uid: a.uid, nickname: a.nickname, ...(await engine.sweep(a)) }); }
        catch (e) { results.push({ uid: a.uid, nickname: a.nickname, error: e.message }); }
        await sleep(500);
      }
      store.state.taskSweep = { at: Date.now(), stats: results };
      store.save();
      return { ok: true, message: `任务扫描/补领完成（${results.length} 个账号）`, data: results };
    }

    case "probe": {
      // 单账号连通性检查：余额查询是否成功
      const accts = pickAccounts(magpieDir, params.uid);
      const results = [];
      for (const a of accts) {
        try { await client.ensureFresh(a); const snap = await client.userResourceSnapshot(a, 0); results.push({ uid: a.uid, nickname: a.nickname, ok: true, remain: snap.remain }); }
        catch (e) { results.push({ uid: a.uid, nickname: a.nickname, ok: false, message: e.message, kind: e instanceof UpstreamError ? e.kind : "error" }); }
      }
      return { ok: true, message: `探活完成（${results.length} 个账号）`, data: results };
    }

    case "refresh_snapshot":
      return { ok: true, message: "snapshot refreshed" };

    default:
      return { ok: false, message: `unknown action: ${action}` };
  }
}

export { pickAccounts };

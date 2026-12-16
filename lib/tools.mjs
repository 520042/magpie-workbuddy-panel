// lib/tools.mjs — 给 agent 的 MCP 工具（magpie 会以 <插件短名>_<tool> 暴露）。
import { readAccounts } from "./accounts.mjs";
import { runAction } from "./page/actions.mjs";
import { collectSnapshot } from "./page/snapshot.mjs";
import { getRuntime } from "./runtime.mjs";
import { daemonCall } from "./daemon-client.mjs";

export function createTools({ magpieDir, store, client, options = {}, providerId = "workbuddy", site, daemonOn = false, daemonPort = 0 }) {
  return {
    status: {
      description: "WorkBuddy 插件状态：账号列表（不含凭据）、最近余额、最近定时任务结果、模型级冷却表。",
      args: { type: "object", properties: {}, additionalProperties: false },
      async execute() {
        let snap = null;
        if (daemonOn) {
          try {
            const r = await daemonCall(daemonPort, "/api/snapshot", {}, 5000);
            if (r && r.snapshot) snap = r.snapshot;
          } catch { /* fallthrough */ }
        }
        if (!snap) snap = collectSnapshot({ magpieDir, options, providerId });
        return {
          version: snap.version,
          accounts: snap.accounts.map((a) => ({ uid: a.uid, nickname: a.nickname, provider: a.provider, realm: a.realm, expires: a.expires })),
          credits: snap.credits,
          lastRuns: Object.fromEntries(Object.entries(snap.lastRuns).filter(([k]) => !k.includes(":")).map(([k, v]) => [k, v?.at ? { at: v.at, date: v.date, hour: v.hour } : v])),
          modelRest: snap.modelRest,
        };
      },
    },
    run: {
      description: "执行 WorkBuddy 运维动作：checkin（每日签到）、balance（刷新余额）、travel（猫猫旅行一步）、activity（活跃上报）、streak（连登兑换+抽奖）、growth（成长任务，可带 code 单任务）、compensation（限时补偿查询/领取）、sweep（任务扫描补领）、probe（账号探活）、tick（立即跑定时器）。uid 不填代表全部已登录账号。",
      args: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["checkin", "balance", "travel", "activity", "streak", "growth", "compensation", "sweep", "probe", "tick"] },
          uid: { type: "string", description: "账号 uid / key / 昵称；不填代表全部" },
          code: { type: "string", description: "action=growth 时的任务码（如 RichMeow_Chat）；不填跑全部可自动任务" },
        },
        required: ["action"],
        additionalProperties: false,
      },
      async execute(args) {
        const params = { uid: args.uid, code: args.code };
        let res;
        if (daemonOn) {
          res = await daemonCall(daemonPort, "/api/action", { action: args.action, params }, 180000);
          if (!res) res = { ok: false, message: "daemon 无响应" };
        } else {
          res = await runAction({ action: args.action, params }, { magpieDir, options, providerId, site });
        }
        return { ok: res.ok, message: res.message, data: res.data };
      },
    },
    tasks: {
      description: "列出 WorkBuddy 成长任务（task_code、进度、是否可领、是否已领）。uid 不填则取第一个已登录账号。",
      args: {
        type: "object",
        properties: { uid: { type: "string" } },
        additionalProperties: false,
      },
      async execute(args) {
        const rt = getRuntime({ magpieDir, options, providerId });
        const all = readAccounts(magpieDir).filter((a) => a.type === "oauth" && a.access);
        const a = args.uid ? all.find((x) => x.uid === args.uid || x.key === args.uid || x.nickname === args.uid) : all[0];
        if (!a) return { error: "没有已登录的 WorkBuddy 账号" };
        try {
          await rt.client.ensureFresh(a);
          const list = await rt.api.listTasks(a);
          return {
            account: { uid: a.uid, nickname: a.nickname },
            tasks: list.map((t) => ({ code: t.task_code, title: t.title, current: t.current, target: t.target, claimable: t.claimable, claimed: t.claimed, credit: t.credit })),
          };
        } catch (e) {
          return { error: e.message || String(e) };
        }
      },
    },
  };
}

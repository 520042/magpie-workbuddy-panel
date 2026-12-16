// lib/tasks/engine.mjs — 成长任务动作表与执行（移植 internal/panel/autotask.go 的核心动作）。
// 所有动作幂等：已 claimed / 已达标直接跳过；失败不抛穿到外层队列。

import {
  desktopChatSequence, desktopBuddyAppSequence, desktopAutomationCreateEvent,
  desktopTemplateUseSequence, desktopPlaybookPromptSequence, desktopDesignCanvasSequence,
} from "./desktop.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function makeEngine({ client, store, api, log = () => {} }) {
  const reportGap = 1050;
  const today = () => new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  const hourCST = () => new Date(Date.now() + 8 * 3600 * 1000).getUTCHours();

  async function taskByCode(auth, code) {
    const tasks = await api.listTasks(auth);
    return tasks.find((t) => t.task_code === code) || null;
  }

  async function claimIfReady(auth, code) {
    const t = await taskByCode(auth, code);
    if (!t) return null;
    if (t.claimed) return { code, status: "already_claimed" };
    if (!t.claimable) return { code, status: "not_claimable", current: t.current, target: t.target };
    try {
      const r = await api.claimReward(auth, code);
      return { code, status: "claimed", credit: r.credit, energy: r.energy };
    } catch (e) {
      return { code, status: "claim_failed", message: e.message || String(e) };
    }
  }

  const actions = [
    {
      code: "chat_5", desc: "上报 5 条对话活跃事件（自动补足差额）",
      async run(auth) {
        const t = await taskByCode(auth, "chat_5");
        if (!t) return "任务不存在";
        const target = t.target > 0 ? t.target : 5;
        const need = target - t.current;
        if (need <= 0) return "进度已达标，无需上报";
        for (let i = 0; i < need; i++) {
          await api.reportChatActivity(auth, `wb2api-chat5-${Date.now()}-${i}`, "");
          if (i < need - 1) await sleep(reportGap);
        }
        return `已补报 ${need} 条对话事件`;
      },
    },
    {
      code: "first_buddy", desc: "上报解锁 → 同意协议 → 领取第一只 Buddy（+300 分）",
      async run(auth) {
        await api.reportChatActivity(auth, `wb2api-adopt-${Date.now()}`, "");
        await sleep(reportGap);
        await api.buddyAgreement(auth);
        try {
          await api.buddyFirst(auth);
        } catch (e) {
          if (/first_buddy task not completed yet/i.test(e.message || "")) {
            return "前置已上报，但领养门槛未过（上游要求当日活跃），请稍后重试";
          }
          throw e;
        }
        return "已领取 Buddy（+300 分 +8 能量）";
      },
    },
    {
      code: "Model_chat_GLM5.2", desc: "接受任务 → glm-5.2 真实对话一次 → 对齐模型上报",
      async run(auth) {
        const code = "Model_chat_GLM5.2";
        try { await api.acceptTasks(auth, [code]); } catch (e) { log("warn", `accept ${code}: ${e.message}`); }
        await sleep(reportGap);
        await api.quickChat(auth, "glm-5.2", "hi，请回复一句话");
        await sleep(reportGap);
        await api.reportChatActivity(auth, `wb2api-glm52-${Date.now()}`, "", "glm-5.2", "GLM-5.2");
        return "已完成 glm-5.2 对话并上报";
      },
    },
    {
      code: "RichMeow_Chat", desc: "桌面指纹事件链上报（完整对话链）",
      async run(auth) {
        const ms = Date.now();
        const conv = `wb2api-rm-${ms}`, req = `wb2api-rm-req-${ms}`, msg = `req-${ms}-user`;
        await api.reportDesktopEvent(auth, desktopChatSequence(conv, req, msg, "fast-model", "fast-model"));
        return "已按桌面端指纹上报完整对话事件链";
      },
    },
    {
      code: "Buddy_App", desc: "上报「进入 Buddy 应用」事件链", also: ["Buddy_App_QQ"],
      async run(auth) {
        await api.reportDesktopEvent(auth, desktopBuddyAppSequence());
        return "已上报 buddyapp 进入五连事件（同时覆盖 Buddy_App 与 Buddy_App_QQ）";
      },
    },
    {
      code: "automation_1", desc: "上报「定时任务创建」事件",
      async run(auth) {
        await api.reportDesktopEvent(auth, [desktopAutomationCreateEvent("wb2api 自动化")]);
        return "已上报定时任务创建事件";
      },
    },
    {
      code: "Library_read", desc: "上报「读资料库介绍」事件（web 域）",
      async run(auth) {
        const docURL = "https://www.workbuddy.cn/space/d/o0KWYeynteVv06UnAZqIFm";
        await api.reportWebEvent(auth, "web_element_click", docURL, "library_doc_intro_click", "WorkBuddy资料库介绍");
        return "已上报资料库介绍阅读事件";
      },
    },
    {
      code: "template_5", desc: "上报 5 组模板使用事件",
      async run(auth) {
        const templates = [["1", "深度研究"], ["2", "周报生成"], ["3", "竞品分析"], ["4", "活动策划"], ["5", "代码评审"]];
        for (let i = 0; i < templates.length; i++) {
          const ms = Date.now();
          const events = desktopTemplateUseSequence(`wb2api-tpl-${ms}-${i}`, `wb2api-tpl-req-${ms}-${i}`, templates[i][0], templates[i][1]);
          await api.reportDesktopEvent(auth, events);
          await sleep(300);
        }
        return "已上报 template_used ×5";
      },
    },
    {
      code: "playbook_prompt", desc: "上报灵感案例发送 Prompt 事件",
      async run(auth) {
        const ms = Date.now();
        await api.reportDesktopEvent(auth, desktopPlaybookPromptSequence(`wb2api-pb-${ms}`, `wb2api-pb-req-${ms}`, "pm-gtm-launch-plan", "新产品上市 GTM 发布计划一页纸"));
        return "已上报 playbook_cta_click + playbook_prompt_send";
      },
    },
    {
      code: "create_canvas", desc: "上报设计创意画布创建/打开事件",
      async run(auth) {
        const ms = Date.now();
        await api.reportDesktopEvent(auth, desktopDesignCanvasSequence(`wb2api-canvas-${ms}`, `wb2api-canvas-req-${ms}`));
        return "已上报 wbx_design_canvas 事件组";
      },
    },
    {
      code: "Hp_Appearance", desc: "设置主题并上报皮肤生效事件",
      async run(auth) {
        const themeKey = "theme-tkmw7j";
        await api.setAppearanceTheme(auth, themeKey);
        await sleep(2000);
        await api.reportDesktopEvent(auth, [{
          eventCode: "appearance_skin_apply", action: "apply", source: "settings_close",
          id: themeKey, vipLevel: 0, series: "", type: "unknown",
        }]);
        return "已设置主题并上报皮肤生效事件";
      },
    },
    {
      code: "black_cat", desc: "夜猫子：夜间窗口内 glm-5.2 对话并上报",
      async run(auth) {
        const h = hourCST();
        if (!(h >= 23 || h < 8)) return "当前不在 23:00–08:00 计数窗口，行为不计分；daemon 会在每日 23 点自动补足";
        const t = await taskByCode(auth, "black_cat");
        if (!t) return "任务不存在";
        if (t.claimed || t.current >= t.target) return "进度已达标，无需补足";
        const need = Math.min(t.target - t.current, 5);
        for (let i = 0; i < need; i++) {
          await api.quickChat(auth, "glm-5.2", "1+1等于几？直接回答。");
          await api.reportChatActivity(auth, `wb2api-night-${Date.now()}-${i}`, "", "glm-5.2", "GLM-5.2");
          await sleep(4000);
        }
        return `已完成 ${need} 次夜间对话并上报`;
      },
    },
  ];

  function actionFor(code) {
    return actions.find((a) => a.code === code || (a.also || []).includes(code)) || null;
  }

  /** 执行单个任务动作；返回 {code, ok, message}。 */
  async function runAction(auth, code) {
    const act = actionFor(code);
    if (!act) return { code, ok: false, message: "该任务不支持自动完成" };
    try {
      const message = await act.run(auth);
      log("info", `${auth.nickname} ${code}: ${message}`);
      return { code, ok: true, message };
    } catch (e) {
      log("warn", `${auth.nickname} ${code} failed: ${e.message || e}`);
      return { code, ok: false, message: e.message || String(e) };
    }
  }

  /** 顺序跑完所有可自动动作（先解锁依赖项）。 */
  async function runAll(auth) {
    const results = [];
    for (const act of actions) {
      if (act.code === "black_cat") continue; // 仅夜间排程/手动触发
      const r = await runAction(auth, act.code);
      results.push(r);
      await sleep(600);
    }
    return results;
  }

  /** 猫猫旅行一步：无猫领养 / idle 派出 / arrived 领奖。 */
  async function travelOne(auth) {
    try {
      const st = await api.travelStatus(auth);
      if (st?.state === "arrived" && st.record_id) {
        const credit = await api.travelClaim(auth, st.record_id);
        return { action: "claim", credit, message: `已领取旅行奖励 +${credit}` };
      }
      if (st?.state === "idle" && !st.daily_limit_reached) {
        await api.travelDepart(auth, 1);
        return { action: "depart", message: "已派出猫猫旅行" };
      }
      if (st?.state === "traveling") return { action: "skip", message: "旅行中" };
      if (st?.state === "idle" && st.daily_limit_reached) return { action: "skip", message: "今日已派出过" };
      // 无猫 → 领养（先确保 first_buddy 前置）
      const buddy = await api.buddyInfo(auth).catch(() => null);
      if (!buddy) {
        const dayKey = `${auth.uid}:${today()}`;
        if (store.state.adoptTried[dayKey]) return { action: "skip", message: "今日已尝试领养" };
        store.state.adoptTried[dayKey] = 1;
        try {
          await api.reportChatActivity(auth, `wb2api-adopt-${Date.now()}`, "");
          await sleep(reportGap);
          await api.buddyAgreement(auth);
          await api.buddyFirst(auth);
          return { action: "adopt", message: "已领养第一只 Buddy" };
        } catch (e) {
          return { action: "adopt_failed", message: e.message || String(e) };
        }
      }
      return { action: "skip", message: "状态无需处理" };
    } catch (e) {
      return { action: "error", message: e.message || String(e) };
    }
  }

  /** 连登兑换 + 抽奖（挂在签到末尾）。 */
  async function streakBonus(auth) {
    const out = [];
    try {
      const full = await api.streakFull(auth);
      const rs = full?.redemption_status || {};
      const tiers = rs.tiers || [];
      for (const t of tiers) {
        const key = `tier_${t.tier}_status`;
        const st = rs[key] || rs[`tier_${String(t.tier).replace(/d$/, "")}d_status`];
        if (st && st !== "locked" && st !== "redeemed" && st !== "claimed") {
          try { await api.redeemTier(auth, t.tier); out.push({ tier: t.tier, status: "redeemed" }); }
          catch (e) { out.push({ tier: t.tier, status: "failed", message: e.message }); }
        }
      }
      let chances = await api.lotteryChances(auth).catch(() => 0);
      let draws = 0;
      while (chances > 0 && draws < 20) {
        try { await api.lotteryDraw(auth); draws++; chances--; } catch { break; }
        await sleep(500);
      }
      if (draws > 0) out.push({ lottery: draws });
    } catch (e) {
      out.push({ error: e.message || String(e) });
    }
    return out;
  }

  /** 活跃上报（每号每天 1 次）。 */
  async function activityReport(auth) {
    const key = `${auth.uid}:${today()}`;
    if (store.state.lastRuns["activity:" + key]) return { skipped: true };
    await api.reportChatActivity(auth, `wb2api-act-${Date.now()}`, "");
    store.state.lastRuns["activity:" + key] = Date.now();
    store.save();
    return { reported: true };
  }

  /** 补偿：先查状态再领；查询失败显式返回 error（不与「没有补偿」混同）。 */
  async function compensation(auth, { claim = true } = {}) {
    let st;
    try { st = await api.compensationStatus(auth); }
    catch (e) { return { status: "query_failed", message: e.message || String(e) }; }
    if (!st.active) return { status: "none" };
    if (st.claimed) return { status: "already_claimed", credit: st.creditNum };
    if (st.creditNum <= 0) return { status: "no_credit" };
    if (!claim) return { status: "pending", credit: st.creditNum, endTime: st.endTime };
    try {
      const credit = await api.claimCompensation(auth);
      return { status: "claimed", credit: credit || st.creditNum, endTime: st.endTime };
    } catch (e) {
      return { status: "claim_failed", message: e.message || String(e) };
    }
  }

  /** 任务扫描与补领：接受未接受任务，领取已达标未领的任务。 */
  async function sweep(auth) {
    const stats = { accepted: 0, claimed: 0, credit: 0, energy: 0, errors: [] };
    let tasks = [];
    try { tasks = await api.listTasks(auth); } catch (e) { stats.errors.push("list: " + (e.message || e)); return stats; }
    const toAccept = tasks.filter((t) => t.accept_status === "not_accepted" && !t.claimed).map((t) => t.task_code);
    if (toAccept.length) {
      try { await api.acceptTasks(auth, toAccept); stats.accepted = toAccept.length; }
      catch (e) { stats.errors.push("accept: " + (e.message || e)); }
    }
    for (const t of tasks) {
      if (t.claimed || !t.claimable) continue;
      try {
        const r = await api.claimReward(auth, t.task_code);
        stats.claimed++; stats.credit += r.credit; stats.energy += r.energy;
      } catch (e) { stats.errors.push(`claim ${t.task_code}: ${e.message || e}`); }
      await sleep(300);
    }
    return stats;
  }

  return {
    actions, actionFor, runAction, runAll, travelOne, streakBonus, activityReport,
    compensation, sweep, claimIfReady, taskByCode,
  };
}

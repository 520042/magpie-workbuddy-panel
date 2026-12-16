// lib/tasks/api.mjs — WorkBuddy 任务/成长/积分域 API（移植 internal/upstream/*.go 的端点调用）。
// 全部走 client.doJSON；growth 域走 chatBase + billing 头；web 域领奖走 webBase。
import { classify, UpstreamError, isAlreadyCheckin, ErrKind } from "../upstream/errors.mjs";
import { DESKTOP_UA, desktopFingerprint, deriveID } from "./desktop.mjs";
import { newHexId } from "../upstream/headers.mjs";

export const PATHS = {
  tasksList: "/v2/activity/growth/tasks",
  tasksAccept: "/v2/activity/growth/tasks/accept",
  travelStatus: "/activity/growth/buddy/travel/status",
  travelDepart: "/activity/growth/buddy/travel/depart",
  travelClaim: "/activity/growth/buddy/travel/claim",
  buddyInfo: "/activity/growth/buddy/info",
  buddyFirst: "/activity/growth/buddy/first",
  buddyAgreement: "/activity/growth/buddy/agreement",
  streak: "/activity/growth/streak",
  redeem: "/activity/growth/redeem",
  lotterySummary: "/activity/growth/lottery/summary",
  lotteryDraw: "/activity/growth/lottery/draw",
  heatmap: "/activity/growth/heatmap",
  makeupUse: "/activity/growth/makeup-cards/use",
  report: "/v2/report",
};

export function clientToken() {
  const b = newHexId(16);
  return `${b.slice(0, 8)}-${b.slice(8, 12)}-${b.slice(12, 16)}-${b.slice(16, 20)}-${b.slice(20, 32)}`;
}

export function makeApi(client) {
  const api = {
    async growthJSON(auth, method, path, body, { mp = false } = {}) {
      const headers = client.headers.billing(auth);
      if (mp) headers["X-Client-Platform"] = "miniprogram";
      return client.doJSON(client.chatBase(auth) + path, { method, headers, body });
    },

    // ---------------- 任务 ----------------
    parseTasks(data) {
      const out = [];
      for (const t of data?.tasks || []) {
        let cur = Number(t.current || 0), tgt = Number(t.target || 0);
        if (t.progress && typeof t.progress === "object") {
          const pc = Number(t.progress.current || 0), pt = Number(t.progress.target || 0);
          if (pt > 0 || pc > 0) { cur = pc; tgt = pt; }
        }
        const claimed = t.accept_status === "claimed";
        out.push({
          task_code: t.task_code, title: t.title || "", description: t.description || "",
          task_desc: t.task_desc || "", credit: Number(t.reward_credit || 0), energy: Number(t.reward_energy || 0),
          has_reward: Boolean(t.has_reward), reward_buddy: Boolean(t.reward_buddy),
          task_type: t.task_type || "", tag: t.tag || "", jump_url: t.jump_url || "",
          locked: Boolean(t.locked), target: tgt, current: cur,
          accept_status: t.accept_status || "", status: t.status || "",
          claimable: !claimed && tgt > 0 && cur >= tgt, claimed,
        });
      }
      return out;
    },
    async listTasks(auth) {
      return api.parseTasks(await api.growthJSON(auth, "GET", PATHS.tasksList, undefined));
    },
    async listTasksMP(auth) {
      return api.parseTasks(await api.growthJSON(auth, "GET", PATHS.tasksList, undefined, { mp: true }));
    },
    async acceptTasks(auth, codes) {
      await api.growthJSON(auth, "POST", PATHS.tasksAccept, { task_codes: codes });
    },
    async acceptTasksMP(auth, codes) {
      await api.growthJSON(auth, "POST", PATHS.tasksAccept, { task_codes: codes }, { mp: true });
    },
    async claimReward(auth, taskCode) {
      const url = client.webBase(auth) + "/activity/growth/tasks/" + encodeURIComponent(taskCode) + "/claim";
      const headers = {
        "Authorization": "Bearer " + (auth.access || ""),
        "Accept": "application/json, text/plain, */*",
        "Content-Type": "application/json",
        "Origin": "https://www.workbuddy.cn",
        "Referer": "https://www.workbuddy.cn/profile/growth-center",
        "x-client-platform": "web",
        "User-Agent": client.headers.userAgent(auth),
        "X-User-Id": auth.uid || "",
      };
      if (auth.enterpriseId) { headers["X-Enterprise-Id"] = auth.enterpriseId; headers["X-Tenant-Id"] = auth.enterpriseId; }
      if (auth.domain) headers["X-Domain"] = auth.domain;
      const data = await client.doJSON(url, { method: "POST", headers });
      if (data?.already_claimed) return { credit: 0, energy: 0, already: true };
      return { credit: Number(data?.credit || 0), energy: Number(data?.energy || 0) };
    },
    async claimRewardMP(auth, taskCode) {
      try {
        const headers = client.headers.billing(auth);
        headers["X-Client-Platform"] = "miniprogram";
        const data = await client.doJSON(client.chatBase(auth) + "/activity/growth/tasks/" + encodeURIComponent(taskCode) + "/claim", { method: "POST", headers });
        return { credit: Number(data?.credit || 0), energy: Number(data?.energy || 0), already: Boolean(data?.already_claimed) };
      } catch (e) {
        if (e instanceof UpstreamError && e.status === 400) return api.claimReward(auth, taskCode);
        throw e;
      }
    },

    // ---------------- 活跃上报 ----------------
    async reportChatActivity(auth, conversationId, requestId, modelId = "deepseek-v4-flash", modelName = "DeepSeek V4 Flash") {
      if (!requestId) requestId = conversationId;
      if (!modelId) modelId = "deepseek-v4-flash";
      if (!modelName) modelName = modelId;
      const now = Date.now();
      const ev = {
        eventCode: "chat_request_send", timestamp: now, reportDelay: 0, mode: "craft",
        conversationId, requestId, inputLength: 12,
        requestModelId: modelId, requestModelName: modelName,
        isPlan: false, isAutoExecuteTerminal: false, isAutoModify: false, codebaseEnable: false,
        maxToken: 0, maxSteps: 0, temperature: 0, maxRetries: 0,
        mentionContexts: [], knowledgeId: [], knowledgeName: [], codebaseId: "",
        mentionContextCount: 0, command: "", expertId: "", recommendId: "", skillId: "",
        skillCount: 0, totalCount: 0, fileUri: "", presentAt: now, traceId: "",
        rootRequestId: requestId, parentConversationId: conversationId,
        agentName: "default", agentType: "conversation", userId: auth.uid,
      };
      await client.billingJSON(auth, "POST", PATHS.report, [ev]);
    },

    // ---------------- 桌面 / Web 指纹上报 ----------------
    async reportDesktopEvent(auth, events) {
      if (!events?.length) throw new Error("desktop report: no events");
      const fp = desktopFingerprint(auth);
      const arr = events.map((ev) => ({ ...fp, ...ev }));
      const headers = {
        "Authorization": "Bearer " + (auth.access || ""),
        "Accept": "application/json, text/plain, */*",
        "Content-Type": "application/json;charset=UTF-8",
        "User-Agent": DESKTOP_UA,
        "X-Domain": client.chatBase(auth),
        "X-Product": "SaaS",
        "X-Request-ID": deriveID(auth.uid, "req") + String(Date.now() % 1e6),
        "X-User-Id": auth.uid || "",
      };
      await client.doJSON(client.chatBase(auth) + PATHS.report, { method: "POST", headers, body: arr });
    },
    async reportWebEvent(auth, eventCode, pageURL, elementID, elementName) {
      const ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36";
      const ev = {
        eventCode, timestamp: Date.now(), reportDelay: 0, pageURL, elementId: elementID, elementName,
        os: "Win32", arch: "", osVersion: "10.0", userAgent: ua,
        machineId: deriveID(auth.uid, "webmachine"), userId: auth.uid,
        userNickname: auth.nickname || auth.uid, enterpriseId: auth.enterpriseId || "",
      };
      const headers = {
        "Authorization": "Bearer " + (auth.access || ""),
        "Content-Type": "application/json", "Accept": "application/json",
        "x-client-platform": "web", "Origin": client.webBase(auth), "Referer": pageURL,
        "User-Agent": ua, "X-User-Id": auth.uid || "",
      };
      await client.doJSON(client.webBase(auth) + PATHS.report, { method: "POST", headers, body: [ev] });
    },
    async setAppearanceTheme(auth, resourceKey) {
      const headers = {
        "Authorization": "Bearer " + (auth.access || ""),
        "Accept": "application/json, text/plain, */*",
        "Content-Type": "application/json;charset=UTF-8",
        "User-Agent": DESKTOP_UA, "X-Product": "SaaS", "X-User-Id": auth.uid || "",
      };
      await client.doJSON(client.chatBase(auth) + "/v2/user-asset/appearance/set", {
        method: "POST", headers, body: { kind: "theme", resource_key: resourceKey },
      });
    },

    // ---------------- 猫猫旅行 / 连登 ----------------
    async travelStatus(auth) {
      return api.growthJSON(auth, "GET", PATHS.travelStatus, undefined);
    },
    async travelDepart(auth, locationId = 1) {
      await api.growthJSON(auth, "POST", PATHS.travelDepart, { location_id: locationId });
    },
    async travelClaim(auth, recordId) {
      const data = await api.growthJSON(auth, "POST", PATHS.travelClaim, { record_id: recordId });
      return Number(data?.reward_credit || 0);
    },
    async buddyInfo(auth) {
      const data = await api.growthJSON(auth, "GET", PATHS.buddyInfo, undefined);
      const b = data?.buddy;
      return b && typeof b === "object" ? b : null;
    },
    async buddyFirst(auth) {
      await api.growthJSON(auth, "POST", PATHS.buddyFirst, {});
    },
    async buddyAgreement(auth) {
      await api.growthJSON(auth, "POST", PATHS.buddyAgreement, { agree: true });
    },
    async streakFull(auth) {
      return api.growthJSON(auth, "GET", PATHS.streak, undefined);
    },
    async redeemTier(auth, tier) {
      await api.growthJSON(auth, "POST", PATHS.redeem, { tier, client_token: clientToken() });
    },
    async lotteryChances(auth) {
      const data = await api.growthJSON(auth, "GET", PATHS.lotterySummary, undefined);
      return Number(data?.chances || 0);
    },
    async lotteryDraw(auth) {
      return api.growthJSON(auth, "POST", PATHS.lotteryDraw, { client_token: clientToken() });
    },
    async heatmap(auth) {
      return api.growthJSON(auth, "GET", PATHS.heatmap, undefined);
    },
    async useMakeupCard(auth, date) {
      await api.growthJSON(auth, "POST", PATHS.makeupUse, { target_date: date });
    },

    // ---------------- 补偿 / 礼包 ----------------
    async compensationStatus(auth) {
      const data = await client.billingJSON(auth, "POST", "/billing/meter/compensation-status", {});
      return {
        active: Boolean(data?.active), claimed: Boolean(data?.claimed),
        creditNum: Number(data?.credit_num || 0), validityPeriod: Number(data?.validity_period || 0),
        endTime: data?.end_time || "",
      };
    },
    async claimCompensation(auth) {
      const data = await client.billingJSON(auth, "POST", "/billing/meter/claim-compensation", {});
      return Number(data?.credit || 0);
    },
    async claimGift(auth) {
      const data = await client.billingJSON(auth, "POST", "/billing/meter/claim-gift", {});
      return Number(data?.credit || 0);
    },

    // ---------------- 真实对话（夜猫子 / Model_chat） ----------------
    async quickChat(auth, model, content, expertId = "") {
      const body = {
        model,
        messages: [{ role: "user", content }],
        stream: true,
      };
      const headers = client.headers.chat(auth, { conversationId: "wb2api-conv-" + Date.now(), conversationRequestId: newHexId(), traceId: "" }, "");
      if (expertId) headers["X-Expert-Id"] = expertId;
      const resp = await client.fetchImpl(client.chatBase(auth) + "/v2/chat/completions", {
        method: "POST", headers, body: JSON.stringify(body),
      });
      const text = await resp.text();
      if (resp.status >= 400) {
        throw new UpstreamError(classify(resp.status, text), resp.status, text.slice(0, 200));
      }
      let serverId = "";
      for (const line of text.split(/\r?\n/)) {
        if (!line.startsWith("data: ")) continue;
        try {
          const c = JSON.parse(line.slice(6));
          if (typeof c.id === "string" && c.id) { serverId = c.id; break; }
        } catch { /* ignore */ }
      }
      return { serverId, text };
    },
  };
  return api;
}

export { isAlreadyCheckin, ErrKind };

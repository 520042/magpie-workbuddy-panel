// workbuddy-panel — WorkBuddy 的 magpie 插件（provider + 任务引擎 + 面板）。
// 入口只导出两个插件函数（workbuddy / workbuddy-ai），其余实现都在 lib/ 下。
import { UpstreamClient, realmOf, isGlobal, dynModelInfo } from "./lib/upstream/client.mjs";
import { prepareBodyObject, DEGRADED_PROMPT } from "./lib/upstream/payload.mjs";
import { aggregateSSEText, transformSSEStream, toolNameAllowlist, repairAggregatedResponse } from "./lib/upstream/sse.mjs";
import { ErrKind, UpstreamError, isAlreadyCheckin, isModelRateLimit, parseRateReset, statusForClass } from "./lib/upstream/errors.mjs";
import { searchExecute } from "./lib/upstream/search.mjs";
import { DEFAULT_PROMPT } from "./lib/defaultprompt.mjs";
import { defaultDataDir, getStore } from "./lib/state.mjs";
import { normalizeAuth, realmOfProvider, sameAccount } from "./lib/accounts.mjs";
import { createTools } from "./lib/tools.mjs";
import { runAction } from "./lib/page/actions.mjs";
import { writeSnapshot } from "./lib/page/snapshot.mjs";
import { ensureDaemon, daemonCall } from "./lib/daemon-client.mjs";
import { CN_ESTIMATE, cnWindows, cnEstimateOption, FREE_WINDOW_AI, aiWindowApplies, freeWindowRows, freeWindowOf, routedWindowOf } from "./lib/upstream/freewindow.mjs";
import { homedir } from "node:os";

const NPM = "@ai-sdk/openai-compatible";

function jsonResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

function errorResponse(err) {
  const kind = err instanceof UpstreamError ? err.kind : "client";
  const status = err instanceof UpstreamError ? statusForClass(err.kind) : 500;
  const headers = {};
  if (err instanceof UpstreamError && err.retryAfterMs > 0) {
    headers["retry-after"] = String(Math.max(1, Math.ceil(err.retryAfterMs / 1000)));
  }
  return jsonResponse(status, {
    error: {
      message: err?.body || err?.msg || err?.message || String(err),
      type: kind,
      code: err?.businessCode ?? undefined,
    },
  }, headers);
}

function headerOf(input, init, name) {
  const h = init?.headers || (input instanceof Request ? input.headers : null);
  if (!h) return "";
  if (typeof h.get === "function") return h.get(name) || "";
  const k = Object.keys(h).find((x) => x.toLowerCase() === name.toLowerCase());
  return k ? String(h[k]) : "";
}

function parseHidden(v) {
  if (Array.isArray(v)) return v.map(String);
  return String(v || "").split(/[,，\s]+/).filter(Boolean);
}

function modelConfig(m, providerId) {
  const id = m.id;
  return {
    id,
    providerID: providerId,
    name: m.name || id,
    api: { id, url: "", npm: NPM },
    status: "active",
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: m.contextWindow || 0, output: m.maxTokens || 0 },
    capabilities: {
      temperature: true,
      reasoning: Boolean(m.efforts?.length),
      attachment: Boolean(m.supportsImages),
      toolcall: m.supportsToolCall !== false,
      input: { text: true, image: Boolean(m.supportsImages), audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    release_date: "",
    variants: Object.fromEntries((m.efforts || []).map((e) => [e, { reasoningEffort: e }])),
    free: Boolean(m.free),
    rate: Number(m.rate) || 0,
  };
}

function makePlugin(site) {
  // site: { provider, realm, name, chatBase, keysUrl }
  const providerId = site.provider;
  return async (input, options = {}) => {
    const magpieDir = (typeof input?.directory === "string" && input.directory) ? input.directory : defaultDataDir();
    const store = getStore(defaultDataDir(magpieDir));

    // ---- 后台守护：先确保 daemon 在跑。daemon 运行后，状态/快照的唯一写者是 daemon（P4）----
    let daemonInfo = null;
    let daemonErr = "";
    try {
      daemonInfo = await ensureDaemon({
        magpieDir, store, options, providerId,
        entry: new URL("./lib/daemon.mjs", import.meta.url),
      });
    } catch (e) { daemonErr = e?.message || String(e); }
    const daemonOn = Boolean(daemonInfo && daemonInfo.running && daemonInfo.port);
    const dport = daemonOn ? daemonInfo.port : 0;
    const dcall = (path, body, timeoutMs) => daemonCall(dport, path, body, timeoutMs);

    // 日志：daemon 在跑就转交（宿主不再写 state.json）；daemonPort:0 回退本地 store
    const hostLog = (channel, level, msg) => {
      try {
        if (daemonOn) dcall("/api/log", { channel, level, msg });
        else store.log(channel, level, msg);
      } catch { /* ignore */ }
    };
    const log = (level, msg) => hostLog("system", level, msg);
    if (daemonErr) log("warn", "daemon start failed: " + daemonErr);

    // 6004 模型级冷却：宿主本地镜像（daemon 为准；daemonPort:0 时以本地 store 为准）
    const modelRestLocal = {};
    const setModelRest = (key, until) => {
      modelRestLocal[key] = until;
      if (daemonOn) dcall("/api/model_rest", { key, until });
      else { store.state.modelRest[key] = until; store.save(); }
    };
    if (daemonOn) {
      try {
        const r = await dcall("/api/model_rest/list", {});
        if (r && r.map) Object.assign(modelRestLocal, r.map);
      } catch { /* ignore */ }
    } else {
      Object.assign(modelRestLocal, store.state.modelRest || {});
    }

    // 模型清单上报（provider.models 调用后）：快照的 models 由 daemon 落盘
    const reportModels = (list) => {
      try {
        if (!daemonOn) return;
        const items = (list || []).map((m) => ({
          id: m.id, name: m.name || m.id, efforts: m.efforts || [], defaultEffort: m.defaultEffort || "",
          rate: m.rate || "", context: m.contextWindow || 0, maxTokens: m.maxTokens || 0, free: Boolean(m.free),
        }));
        dcall("/api/models", { provider: providerId, items });
      } catch { /* ignore */ }
    };

    let clientRef = null;
    const client = new UpstreamClient({
      sanitize: options.sanitize !== false,
      log: (...a) => log("debug", a.join(" ")),
      onAuthUpdated: async (a) => {
        try {
          if (typeof input?.client?.auth?.set !== "function") return;
          const cur = await input.client.auth.get?.({ path: { id: providerId } });
          const base = cur?.data ?? cur ?? {};
          await input.client.auth.set({
            path: { id: providerId },
            body: {
              ...base,
              type: "oauth",
              access: a.access,
              refresh: a.refresh,
              expires: a.expires,
              domain: a.domain || base.domain,
              uid: a.uid || base.uid,
              accountId: a.accountId || base.accountId,
              tokenType: "Bearer",
            },
          });
        } catch (e) { log("warn", "save auth failed: " + e.message); }
      },
    });
    clientRef = client;

    const opt = (name, def) => (options && options[name] !== undefined && options[name] !== "" ? options[name] : def);
    const readSwitch = (key, def) => {
      try {
        if (typeof input?.magpie?.option === "function") {
          const v = input.magpie.option(providerId, key);
          return v === undefined ? def : Boolean(v);
        }
        return def;
      } catch { return def; }
    };

    // ---- 页面动作通道：options.request → daemon 执行 → 回执写快照（daemonPort:0 时本地回退） ----
    const request = options?.request;
    if (request && request.id) {
      if (daemonOn) {
        try { await dcall("/api/request", { id: request.id, action: request.action, params: request.params || {} }, 180000); }
        catch { /* ignore */ }
      } else {
        try {
          const prev = store.state.receipts[request.id];
          if (!prev) {
            const res = await runAction({ action: request.action, params: request.params || {} }, {
              magpieDir, store, client, options, providerId, site,
            });
            store.setReceipt(request.id, { action: request.action, status: res?.ok ? "ok" : "error", message: res?.message || "" });
          }
        } catch (e) {
          store.setReceipt(request.id, { action: request.action, status: "error", message: String(e?.message || e) });
        }
        try { await writeSnapshot({ magpieDir, store, client, options, providerId, site }); } catch { /* ignore */ }
      }
    }
    if (daemonOn) {
      try { await dcall("/api/refresh", {}); } catch { /* ignore */ }
    } else if (!request) {
      try { await writeSnapshot({ magpieDir, store, client, options, providerId, site }); } catch { /* ignore */ }
    }
    const accountFrom = (stored) => normalizeAuth(providerId, stored);

    return {
      config: async (config) => {
        config.provider ??= {};
        config.provider[providerId] ??= {};
        const p = config.provider[providerId];
        p.name ??= site.name;
        p.npm ??= NPM;
        p.api ??= site.chatBase;
        p.models = p.models ?? {};
      },
      "chat.headers": async (inp, output) => {
        const id = inp?.model?.providerID ?? inp?.provider?.info?.id;
        if (id !== providerId || !inp?.sessionID) return;
        output.headers["X-WBPanel-Session"] = String(inp.sessionID).slice(0, 128);
      },
      provider: {
        id: providerId,
        async models(provider, { auth } = {}) {
          const stored = auth;
          if (!stored || (stored.type !== "oauth" && stored.type !== "api")) return provider?.models || {};
          const a = accountFrom(stored);
          if (!a) return provider?.models || {};
          try {
            const list = await client.fetchModels(a);
            reportModels(list);
            const hidden = parseHidden(opt("hiddenModels", ""));
            const out = {};
            for (const m of list) {
              if (hidden.includes(m.id)) continue;
              out[m.id] = modelConfig(m, providerId);
            }
            return Object.keys(out).length ? out : (provider?.models || {});
          } catch {
            return provider?.models || {};
          }
        },
      },
      search: {
        workbuddy: {
          name: site.name + " 联网搜索",
          keyOptional: true,
          async execute({ query, count }, ctx) {
            return searchExecute({ client, magpieDir, providerId, query, count, options });
          },
        },
      },
      tool: createTools({ magpieDir, store, client, options, providerId, site, daemonOn, daemonPort: dport }),
      auth: {
        provider: providerId,
        same: sameAccount,
        refreshLead: 5 * 60 * 1000,
        rotating: true,
        options: [
          {
            key: "sanitize",
            label: "Sanitize request fingerprints",
            description: "Strip/rewrite content-filter fingerprints in outgoing request bodies (Claude Code/Codex prompt lines, bare 11128).",
            default: true,
            labels: { zh: "净化请求指纹" },
            descriptions: { zh: "改写/剥离出站请求体里的内容审核指纹（Claude Code/Codex 提示句、裸 11128），避免 400 误拦。" },
          },
          {
            key: "model_rest_6004",
            label: "Model-level 6004 rest",
            description: "When upstream answers code 6004 (model rate limit with reset time), rest that account+model only and answer 429 so magpie fails over to another account.",
            default: true,
            labels: { zh: "6004 模型级冷却" },
            descriptions: { zh: "上游返回 6004（模型级限流，带重置时间）时只冷却该账号的该模型，返回 429 让 magpie 换号，不整体拖累账号。" },
          },
          ...(site.realm === "global" ? [] : [cnEstimateOption()]),
        ],
        methods: [
          {
            type: "oauth",
            label: site.name + " 浏览器登录",
            async authorize() {
              const { state, authUrl } = await client.loginStart(site.realm);
              return {
                url: authUrl,
                instructions: `在浏览器打开上面的链接并用 ${site.name} 账号授权。授权完成后会自动完成登录，无需粘贴任何内容。`,
                method: "auto",
                async callback() {
                  const deadline = Date.now() + 5 * 60 * 1000;
                  while (Date.now() < deadline) {
                    const r = await client.loginPoll(site.realm, state).catch(() => ({ done: false }));
                    if (r.done) {
                      const expiresMs = Date.now() + (Number(r.expiresIn) || 60 * 24 * 3600) * 1000;
                      return {
                        type: "success",
                        access: r.access,
                        refresh: r.refresh,
                        expires: expiresMs,
                        domain: r.domain || site.domain,
                        uid: r.uid,
                        accountId: r.nickname || r.uid,
                        enterpriseId: r.enterpriseId || "",
                        tokenType: "Bearer",
                      };
                    }
                    await new Promise((res) => setTimeout(res, 1000));
                  }
                  throw new Error("登录超时（5 分钟）");
                },
              };
            },
          },
          { type: "api", label: site.name + " API Key" },
        ],
        refresh: async (auth) => {
          const a = accountFrom(auth);
          if (!a || !a.refresh) return auth;
          await client.refreshToken(a);
          return { ...auth, access: a.access, refresh: a.refresh, expires: a.expires, domain: a.domain };
        },
        async checkin(getAuth) {
          const stored = await getAuth();
          if (!stored || stored.type !== "oauth") return { outcome: "ineligible", message: "check-in needs a signed-in account" };
          const a = accountFrom(stored);
          try {
            await client.ensureFresh(a);
            await client.dailyCheckin(a);
            hostLog("system", "info", `checkin ${a.nickname}: claimed`);
            return { outcome: "claimed" };
          } catch (e) {
            if (isAlreadyCheckin(e)) return { outcome: "done" };
            if (e instanceof UpstreamError && (e.kind === ErrKind.SessionDead || e.kind === ErrKind.AccountFault)) {
              return { outcome: "ineligible", message: e.msg || e.message };
            }
            hostLog("system", "warn", `checkin ${a.nickname} failed: ${e.message}`);
            return { outcome: "failed", message: e.message };
          }
        },
        async usage(getAuth) {
          const stored = await getAuth();
          if (!stored || stored.type !== "oauth") return { error: "credits unknown with an API key", signIn: "kept" };
          const a = accountFrom(stored);
          try {
            await client.ensureFresh(a);
            const snap = await client.userResourceSnapshot(a, 0);
            const total = snap.total === -1 ? snap.remain : snap.total;
            const usedPct = total > 0 ? (100 * (total - snap.remain)) / total : 0;
            const win = {
              name: "Credits",
              used: Math.max(0, Math.min(100, usedPct)),
              display: snap.total === -1 ? `${snap.remain} / 不限` : `${snap.remain} / ${snap.total}`,
              amount: snap.remain,
              limit: snap.total === -1 ? -1 : snap.total,
              unit: "credits",
            };
            if (snap.earliestAt) {
              win.runsOutAt = snap.earliestAt.toISOString();
              win.runsOut = snap.earliestRemaining;
            }
            const windows = [win];
            // 免费 token 窗口（deepseek-v4.1-flash）：读 magpie 的 usage.jsonl 账本 + routing 追踪（移植自官方插件）
            try {
              let known = null;
              try {
                const list = await client.fetchModels(a);
                known = list.map((m) => ({ id: m.id, free: String(m.rate) === "0" }));
              } catch { /* 模型清单读不到就不标 notModels */ }
              const free = (known || []).filter((m) => m.free).map((m) => m.id);
              if (free.length) for (const w of windows) w.notModels = free;
              const account = a.accountId || a.uid || "";
              const wins = site.realm === "global"
                ? [FREE_WINDOW_AI].filter((w) => aiWindowApplies(known, w))
                : cnWindows(readSwitch(CN_ESTIMATE, false) === true);
              for (const w of wins) {
                const rows = await freeWindowRows(account, Date.now(), magpieDir, process.env, homedir(), w);
                const card = w.routed ? routedWindowOf(rows, account, Date.now(), w) : rows && freeWindowOf(rows, account, Date.now(), w);
                if (card) windows.push(card);
              }
            } catch { /* ignore */ }
            return { windows, signIn: "kept" };
          } catch (e) {
            return { error: e.message || String(e), signIn: "kept" };
          }
        },
        async loader(getAuth) {
          return {
            baseURL: "",
            apiKey: "",
            async fetch(fetchInput, init) {
              const stored = await getAuth();
              if (!stored || (stored.type !== "oauth" && stored.type !== "api")) {
                throw new Error(`${site.name} isn't signed in`);
              }
              const a = accountFrom(stored);
              await client.ensureFresh(a);
              const req = fetchInput instanceof Request ? fetchInput : null;
              let bodyStr = init?.body;
              if (bodyStr === undefined && req) bodyStr = await req.clone().text();
              if (bodyStr instanceof Uint8Array) bodyStr = Buffer.from(bodyStr).toString("utf8");
              if (typeof bodyStr !== "string") bodyStr = bodyStr == null ? "" : String(bodyStr);

              let original;
              try { original = JSON.parse(bodyStr); } catch { original = null; }
              const model = String(original?.model || "");
              const hidden = parseHidden(opt("hiddenModels", ""));
              if (model && hidden.includes(model)) {
                return jsonResponse(404, { error: { message: `model ${model} is hidden by workbuddy-panel option`, type: "model_blocked" } });
              }

              // 6004 模型级冷却表
              const restKey = `${a.uid}|${model}`;
              const useModelRest = readSwitch("model_rest_6004", true) !== false;
              const restUntil = Number(modelRestLocal[restKey] || 0);
              if (useModelRest && restUntil > Date.now()) {
                const sec = Math.max(1, Math.ceil((restUntil - Date.now()) / 1000));
                return jsonResponse(429, { error: { message: `model ${model} rate-limited until ${new Date(restUntil).toISOString()}`, type: "soft_rate" } }, { "retry-after": String(sec) });
              }

              const allowed = toolNameAllowlist(original);
              const session = headerOf(fetchInput, init, "x-wbpanel-session");
              const promptMode = String(opt("promptMode", "custom"));
              const promptText = String(opt("promptText", "") || DEFAULT_PROMPT);
              const sanitize = readSwitch("sanitize", true) !== false;
              const realm = site.realm;
              const doPrepare = (obj, mode, text) => prepareBodyObject(obj, {
                sanitize,
                efforts: client.effortsSnapshot(realm),
                defaults: client.defaultsSnapshot(realm),
                promptMode: mode,
                promptText: text,
                uid: a.uid,
                conversationId: session,
                global: realm === "global",
              });

              const streamRequested = original?.stream !== false;
              const clone = original ? JSON.parse(JSON.stringify(original)) : null;
              let prepared = original ? JSON.parse(JSON.stringify(original)) : null;
              if (prepared) doPrepare(prepared, promptMode, promptText);
              let bodyOut = prepared ? JSON.stringify(prepared) : bodyStr;

              const send = async () => client.chatRequest(a, bodyOut, { conversationId: session || "", conversationRequestId: "" });
              let resp;
              try {
                resp = await send();
              } catch (e) {
                // passthrough 撞内容拦截 → 换 Degraded 中性提示词重试一次
                if (e instanceof UpstreamError && e.kind === ErrKind.ContentBlocked && promptMode === "passthrough" && clone) {
                  const retry = JSON.parse(JSON.stringify(clone));
                  doPrepare(retry, "custom", DEGRADED_PROMPT);
                  bodyOut = JSON.stringify(retry);
                  try { resp = await send(); } catch (e2) { return handleChatError(e2, restKey, model, useModelRest, a); }
                } else {
                  return handleChatError(e, restKey, model, useModelRest, a);
                }
              }

              if (!streamRequested) {
                const text = await resp.text();
                try {
                  const agg = aggregateSSEText(text);
                  if (allowed || true) repairAggregatedResponse(agg, allowed, true);
                  return jsonResponse(200, agg);
                } catch (e) {
                  return jsonResponse(502, { error: { message: e.message || "empty upstream stream", type: "upstream_parse" } });
                }
              }

              // 流式：逐帧规范化 + DSML 流式修复
              const decoder = new TextDecoder();
              const encoder = new TextEncoder();
              const upstreamBody = resp.body;
              const transformed = (async function* () {
                if (!upstreamBody) return;
                const reader = upstreamBody.getReader();
                try {
                  for (;;) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    yield decoder.decode(value, { stream: true });
                  }
                  const tail = decoder.decode();
                  if (tail) yield tail;
                } finally {
                  try { reader.releaseLock(); } catch { /* ignore */ }
                }
              })();
              const outStream = new ReadableStream({
                async start(controller) {
                  try {
                    for await (const frame of transformSSEStream(transformed, {
                      allowed, allowUnknown: true,
                      onRepair: (info) => {
                        if (info.converted > 0) log("info", `repaired ${info.converted} native tool call(s) from assistant text`);
                        else if (info.seen > 0) log("warn", `saw ${info.seen} native tool call block(s) but repaired none`);
                      },
                    })) {
                      controller.enqueue(encoder.encode(frame));
                    }
                  } catch (e) {
                    try {
                      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: { message: e.message || String(e), type: "upstream_stream" } })}\n\n`));
                      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
                    } catch { /* ignore */ }
                  } finally {
                    try { controller.close(); } catch { /* ignore */ }
                  }
                },
              });
              return new Response(outStream, {
                status: 200,
                headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
              });

              function handleChatError(e, rk, mdl, useRest, acct) {
                if (e instanceof UpstreamError && e.kind === ErrKind.SoftRate && isModelRateLimit(e.body || "") && useRest) {
                  const resetAt = parseRateReset(e.body || "");
                  const until = resetAt ? resetAt.getTime() : Date.now() + 10 * 60 * 1000;
                  setModelRest(rk, until);
                  hostLog("system", "info", `model rest ${acct.nickname} ${mdl} until ${new Date(until).toISOString()}`);
                  const sec = Math.max(1, Math.ceil((until - Date.now()) / 1000));
                  return jsonResponse(429, { error: { message: e.body || e.message, type: "soft_rate" } }, { "retry-after": String(sec) });
                }
                hostLog("system", "warn", `chat error ${acct.nickname}: ${e.message || e}`);
                return errorResponse(e);
              }
            },
          };
        },
      },
    };
  };
}

export const WorkBuddyPanelPlugin = makePlugin({
  provider: "workbuddy",
  realm: "cn",
  name: "WorkBuddy",
  chatBase: "https://copilot.tencent.com",
  domain: "www.workbuddy.cn",
  keysUrl: "https://www.workbuddy.cn/profile/keys",
});

export const WorkBuddyAIPanelPlugin = makePlugin({
  provider: "workbuddy-ai",
  realm: "global",
  name: "WorkBuddy AI",
  chatBase: "https://www.workbuddy.ai",
  domain: "www.workbuddy.ai",
  keysUrl: "https://www.workbuddy.ai/profile/keys",
});

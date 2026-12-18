// lib/upstream/client.mjs — WorkBuddy 上游 HTTP 客户端（移植 internal/upstream/client.go 核心）。
// 负责：CN/global base 选择、token 刷新（单飞）、chat 流式/非流式、模型清单、积分/积分包、
// 每日签到、billing 域通用请求。
import { HeaderBuilder, BASES, realmOf, isGlobal } from "./headers.mjs";
import { classify, UpstreamError, ErrKind, isTransientBillingErr, parseRetryAfter } from "./errors.mjs";

const DEFAULT_TIMEOUT = 120_000;
const REFRESH_TIMEOUT = 30_000;
const MAX_EXPIRES_IN = 10 * 365 * 24 * 3600;

export class UpstreamClient {
  constructor(opts = {}) {
    this.headers = new HeaderBuilder(opts);
    this.sanitize = opts.sanitize !== false;
    this.globalEnabled = opts.globalEnabled !== false;
    this.timeout = opts.timeout || DEFAULT_TIMEOUT;
    this.fetchImpl = opts.fetch || globalThis.fetch;
    this.onAuthUpdated = opts.onAuthUpdated || (() => {});
    this.log = opts.log || (() => {});
    this._refreshInFlight = new Map();
    this.efforts = { cn: {}, global: {} };
    this.defaults = { cn: {}, global: {} };
    this.rates = { cn: {}, global: {} };
    this.billingRetryDelayMs = opts.billingRetryDelayMs ?? 2000;
    this._sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  chatBase(auth) {
    if (!this.globalEnabled) return BASES.cn.chat;
    return isGlobal(auth) ? BASES.global.chat : BASES.cn.chat;
  }

  billingBase(auth) {
    if (!this.globalEnabled) return BASES.cn.billing;
    return isGlobal(auth) ? BASES.global.billing : BASES.cn.billing;
  }

  webBase(auth) {
    if (!this.globalEnabled) return BASES.cn.web;
    return isGlobal(auth) ? BASES.global.web : BASES.cn.web;
  }

  /** 发送 JSON 请求并解信封 {code,msg,data}。HTTP 非 2xx 或 code!=0 抛 UpstreamError。 */
  async doJSON(url, { method = "GET", headers = {}, body, timeout = this.timeout } = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    try {
      const init = { method, headers, signal: ctrl.signal };
      if (body !== undefined) init.body = typeof body === "string" ? body : JSON.stringify(body);
      const resp = await this.fetchImpl(url, init);
      const text = await resp.text();
      if (resp.status >= 400) {
        const kind = classify(resp.status, text);
        const err = new UpstreamError(kind, resp.status, text.slice(0, 200), parseRetryAfter(resp.headers));
        err.body = text;
        throw err;
      }
      let env;
      try { env = JSON.parse(text); } catch {
        throw new Error(`parse failed: ${text.slice(0, 120)}`);
      }
      if (env && typeof env === "object" && "code" in env && Number(env.code) !== 0) {
        let kind = classify(resp.status, String(env.msg || ""));
        if (kind === ErrKind.None) kind = ErrKind.Client;
        const err = new UpstreamError(kind, resp.status, `code=${env.code} msg=${String(env.msg || "").slice(0, 160)}`);
        err.businessCode = env.code;
        err.body = text;
        throw err;
      }
      return env && "data" in env ? env.data : env;
    } finally {
      clearTimeout(timer);
    }
  }

  /** billing 域请求。 */
  async billingJSON(auth, method, path, body) {
    return this.doJSON(this.billingBase(auth) + path, {
      method, headers: this.headers.billing(auth), body,
    });
  }

  /** /billing/meter 族：global 先无 /v2 前缀，404 再换有 /v2；cn 单路径。 */
  async billingMeterJSON(auth, paths, method, body) {
    let lastErr;
    for (let i = 0; i < paths.length; i++) {
      try {
        return await this.billingJSON(auth, method, paths[i], body);
      } catch (e) {
        lastErr = e;
        if (!(e instanceof UpstreamError) || e.kind !== ErrKind.NotFound || i === paths.length - 1) throw e;
      }
    }
    throw lastErr;
  }

  billingMeterPaths(auth) {
    return isGlobal(auth)
      ? ["/billing/meter/get-user-resource", "/v2/billing/meter/get-user-resource"]
      : ["/v2/billing/meter/get-user-resource"];
  }

  checkinMeterPaths(auth) {
    return isGlobal(auth)
      ? ["/billing/meter/daily-checkin", "/v2/billing/meter/daily-checkin"]
      : ["/v2/billing/meter/daily-checkin"];
  }

  async retryBillingTransient(fn) {
    let err;
    for (let i = 0; i <= 2; i++) {
      if (i > 0) await this._sleep(i * this.billingRetryDelayMs);
      try { return await fn(); } catch (e) {
        err = e;
        if (!isTransientBillingErr(e)) throw e;
      }
    }
    throw err;
  }

  // ---------------- token 刷新 ----------------

  async refreshToken(auth) {
    const key = auth.uid || auth.accountId || "default";
    if (this._refreshInFlight.has(key)) return this._refreshInFlight.get(key);
    const p = this._refreshTokenOnce(auth).finally(() => this._refreshInFlight.delete(key));
    this._refreshInFlight.set(key, p);
    return p;
  }

  async _refreshTokenOnce(auth) {
    const rt = String(auth.refresh || "").trim();
    if (!rt) throw new Error("no refreshToken");
    const url = this.chatBase(auth) + "/v2/plugin/auth/token/refresh";
    const data = await this.doJSON(url, {
      method: "POST", headers: this.headers.refresh(auth), timeout: REFRESH_TIMEOUT,
    });
    const tok = data || {};
    if (!tok.accessToken) throw new Error("refresh_failed: no accessToken in response — re-login required");
    auth.access = tok.accessToken;
    if (tok.refreshToken) auth.refresh = tok.refreshToken;
    if (tok.domain) auth.domain = tok.domain;
    if (typeof tok.expiresIn === "number" && tok.expiresIn > 0 && tok.expiresIn < MAX_EXPIRES_IN) {
      auth.expires = Math.floor(Date.now() / 1000) + tok.expiresIn;
    }
    await this.onAuthUpdated(auth);
    return auth;
  }

  /** 需要时刷新（提前 10 分钟）。 */
  async ensureFresh(auth) {
    const now = Math.floor(Date.now() / 1000);
    const exp = Number(auth.expires || 0);
    if (exp > 0 && exp - now < 600 && auth.refresh) {
      try { await this.refreshToken(auth); } catch (e) { this.log("refresh failed:", e.message); }
    }
    return auth;
  }

  // ---------------- chat ----------------

  /**
   * 发 chat 请求。bodyObj 已按 prepareBodyObject 处理（或原始对象，由调用方决定）。
   * 返回 {status, ok, headers, stream, text()} —— ok=false 时 body 为上游原文。
   */
  async chatRequest(auth, bodyStr, meta = {}, { signal } = {}) {
    const url = this.chatBase(auth) + "/v2/chat/completions";
    const post = async () => {
      const headers = this.headers.chat(auth, meta, meta.clientIP || "");
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), this.timeout);
      try {
        return await this.fetchImpl(url, { method: "POST", headers, body: bodyStr, signal: signal || ctrl.signal });
      } finally {
        clearTimeout(timer);
      }
    };
    let resp = await post();
    if (resp.status === 401 && auth.refresh) {
      // 上游（APISIX 前门）提前拒绝了 access token：用 refresh token 换新后重发一次；
      // 刷新失败或重发仍 401 则保留 401 交给上层返回（让 magpie 标记 sign-in / 换号）。
      try {
        await this.refreshToken(auth);
        resp = await post();
      } catch (e) {
        this.log("401 reissue failed:", e?.message || String(e));
      }
    }
    if (resp.status >= 400) {
      const raw = await resp.text();
      const kind = classify(resp.status, raw);
      const err = new UpstreamError(kind, resp.status, raw.slice(0, 200), parseRetryAfter(resp.headers));
      err.body = raw;
      throw err;
    }
    return resp;
  }

  // ---------------- 模型 ----------------

  async fetchV3Config(auth, ua) {
    const url = this.chatBase(auth) + "/v3/config";
    const headers = this.headers.v3Config(auth, ua);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeout);
    try {
      const resp = await this.fetchImpl(url, { headers, signal: ctrl.signal });
      const text = await resp.text();
      if (resp.status !== 200) throw new Error(`v3/config status ${resp.status}: ${text.slice(0, 120)}`);
      let env;
      try { env = JSON.parse(text); } catch { throw new Error("v3/config parse: " + text.slice(0, 120)); }
      if (Number(env.code) !== 0) throw new Error(`v3/config code=${env.code}`);
      return env.data || {};
    } finally { clearTimeout(timer); }
  }

  async fetchEnterpriseModels(auth) {
    const url = this.chatBase(auth) + "/console/enterprises/personal/models";
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeout);
    try {
      const resp = await this.fetchImpl(url, { headers: this.headers.modelsList(auth), signal: ctrl.signal });
      const text = await resp.text();
      if (resp.status !== 200) throw new Error(`models api status ${resp.status}: ${text.slice(0, 120)}`);
      const env = JSON.parse(text);
      if (Number(env.code) !== 0) throw new Error(`models api code=${env.code}`);
      const data = env.data || {};
      const models = data.models || [];
      const agents = data.agents || [];
      const cli = agents.find((a) => a.name === "cli");
      const cliIDs = cli?.models || [];
      if (!cliIDs.length) throw new Error("no cli agent models found");
      const map = new Map();
      for (const m of models) if (!nonChatModel(m.id, m.maxOutputTokens, m.tags)) map.set(m.id, m);
      const out = [];
      for (const id of cliIDs) {
        const m = map.get(id);
        if (m && !m.disabled) out.push(dynModelInfo(m));
      }
      if (!out.length) throw new Error("models api returned empty list");
      return out;
    } finally { clearTimeout(timer); }
  }

  /** 动态模型清单：v3/config（主）+ 企业端点（补缺）并集；同时刷新 efforts/rates 缓存。 */
  async fetchModels(auth) {
    const realm = realmOf(auth);
    const [v3r, entr] = await Promise.allSettled([
      this.fetchV3Config(auth, "CodeBuddyIDE/4.12.0 CodeBuddy/4.12.0"),
      this.fetchEnterpriseModels(auth),
    ]);
    if (v3r.status === "rejected" && entr.status === "rejected") throw entr.reason || v3r.reason;
    const primary = [];
    if (v3r.status === "fulfilled") {
      const data = v3r.value;
      for (const m of data.models || []) {
        if (!m || !String(m.id || "").trim()) continue;
        if (nonChatModel(m.id, m.maxOutputTokens, m.tags)) continue;
        primary.push(dynModelInfo(m));
      }
      // 试用横幅模型
      const banners = data.productFeaturesConfig?.ModelTrialBanner?.banners || [];
      const byId = new Map(primary.map((m) => [m.id, m]));
      for (const b of banners) {
        const id = String(b?.modelId || "").trim();
        if (!id || byId.has(id)) continue;
        const base = b.targetModelId ? byId.get(b.targetModelId) : null;
        const mi = base ? { ...base, id, credits: "", tags: [] } : { id, credits: "", tags: [] };
        primary.push(mi); byId.set(id, mi);
      }
    }
    const secondary = entr.status === "fulfilled" ? entr.value : [];
    const seen = new Set(), out = [];
    for (const m of [...primary, ...secondary]) {
      if (!m.id || seen.has(m.id)) continue;
      seen.add(m.id); out.push(m);
    }
    if (!out.length) throw new Error("models api returned empty list");
    this._storeModels(realm, out);
    return out;
  }

  _storeModels(realm, infos) {
    const eff = {}, defs = {}, rates = {};
    for (const m of infos) {
      if (m.efforts?.length) eff[m.id] = m.efforts;
      if (m.defaultEffort) defs[m.id] = m.defaultEffort;
      const rate = normalizeModelRate(m.promoCredits || m.credits || "");
      if (rate) rates[m.id] = rate;
    }
    this.efforts[realm] = eff;
    this.defaults[realm] = defs;
    this.rates[realm] = rates;
  }

  effortsSnapshot(realm) {
    const e = this.efforts[realm] || {};
    return Object.keys(e).length ? e : null;
  }

  defaultsSnapshot(realm) {
    return this.defaults[realm] || {};
  }

  // ---------------- 积分 / 积分包 ----------------

  async creditPackages(auth) {
    const now = new Date();
    const fmt = (d) => d.toISOString().slice(0, 19).replace("T", " ");
    const far = new Date(now.getTime() + 365 * 101 * 24 * 3600 * 1000);
    const body = {
      PageNumber: 1, PageSize: 100, ProductCode: "p_tcaca", Status: [0, 3],
      PackageEndTimeRangeBegin: fmt(now), PackageEndTimeRangeEnd: fmt(far),
    };
    const data = await this.billingMeterJSON(auth, this.billingMeterPaths(auth), "POST", body);
    const accts = data?.Response?.Data?.Accounts || [];
    const out = [];
    let sumRemain = 0, sumSize = 0;
    for (const p of accts) {
      const cp = {
        name: p.PackageName || "", packageCode: p.PackageCode || "",
        subProductCode: p.SubProductCode || "", subProductName: p.SubProductName || "",
      };
      let endStr = p.ExpiredTime || p.PackageEndTime || p.CycleEndTime || "";
      const end = packageEffectiveEnd(p.DeductionEndTime, p.ExpiredTime, p.PackageEndTime, p.CycleEndTime);
      if (end) { cp.endTime = end.toISOString(); cp.expiresAt = end.getTime(); }
      else cp.endTime = endStr;
      if (p.CreateTime > 0) cp.createdAt = new Date(p.CreateTime).toISOString();
      const ru = packageRemainUsed(p);
      cp.remain = ru.remain; cp.used = ru.used; cp.size = ru.size;
      cp.cycle = p.CycleCapacitySize > 0;
      sumRemain += cp.remain; sumSize += cp.size;
      out.push(cp);
    }
    out.sort((a, b) => b.size - a.size);
    return { packages: out, remain: sumRemain, size: sumSize };
  }

  /** 余额快照：remain/total/expiring/earliestAt/earliestRemaining/buckets。 */
  async userResourceSnapshot(auth, soonMs = 0) {
    if (auth.enterpriseId) return this._enterpriseResource(auth, soonMs);
    const now = new Date();
    const fmt = (d) => d.toISOString().slice(0, 19).replace("T", " ");
    const far = new Date(now.getTime() + 365 * 101 * 24 * 3600 * 1000);
    const body = {
      PageNumber: 1, PageSize: 100, ProductCode: "p_tcaca", Status: [0, 3],
      PackageEndTimeRangeBegin: fmt(now), PackageEndTimeRangeEnd: fmt(far),
    };
    const data = await this.retryBillingTransient(() =>
      this.billingMeterJSON(auth, this.billingMeterPaths(auth), "POST", body));
    const accts = data?.Response?.Data?.Accounts || [];
    let remain = 0, total = 0, expiring = 0;
    let earliestAt = null, earliestRemaining = 0;
    const byDate = new Map();
    for (const p of accts) {
      const ru = packageRemainUsed(p);
      let r = ru.remain, size = ru.size;
      if (r < 0) r = 0;
      if (size < r) size = r;
      remain += r; total += size;
      if (r <= 0) continue;
      const end = packageEffectiveEnd(p.DeductionEndTime, p.ExpiredTime, p.PackageEndTime, p.CycleEndTime);
      if (!end || end.getTime() <= now.getTime()) continue;
      if (!earliestAt || end < earliestAt) earliestAt = end;
      const day = new Date(end.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
      const b = byDate.get(day) || { date: day, expiresAt: end, remain: 0 };
      if (end < b.expiresAt) b.expiresAt = end;
      b.remain += r;
      byDate.set(day, b);
      if (soonMs > 0 && end.getTime() <= now.getTime() + soonMs) expiring += r;
    }
    const buckets = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
    if (buckets.length) earliestRemaining = buckets[0].remain;
    return { remain, total, expiring, earliestAt, earliestRemaining, buckets };
  }

  async _enterpriseResource(auth, soonMs = 0) {
    const data = await this.retryBillingTransient(() =>
      this.billingJSON(auth, "POST", "/v2/billing/meter/get-enterprise-user-usage", {}));
    const limit = Number(data?.limitNum ?? data?.limit_num ?? 0);
    const used = Number(data?.credit ?? data?.used_num ?? 0);
    if (limit < 0) return { remain: 1 << 40, total: -1, expiring: 0, earliestAt: null, earliestRemaining: 0, buckets: [], unlimited: true };
    let usedInt = Math.trunc(used);
    if (used - usedInt >= 0.5) usedInt++;
    const remain = Math.max(0, limit - usedInt);
    let end = parsePackageEnd(data?.cycleEndTime) || parsePackageEnd(data?.cycleResetTime);
    const now = Date.now();
    let earliestAt = null, earliestRemaining = 0, expiring = 0, buckets = [];
    if (end && remain > 0 && end.getTime() > now) {
      earliestAt = end; earliestRemaining = remain;
      if (soonMs > 0 && end.getTime() <= now + soonMs) expiring = remain;
      buckets = [{ date: new Date(end.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10), expiresAt: end, remain }];
    }
    return { remain, total: limit, expiring, earliestAt, earliestRemaining, buckets };
  }

  async dailyCheckin(auth) {
    return this.retryBillingTransient(() =>
      this.billingMeterJSON(auth, this.checkinMeterPaths(auth), "POST", {}));
  }

  // ---------------- 登录（设备授权） ----------------

  async loginStart(realm) {
    const base = realm === "global" ? BASES.global.chat : BASES.cn.chat;
    const origin = realm === "global" ? BASES.global.origin : BASES.cn.origin;
    const url = base + "/v2/plugin/auth/state?platform=CLI";
    const resp = await this.fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json", "Accept": "application/json, text/plain, */*",
        "X-Requested-With": "XMLHttpRequest", "Origin": origin, "Referer": origin + "/",
        "User-Agent": "CLI/2.63.2 CodeBuddy/2.63.2",
      },
      body: JSON.stringify({}),
    });
    const text = await resp.text();
    let env;
    try { env = JSON.parse(text); } catch { throw new Error("login start parse failed: " + text.slice(0, 120)); }
    const d = env.data || {};
    return { state: d.state || d.State, authUrl: d.authUrl || d.auth_url || d.url || "", raw: d };
  }

  async loginPoll(realm, state) {
    const base = realm === "global" ? BASES.global.chat : BASES.cn.chat;
    const origin = realm === "global" ? BASES.global.origin : BASES.cn.origin;
    const hdr = {
      "Accept": "application/json, text/plain, */*", "X-Requested-With": "XMLHttpRequest",
      "Origin": origin, "Referer": origin + "/", "User-Agent": "CLI/2.63.2 CodeBuddy/2.63.2",
    };
    const tResp = await this.fetchImpl(base + "/v2/plugin/auth/token?state=" + encodeURIComponent(state), { headers: hdr });
    const tText = await tResp.text();
    let tEnv; try { tEnv = JSON.parse(tText); } catch { return { done: false }; }
    const tok = tEnv.data || {};
    if (!tok.accessToken && !tok.access_token) return { done: false, code: tEnv.code, msg: tEnv.msg };
    const aResp = await this.fetchImpl(base + "/v2/plugin/login/account?state=" + encodeURIComponent(state), { headers: hdr });
    const aText = await aResp.text();
    let aEnv = {}; try { aEnv = JSON.parse(aText); } catch { /* ignore */ }
    const acc = aEnv.data || {};
    return {
      done: true,
      access: tok.accessToken || tok.access_token,
      refresh: tok.refreshToken || tok.refresh_token || "",
      expiresIn: tok.expiresIn || tok.expires_in || 0,
      domain: tok.domain || acc.domain || "",
      uid: acc.uid || acc.userId || acc.accountId || "",
      nickname: acc.nickname || acc.name || "",
      enterpriseId: acc.enterpriseId || acc.enterprise_id || "",
      account: acc,
    };
  }
}

// ---------------- 纯函数辅助 ----------------

export function nonChatModel(id, maxOutputTokens, tags) {
  id = String(id || "").trim().toLowerCase();
  for (const p of ["nes-", "completion-", "codewise-"]) if (id.startsWith(p)) return true;
  if (typeof maxOutputTokens === "number" && maxOutputTokens > 0 && maxOutputTokens <= 256) return true;
  for (const t of tags || []) {
    if (["text-to-image", "image-to-image", "text-to-video", "image-to-video"].includes(t)) return true;
  }
  return false;
}

export function dynModelInfo(m) {
  const r = m.reasoning || {};
  return {
    id: m.id,
    name: m.name || m.id,
    contextWindow: m.maxInputTokens || 0,
    maxTokens: m.maxOutputTokens || 0,
    efforts: Array.isArray(r.supportedEfforts) ? r.supportedEfforts : [],
    defaultEffort: r.defaultEffort || r.effort || "",
    description: m.descriptionZh || "",
    credits: m.credits || "",
    tags: Array.isArray(m.tags) ? m.tags : [],
    vendor: m.vendor || "",
    isDefault: Boolean(m.isDefault),
    supportsReasoning: Boolean(m.supportsReasoning),
    supportsToolCall: Boolean(m.supportsToolCall),
    onlyReasoning: Boolean(m.onlyReasoning),
    supportsImages: Boolean(m.supportsImages),
    maxAllowedSize: m.maxAllowedSize || 0,
    canDisableThinking: Boolean(r.canDisableThinking),
    reasoningEffort: r.effort || "",
    reasoningSummary: r.summary || "",
    rate: normalizeModelRate(m.credits || ""),
  };
}

export function normalizeModelRate(raw) {
  let s = String(raw || "").trim();
  if (!s) return "";
  if (s.toLowerCase().endsWith("credits")) s = s.slice(0, -7).trim();
  if (s.toLowerCase().startsWith("x")) s = s.slice(1).trim();
  else if (s.toLowerCase().endsWith("x")) s = s.slice(0, -1).trim();
  if (!s) return "";
  const v = Number(s);
  return Number.isFinite(v) ? String(v) : raw.trim();
}

export function parsePackageEnd(raw) {
  if (!raw) return null;
  const d = new Date(String(raw).replace(" ", "T") + "+08:00");
  return Number.isNaN(d.getTime()) ? null : d;
}

export function packageEffectiveEnd(deductionEndMs, expired, packageEnd, cycleEnd) {
  if (typeof deductionEndMs === "number" && deductionEndMs > 0) return new Date(deductionEndMs);
  for (const raw of [expired, packageEnd, cycleEnd]) {
    const d = parsePackageEnd(raw);
    if (d) return d;
  }
  return null;
}

export function packageRemainUsed(a) {
  const n = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  let remain, used, size;
  if (n(a.CycleCapacitySize) > 0) {
    remain = n(a.CycleCapacityRemain); size = n(a.CycleCapacitySize);
    if (remain < 0) remain = 0;
    if (remain > size) remain = size;
    used = size - remain;
    if (n(a.CycleCapacityUsed) > used) {
      used = n(a.CycleCapacityUsed);
      if (size >= used) remain = size - used;
    }
    return { remain, used, size };
  }
  remain = n(a.CapacityRemain); used = n(a.CapacityUsed); size = n(a.CapacitySize);
  if (used === 0 && size > remain) used = size - remain;
  return { remain, used, size };
}

export { HeaderBuilder, BASES, realmOf, isGlobal };

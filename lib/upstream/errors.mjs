// lib/upstream/errors.mjs — 上游错误分类（移植 internal/upstream/client.go Classify 及辅助判定）。
// 判定顺序与 Go 版一致：11102/11158 → 402 → sessionDead → 11128/11140 → accountFault
// → 401(Auth) → 429+14018 → 429+6021 → 429 → hardMarkers → softRateMarkers → 11115 → 404 → 5xx
// → WAF403 → 11135/图片 → 内容拦截/11101 → 其余 4xx。

export const ErrKind = {
  None: "none",
  HardCredit: "hard_credit",
  SoftRate: "soft_rate",
  SessionDead: "session_dead",
  Auth: "auth",
  NotFound: "not_found",
  Server: "server",
  ContentBlocked: "content_blocked",
  BadParams: "bad_params",
  AccountFault: "account_fault",
  ChannelRefused: "channel_refused",
  ModelBlocked: "model_blocked",
  WafBlock: "waf_block",
  PromptTooLong: "prompt_too_long",
  ImageInvalid: "image_invalid",
  UpstreamBusy: "upstream_busy",
  Client: "client",
};

const hardMarkers = [
  "insufficient credit", "no credit", "credit exhausted", "credits exhausted", "out of credit",
  "quota exceeded", "quota exhaust", "payment required", "credit not enough",
  "not enough credit",
  "积分不足", "额度不足", "余额不足", "积分用完", "额度用尽", "没有积分",
];

const softRateMarkers = [
  "rate limit", "rate-limiting", "rate-limited", "too many requests", "too many",
  "usage limit", "请求过于频繁", "限流",
];

const sessionDeadMarkers = ["Offline user session not found", "12153"];
const accountFaultMarkers = ["trial not activated", "trial version is not yet activated"];
const contentBlockedMarkers = ["blocked by security policy", "unapproved channel", "illegal api invocation"];
const invalidImageMarkers = ["invalid image_url content", "invalid_image_data", "replace the image"];
const promptTooLongMarkers = ['"code":11115', '"code": 11115', '"code":"11115"', "prompt is too long"];
const alreadyCheckinMarkers = ["已签到", "already"];

const badParamsMarkerMsg = "Unmarshal chat params failed";
const badParamsMarkerCode = '"code":11101';
const accountRestrictedMsg = "request illegal";
const modelBlockCode = "11102";
const modelForbiddenCode = "11158";
const modelBlockMsgMarker = "service info not found";
const modelForbiddenMsgMarker = "is not allowed for user type";
const modelRateLimitCode = "6004";

export const ModelBlockReason = "11102 model not available";
export const ModelForbiddenReason = "11158 model not allowed for account type";

const reModelRateLimit = new RegExp(`"code"\\s*:\\s*"?${modelRateLimitCode}"?`);
const reSoftRateResetCN = /将在 (.+?) 重置/;
const reSoftRateResetEN = /reset at (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/i;

export class UpstreamError extends Error {
  constructor(kind, status, msg, retryAfterMs = 0) {
    super(`upstream ${kind} (http ${status}): ${msg}`);
    this.name = "UpstreamError";
    this.kind = kind;
    this.status = status;
    this.msg = msg;
    this.retryAfterMs = retryAfterMs;
  }
}

function lower(s) {
  return String(s || "").toLowerCase();
}

function hasBusinessCode(body, want) {
  try {
    const root = JSON.parse(body);
    const walk = (v) => {
      if (Array.isArray(v)) return v.some(walk);
      if (v && typeof v === "object") {
        if ("code" in v && String(v.code).trim() === want) return true;
        return Object.values(v).some(walk);
      }
      return false;
    };
    return walk(root);
  } catch {
    return false;
  }
}

function hasBusinessEnvelope(body) {
  return body.includes('"code":') || body.includes('"msg":');
}

function modelBlockFields(body) {
  let root;
  try { root = JSON.parse(body); } catch { return ["", ""]; }
  if (!root || typeof root !== "object") return ["", ""];
  const nodes = [root];
  if (root.error && typeof root.error === "object") nodes.push(root.error);
  let code = "", msg = "";
  for (const node of nodes) {
    for (const key of ["code", "errCode", "error_code"]) {
      if (key in node && node[key] != null && !code) code = String(node[key]).trim();
    }
    for (const key of ["msg", "message"]) {
      if (typeof node[key] === "string" && node[key] && !msg) msg = node[key].trim();
    }
  }
  return [code, msg];
}

export function isModelBlocked(status, body) {
  if ((status !== 400 && status !== 404) || !body) return false;
  const lb = lower(body);
  if (!body.includes(modelBlockCode) && !body.includes(modelForbiddenCode) &&
      !lb.includes(modelBlockMsgMarker) && !lb.includes(modelForbiddenMsgMarker)) return false;
  const [code, msg] = modelBlockFields(body);
  if (code === modelBlockCode || code === modelForbiddenCode) return true;
  const lm = lower(msg);
  return lm.includes(modelBlockMsgMarker) || lm.includes(modelForbiddenMsgMarker);
}

export function modelBlockReasonFor(body) {
  const [code, msg] = modelBlockFields(body);
  if (code === modelForbiddenCode || lower(msg).includes(modelForbiddenMsgMarker)) return ModelForbiddenReason;
  return ModelBlockReason;
}

export function isAccountRestricted(body) {
  return lower(body).includes(accountRestrictedMsg) && hasBusinessCode(body, "11140");
}

export function isChannelRefused(body) {
  return lower(body).includes(accountRestrictedMsg) && hasBusinessCode(body, "11-128");
}

export function isWafBlocked(status, body) {
  return status === 403 && !hasBusinessEnvelope(body);
}

export function isModelRateLimit(body) {
  return reModelRateLimit.test(body);
}

export function isQueueFullBody(lb) {
  return lb.includes("queue.full") || lb.includes("queue full");
}

export function isPromptTooLongStatus(status) {
  return status === 400 || status === 404 || status === 413;
}

function codeMarker(lb, code) {
  // 容 JSON 空白："code":11135 / "code": 11135 / "code":"11135"
  return new RegExp(`"code"\\s*:\\s*"?${code}"?`).test(lb);
}

/** ParseRateReset: 从限流 body 解析「将在 … 重置」墙钟时刻（固定 UTC+8）。 */
export function parseRateReset(body) {
  let m = reSoftRateResetCN.exec(body);
  if (!m) m = reSoftRateResetEN.exec(body);
  if (!m) return null;
  let ts = m[1].trim().replace(/ UTC\+8$/, "");
  const d = new Date(`${ts.replace(" ", "T")}+08:00`);
  if (Number.isNaN(d.getTime())) return null;
  return d;
}

/** ParseRetryAfter: 响应头 → 毫秒；无/非法返回 0。 */
export function parseRetryAfter(headers) {
  const get = (k) => (headers && typeof headers.get === "function" ? headers.get(k) : headers?.[k] ?? headers?.[k.toLowerCase()]);
  const sanity = 2 * 3600 * 1000;
  const cands = ["retry-after", "retry-after-ms", "x-ratelimit-reset"];
  for (const name of cands) {
    const raw = String(get(name) ?? "").trim();
    if (!raw || !/^\d+$/.test(raw) || raw.length > 16) continue;
    const n = Number(raw);
    let ms;
    if (name === "retry-after") ms = n * 1000;
    else if (name === "retry-after-ms") ms = n;
    else {
      const sec = raw.length >= 12 ? Math.floor(n / 1000) : n;
      ms = sec * 1000 - Date.now();
    }
    if (ms > 0 && ms <= sanity) return ms;
  }
  return 0;
}

export function classify(status, body) {
  body = String(body ?? "");
  if (isModelBlocked(status, body)) return ErrKind.ModelBlocked;
  if (status === 402) return ErrKind.HardCredit;
  const lb = lower(body);
  for (const m of sessionDeadMarkers) if (body.includes(m)) return ErrKind.SessionDead;
  if (isChannelRefused(body)) return ErrKind.ChannelRefused;
  if (isAccountRestricted(body)) return ErrKind.AccountFault;
  for (const m of accountFaultMarkers) if (lb.includes(lower(m)) || body.includes(m)) return ErrKind.AccountFault;
  // 上游 401（APISIX 前门拒绝 access token 的裸 HTML / JSON）→ 凭据失效，必须原样报 401
  // 让 magpie 标记 sign-in 并失败转移到下一个账号（归入 Client→400 会让 magpie 不换号）。
  if (status === 401) return ErrKind.Auth;
  if (status === 429 && hasBusinessCode(body, "14018")) return ErrKind.HardCredit;
  if ((status === 429 && hasBusinessCode(body, "6021")) || isQueueFullBody(lb)) return ErrKind.UpstreamBusy;
  if (status === 429) return ErrKind.SoftRate;
  for (const m of hardMarkers) if (lb.includes(lower(m)) || body.includes(m)) return ErrKind.HardCredit;
  for (const m of softRateMarkers) if (lb.includes(lower(m)) || body.includes(m)) return ErrKind.SoftRate;
  if (isPromptTooLongStatus(status)) {
    for (const m of promptTooLongMarkers) {
      if (body.includes(m) || (m !== lower(m) && lb.includes(lower(m)))) return ErrKind.PromptTooLong;
    }
  }
  if (status === 404) return ErrKind.NotFound;
  if (status >= 500) return ErrKind.Server;
  if (isWafBlocked(status, body)) return ErrKind.WafBlock;
  if (status === 400 && codeMarker(lb, "11135")) return ErrKind.ImageInvalid;
  if (status === 400) {
    for (const m of invalidImageMarkers) if (lb.includes(m)) return ErrKind.ImageInvalid;
  }
  if (status >= 400) {
    for (const m of contentBlockedMarkers) if (lb.includes(m)) return ErrKind.ContentBlocked;
    if (body.includes(badParamsMarkerMsg) || body.includes(badParamsMarkerCode)) return ErrKind.BadParams;
    return ErrKind.Client;
  }
  return ErrKind.None;
}

export function isAlreadyCheckin(err) {
  if (!(err instanceof UpstreamError)) return false;
  return alreadyCheckinMarkers.some((m) => err.msg.includes(m) || lower(err.msg).includes(lower(m)));
}

export function isTransientBillingErr(err) {
  if (!err) return false;
  if (err instanceof UpstreamError) return err.kind === ErrKind.Server;
  return true;
}

/** 错误类别 → 对客户端返回的 HTTP 状态（对齐 aigw2 语义；网关侧失败切换用原状态）。 */
export function statusForClass(kind) {
  switch (kind) {
    case ErrKind.HardCredit: return 402;
    case ErrKind.SoftRate: return 429;
    case ErrKind.SessionDead: return 401;
    case ErrKind.Auth: return 401;
    case ErrKind.AccountFault: return 403;
    case ErrKind.WafBlock: return 403;
    case ErrKind.ModelBlocked: return 404;
    case ErrKind.BadParams: return 400;
    case ErrKind.PromptTooLong: return 400;
    case ErrKind.ImageInvalid: return 400;
    case ErrKind.ContentBlocked: return 400;
    case ErrKind.UpstreamBusy: return 503;
    case ErrKind.Server: return 502;
    case ErrKind.NotFound: return 404;
    default: return 400;
  }
}

export const internals = {
  hasBusinessCode, hasBusinessEnvelope, modelBlockFields, lower,
  hardMarkers, softRateMarkers, sessionDeadMarkers, accountFaultMarkers,
  contentBlockedMarkers, invalidImageMarkers, promptTooLongMarkers, alreadyCheckinMarkers,
  isQueueFullBody, codeMarker,
};

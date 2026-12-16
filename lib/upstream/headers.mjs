// lib/upstream/headers.mjs — 上游请求头族（移植 internal/upstream/headers.go）。
// 出站身份：WorkBuddy 桌面端 UA 三段式、X-IDE-* 归因、X-Machine-ID/X-Session-ID 稳定派生、
// 会话头族（X-Conversation-* / X-Request-ID / X-B3-*）、企业头、设备风控头。
import { createHash, randomBytes } from "node:crypto";

export const DEFAULT_CLIENT_VERSION = "5.5.4";
export const DEFAULT_CLI_VERSION = "2.137.1";

export const BASES = {
  cn: {
    chat: "https://copilot.tencent.com",
    billing: "https://www.codebuddy.cn",
    web: "https://www.workbuddy.cn",
    origin: "https://www.codebuddy.cn",
    lang: "zh-CN",
  },
  global: {
    chat: "https://www.workbuddy.ai",
    billing: "https://www.workbuddy.ai",
    web: "https://www.workbuddy.ai",
    origin: "https://www.workbuddy.ai",
    lang: "en-US",
  },
};

export function realmOf(auth) {
  if (auth?.realm === "global" || auth?.provider === "workbuddy-ai") return "global";
  const d = String(auth?.domain || "");
  if (/workbuddy\.ai$/i.test(d)) return "global";
  return "cn";
}

export function isGlobal(auth) {
  return realmOf(auth) === "global";
}

export function sha256Hex(s, bytes) {
  const h = createHash("sha256").update(s).digest("hex");
  return bytes ? h.slice(0, bytes * 2) : h;
}

export function newHexId(bytes = 16) {
  return randomBytes(bytes).toString("hex");
}

/** 账号级稳定设备标识：sha256("wb2a:" + purpose + ":" + uid) 截 36 hex。 */
export function deriveAccountStableID(uid, purpose) {
  return sha256Hex(`wb2a:${purpose}:${uid}`, 18);
}

export function validTraceID(s) {
  return typeof s === "string" && (s.length === 16 || s.length === 32) && /^[0-9a-fA-F]+$/.test(s);
}

export class HeaderBuilder {
  constructor(opts = {}) {
    this.clientVersion = opts.clientVersion || DEFAULT_CLIENT_VERSION;
    this.cliVersion = opts.cliVersion || DEFAULT_CLI_VERSION;
    this.userAgentOverride = opts.userAgent || "";
    this.clientName = opts.clientName || "WorkBuddy";
    this.deviceToken = opts.deviceToken || "";
    this.deviceTokenFile = opts.deviceTokenFile || "";
    this.passthroughIP = Boolean(opts.passthroughIP);
  }

  base(auth, kind) {
    return BASES[realmOf(auth)][kind];
  }

  defaultUA(auth) {
    const platform = isGlobal(auth) ? "WorkBuddy AI" : "WorkBuddy";
    return `WorkBuddy/${this.clientVersion} ${platform}/${this.clientVersion} CLI/${this.cliVersion}`;
  }

  userAgent(auth) {
    return this.userAgentOverride || this.defaultUA(auth);
  }

  resolveDeviceToken(auth) {
    if (auth?.deviceToken) return auth.deviceToken;
    if (this.deviceToken) return this.deviceToken;
    return "";
  }

  /** 通用头（所有 API 共享）。 */
  common(auth) {
    const b = BASES[realmOf(auth)];
    const h = {
      "Content-Type": "application/json",
      "Accept": "application/json",
      "X-Requested-With": "XMLHttpRequest",
      "Origin": b.origin,
      "Referer": b.origin + "/",
      "User-Agent": this.userAgent(auth),
      "X-CodeBuddy-Request": "1",
      "Accept-Language": b.lang,
    };
    if (auth?.uid) {
      h["X-Machine-ID"] = deriveAccountStableID(auth.uid, "machine");
      h["X-Session-ID"] = deriveAccountStableID(auth.uid, "session");
    }
    return h;
  }

  /** chat 请求头。meta: {conversationId, conversationRequestId, traceId} */
  chat(auth, meta = {}, clientIP = "") {
    const h = this.common(auth);
    const global = isGlobal(auth);
    h["Accept"] = "application/json, text/event-stream";
    if (auth?.access) h["Authorization"] = "Bearer " + auth.access;
    else h["X-No-Authorization"] = "1";
    if (auth?.uid) h["X-User-Id"] = auth.uid;
    else h["X-No-User-Id"] = "1";
    if (!global) {
      if (auth?.enterpriseId) h["X-Enterprise-Id"] = auth.enterpriseId;
      else h["X-No-Enterprise-Id"] = "1";
      if (auth?.domain) h["X-Domain"] = auth.domain;
      else h["X-No-Department-Info"] = "1";
    } else {
      h["X-No-Enterprise-Id"] = "1";
      h["X-Domain"] = "www.workbuddy.ai";
    }
    // 用量归属
    const name = this.clientName || "WorkBuddy";
    if (name === "SaaS") {
      h["X-Product"] = "SaaS";
    } else {
      h["X-Agent-Purpose"] = "conversation";
      h["X-IDE-Name"] = name;
      h["X-IDE-Type"] = name;
      h["X-IDE-Version"] = this.clientVersion;
      h["X-Product"] = name;
    }
    if (this.passthroughIP && clientIP) {
      h["X-Forwarded-For"] = clientIP;
      h["X-Real-IP"] = clientIP;
      h["X-Client-IP"] = clientIP;
    }
    const dt = this.resolveDeviceToken(auth);
    if (dt) h["X-Device-Token"] = dt;
    // 会话头族
    const convReqID = meta.conversationRequestId || newHexId();
    const messageID = newHexId();
    const convID = meta.conversationId || newHexId();
    h["X-Conversation-ID"] = convID;
    h["X-Conversation-Request-ID"] = convReqID;
    h["X-Conversation-Message-ID"] = messageID;
    h["X-Request-ID"] = messageID;
    h["X-Root-Request-ID"] = convReqID;
    h["X-Trace-ID"] = meta.traceId || convReqID;
    const b3 = validTraceID(convReqID) ? convReqID : messageID;
    h["X-B3-TraceId"] = b3;
    h["X-B3-SpanId"] = messageID.slice(0, 16);
    h["X-B3-Sampled"] = "1";
    return h;
  }

  /** billing 域请求头。 */
  billing(auth) {
    const b = BASES[realmOf(auth)];
    const h = {
      "Authorization": "Bearer " + (auth?.access || ""),
      "Accept": "application/json",
      "Content-Type": "application/json",
      "X-CodeBuddy-Request": "1",
      "Accept-Language": b.lang,
    };
    if (this.userAgentOverride) h["User-Agent"] = this.userAgentOverride;
    else if (this.clientName !== "SaaS") h["User-Agent"] = "WorkBuddy/" + this.clientVersion;
    if (auth?.uid) h["X-User-Id"] = auth.uid;
    if (auth?.enterpriseId) {
      h["X-Enterprise-Id"] = auth.enterpriseId;
      h["X-Tenant-Id"] = auth.enterpriseId;
    }
    if (auth?.domain) h["X-Domain"] = auth.domain;
    const dt = this.resolveDeviceToken(auth);
    if (dt) h["X-Device-Token"] = dt;
    if (auth?.uid) {
      h["X-Machine-ID"] = deriveAccountStableID(auth.uid, "machine");
      h["X-Session-ID"] = deriveAccountStableID(auth.uid, "session");
    }
    return h;
  }

  /** refresh 端点专属头（X-Refresh-Token 只允许出现在这里）。 */
  refresh(auth) {
    const h = this.common(auth);
    h["X-Refresh-Token"] = auth?.refresh || "";
    if (auth?.enterpriseId) h["X-Enterprise-Id"] = auth.enterpriseId;
    h["X-Auth-Refresh-Source"] = "plugin";
    return h;
  }

  /** /v3/config 模型目录头（UA 敏感：必须带 CodeBuddy/CodeBuddyIDE 版本）。 */
  v3Config(auth, ua) {
    const b = BASES[realmOf(auth)];
    let domain = String(auth?.domain || "").replace(/^https?:\/\//, "").replace(/\/$/, "");
    if (!domain) {
      try { domain = new URL(b.chat).host; } catch { domain = "copilot.tencent.com"; }
    }
    const h = {
      "Accept": "application/json, text/plain, */*",
      "X-Requested-With": "XMLHttpRequest",
      "Authorization": "Bearer " + (auth?.access || ""),
      "X-Domain": domain,
      "X-Product": "SaaS",
      "User-Agent": ua || "CodeBuddyIDE/4.12.0 CodeBuddy/4.12.0",
      "X-CodeBuddy-Request": "1",
    };
    if (auth?.uid) h["X-User-Id"] = auth.uid;
    return h;
  }

  /** 企业模型目录头（GET /console/enterprises/personal/models）。 */
  modelsList(auth) {
    const h = this.common(auth);
    h["Authorization"] = "Bearer " + (auth?.access || "");
    return h;
  }
}

export const internals = { BASES, sha256Hex, newHexId };

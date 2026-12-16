// lib/upstream/dsml.mjs — 上游正文里的「模型原生工具调用标记」修复层。
// 移植 internal/upstream/dsml.go：在出站响应（流式/非流式）里识别 DeepSeek 的 DSML 标记
// 并还原为标准 tool_calls / delta.tool_calls。绝不吞字节：拿不准一律原文回吐。

export const markupPipe = "\uFF5C\uFF5C";
export const markupOpen = `<${markupPipe}DSML${markupPipe} calls>`;
export const markupClose = `</${markupPipe}DSML${markupPipe} calls>`;
export const markupInvokeClose = `</${markupPipe}DSML${markupPipe} invoke>`;
export const markupParamClose = `</${markupPipe}DSML${markupPipe} parameter>`;
export const markupMaxBlockBytes = 256 * 1024;

const tagPrefix = "<" + markupPipe + "DSML" + markupPipe;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const markupInvokeRe = new RegExp(`${escapeRe(tagPrefix)}\\s+invoke\\s+name="([^"]*)"\\s*>`);
const markupParamRe = new RegExp(`${escapeRe(tagPrefix)}\\s+parameter\\s+name="([^"]*)"(?:\\s+string="(true|false)")?\\s*>`);
const markupToolNameRe = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,63}$/;

function markupStartCandidate(s) {
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== "<") continue;
    const rest = s.slice(i);
    if (rest.length >= markupOpen.length) {
      if (rest.startsWith(markupOpen)) return i;
      continue;
    }
    if (markupOpen.startsWith(rest)) return i;
  }
  return -1;
}

function parseMarkupParams(body) {
  const args = {};
  let pos = 0;
  while (pos < body.length) {
    const rest = body.slice(pos);
    const m = markupParamRe.exec(rest);
    if (!m) break;
    if (rest.slice(0, m.index).trim() !== "") return [null, false];
    const name = m[1];
    const isString = m[2] === "true";
    const valStart = pos + m.index + m[0].length;
    const end = body.indexOf(markupParamClose, valStart);
    if (end < 0) return [null, false];
    const raw = body.slice(valStart, end);
    pos = end + markupParamClose.length;
    if (isString) args[name] = raw;
    else {
      try { args[name] = JSON.parse(raw.trim()); } catch { args[name] = raw; }
    }
  }
  if (body.slice(pos).trim() !== "") return [null, false];
  return [JSON.stringify(args), true];
}

function parseMarkupBlock(inner, allowed) {
  const strict = allowed && allowed.size > 0;
  const out = [];
  let pos = 0;
  while (pos < inner.length) {
    const rest = inner.slice(pos);
    const m = markupInvokeRe.exec(rest);
    if (!m) break;
    if (rest.slice(0, m.index).trim() !== "") return [null, false];
    const name = m[1];
    const bodyStart = pos + m.index + m[0].length;
    const end = inner.indexOf(markupInvokeClose, bodyStart);
    if (end < 0) return [null, false];
    const body = inner.slice(bodyStart, end);
    pos = end + markupInvokeClose.length;
    const [args, ok] = parseMarkupParams(body);
    if (!ok) return [null, false];
    if (strict) {
      if (!allowed.has(name)) return [null, false];
    } else if (!markupToolNameRe.test(name)) return [null, false];
    out.push({ name, arguments: args });
  }
  if (out.length === 0) return [null, false];
  if (inner.slice(pos).trim() !== "") return [null, false];
  return [out, true];
}

export class MarkupRepair {
  constructor(allowed, allowUnknown) {
    this.allowed = allowed || null;
    this.allowUnknown = Boolean(allowUnknown);
    this.hold = "";
    this.inBlock = false;
    this.seen = 0;
    this.rejected = 0;
    this.converted = 0;
  }
  enabled() {
    return (this.allowed && this.allowed.size > 0) || this.allowUnknown;
  }
  /** 吃进一段正文增量，返回 [透出正文, 还原的调用[]]。 */
  feed(text) {
    if (!this.enabled()) return [text, []];
    let s = this.hold + text;
    this.hold = "";
    let emit = "";
    const calls = [];
    for (;;) {
      if (!this.inBlock) {
        const i = markupStartCandidate(s);
        if (i < 0) { emit += s; break; }
        if (s.length - i < markupOpen.length) {
          emit += s.slice(0, i);
          this.hold = s.slice(i);
          break;
        }
        emit += s.slice(0, i);
        s = s.slice(i + markupOpen.length);
        this.inBlock = true;
        continue;
      }
      const k = s.indexOf(markupClose);
      if (k < 0) {
        if (s.length > markupMaxBlockBytes) {
          emit += markupOpen + s;
          this.inBlock = false;
          break;
        }
        this.hold = s;
        break;
      }
      const inner = s.slice(0, k);
      s = s.slice(k + markupClose.length);
      this.inBlock = false;
      this.seen++;
      const [got, ok] = parseMarkupBlock(inner, this.allowed);
      if (ok) {
        calls.push(...got);
        this.converted += got.length;
        continue;
      }
      this.rejected++;
      emit += markupOpen + inner + markupClose;
    }
    return [emit, calls];
  }
  flush() {
    if (!this.enabled()) return "";
    let out = this.hold;
    if (this.inBlock) out = markupOpen + this.hold;
    this.hold = "";
    this.inBlock = false;
    return out;
  }
}

export function newMarkupRepair(allowed, allowUnknown) {
  return new MarkupRepair(allowed, allowUnknown);
}

/** 从客户端请求体收集工具名集合（本请求声明 + 历史 tool_calls/function_call）。 */
export function toolNameAllowlist(body) {
  let req;
  try { req = JSON.parse(typeof body === "string" ? body : JSON.stringify(body)); } catch { return null; }
  const names = new Set();
  for (const t of req.tools || []) {
    if (t?.function?.name) names.add(t.function.name);
    else if (t?.name) names.add(t.name);
  }
  for (const f of req.functions || []) if (f?.name) names.add(f.name);
  for (const m of req.messages || []) {
    for (const tc of m?.tool_calls || []) if (tc?.function?.name) names.add(tc.function.name);
    if (m?.function_call?.name) names.add(m.function_call.name);
  }
  return names.size ? names : null;
}

function markupCallID(idx) {
  return `call_${Date.now()}${Math.floor(Math.random() * 1000)}_${idx}`;
}

export function markupMessageToolCalls(calls) {
  return calls.map((c, i) => ({
    id: markupCallID(i),
    type: "function",
    function: { name: c.name, arguments: c.arguments },
  }));
}

export function markupToolCalls(calls, base) {
  return calls.map((c, i) => ({
    index: base + i,
    id: markupCallID(base + i),
    type: "function",
    function: { name: c.name, arguments: c.arguments },
  }));
}

/** 非流式聚合响应里把正文中的标记还原为 tool_calls（仅在无结构化 tool_calls 且 finish_reason=stop 时）。 */
export function repairAggregatedResponse(resp, allowed, allowUnknown) {
  const r = new MarkupRepair(allowed, allowUnknown);
  if (!r.enabled()) return r;
  const choices = resp?.choices;
  if (!Array.isArray(choices)) return r;
  for (const c of choices) {
    if (!c || typeof c !== "object") continue;
    const msg = c.message;
    if (!msg || typeof msg !== "object") continue;
    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) continue;
    if (c.finish_reason !== "stop") continue;
    const text = typeof msg.content === "string" ? msg.content : "";
    if (!text || !text.includes(markupPipe)) continue;
    const [emit0, calls] = r.feed(text);
    const emit = emit0 + r.flush();
    if (calls.length === 0) continue;
    msg.content = emit;
    msg.tool_calls = markupMessageToolCalls(calls);
    c.finish_reason = "tool_calls";
  }
  return r;
}

export const internals = { parseMarkupBlock, parseMarkupParams, markupStartCandidate };

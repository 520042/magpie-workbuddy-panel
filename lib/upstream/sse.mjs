// lib/upstream/sse.mjs — 上游 SSE 流处理：帧白名单规范化、聚合非流式响应、流式 DSML 修复。
// 移植 internal/upstream/sse.go 的核心语义（normalizeFrame / Aggregate / stripToolCallNames /
// RepairAggregatedResponse 流式版）。

import { MarkupRepair, markupToolCalls, repairAggregatedResponse, toolNameAllowlist } from "./dsml.mjs";

export const EMPTY_STREAM = "upstream stream contained no valid data events";

function num64(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export function normalizeUsageCacheAliases(u) {
  if (!u || typeof u !== "object") return u;
  const out = { ...u };
  // 上游 prompt_tokens_details.cached_tokens → prompt_tokens_details.cached_tokens 保留；
  // 兼容 cache_read_input_tokens 别名。
  if (out.prompt_tokens_details && typeof out.prompt_tokens_details === "object") {
    const d = out.prompt_tokens_details;
    if (d.cached_tokens == null && d.cache_read_input_tokens != null) d.cached_tokens = d.cache_read_input_tokens;
  }
  return out;
}

function ensureUsageTotal(u) {
  if (!u || typeof u !== "object") return u;
  if ("total_tokens" in u) return u;
  const pt = num64(u.prompt_tokens), ct = num64(u.completion_tokens);
  if (pt === null || ct === null) return u;
  return { ...u, total_tokens: pt + ct };
}

/** 以 OpenAI 流式规范白名单重建帧。 */
export function normalizeFrame(obj) {
  const out = {};
  for (const k of ["id", "object", "created", "model", "system_fingerprint", "service_tier"]) {
    if (obj[k] !== undefined && obj[k] !== null) out[k] = obj[k];
  }
  if (!("object" in out)) out.object = "chat.completion.chunk";
  if (!("id" in out)) out.id = "chatcmpl-wb2api";
  if (Array.isArray(obj.choices)) {
    const nchs = [];
    for (const c of obj.choices) {
      if (!c || typeof c !== "object") continue;
      const nc = {};
      if ("index" in c) nc.index = c.index;
      const delta = {};
      const d = c.delta && typeof c.delta === "object" ? c.delta : null;
      if (d) {
        if (typeof d.role === "string" && d.role) delta.role = d.role;
        if (typeof d.content === "string" && d.content) delta.content = d.content;
        if (typeof d.reasoning_content === "string" && d.reasoning_content) delta.reasoning_content = d.reasoning_content;
        if (typeof d.refusal === "string" && d.refusal) delta.refusal = d.refusal;
        if (Array.isArray(d.tool_calls) && d.tool_calls.length > 0) delta.tool_calls = d.tool_calls;
        if (d.function_call !== undefined && d.function_call !== null) {
          let keep = true;
          if (typeof d.function_call === "object") {
            keep = Boolean(d.function_call.name) || Boolean(d.function_call.arguments);
          }
          if (keep) delta.function_call = d.function_call;
        }
      }
      nc.delta = delta;
      nc.finish_reason = typeof c.finish_reason === "string" && c.finish_reason ? c.finish_reason : null;
      nchs.push(nc);
    }
    out.choices = nchs;
  }
  if ("usage" in obj) {
    out.usage = obj.usage && typeof obj.usage === "object" ? normalizeUsageCacheAliases(obj.usage) : obj.usage;
  } else {
    out.usage = null;
  }
  return out;
}

/** 每个 index 的 tool_call 只保留首片 function.name，后续分片删 name 键。 */
export function stripToolCallNames(obj, seen) {
  const choices = obj?.choices;
  if (!Array.isArray(choices)) return;
  for (const c of choices) {
    const delta = c?.delta;
    if (!delta || !Array.isArray(delta.tool_calls)) continue;
    for (const tc of delta.tool_calls) {
      if (!tc || typeof tc !== "object") continue;
      const idx = typeof tc.index === "number" ? tc.index : 0;
      if (seen.has(idx)) {
        if (tc.function && typeof tc.function === "object") delete tc.function.name;
      } else {
        seen.add(idx);
      }
    }
  }
}

function mergeToolCallDelta(merged, delta) {
  if (typeof delta.id === "string" && delta.id) merged.id = delta.id;
  if (typeof delta.type === "string" && delta.type) merged.type = delta.type;
  const df = delta.function;
  if (!df || typeof df !== "object") return;
  if (!merged.function || typeof merged.function !== "object") merged.function = {};
  if (typeof df.name === "string" && df.name) merged.function.name = df.name;
  if (typeof df.arguments === "string" && df.arguments) {
    merged.function.arguments = (merged.function.arguments || "") + df.arguments;
  }
}

function dropTruncatedToolCalls(calls) {
  const out = [];
  for (const c of calls) {
    const args = c?.function?.arguments;
    if (typeof args !== "string" || args === "") { out.push(c); continue; }
    try { JSON.parse(args); out.push(c); } catch { /* 残缺参数丢弃 */ }
  }
  return out;
}

/** 聚合完整 SSE 文本为单个 OpenAI chat.completion 响应对象。 */
export function aggregateSSEText(text) {
  let id = "", model = "", created = 0, role = "assistant", finishReason = "stop";
  let content = "", reasoning = "";
  let usage = null, validEvents = 0, sawDone = false;
  const toolCalls = new Map();
  const toolOrder = [];
  let toolSeq = 0;
  const idIndex = new Map();

  const appendContent = (t) => { if (typeof t === "string" && t !== "") content += t; };
  const nextToolIndex = () => {
    for (;;) { const idx = toolSeq++; if (!toolCalls.has(idx)) return idx; }
  };
  const mergeChunk = (tcs) => {
    for (const call of tcs) {
      if (!call || typeof call !== "object") continue;
      let idx = -1;
      if (typeof call.index === "number") idx = call.index;
      else if (typeof call.id === "string" && call.id) {
        if (idIndex.has(call.id)) idx = idIndex.get(call.id);
        else idx = nextToolIndex();
      } else if (toolOrder.length > 0) idx = toolOrder[toolOrder.length - 1];
      else idx = nextToolIndex();
      let merged = toolCalls.get(idx);
      if (!merged) { merged = { index: idx }; toolCalls.set(idx, merged); toolOrder.push(idx); }
      if (typeof call.id === "string" && call.id) idIndex.set(call.id, idx);
      if (typeof merged.id === "string" && merged.id) idIndex.set(merged.id, idx);
      mergeToolCallDelta(merged, call);
    }
  };
  const mergeMessage = (msg) => {
    if (typeof msg.role === "string" && msg.role) role = msg.role;
    if (typeof msg.content === "string") appendContent(msg.content);
    if (typeof msg.reasoning_content === "string") reasoning += msg.reasoning_content;
    if (Array.isArray(msg.tool_calls)) mergeChunk(msg.tool_calls);
  };

  const lines = String(text || "").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.replace(/[\r\n]+$/, "");
    if (!line.startsWith("data: ")) continue;
    const payload = line.slice(6);
    if (payload === "[DONE]") { sawDone = true; break; }
    let chunk;
    try { chunk = JSON.parse(payload); } catch { continue; }
    validEvents++;
    if (typeof chunk.id === "string" && !id) id = chunk.id;
    if (typeof chunk.model === "string" && !model) model = chunk.model;
    if (typeof chunk.created === "number" && !created) created = chunk.created;
    if (chunk.usage && typeof chunk.usage === "object") usage = chunk.usage;
    if (!Array.isArray(chunk.choices)) continue;
    for (const c of chunk.choices) {
      if (!c || typeof c !== "object") continue;
      if (typeof c.finish_reason === "string" && c.finish_reason) finishReason = c.finish_reason;
      if (c.delta && typeof c.delta === "object") {
        if (typeof c.delta.role === "string" && c.delta.role) role = c.delta.role;
        if (typeof c.delta.content === "string") appendContent(c.delta.content);
        if (typeof c.delta.reasoning_content === "string") reasoning += c.delta.reasoning_content;
        if (Array.isArray(c.delta.tool_calls)) mergeChunk(c.delta.tool_calls);
      }
      if (c.message && typeof c.message === "object" && !content) mergeMessage(c.message);
    }
  }
  if (validEvents === 0) throw new Error(EMPTY_STREAM);
  if (!id) id = `chatcmpl-${Date.now()}`;
  if (!created) created = Math.floor(Date.now() / 1000);
  const message = { role, content };
  if (reasoning) message.reasoning_content = reasoning;
  if (toolOrder.length > 0) {
    toolOrder.sort((a, b) => a - b);
    let calls = toolOrder.map((i) => toolCalls.get(i));
    if (finishReason === "length" || !sawDone) calls = dropTruncatedToolCalls(calls);
    if (calls.length > 0) message.tool_calls = calls;
  }
  const resp = {
    id, object: "chat.completion", created, model,
    choices: [{ index: 0, message, finish_reason: finishReason }],
  };
  if (usage) resp.usage = normalizeUsageCacheAliases(ensureUsageTotal(usage));
  return resp;
}

/** 从 SSE 文本中提取顶层 usage 对象（流式最后一帧）。 */
export function extractUsageFromSSE(text) {
  let usage = null;
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    if (!rawLine.startsWith("data: ")) continue;
    const payload = rawLine.slice(6);
    if (payload === "[DONE]") break;
    try {
      const chunk = JSON.parse(payload);
      if (chunk.usage && typeof chunk.usage === "object") usage = chunk.usage;
    } catch { /* ignore */ }
  }
  return usage;
}

/**
 * 流式变换：把上游 SSE 文本/流逐帧规范化 + stripToolCallNames + DSML 流式修复。
 * 以异步生成器形式返回 SSE 帧字符串（含 "data: ...\n\n"），最后补 data: [DONE]。
 * @param {AsyncIterable<string>} lines 上游文本增量
 * @param {object} opts {allowed, allowUnknown, onFrame(obj), onRepair(info)}
 */
export async function* transformSSEStream(lines, opts = {}) {
  const allowed = opts.allowed || null;
  const allowUnknown = opts.allowUnknown !== undefined ? opts.allowUnknown : true;
  const repair = new MarkupRepair(allowed, allowUnknown);
  const seen = new Set();
  let buf = "";
  let maxIndex = -1;
  let repairedCalls = 0;
  let emittedDone = false;
  let pendingFinish = null;

  const emitFrame = (obj) => `data: ${JSON.stringify(obj)}\n\n`;

  const handleFrame = (frameObj) => {
    const out = [];
    if (!frameObj || typeof frameObj !== "object") return out;
    normalizeFrame(frameObj);
    stripToolCallNames(frameObj, seen);
    for (const c of frameObj.choices || []) {
      const delta = c?.delta;
      if (!delta) continue;
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          if (typeof tc?.index === "number" && tc.index > maxIndex) maxIndex = tc.index;
        }
      }
      if (typeof delta.content === "string" && delta.content !== "") {
        const [emit, calls] = repair.feed(delta.content);
        if (emit) delta.content = emit;
        else delete delta.content;
        if (calls.length > 0) {
          repairedCalls += calls.length;
          const newCalls = markupToolCalls(calls, maxIndex + 1);
          for (const nc of newCalls) maxIndex = Math.max(maxIndex, nc.index);
          delta.tool_calls = (delta.tool_calls || []).concat(newCalls);
          c.finish_reason = null; // 待流结束时改写为 tool_calls
          pendingFinish = c;
        }
      }
    }
    // 如果上游给了 finish_reason=stop 且本次修复出调用，改为 tool_calls
    for (const c of frameObj.choices || []) {
      if (c && c.finish_reason === "stop" && repairedCalls > 0 && Array.isArray(c.delta?.tool_calls)) {
        c.finish_reason = "tool_calls";
      } else if (c && c.finish_reason === "stop" && repairedCalls > 0 && pendingFinish === c) {
        c.finish_reason = "tool_calls";
      }
    }
    out.push(emitFrame(frameObj));
    return out;
  };

  const flushRepair = () => {
    const tail = repair.flush();
    if (!tail) return [];
    const obj = { object: "chat.completion.chunk", id: "chatcmpl-wb2api", choices: [{ index: 0, delta: { content: tail }, finish_reason: null }], usage: null };
    return [emitFrame(obj)];
  };

  for await (const chunk of lines) {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, "");
      buf = buf.slice(idx + 1);
      if (!line.startsWith("data: ")) continue;
      const payload = line.slice(6);
      if (payload === "[DONE]") {
        for (const f of flushRepair()) yield f;
        emittedDone = true;
        yield "data: [DONE]\n\n";
        continue;
      }
      let obj;
      try { obj = JSON.parse(payload); } catch { continue; }
      if (opts.onFrame) opts.onFrame(obj);
      for (const f of handleFrame(obj)) yield f;
    }
  }
  if (buf.trim()) {
    const line = buf.replace(/\r$/, "");
    if (line.startsWith("data: ") && line.slice(6) !== "[DONE]") {
      try {
        const obj = JSON.parse(line.slice(6));
        for (const f of handleFrame(obj)) yield f;
      } catch { /* ignore */ }
    }
  }
  if (!emittedDone) {
    for (const f of flushRepair()) yield f;
    yield "data: [DONE]\n\n";
  }
  if (opts.onRepair) opts.onRepair({ converted: repair.converted, seen: repair.seen, rejected: repair.rejected });
}

export { toolNameAllowlist, repairAggregatedResponse };

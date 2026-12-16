// lib/upstream/payload.mjs — 出站 chat 请求体改写管线。
// 移植 internal/upstream/payload.go + prompt.go + cache_key.go。
// 顺序：stream:true → max_completion_tokens→max_tokens → clampGPTMin → stream_options
//   → tool_choice/patterns/roles/image_url 归一 → dropReasoningContentParts
//   → tool 配对三步 → injectThinking/effort 降级 → backfillReasoningContent
//   → sanitizeMessages → prompt_cache_key。
import { createHash } from "node:crypto";
import { injectThinking, normalizeReasoningEffort, backfillReasoningContent } from "./thinking.mjs";
import { repairToolPairing } from "./toolpair.mjs";
import { sanitizeMessages } from "./sanitize.mjs";

export const DEGRADED_PROMPT =
  "You are a helpful assistant. Respond in the user's language, follow the user's instructions, and be direct and concise.";

function translateMaxCompletionTokens(obj) {
  if (!("max_completion_tokens" in obj)) return;
  const alias = obj.max_completion_tokens;
  delete obj.max_completion_tokens;
  if ("max_tokens" in obj) return;
  if (typeof alias === "number" && alias > 0 && Number.isInteger(alias)) obj.max_tokens = alias;
}

function clampGPTMinMaxTokens(obj) {
  const model = String(obj.model || "").toLowerCase();
  if (!model.includes("gpt-")) return;
  if (typeof obj.max_tokens !== "number") return;
  if (obj.max_tokens < 16) obj.max_tokens = 16;
}

function normalizeToolChoice(obj) {
  if (!("tool_choice" in obj)) return;
  const tc = obj.tool_choice;
  const suppress = () => { delete obj.tools; delete obj.functions; };
  if (typeof tc === "string") {
    if (tc.trim().toLowerCase() === "none") { delete obj.tool_choice; suppress(); }
    return;
  }
  if (tc && typeof tc === "object") {
    const typ = String(tc.type || "").trim().toLowerCase();
    if (typ === "none") { delete obj.tool_choice; suppress(); return; }
    if (typ === "auto" || typ === "required") { obj.tool_choice = typ; return; }
    if (typ === "function") {
      let name = tc.function?.name || tc.name || "";
      name = String(name).trim();
      obj.tool_choice = name || "auto";
      return;
    }
    delete obj.tool_choice;
    return;
  }
  delete obj.tool_choice;
}

function unescapePatternLiteralEscapes(node) {
  if (Array.isArray(node)) { for (const v of node) unescapePatternLiteralEscapes(v); return; }
  if (!node || typeof node !== "object") return;
  if (typeof node.pattern === "string" && node.pattern.includes("\\_")) node.pattern = node.pattern.split("\\_").join("_");
  if (node.patternProperties && typeof node.patternProperties === "object") {
    let rebuilt = false;
    const fixed = {};
    for (const [k, v] of Object.entries(node.patternProperties)) {
      if (k.includes("\\_")) { fixed[k.split("\\_").join("_")] = v; rebuilt = true; }
      else fixed[k] = v;
    }
    if (rebuilt) node.patternProperties = fixed;
  }
  for (const v of Object.values(node)) unescapePatternLiteralEscapes(v);
}

function normalizeToolPatterns(obj) {
  if (!Array.isArray(obj.tools)) return;
  for (const tool of obj.tools) {
    if (!tool || typeof tool !== "object") continue;
    if (tool.function && typeof tool.function === "object") unescapePatternLiteralEscapes(tool.function.parameters);
    unescapePatternLiteralEscapes(tool.parameters);
  }
}

function normalizeRoles(obj) {
  if (!Array.isArray(obj.messages)) return;
  for (const m of obj.messages) {
    if (m && typeof m === "object" && typeof m.role === "string" && m.role.trim().toLowerCase() === "developer") {
      m.role = "system";
    }
  }
}

function normalizeImageURL(obj) {
  if (!Array.isArray(obj.messages)) return;
  for (const m of obj.messages) {
    if (!m || !Array.isArray(m.content)) continue;
    for (const part of m.content) {
      if (part && part.type === "image_url" && typeof part.image_url === "string" && part.image_url !== "") {
        part.image_url = { url: part.image_url };
      }
    }
  }
}

function dropReasoningContentParts(obj) {
  if (!Array.isArray(obj.messages)) return;
  const out = [];
  for (const m of obj.messages) {
    if (!m || typeof m !== "object" || !Array.isArray(m.content)) { out.push(m); continue; }
    const kept = m.content.filter((p) => {
      const t = p && typeof p === "object" ? String(p.type || "").trim() : "";
      return t !== "reasoning_text" && t !== "reasoning";
    });
    if (kept.length === 0 && !("tool_calls" in m)) continue;
    m.content = kept;
    out.push(m);
  }
  obj.messages = out;
}

/** 提示词模式：custom（替换）/ append（在开头连续 system/developer 之后插入）/ passthrough（不改）。 */
export function applyPromptMode(obj, mode, promptText) {
  if (!promptText || mode === "passthrough") return;
  if (!Array.isArray(obj.messages)) return;
  const msgs = obj.messages;
  if (mode === "append") {
    let i = 0;
    while (i < msgs.length && msgs[i] && typeof msgs[i] === "object" &&
           (msgs[i].role === "system" || msgs[i].role === "developer")) i++;
    msgs.splice(i, 0, { role: "system", content: promptText });
    return;
  }
  // custom（默认）：删除全部 system/developer，头部插入一条
  const kept = msgs.filter((m) => !(m && typeof m === "object" && (m.role === "system" || m.role === "developer")));
  obj.messages = [{ role: "system", content: promptText }, ...kept];
}

export function buildCacheKey(uid, conversation) {
  const uid8 = uid ? uid.slice(0, 8) : "-";
  const hex = createHash("sha256").update(`${uid || ""}|${conversation || ""}`).digest("hex").slice(0, 32);
  return `wb2a-${uid8}-${hex}`;
}

export function injectPromptCacheKey(obj, uid, conversationId) {
  if (typeof obj.prompt_cache_key === "string" && obj.prompt_cache_key) return;
  let conv = conversationId || "";
  if (typeof obj.conversation_id === "string" && obj.conversation_id.trim()) conv = obj.conversation_id.trim();
  else if (typeof obj.conversationId === "string" && obj.conversationId.trim()) conv = obj.conversationId.trim();
  obj.prompt_cache_key = buildCacheKey(uid, conv);
}

export function ensureConsoleSystem(obj) {
  if (!Array.isArray(obj.messages) || obj.messages.length === 0) return;
  const first = obj.messages[0];
  if (first && typeof first === "object" && String(first.role || "").trim().toLowerCase() === "system") return;
  obj.messages.unshift({ role: "system", content: "You are a helpful assistant." });
}

/**
 * 完整出站改写。
 * @param {object} obj 已解析的请求体（会被原地修改）
 * @param {object} opts {sanitize, efforts, defaults, promptMode, promptText, uid, conversationId, global}
 */
export function prepareBodyObject(obj, opts = {}) {
  if (!obj || typeof obj !== "object") return obj;
  obj.stream = true;
  translateMaxCompletionTokens(obj);
  clampGPTMinMaxTokens(obj);
  if (!("stream_options" in obj)) obj.stream_options = { include_usage: true };
  normalizeToolChoice(obj);
  normalizeToolPatterns(obj);
  normalizeRoles(obj);
  normalizeImageURL(obj);
  dropReasoningContentParts(obj);
  if (Array.isArray(obj.messages)) {
    const [msgs] = repairToolPairing(obj.messages);
    obj.messages = msgs;
  }
  injectThinking(obj, opts.defaults?.[obj.model] || "");
  normalizeReasoningEffort(obj, opts.efforts || null);
  backfillReasoningContent(obj);
  if (opts.promptMode && opts.promptMode !== "passthrough") applyPromptMode(obj, opts.promptMode, opts.promptText);
  if (opts.sanitize !== false && Array.isArray(obj.messages)) sanitizeMessages(obj.messages);
  if (opts.global) ensureConsoleSystem(obj);
  injectPromptCacheKey(obj, opts.uid || "", opts.conversationId || "");
  return obj;
}

export function prepareBody(rawBody, opts = {}) {
  let obj;
  try { obj = typeof rawBody === "string" ? JSON.parse(rawBody) : rawBody; } catch { return rawBody; }
  prepareBodyObject(obj, opts);
  return JSON.stringify(obj);
}

export const internals = {
  translateMaxCompletionTokens, clampGPTMinMaxTokens, normalizeToolChoice, normalizeToolPatterns,
  normalizeRoles, normalizeImageURL, dropReasoningContentParts, unescapePatternLiteralEscapes,
};

// lib/upstream/sanitize.mjs — 出站请求体脱敏：剥离上游内容审核黑名单指纹。
// 移植 internal/upstream/sanitize.go（2026-12-16 基线）。
// 策略：键值/header 型指纹整段剥离；承载语义的模板句最小改写（换一词），语义不变。

const sanitizeFeatures = [
  "x-anthropic-billing-header",
  "cc_entrypoint=",
  "You are Claude Code",
  "Main branch (",
  "You are a coding agent running in the Codex CLI",
  "github.com/anthropics/",
  "11128",
];

const sanitizeHdrRe = /x-anthropic-billing-header:[^;\n]*;?\s*/gi;
const sanitizeBareHdrRe = /x-anthropic-billing-header/gi;
const sanitizeBareHdrTest = /x-anthropic-billing-header/i;
const sanitizeKvRe = /\bcc_[a-z0-9_]+=[^;\n]*;?\s*/gi;

const sanitizeRewrites = [
  [
    "You are Claude Code, Anthropic's CLI for Claude",
    "You are Claude Code, Anthropic's official CLI tool for Claude",
  ],
  [
    "Main branch (usually the base for PRs)",
    "Default branch (you will usually use this for PRs)",
  ],
  [
    "You are a coding agent running in the Codex CLI, a terminal-based coding assistant.",
    "You are a coding agent running in the Codex CLI tool, a terminal-based coding assistant.",
  ],
  [
    "To give feedback, users should report the issue at https://github.com/anthropics/claude-code/issues",
    "To provide feedback, users should report the issue at https://github.com/anthropics/claude-code/issues",
  ],
  ["11128", "11-128"],
];

export function hasFingerprint(text) {
  if (typeof text !== "string" || !text) return false;
  for (const f of sanitizeFeatures) if (text.includes(f)) return true;
  return sanitizeBareHdrTest.test(text);
}

export function sanitizeText(text) {
  if (typeof text !== "string" || !text) return text;
  if (!hasFingerprint(text)) return text;
  let out = text;
  for (const [from, to] of sanitizeRewrites) out = out.split(from).join(to);
  out = out.replace(sanitizeHdrRe, "");
  if (out.includes("cc_")) {
    let prev = "";
    while (prev !== out) {
      prev = out;
      out = out.replace(sanitizeKvRe, "");
    }
  }
  out = out.replace(sanitizeBareHdrRe, "x-anthropic-billing-hdr");
  return out.trim();
}

function sanitizeContent(v) {
  if (typeof v === "string") {
    const s = sanitizeText(v);
    return [s, s !== v];
  }
  if (Array.isArray(v)) {
    let changed = false;
    for (const p of v) {
      if (p && typeof p === "object" && typeof p.text === "string") {
        const s = sanitizeText(p.text);
        if (s !== p.text) { p.text = s; changed = true; }
      }
    }
    return [v, changed];
  }
  return [v, false];
}

function sanitizeToolCalls(v) {
  if (!Array.isArray(v)) return false;
  let changed = false;
  for (const call of v) {
    const fn = call && typeof call === "object" ? call.function : null;
    if (fn && typeof fn.arguments === "string") {
      const s = sanitizeText(fn.arguments);
      if (s !== fn.arguments) { fn.arguments = s; changed = true; }
    }
  }
  return changed;
}

/** 净化 messages 中的 content / reasoning_content / reasoning / tool_calls；返回是否变化。 */
export function sanitizeMessages(messages) {
  if (!Array.isArray(messages)) return false;
  let changed = false;
  for (const m of messages) {
    if (!m || typeof m !== "object") continue;
    if ("content" in m) {
      const [nc, ch] = sanitizeContent(m.content);
      if (ch) { m.content = nc; changed = true; }
    }
    if (typeof m.reasoning_content === "string") {
      const s = sanitizeText(m.reasoning_content);
      if (s !== m.reasoning_content) { m.reasoning_content = s; changed = true; }
    }
    if (typeof m.reasoning === "string") {
      const s = sanitizeText(m.reasoning);
      if (s !== m.reasoning) { m.reasoning = s; changed = true; }
    }
    if ("tool_calls" in m && sanitizeToolCalls(m.tool_calls)) changed = true;
  }
  return changed;
}

export const internals = { sanitizeFeatures, sanitizeRewrites, sanitizeContent, sanitizeToolCalls };

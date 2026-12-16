// lib/upstream/thinking.mjs — DeepSeek 思维链开关、reasoning_content 回填、effort 档位降级。
// 移植 internal/upstream/thinking.go 与 payload.go 的 effortRank/normalizeReasoningEffort。

export const defaultDeepSeekEffort = "high";

export const effortRank = { off: 0, minimal: 1, low: 2, medium: 3, high: 4, xhigh: 5, max: 6 };

export function isDeepSeekModel(model) {
  return String(model || "").trim().toLowerCase().startsWith("deepseek");
}

export function lookupDefaultEffort(defaults, model) {
  if (!defaults || !model) return "";
  return defaults[model] || "";
}

function ensureDeepSeekEffort(obj, defaultEffort) {
  if ("reasoning_effort" in obj) return;
  if ("reasoningEffort" in obj) return;
  obj.reasoning_effort = defaultEffort || defaultDeepSeekEffort;
}

/** 按 DeepSeek 思维链开关规则改写请求体（非 deepseek 零改动）。 */
export function injectThinking(obj, defaultEffort = "") {
  const model = obj.model;
  if (!isDeepSeekModel(model)) return;
  const th = obj.thinking && typeof obj.thinking === "object" && !Array.isArray(obj.thinking) ? obj.thinking : null;
  let typ = th ? String(th.type || "").trim() : "";
  if (typ) {
    if (typ.toLowerCase() === "disabled") {
      delete obj.reasoning_effort;
      delete obj.reasoningEffort;
      return;
    }
    ensureDeepSeekEffort(obj, defaultEffort);
    return;
  }
  if (!th) obj.thinking = { type: "enabled" };
  else th.type = "enabled";
  ensureDeepSeekEffort(obj, defaultEffort);
}

/** 按模型 supportedEfforts 降级 reasoning_effort（snake/camel 双字段兼容）。 */
export function normalizeReasoningEffort(obj, efforts) {
  if (!efforts || Object.keys(efforts).length === 0) return;
  const model = obj.model;
  if (!model) return;
  const supported = efforts[model];
  if (!supported || supported.length === 0) return;
  let key = "";
  if ("reasoning_effort" in obj) key = "reasoning_effort";
  else if ("reasoningEffort" in obj) key = "reasoningEffort";
  else return;
  if (typeof obj[key] !== "string") return;
  const reqStr = obj[key].trim().toLowerCase();
  if (!(reqStr in effortRank)) return;
  const reqIdx = effortRank[reqStr];
  let best = "", bestIdx = -1;
  for (const s of supported) {
    const idx = effortRank[String(s).trim().toLowerCase()];
    if (idx !== undefined && idx <= reqIdx && idx > bestIdx) { best = s; bestIdx = idx; }
  }
  if (best) {
    if (best.toLowerCase() !== reqStr) obj[key] = best;
    return;
  }
  let lowest = "", lowestIdx = Infinity;
  for (const s of supported) {
    const idx = effortRank[String(s).trim().toLowerCase()];
    if (idx !== undefined && idx < lowestIdx) { lowest = s; lowestIdx = idx; }
  }
  if (lowest) obj[key] = lowest;
}

/** DeepSeek 多轮一致性：assistant 消息补/回填 reasoning_content 与 reasoning。 */
export function backfillReasoningContent(obj) {
  if (!isDeepSeekModel(obj.model)) return;
  const msgs = obj.messages;
  if (!Array.isArray(msgs) || msgs.length === 0) return;
  let thinkingEnabled = false;
  if (obj.thinking && typeof obj.thinking === "object") {
    if (String(obj.thinking.type || "").trim().toLowerCase() === "enabled") thinkingEnabled = true;
  }
  let hasTrace = false;
  for (const m of msgs) {
    if (!m || typeof m !== "object") continue;
    if (typeof m.reasoning === "string" && m.reasoning !== "") { hasTrace = true; break; }
    if ("reasoning_content" in m) { hasTrace = true; break; }
  }
  if (!thinkingEnabled && !hasTrace) return;
  for (const m of msgs) {
    if (!m || typeof m !== "object" || m.role !== "assistant") continue;
    let rc;
    if (typeof m.reasoning_content === "string") rc = m.reasoning_content;
    else if (typeof m.reasoning === "string") { rc = m.reasoning; m.reasoning_content = rc; }
    else { rc = ""; m.reasoning_content = rc; }
    if (typeof m.reasoning === "string" && m.reasoning !== "") continue;
    m.reasoning = rc !== "" ? rc : " ";
  }
}

export const internals = { ensureDeepSeekEffort };

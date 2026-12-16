// lib/upstream/toolpair.mjs — 孤儿 tool_call↔tool 配对清理 + tool 结果块重排 + 相邻 tool_calls 合并。
// 移植 internal/upstream/tool_pairing.go。

function emptyContent(v) {
  if (v === null || v === undefined) return true;
  if (typeof v === "string") return v === "";
  if (Array.isArray(v)) return v.length === 0;
  return false;
}

function mergeReasoningContent(dst, src) {
  const rc = src?.reasoning_content;
  if (typeof rc !== "string" || rc === "") return;
  const prev = dst.reasoning_content;
  if (typeof prev === "string" && prev !== "") dst.reasoning_content = prev + "\n" + rc;
  else dst.reasoning_content = rc;
}

function toolCallNameEmpty(tc) {
  const fn = tc?.function;
  if (!fn || typeof fn !== "object") return false;
  if (typeof fn.name !== "string") return false;
  return fn.name.trim() === "";
}

/** 把背靠背的 assistant.tool_calls 合成一条；反向（正文 assistant 紧跟无正文 tool_calls assistant）也合并。 */
export function mergeAdjacentToolCalls(messages) {
  if (!Array.isArray(messages) || messages.length < 2) return [messages, false];
  const out = [];
  let changed = false;
  for (const m of messages) {
    if (m && typeof m === "object" && m.role === "assistant" && out.length > 0) {
      const prev = out[out.length - 1];
      const tcs = Array.isArray(m.tool_calls) ? m.tool_calls : null;
      if (tcs && tcs.length > 0 && emptyContent(m.content) && prev && prev.role === "assistant" &&
          Array.isArray(prev.tool_calls) && prev.tool_calls.length > 0) {
        prev.tool_calls = prev.tool_calls.concat(tcs);
        mergeReasoningContent(prev, m);
        changed = true;
        continue;
      }
      if (!("tool_calls" in m) && typeof m.content === "string" && m.content !== "" &&
          prev && prev.role === "assistant" && Array.isArray(prev.tool_calls) && prev.tool_calls.length > 0 &&
          emptyContent(prev.content)) {
        prev.content = m.content;
        mergeReasoningContent(prev, m);
        changed = true;
        continue;
      }
    }
    out.push(m);
  }
  return changed ? [out, true] : [messages, false];
}

/** 把插在 assistant.tool_calls 与其 tool 结果之间的非 tool 消息挪到整组之后。 */
export function repackToolResultBlocks(messages) {
  if (!Array.isArray(messages) || messages.length < 3) return [messages, false];
  const out = [];
  let changed = false;
  let i = 0;
  while (i < messages.length) {
    const m = messages[i];
    if (!m || typeof m !== "object" || m.role !== "assistant" || !Array.isArray(m.tool_calls) || m.tool_calls.length === 0) {
      out.push(m); i++; continue;
    }
    const want = new Set();
    for (const tc of m.tool_calls) if (tc && typeof tc.id === "string" && tc.id) want.add(tc.id);
    out.push(m); i++;
    const results = [], between = [];
    let sawNonTool = false;
    while (i < messages.length) {
      const mm = messages[i];
      if (!mm || typeof mm !== "object") break;
      const role = mm.role;
      if (role === "tool") {
        const id = typeof mm.tool_call_id === "string" ? mm.tool_call_id : "";
        if (!want.has(id)) break;
        results.push(mm);
        if (sawNonTool) changed = true;
        i++;
        continue;
      }
      if (results.length === 0) break;
      if (role === "assistant" && Array.isArray(mm.tool_calls) && mm.tool_calls.length > 0) break;
      between.push(mm);
      sawNonTool = true;
      i++;
    }
    out.push(...results, ...between);
  }
  return changed ? [out, true] : [messages, false];
}

/** 对称裁剪无法配对的 tool_call 与 tool 结果（空名调用也剔除）。 */
export function cleanupOrphanToolCalls(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return [messages, false];
  const callIDs = new Set(), resultIDs = new Set(), nameBadIDs = new Set();
  let hasTraffic = false;
  for (const m of messages) {
    if (!m || typeof m !== "object") continue;
    if (m.role === "tool") {
      if (typeof m.tool_call_id === "string" && m.tool_call_id) { resultIDs.add(m.tool_call_id); hasTraffic = true; }
    } else if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (!tc || typeof tc !== "object") continue;
        if (typeof tc.id === "string" && tc.id) {
          callIDs.add(tc.id);
          if (toolCallNameEmpty(tc)) nameBadIDs.add(tc.id);
          hasTraffic = true;
        }
      }
    }
  }
  if (!hasTraffic) return [messages, false];
  const keepCalls = new Set();
  for (const id of callIDs) if (!nameBadIDs.has(id) && resultIDs.has(id)) keepCalls.add(id);
  let changed = false;
  for (const m of messages) {
    if (!m || typeof m !== "object" || m.role !== "assistant") continue;
    if (!Array.isArray(m.tool_calls) || m.tool_calls.length === 0) continue;
    const kept = [];
    for (const tc of m.tool_calls) {
      if (!tc || typeof tc !== "object") continue;
      if (keepCalls.has(tc.id)) kept.push(tc);
    }
    if (kept.length === m.tool_calls.length) continue;
    changed = true;
    if (kept.length === 0) delete m.tool_calls;
    else m.tool_calls = kept;
  }
  const out = [];
  for (const m of messages) {
    if (m && typeof m === "object" && m.role === "tool") {
      const id = typeof m.tool_call_id === "string" ? m.tool_call_id : "";
      if (!keepCalls.has(id)) { changed = true; continue; }
    }
    out.push(m);
  }
  return changed ? [out, true] : [messages, false];
}

/** 完整配对修复管线：合并 → 重排 → 清孤儿。返回 [messages, changed]。 */
export function repairToolPairing(messages) {
  let [msgs, c1] = mergeAdjacentToolCalls(messages);
  let [msgs2, c2] = repackToolResultBlocks(msgs);
  let [msgs3, c3] = cleanupOrphanToolCalls(msgs2);
  return [msgs3, c1 || c2 || c3];
}

// lib/upstream/search.mjs — 联网搜索 /agenttool/v1/search（移植 internal/upstream/search.go）。
import { readAccounts } from "../accounts.mjs";
import { classify, UpstreamError } from "./errors.mjs";
import { newHexId } from "./headers.mjs";

export function clampSearchMaxResults(n) {
  const v = Number(n) || 0;
  if (v <= 0) return 5;
  if (v > 10) return 10;
  return Math.floor(v);
}

/** 对单个账号执行一次搜索，返回上游扁平结果对象。 */
export async function searchWithAccount(client, auth, query, maxResults = 5) {
  query = String(query || "").trim();
  if (query.length < 2) throw new UpstreamError("client", 400, "search query must be at least 2 characters");
  const body = JSON.stringify({ query, type: "text2text", max_results: clampSearchMaxResults(maxResults) });
  const headers = client.headers.chat(auth, { conversationId: "", conversationRequestId: newHexId(), traceId: "" }, "");
  headers["Accept"] = "application/json";
  headers["Content-Type"] = "application/json;charset=UTF-8";
  headers["X-Agent-Intent"] = "craft";
  headers["X-Agent-Runtime"] = "other";
  const url = client.chatBase(auth) + "/agenttool/v1/search";
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20_000);
  let resp, text;
  try {
    resp = await client.fetchImpl(url, { method: "POST", headers, body, signal: ctrl.signal });
    text = await resp.text();
  } finally { clearTimeout(timer); }
  if (resp.status >= 400) throw new UpstreamError(classify(resp.status, text), resp.status, text.slice(0, 200));
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw new Error("search parse failed: " + text.slice(0, 120)); }
  if (parsed.code && Number(parsed.code) !== 0) {
    let kind = classify(resp.status, String(parsed.msg || ""));
    if (kind === "none") kind = "client";
    throw new UpstreamError(kind, resp.status, `code=${parsed.code} msg=${String(parsed.msg || "").slice(0, 160)}`);
  }
  const results = Array.isArray(parsed.results) ? parsed.results : [];
  return {
    query: parsed.query || query,
    results,
    total_results: parsed.total_results || results.length,
    provider: parsed.provider || "",
  };
}

/** magpie search 钩子入口：挑一个可用账号搜索并格式化为文本。 */
export async function searchExecute({ client, magpieDir, providerId, query, count }) {
  const accounts = readAccounts(magpieDir).filter((a) => a.provider === providerId && a.type === "oauth" && a.access);
  if (!accounts.length) throw new Error("WorkBuddy 未登录，无法搜索");
  let lastErr;
  for (const a of accounts) {
    try {
      await client.ensureFresh(a);
      const out = await searchWithAccount(client, a, query, count);
      if (!out.results.length) return `没有找到与「${out.query}」相关的结果。`;
      return out.results.map((r, i) =>
        `${i + 1}. ${r.title || "(无标题)"}\n   ${r.url || ""}${r.snippet ? "\n   " + r.snippet : ""}`).join("\n");
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error("search failed");
}

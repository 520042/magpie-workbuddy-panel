// lib/accounts.mjs — 只读 magpie 的 plugin-auth.json，取出 workbuddy / workbuddy-ai 账号。
// 仅供任务引擎、面板快照、工具使用（provider 钩子内部走 magpie 的 getAuth，不读这个文件）。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const PROVIDER_IDS = ["workbuddy", "workbuddy-ai"];

export function authFile(magpieDir) {
  return join(magpieDir, "plugin-auth.json");
}

/** 判断一个 plugin-auth 键属于哪个 provider。 */
export function providerOfKey(key) {
  if (key === "workbuddy-ai" || key.startsWith("workbuddy-ai#")) return "workbuddy-ai";
  if (key === "workbuddy" || key.startsWith("workbuddy#")) return "workbuddy";
  return null;
}

export function realmOfProvider(provider) {
  return provider === "workbuddy-ai" ? "global" : "cn";
}

/** 把 plugin-auth 记录 / getAuth 返回归一为内部账号形状。 */
export function normalizeAuth(provider, record, key = "") {
  if (!record || typeof record !== "object") return null;
  const realm = realmOfProvider(provider);
  let expires = Number(record.expires || 0);
  // magpie 记录用毫秒；兼容秒级。
  if (expires > 0 && expires < 1e12) expires *= 1000;
  return {
    provider,
    key: key || provider,
    type: record.type || "oauth",
    access: record.access || record.access_token || record.key || "",
    refresh: record.refresh || record.refresh_token || "",
    expires,
    uid: record.uid || record.accountId || "",
    accountId: record.accountId || record.uid || "",
    nickname: record.nickname || record.accountId || record.uid || key || provider,
    domain: record.domain || (realm === "global" ? "www.workbuddy.ai" : "www.workbuddy.cn"),
    enterpriseId: record.enterpriseId || record.enterprise_id || "",
    deviceToken: record.deviceToken || record.device_token || "",
    realm,
    plan: record.plan || "",
  };
}

/** 读取全部 WorkBuddy 账号（只读快照）。返回按 provider、key 排序的数组。 */
export function readAccounts(magpieDir) {
  const file = authFile(magpieDir);
  if (!existsSync(file)) return [];
  let data;
  try { data = JSON.parse(readFileSync(file, "utf8")); } catch { return []; }
  const out = [];
  for (const [key, record] of Object.entries(data || {})) {
    const provider = providerOfKey(key);
    if (!provider) continue;
    if (!record || typeof record !== "object") continue;
    if (record.type !== "oauth" && record.type !== "api") continue;
    const a = normalizeAuth(provider, record, key);
    if (a) out.push(a);
  }
  out.sort((x, y) => (x.provider + x.key).localeCompare(y.provider + y.key));
  return out;
}

/** 读取单个账号的最新记录（按 key 再读一遍，避免快照过期）。 */
export function readAccount(magpieDir, key) {
  const list = readAccounts(magpieDir);
  return list.find((a) => a.key === key) || null;
}

/**
 * 两个登录是不是同一个 WorkBuddy 账号（移植自官方插件 sameAccount）：
 * uid 相同 → 同账号（个人/团队账号共享 uid，所以企业身份不同则算两个账号）。
 * 返回 true / false；无法判断时返回 undefined（让 magpie 用自身规则）。
 */
export function sameAccount(a, b) {
  const own = (x) => x && typeof x === "object" && x.source !== "desktop" && x.source !== "key" &&
    typeof x.uid === "string" && x.uid && !x.uid.startsWith("anonymous_");
  if (!own(a) || !own(b)) return undefined;
  if (a.uid !== b.uid) return false;
  const ent = (x) => (typeof x.enterpriseId === "string" ? x.enterpriseId.trim() : "");
  if (ent(a) === ent(b)) return true;
  return ent(a) && ent(b) ? false : undefined;
}

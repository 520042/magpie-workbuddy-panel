import { test } from "node:test";
import assert from "node:assert/strict";
import { sameAccount } from "../lib/accounts.mjs";
import { FREE_WINDOW_AI, freeWindowOf, cnWindows } from "../lib/upstream/freewindow.mjs";

test("sameAccount: uid + enterpriseId 判定", () => {
  const a = { uid: "u1", enterpriseId: "" };
  const b = { uid: "u1", enterpriseId: "" };
  const c = { uid: "u2", enterpriseId: "" };
  const e1 = { uid: "u1", enterpriseId: "ent-1" };
  assert.equal(sameAccount(a, b), true);
  assert.equal(sameAccount(a, c), false);
  assert.equal(sameAccount(a, e1), undefined);
  assert.equal(sameAccount(e1, { uid: "u1", enterpriseId: "ent-1" }), true);
  assert.equal(sameAccount(e1, { uid: "u1", enterpriseId: "ent-2" }), false);
  assert.equal(sameAccount({ uid: "anonymous_x" }, b), undefined);
  assert.equal(sameAccount({}, b), undefined);
  assert.equal(sameAccount(a, { uid: "u1", enterpriseId: "", source: "desktop" }), undefined);
});

test("freeWindowOf: 24h 窗口卡片（amount/used/aside/models）", () => {
  const now = Date.now();
  const rows = [
    { provider: "workbuddy-ai", providerAccount: "acc", model: "deepseek-v4.1-flash", t: new Date(now - 3600e3).toISOString(), status: 200, in: 1000, out: 500, cache_read: 0 },
  ];
  const w = freeWindowOf(rows, "acc", now, FREE_WINDOW_AI);
  assert.ok(w);
  assert.equal(w.name, "deepseek-v4.1-flash tokens (est.)");
  assert.equal(w.amount, 1500);
  assert.equal(w.aside, true);
  assert.ok(w.models.includes("deepseek-v4.1-flash"));
  assert.ok(w.resetsAt);
  // 超过 24h 窗口过期
  const old = [{ ...rows[0], t: new Date(now - 25 * 3600e3).toISOString() }];
  assert.equal(freeWindowOf(old, "acc", now, FREE_WINDOW_AI), null);
});

test("cnWindows: 默认 refusedOnly，CN_ESTIMATE 打开后 routed", () => {
  const off = cnWindows(false);
  assert.equal(off[0].refusedOnly, true);
  const on = cnWindows(true);
  assert.equal(on[0].routed, true);
  assert.equal(on[0].refusedOnly, false);
});

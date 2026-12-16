import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkBuddyPanelPlugin } from "../index.mjs";

function jsonResp(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
}

const auth = { type: "oauth", access: "at-1", refresh: "rt-1", expires: Date.now() + 3600e3, uid: "u-1", domain: "www.workbuddy.cn" };

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "wbp-hooks-"));
  const saved = { record: null };
  const input = {
    directory: dir,
    magpie: { option: () => undefined },
    client: { auth: { get: async () => ({ data: saved.record }), set: async ({ body }) => { saved.record = body; } } },
  };
  return { dir, input, saved };
}

test("provider.models hook lists live models with capabilities", async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/v3/config")) {
      return jsonResp({ code: 0, data: { models: [
        { id: "glm-5.2", name: "GLM-5.2", maxInputTokens: 128000, maxOutputTokens: 32000, credits: "x0.5", supportsToolCall: true, reasoning: { supportedEfforts: ["low", "high"], defaultEffort: "high" } },
        { id: "nes-embed", name: "embed", maxOutputTokens: 1000 },
        { id: "text2image", name: "img", tags: ["text-to-image"] },
      ], modelPromotions: [] } });
    }
    if (u.includes("/console/enterprises/personal/models")) {
      return jsonResp({ code: 0, data: { models: [{ id: "glm-5.2", name: "GLM-5.2" }, { id: "extra-model", name: "Extra", maxInputTokens: 8000, maxOutputTokens: 4000 }], agents: [{ name: "cli", models: ["glm-5.2", "extra-model"] }] } });
    }
    return jsonResp({ code: 0, data: {} });
  };
  try {
    const { input } = setup();
    const hooks = await WorkBuddyPanelPlugin(input, { daemonPort: 0 });
    const models = await hooks.provider.models({ models: {} }, { auth });
    assert.ok(models["glm-5.2"], "glm-5.2 listed");
    assert.equal(models["glm-5.2"].limit.context, 128000);
    assert.equal(models["glm-5.2"].limit.output, 32000);
    assert.equal(models["glm-5.2"].rate, 0.5);
    assert.ok(models["glm-5.2"].variants.high);
    assert.ok(models["glm-5.2"].variants.low);
    assert.ok(models["extra-model"], "enterprise endpoint fills missing ids");
    assert.equal(models["nes-embed"], undefined, "non-chat models filtered");
    assert.equal(models["text2image"], undefined);
  } finally { globalThis.fetch = origFetch; }
});

test("auth.usage returns Credits window from resource packages", async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/billing/meter/get-user-resource")) {
      const soon = Date.now() + 3 * 86400 * 1000;
      return jsonResp({ code: 0, data: { Response: { Data: { Accounts: [
        { PackageName: "p1", CapacityRemain: 800, CapacitySize: 1000, CapacityUsed: 200, CycleCapacitySize: 0, DeductionEndTime: soon },
      ] } } } });
    }
    return jsonResp({ code: 0, data: {} });
  };
  try {
    const { input } = setup();
    const hooks = await WorkBuddyPanelPlugin(input, { daemonPort: 0 });
    const usage = await hooks.auth.usage(async () => auth);
    assert.ok(Array.isArray(usage.windows) && usage.windows.length === 1);
    assert.equal(usage.windows[0].name, "Credits");
    assert.equal(usage.windows[0].display, "800 / 1000");
    assert.equal(usage.windows[0].amount, 800);
    assert.ok(usage.windows[0].runsOutAt);
    assert.equal(usage.windows[0].runsOut, 800);
  } finally { globalThis.fetch = origFetch; }
});

test("auth.checkin maps success to claimed and already-checked to done", async () => {
  const origFetch = globalThis.fetch;
  let mode = "ok";
  globalThis.fetch = async (url) => {
    if (String(url).includes("daily-checkin")) {
      if (mode === "ok") return jsonResp({ code: 0, data: {} });
      return jsonResp({ code: 10001, msg: "今天已签到", data: {} });
    }
    return jsonResp({ code: 0, data: {} });
  };
  try {
    const { input } = setup();
    const hooks = await WorkBuddyPanelPlugin(input, { daemonPort: 0 });
    const r1 = await hooks.auth.checkin(async () => auth);
    assert.equal(r1.outcome, "claimed");
    mode = "already";
    const r2 = await hooks.auth.checkin(async () => auth);
    assert.equal(r2.outcome, "done");
  } finally { globalThis.fetch = origFetch; }
});

test("search hook formats upstream results", async () => {
  const origFetch = globalThis.fetch;
  let seenBody = null;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("/agenttool/v1/search")) {
      seenBody = JSON.parse(init.body);
      return jsonResp({ query: "hello", results: [{ title: "T1", url: "https://e.com", snippet: "S1" }], total_results: 1 });
    }
    return jsonResp({ code: 0, data: {} });
  };
  try {
    const { dir, input } = setup();
    // 搜索从 magpie 的 plugin-auth.json 读账号：写入一个假账号文件
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ workbuddy: auth }));
    const hooks = await WorkBuddyPanelPlugin(input, { daemonPort: 0 });
    const out = await hooks.search.workbuddy.execute({ query: "hello", count: 3 });
    assert.ok(out.includes("T1"));
    assert.ok(out.includes("https://e.com"));
    assert.equal(seenBody.query, "hello");
    assert.equal(seenBody.type, "text2text");
    assert.equal(seenBody.max_results, 3);
  } finally { globalThis.fetch = origFetch; }
});

test("checkin failure returns failed outcome with message", async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes("daily-checkin")) return new Response('{"code":0,"msg":"boom"}', { status: 500 });
    return jsonResp({ code: 0, data: {} });
  };
  try {
    const { input } = setup();
    const hooks = await WorkBuddyPanelPlugin(input, { daemonPort: 0 });
    const r = await hooks.auth.checkin(async () => auth);
    assert.equal(r.outcome, "failed");
    assert.ok(r.message);
  } finally { globalThis.fetch = origFetch; }
});

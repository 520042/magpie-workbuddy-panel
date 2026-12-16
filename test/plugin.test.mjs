import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkBuddyPanelPlugin } from "../index.mjs";

function fakeInput(dir) {
  const saved = {};
  return {
    directory: dir,
    magpie: { option: () => undefined },
    client: {
      auth: {
        get: async () => ({ data: saved.record || null }),
        set: async ({ body }) => { saved.record = body; },
      },
    },
  };
}

test("plugin exports hooks: config / auth / provider / search / tool", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wbp-"));
  const hooks = await WorkBuddyPanelPlugin(fakeInput(dir), { daemonPort: 0 });
  assert.equal(hooks.auth.provider, "workbuddy");
  assert.equal(hooks.provider.id, "workbuddy");
  assert.ok(hooks.auth.options.some((o) => o.key === "sanitize"));
  assert.equal(hooks.auth.methods.length, 2);
  assert.equal(hooks.auth.methods[0].type, "oauth");
  assert.equal(hooks.auth.methods[1].type, "api");
  assert.ok(hooks.search && hooks.search.workbuddy);
  assert.ok(hooks.tool && hooks.tool.status && hooks.tool.run);

  const cfg = {};
  await hooks.config(cfg);
  assert.equal(cfg.provider.workbuddy.npm, "@ai-sdk/openai-compatible");
  assert.equal(cfg.provider.workbuddy.name, "WorkBuddy");

  // models 未登录时回退 provider.models
  const models = await hooks.provider.models({ models: { a: { name: "A" } } }, { auth: null });
  assert.deepEqual(Object.keys(models), ["a"]);
});

test("loader.fetch sends prepared body upstream and aggregates non-stream SSE", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wbp-"));
  let seen = null;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    seen = { url: String(url), init };
    const sse =
      `data: ${JSON.stringify({ id: "chatcmpl-t", model: "glm-5.2", created: 1, choices: [{ index: 0, delta: { role: "assistant", content: "hi" } }] })}\n\n` +
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: " there" }, finish_reason: "stop" }] })}\n\n` +
      "data: [DONE]\n\n";
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  try {
    const hooks = await WorkBuddyPanelPlugin(fakeInput(dir), { daemonPort: 0 });
    const auth = { type: "oauth", access: "at-1", refresh: "rt-1", expires: Date.now() + 3600e3, uid: "u-1", domain: "www.workbuddy.cn" };
    const loader = await hooks.auth.loader(async () => auth);
    const resp = await loader.fetch("https://example.invalid/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", "x-wbpanel-session": "sess-1" },
      body: JSON.stringify({ model: "glm-5.2", stream: false, messages: [{ role: "user", content: "hello" }] }),
    });
    assert.equal(resp.status, 200);
    const json = await resp.json();
    assert.equal(json.choices[0].message.content, "hi there");
    assert.ok(seen.url.endsWith("/v2/chat/completions"));
    const body = JSON.parse(seen.init.body);
    assert.equal(body.stream, true);
    assert.ok(body.prompt_cache_key);
    assert.equal(seen.init.headers["Authorization"], "Bearer at-1");
    assert.equal(seen.init.headers["X-Conversation-ID"], "sess-1");
    // custom 提示词模式：system 被替换
    assert.equal(body.messages[0].role, "system");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("loader.fetch stream returns SSE with [DONE]", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wbp-"));
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    const sse =
      `data: ${JSON.stringify({ id: "chatcmpl-s", choices: [{ index: 0, delta: { role: "assistant", content: "hey" } }] })}\n\n` +
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n` +
      "data: [DONE]\n\n";
    return new Response(sse, { status: 200 });
  };
  try {
    const hooks = await WorkBuddyPanelPlugin(fakeInput(dir), { daemonPort: 0 });
    const auth = { type: "oauth", access: "at-2", refresh: "rt-2", expires: Date.now() + 3600e3, uid: "u-2", domain: "www.workbuddy.cn" };
    const loader = await hooks.auth.loader(async () => auth);
    const resp = await loader.fetch("https://example.invalid/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "glm-5.2", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(resp.status, 200);
    const text = await resp.text();
    assert.ok(text.includes("hey"));
    assert.ok(text.includes("data: [DONE]"));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("loader.fetch maps upstream error to status and body", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wbp-"));
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('{"code":14018,"msg":"credits exhausted"}', { status: 429 });
  try {
    const hooks = await WorkBuddyPanelPlugin(fakeInput(dir), { daemonPort: 0 });
    const auth = { type: "oauth", access: "at-3", refresh: "rt-3", expires: Date.now() + 3600e3, uid: "u-3", domain: "www.workbuddy.cn" };
    const loader = await hooks.auth.loader(async () => auth);
    const resp = await loader.fetch("https://example.invalid/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "glm-5.2", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(resp.status, 402);
    const j = await resp.json();
    assert.equal(j.error.type, "hard_credit");
  } finally {
    globalThis.fetch = origFetch;
  }
});

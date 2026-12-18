// 401 处理：上游 401 必须归 Auth 并原样返回 401（让 magpie 标记/换号）；
// chatRequest 收到 401 先用 refresh token 换新重发一次，再失败才抛出。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classify, ErrKind, statusForClass } from "../lib/upstream/errors.mjs";
import { UpstreamClient } from "../lib/upstream/client.mjs";
import { WorkBuddyPanelPlugin } from "../index.mjs";

const HTML_401 = '<html><head><title>401 Authorization Required</title></head><body><center><h1>401 Authorization Required</h1></center><hr><center>openresty</center></body></html>';

test("classify: bare 401 (APISIX HTML) is Auth -> 401; 401+12153 stays SessionDead", () => {
  assert.equal(classify(401, HTML_401), ErrKind.Auth);
  assert.equal(classify(401, '{"msg":"unauthorized"}'), ErrKind.Auth);
  assert.equal(classify(401, "12153 Offline user session not found"), ErrKind.SessionDead);
  assert.equal(statusForClass(ErrKind.Auth), 401);
  assert.equal(statusForClass(ErrKind.SessionDead), 401);
  assert.equal(statusForClass(ErrKind.AccountFault), 403);
});

test("chatRequest: 401 -> refresh -> resend with new access token -> 200", async () => {
  const calls = [];
  const saved = [];
  const fetchStub = async (url, init) => {
    calls.push({ url: String(url), auth: init?.headers?.Authorization || init?.headers?.authorization || "" });
    if (String(url).includes("/v2/plugin/auth/token/refresh")) {
      return new Response(JSON.stringify({ code: 0, data: { accessToken: "new-at", refreshToken: "new-rt", expiresIn: 7200 } }), { status: 200 });
    }
    if (calls.filter((c) => c.url.includes("/v2/chat/completions")).length === 1) {
      return new Response(HTML_401, { status: 401 });
    }
    return new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const client = new UpstreamClient({ fetch: fetchStub, onAuthUpdated: async (a) => saved.push({ ...a }) });
  const auth = { uid: "u1", domain: "www.workbuddy.cn", access: "old-at", refresh: "old-rt", expires: Math.floor(Date.now() / 1000) + 3600 };
  const resp = await client.chatRequest(auth, JSON.stringify({ model: "glm-5.2", messages: [] }));
  assert.equal(resp.status, 200);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].auth, "Bearer old-at");
  assert.equal(calls[2].auth, "Bearer new-at");
  assert.equal(auth.access, "new-at");
  assert.equal(saved.length, 1);
});

test("chatRequest: 401 -> refresh refused -> throws Auth 401 (original response kept)", async () => {
  const client = new UpstreamClient({
    fetch: async (url) => {
      if (String(url).includes("/token/refresh")) return new Response('{"code":12153,"msg":"invalid_grant"}', { status: 401 });
      return new Response(HTML_401, { status: 401 });
    },
  });
  const auth = { uid: "u1", domain: "www.workbuddy.cn", access: "old-at", refresh: "dead-rt", expires: Math.floor(Date.now() / 1000) + 3600 };
  await assert.rejects(
    () => client.chatRequest(auth, JSON.stringify({ model: "glm-5.2", messages: [] })),
    (e) => e.kind === ErrKind.Auth && e.status === 401,
  );
});

test("chatRequest: 401 -> refresh ok -> still 401 -> throws Auth 401", async () => {
  let posts = 0;
  const client = new UpstreamClient({
    fetch: async (url) => {
      if (String(url).includes("/token/refresh")) return new Response(JSON.stringify({ code: 0, data: { accessToken: "new-at", expiresIn: 7200 } }), { status: 200 });
      posts += 1;
      return new Response(HTML_401, { status: 401 });
    },
  });
  const auth = { uid: "u1", domain: "www.workbuddy.cn", access: "old-at", refresh: "rt", expires: Math.floor(Date.now() / 1000) + 3600 };
  await assert.rejects(
    () => client.chatRequest(auth, JSON.stringify({ model: "glm-5.2", messages: [] })),
    (e) => e.kind === ErrKind.Auth && e.status === 401,
  );
  assert.equal(posts, 2);
});

test("loader.fetch: upstream 401 surfaces as 401 (not 400) so magpie switches account", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wbp-401-"));
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(HTML_401, { status: 401, headers: { "content-type": "text/html" } });
  try {
    const input = { directory: dir, magpie: { option: () => undefined }, client: { auth: { get: async () => ({ data: null }), set: async () => {} } } };
    const hooks = await WorkBuddyPanelPlugin(input, { daemonPort: 0 });
    const auth = { type: "oauth", access: "at-1", refresh: "rt-1", expires: Date.now() + 3600e3, uid: "u-1", domain: "www.workbuddy.cn" };
    const loader = await hooks.auth.loader(async () => auth);
    const resp = await loader.fetch("https://x/v2/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "glm-5.2", stream: false, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(resp.status, 401);
    const body = await resp.json();
    assert.equal(body.error.type, "auth");
  } finally {
    globalThis.fetch = origFetch;
  }
});

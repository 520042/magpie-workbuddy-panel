import { test } from "node:test";
import assert from "node:assert/strict";
import { classify, ErrKind, isModelRateLimit, parseRateReset, isAlreadyCheckin, UpstreamError, parseRetryAfter } from "../lib/upstream/errors.mjs";

test("classify: basic status codes", () => {
  assert.equal(classify(200, ""), ErrKind.None);
  assert.equal(classify(402, ""), ErrKind.HardCredit);
  assert.equal(classify(429, ""), ErrKind.SoftRate);
  assert.equal(classify(404, "nope"), ErrKind.NotFound);
  assert.equal(classify(500, "boom"), ErrKind.Server);
});

test("classify: session dead before rate limit", () => {
  assert.equal(classify(401, "Offline user session not found"), ErrKind.SessionDead);
  assert.equal(classify(401, '{"code":12153,"msg":"rate limit"}'), ErrKind.SessionDead);
});

test("classify: 11128 channel refused vs 11140 account restricted", () => {
  assert.equal(classify(400, '{"code":"11-128","msg":"request illegal"}'), ErrKind.ChannelRefused);
  assert.equal(classify(400, '{"code":11140,"msg":"request illegal"}'), ErrKind.AccountFault);
  assert.equal(classify(400, '{"code":11140,"msg":"The model provider is rate-limiting requests."}'), ErrKind.SoftRate);
});

test("classify: 429 with 14018 is hard credit, 6021 is upstream busy", () => {
  assert.equal(classify(429, '{"code":14018,"msg":"credits exhausted"}'), ErrKind.HardCredit);
  assert.equal(classify(429, '{"code":6021,"msg":"queue.full.title"}'), ErrKind.UpstreamBusy);
  assert.equal(classify(503, "queue.full"), ErrKind.UpstreamBusy);
});

test("classify: model blocked 11102/11158 on 400/404", () => {
  assert.equal(classify(400, '{"code":11102,"msg":"service info not found"}'), ErrKind.ModelBlocked);
  assert.equal(classify(404, '{"error":{"code":"11158","message":"is not allowed for user type"}}'), ErrKind.ModelBlocked);
  assert.equal(classify(429, '{"code":11102}'), ErrKind.SoftRate);
});

test("classify: content blocked / bad params / waf / image invalid / prompt too long", () => {
  assert.equal(classify(400, "blocked by security policy"), ErrKind.ContentBlocked);
  assert.equal(classify(400, '{"code":11101,"msg":"Unmarshal chat params failed"}'), ErrKind.BadParams);
  assert.equal(classify(403, "<html>WAF</html>"), ErrKind.WafBlock);
  assert.equal(classify(403, '{"code":11140,"msg":"request illegal"}'), ErrKind.AccountFault);
  assert.equal(classify(400, '{"code":11135}'), ErrKind.ImageInvalid);
  assert.equal(classify(400, "prompt is too long"), ErrKind.PromptTooLong);
  assert.equal(classify(400, '{"code":11115}'), ErrKind.PromptTooLong);
});

test("classify: hard credit markers on non-429", () => {
  assert.equal(classify(403, "insufficient credit"), ErrKind.HardCredit);
  assert.equal(classify(200, "额度不足"), ErrKind.HardCredit);
});

test("isModelRateLimit + parseRateReset", () => {
  const body = '{"code":6004,"msg":"该模型将在 2026-12-16 18:30:00 重置"}';
  assert.ok(isModelRateLimit(body));
  assert.ok(!isModelRateLimit('{"code":14018}'));
  const t = parseRateReset(body);
  assert.ok(t);
  assert.equal(t.toISOString(), "2026-12-16T10:30:00.000Z");
  const en = parseRateReset("rate limited, will reset at 2026-12-16 18:30:00 UTC+8");
  assert.equal(en.toISOString(), "2026-12-16T10:30:00.000Z");
});

test("isAlreadyCheckin", () => {
  assert.ok(isAlreadyCheckin(new UpstreamError(ErrKind.Client, 200, "code=10001 msg=今天已签到")));
  assert.ok(!isAlreadyCheckin(new Error("already")));
});

test("parseRetryAfter headers", () => {
  assert.equal(parseRetryAfter({ get: (k) => (k === "retry-after" ? "30" : null) }), 30000);
  assert.equal(parseRetryAfter({ get: () => null }), 0);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { sanitizeText, sanitizeMessages, hasFingerprint } from "../lib/upstream/sanitize.mjs";

test("sanitize: template rewrites", () => {
  const s = "You are Claude Code, Anthropic's CLI for Claude. Main branch (usually the base for PRs)";
  const out = sanitizeText(s);
  assert.ok(out.includes("official CLI tool for Claude"));
  assert.ok(out.includes("Default branch (you will usually use this for PRs)"));
  assert.ok(!out.includes("Anthropic's CLI for Claude"));
});

test("sanitize: bare 11128 rewritten", () => {
  assert.equal(sanitizeText("code 11128 failed"), "code 11-128 failed");
});

test("sanitize: header kv stripped and bare header shortened", () => {
  const kv = "x-anthropic-billing-header: cc_version=2.0; cc_entrypoint=cli; other";
  const out = sanitizeText(kv);
  assert.ok(!out.includes("x-anthropic-billing-header:"));
  assert.ok(!out.includes("cc_version="));
  const bare = "refer to `x-anthropic-billing-header` field";
  assert.ok(sanitizeText(bare).includes("x-anthropic-billing-hdr"));
});

test("sanitize: no fingerprint passthrough", () => {
  assert.equal(sanitizeText("hello world"), "hello world");
  assert.ok(!hasFingerprint("hello world"));
});

test("sanitizeMessages: content, reasoning_content, reasoning, tool_calls arguments", () => {
  const msgs = [
    { role: "system", content: "You are Claude Code, Anthropic's CLI for Claude" },
    { role: "assistant", content: null, reasoning: "raw 11128 here", reasoning_content: "11128", tool_calls: [{ id: "1", function: { name: "x", arguments: '{"a":"11128"}' } }] },
    { role: "user", content: [{ type: "text", text: "11128" }, { type: "image_url", image_url: { url: "http://x" } }] },
  ];
  assert.ok(sanitizeMessages(msgs));
  assert.ok(msgs[0].content.includes("official CLI tool"));
  assert.equal(msgs[1].reasoning, "raw 11-128 here");
  assert.equal(msgs[1].reasoning_content, "11-128");
  assert.ok(msgs[1].tool_calls[0].function.arguments.includes("11-128"));
  assert.equal(msgs[2].content[0].text, "11-128");
});

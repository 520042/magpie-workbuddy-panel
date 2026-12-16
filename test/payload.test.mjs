import { test } from "node:test";
import assert from "node:assert/strict";
import { injectThinking, normalizeReasoningEffort, backfillReasoningContent, isDeepSeekModel } from "../lib/upstream/thinking.mjs";
import { prepareBodyObject, applyPromptMode, injectPromptCacheKey, buildCacheKey, DEGRADED_PROMPT } from "../lib/upstream/payload.mjs";

test("thinking: deepseek injects enabled + default effort; non-deepseek untouched", () => {
  const o1 = { model: "deepseek-v4.1-flash", messages: [] };
  injectThinking(o1, "high");
  assert.deepEqual(o1.thinking, { type: "enabled" });
  assert.equal(o1.reasoning_effort, "high");
  const o2 = { model: "glm-5.2", messages: [] };
  injectThinking(o2, "high");
  assert.equal(o2.thinking, undefined);
  assert.ok(isDeepSeekModel("DeepSeek-R1"));
  assert.ok(!isDeepSeekModel("glm-5.2"));
});

test("thinking: disabled removes efforts; explicit enabled keeps effort", () => {
  const o = { model: "deepseek-v4.1-flash", thinking: { type: "disabled" }, reasoning_effort: "low", reasoningEffort: "low" };
  injectThinking(o, "high");
  assert.equal(o.reasoning_effort, undefined);
  assert.equal(o.reasoningEffort, undefined);
  const o2 = { model: "deepseek-v4.1-flash", thinking: { type: "enabled" }, reasoning_effort: "low" };
  injectThinking(o2, "high");
  assert.equal(o2.reasoning_effort, "low");
  const o3 = { model: "deepseek-v4.1-flash", thinking: { type: "enabled" } };
  injectThinking(o3, "medium");
  assert.equal(o3.reasoning_effort, "medium");
});

test("effort downgrade: unsupported high falls to highest <= high", () => {
  const o = { model: "m1", reasoning_effort: "max" };
  normalizeReasoningEffort(o, { m1: ["low", "high"] });
  assert.equal(o.reasoning_effort, "high");
  const o2 = { model: "m1", reasoningEffort: "low" };
  normalizeReasoningEffort(o2, { m1: ["high", "max"] });
  assert.equal(o2.reasoningEffort, "high");
});

test("backfillReasoningContent adds reasoning_content and reasoning mirror", () => {
  const o = { model: "deepseek-v4.1-flash", thinking: { type: "enabled" }, messages: [
    { role: "user", content: "hi" },
    { role: "assistant", content: "hello" },
    { role: "assistant", content: "x", reasoning_content: "rc" },
  ] };
  backfillReasoningContent(o);
  assert.equal(o.messages[1].reasoning_content, "");
  assert.equal(o.messages[1].reasoning, " ");
  assert.equal(o.messages[2].reasoning, "rc");
});

test("payload: full prepare pipeline", () => {
  const obj = {
    model: "gpt-6-sol",
    max_completion_tokens: 8,
    messages: [
      { role: "developer", content: "You are Claude Code, Anthropic's CLI for Claude" },
      { role: "user", content: [{ type: "image_url", image_url: "http://x/y.png" }, { type: "reasoning_text", text: "x" }] },
    ],
    tool_choice: { type: "function", function: { name: "exec_command" } },
  };
  prepareBodyObject(obj, { sanitize: true, uid: "uid-12345678", conversationId: "conv1" });
  assert.equal(obj.stream, true);
  assert.equal(obj.max_tokens, 16);
  assert.equal(obj.max_completion_tokens, undefined);
  assert.deepEqual(obj.stream_options, { include_usage: true });
  assert.equal(obj.tool_choice, "exec_command");
  assert.equal(obj.messages[0].role, "system");
  assert.ok(obj.messages[0].content.includes("official CLI tool"));
  assert.deepEqual(obj.messages[1].content[0].image_url, { url: "http://x/y.png" });
  assert.equal(obj.messages[1].content.length, 1);
  assert.ok(obj.prompt_cache_key.startsWith("wb2a-uid-1234-"));
});

test("payload: tool_choice none suppresses tools; image invalid keeps", () => {
  const obj = { model: "m", tool_choice: "none", tools: [{ type: "function", function: { name: "a" } }], messages: [] };
  prepareBodyObject(obj, { sanitize: false });
  assert.equal(obj.tool_choice, undefined);
  assert.equal(obj.tools, undefined);
});

test("prompt modes: custom replaces, append inserts after leading system", () => {
  const o = { messages: [{ role: "system", content: "orig" }, { role: "developer", content: "dev" }, { role: "user", content: "u" }] };
  applyPromptMode(o, "custom", "P");
  assert.deepEqual(o.messages.map((m) => m.role), ["system", "user"]);
  assert.equal(o.messages[0].content, "P");
  const o2 = { messages: [{ role: "system", content: "orig" }, { role: "user", content: "u" }] };
  applyPromptMode(o2, "append", "P");
  assert.deepEqual(o2.messages.map((m) => m.role), ["system", "system", "user"]);
  assert.equal(o2.messages[1].content, "P");
  const o3 = { messages: [{ role: "user", content: "u" }] };
  applyPromptMode(o3, "passthrough", "P");
  assert.equal(o3.messages.length, 1);
});

test("cache key stable and uid isolated", () => {
  assert.equal(buildCacheKey("abcdef12345", "c1"), buildCacheKey("abcdef12345", "c1"));
  assert.notEqual(buildCacheKey("abcdef12345", "c1"), buildCacheKey("zzzzzz12345", "c1"));
  const o = { conversation_id: "convA" };
  injectPromptCacheKey(o, "uid123456", "ignored");
  assert.equal(o.prompt_cache_key, buildCacheKey("uid123456", "convA"));
});

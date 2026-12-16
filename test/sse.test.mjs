import { test } from "node:test";
import assert from "node:assert/strict";
import { aggregateSSEText, normalizeFrame, stripToolCallNames, transformSSEStream } from "../lib/upstream/sse.mjs";
import { markupPipe } from "../lib/upstream/dsml.mjs";

const P = markupPipe;
const block = (name, val) =>
  `<${P}DSML${P} calls><${P}DSML${P} invoke name="${name}"><${P}DSML${P} parameter name="cmd" string="true">${val}</${P}DSML${P} parameter></${P}DSML${P} invoke></${P}DSML${P} calls>`;

function sse(obj) { return `data: ${JSON.stringify(obj)}\n\n`; }

test("aggregateSSEText merges content, reasoning, tool_calls and usage", () => {
  const text =
    sse({ id: "chatcmpl-1", model: "m", created: 1, choices: [{ index: 0, delta: { role: "assistant", content: "he" } }] }) +
    sse({ choices: [{ index: 0, delta: { content: "llo", reasoning_content: "think" } }] }) +
    sse({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "exec", arguments: "{\"a\":" } }] } }] }) +
    sse({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "1}" } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 5 } }) +
    "data: [DONE]\n\n";
  const resp = aggregateSSEText(text);
  assert.equal(resp.id, "chatcmpl-1");
  const msg = resp.choices[0].message;
  assert.equal(msg.content, "hello");
  assert.equal(msg.reasoning_content, "think");
  assert.equal(msg.tool_calls[0].function.arguments, '{"a":1}');
  assert.equal(resp.choices[0].finish_reason, "tool_calls");
  assert.equal(resp.usage.total_tokens, 15);
});

test("aggregateSSEText throws on empty stream", () => {
  assert.throws(() => aggregateSSEText("data: [DONE]\n\n"), /no valid data events/);
});

test("normalizeFrame whitelist and empty delta cleanup", () => {
  const out = normalizeFrame({ id: "x", choices: [{ index: 0, delta: { role: "assistant", content: "", tool_calls: [] }, finish_reason: "" }], foo: 1 });
  assert.equal(out.foo, undefined);
  assert.deepEqual(out.choices[0].delta, { role: "assistant" });
  assert.equal(out.choices[0].finish_reason, null);
  assert.equal(out.usage, null);
});

test("stripToolCallNames keeps name only on first chunk per index", () => {
  const seen = new Set();
  const f1 = { choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "Bash", arguments: "" } }] } }] };
  stripToolCallNames(f1, seen);
  assert.equal(f1.choices[0].delta.tool_calls[0].function.name, "Bash");
  const f2 = { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "Bash", arguments: "ls" } }] } }] };
  stripToolCallNames(f2, seen);
  assert.equal(f2.choices[0].delta.tool_calls[0].function.name, undefined);
  assert.equal(f2.choices[0].delta.tool_calls[0].function.arguments, "ls");
});

async function collect(gen) {
  let out = "";
  for await (const s of gen) out += s;
  return out;
}

test("transformSSEStream repairs DSML streaming text into tool_calls frames", async () => {
  const chunks = [
    sse({ id: "chatcmpl-2", choices: [{ index: 0, delta: { role: "assistant", content: "ok " + block("exec_command", "ls -la").slice(0, 20) } }] }),
    sse({ choices: [{ index: 0, delta: { content: block("exec_command", "ls -la").slice(20) }, finish_reason: "stop" }] }),
    "data: [DONE]\n\n",
  ];
  async function* lines() { for (const c of chunks) yield c; }
  const out = await collect(transformSSEStream(lines(), { allowed: new Set(["exec_command"]), allowUnknown: true }));
  assert.ok(out.includes('"tool_calls"'));
  assert.ok(out.includes("exec_command"));
  assert.ok(out.includes("data: [DONE]"));
  // 正文里不再残留标记
  const contentFrames = out.split("\n\n").filter((f) => f.startsWith("data: {") && f.includes('"content"') && f.includes("DSML"));
  assert.equal(contentFrames.length, 0);
});

test("transformSSEStream passes through non-DSML stream", async () => {
  const chunks = [
    sse({ id: "chatcmpl-3", choices: [{ index: 0, delta: { role: "assistant", content: "hello" } }] }),
    sse({ choices: [{ index: 0, delta: { content: " world" }, finish_reason: "stop" }] }),
    "data: [DONE]\n\n",
  ];
  async function* lines() { for (const c of chunks) yield c; }
  const out = await collect(transformSSEStream(lines(), { allowed: null, allowUnknown: true }));
  assert.ok(out.includes("hello"));
  assert.ok(out.includes(" world"));
  assert.ok(out.trim().endsWith("data: [DONE]"));
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { MarkupRepair, toolNameAllowlist, repairAggregatedResponse, markupPipe } from "../lib/upstream/dsml.mjs";

const P = markupPipe;
const open = `<${P}DSML${P} calls>`;
const close = `</${P}DSML${P} calls>`;
const inv = (name) => `<${P}DSML${P} invoke name="${name}">`;
const invEnd = `</${P}DSML${P} invoke>`;
const par = (name, isStr) => `<${P}DSML${P} parameter name="${name}"${isStr ? ' string="true"' : ""}>`;
const parEnd = `</${P}DSML${P} parameter>`;

function block(name, params) {
  let s = open + inv(name);
  for (const [k, v, str] of params) s += par(k, str) + v + parEnd;
  s += invEnd + close;
  return s;
}

test("dsml: streaming repair across chunk boundaries (weak judgement)", () => {
  const text = "before " + block("exec_command", [["cmd", "ls -la", true]]) + " after";
  const r = new MarkupRepair(null, true);
  let emit = "", calls = [];
  for (let i = 0; i < text.length; i += 7) {
    const [e, c] = r.feed(text.slice(i, i + 7));
    emit += e; calls.push(...c);
  }
  emit += r.flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "exec_command");
  assert.deepEqual(JSON.parse(calls[0].arguments), { cmd: "ls -la" });
  assert.ok(emit.includes("before "));
  assert.ok(emit.includes(" after"));
  assert.ok(!emit.includes("DSML"));
  assert.equal(r.converted, 1);
  assert.equal(r.rejected, 0);
});

test("dsml: strict judgement rejects unknown tool name and passes text through verbatim", () => {
  const text = block("unknown_tool", [["a", "1", true]]);
  const r = new MarkupRepair(new Set(["exec_command"]), true);
  const [e, c] = r.feed(text);
  const rest = r.flush();
  assert.equal(c.length, 0);
  assert.equal(e + rest, text);
  assert.equal(r.seen, 1);
  assert.equal(r.rejected, 1);
});

test("dsml: weak judgement rejects non-identifier tool name", () => {
  const text = block("<tool_name>", [["a", "1", true]]);
  const r = new MarkupRepair(null, true);
  const [e, c] = r.feed(text);
  assert.equal(c.length, 0);
  assert.equal(e + r.flush(), text);
});

test("dsml: text with DSML mention but no block is passed through", () => {
  const text = `the syntax uses ${open} and ${close} tags`;
  const r = new MarkupRepair(new Set(["x"]), true);
  const [e, c] = r.feed(text);
  assert.equal(c.length, 0);
  assert.equal(e + r.flush(), text);
});

test("dsml: disabled repair passes everything", () => {
  const r = new MarkupRepair(null, false);
  assert.equal(r.enabled(), false);
  const [e, c] = r.feed("hello");
  assert.equal(e, "hello");
  assert.equal(c.length, 0);
});

test("toolNameAllowlist collects tools and history names", () => {
  const body = JSON.stringify({
    tools: [{ type: "function", function: { name: "exec_command" } }, { name: "plain_tool" }],
    functions: [{ name: "legacy_fn" }],
    messages: [{ role: "assistant", tool_calls: [{ function: { name: "hist_tool" } }] }],
  });
  const set = toolNameAllowlist(body);
  assert.ok(set.has("exec_command"));
  assert.ok(set.has("plain_tool"));
  assert.ok(set.has("legacy_fn"));
  assert.ok(set.has("hist_tool"));
  assert.equal(toolNameAllowlist("{}"), null);
});

test("repairAggregatedResponse converts content markers to tool_calls", () => {
  const resp = {
    choices: [{ index: 0, message: { role: "assistant", content: "sure " + block("get_weather", [["city", "Suzhou", true]]) }, finish_reason: "stop" }],
  };
  const r = repairAggregatedResponse(resp, new Set(["get_weather"]), true);
  assert.equal(r.converted, 1);
  const msg = resp.choices[0].message;
  assert.equal(msg.tool_calls.length, 1);
  assert.equal(msg.tool_calls[0].function.name, "get_weather");
  assert.equal(resp.choices[0].finish_reason, "tool_calls");
  assert.equal(msg.content.trim(), "sure");
});

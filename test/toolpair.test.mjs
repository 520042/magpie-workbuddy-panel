import { test } from "node:test";
import assert from "node:assert/strict";
import { repairToolPairing, mergeAdjacentToolCalls, cleanupOrphanToolCalls, repackToolResultBlocks } from "../lib/upstream/toolpair.mjs";

test("mergeAdjacentToolCalls merges back-to-back assistant tool_calls", () => {
  const msgs = [
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "a", arguments: "{}" } }] },
    { role: "assistant", content: null, tool_calls: [{ id: "c2", type: "function", function: { name: "b", arguments: "{}" } }], reasoning_content: "rc2" },
    { role: "tool", tool_call_id: "c1", content: "ok1" },
    { role: "tool", tool_call_id: "c2", content: "ok2" },
  ];
  const [out, changed] = mergeAdjacentToolCalls(msgs);
  assert.ok(changed);
  assert.equal(out.length, 3);
  assert.equal(out[0].tool_calls.length, 2);
  assert.equal(out[0].reasoning_content, "rc2");
});

test("cleanupOrphanToolCalls keeps symmetric pairs only", () => {
  const msgs = [
    { role: "assistant", content: null, tool_calls: [
      { id: "c1", function: { name: "a", arguments: "{}" } },
      { id: "c2", function: { name: "b", arguments: "{}" } },
      { id: "c3", function: { name: "  ", arguments: "{}" } },
    ] },
    { role: "tool", tool_call_id: "c1", content: "ok1" },
    { role: "tool", tool_call_id: "c3", content: "bad-name" },
    { role: "tool", tool_call_id: "orphan", content: "x" },
  ];
  const [out, changed] = cleanupOrphanToolCalls(msgs);
  assert.ok(changed);
  assert.equal(out[0].tool_calls.length, 1);
  assert.equal(out[0].tool_calls[0].id, "c1");
  assert.equal(out.filter((m) => m.role === "tool").length, 1);
  assert.equal(out.filter((m) => m.role === "tool")[0].tool_call_id, "c1");
});

test("repackToolResultBlocks moves interleaved notice after tool results", () => {
  const msgs = [
    { role: "assistant", content: null, tool_calls: [{ id: "c0" }, { id: "c1" }] },
    { role: "tool", tool_call_id: "c0", content: "r0" },
    { role: "developer", content: "notice" },
    { role: "tool", tool_call_id: "c1", content: "r1" },
  ];
  const [out, changed] = repackToolResultBlocks(msgs);
  assert.ok(changed);
  assert.deepEqual(out.map((m) => m.role), ["assistant", "tool", "tool", "developer"]);
  assert.equal(out[2].tool_call_id, "c1");
});

test("repairToolPairing full pipeline", () => {
  const msgs = [
    { role: "assistant", content: null, tool_calls: [{ id: "c1", function: { name: "a", arguments: "{}" } }] },
    { role: "assistant", content: null, tool_calls: [{ id: "c2", function: { name: "b", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c1", content: "ok" },
  ];
  const [out] = repairToolPairing(msgs);
  assert.equal(out[0].tool_calls.length, 1);
  assert.equal(out[0].tool_calls[0].id, "c1");
  assert.equal(out[1].role, "tool");
});

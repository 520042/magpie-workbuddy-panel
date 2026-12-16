import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const entry = fileURLToPath(new URL("../lib/daemon.mjs", import.meta.url));

test("daemon: request idempotency / models / model_rest / log / snapshot fields (P4)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wbp-p4-"));
  const port = 47992;
  const child = spawn(process.execPath, [entry], {
    stdio: "ignore",
    env: { ...process.env, WBP_MAGPIE_DIR: dir, WBP_PORT: String(port), WBP_PROVIDER: "workbuddy", WBP_OPTIONS: "{}" },
  });
  const post = async (path, body) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) });
    return r.json();
  };
  try {
    let up = false;
    for (let i = 0; i < 40 && !up; i++) {
      await sleep(150);
      try { const r = await fetch(`http://127.0.0.1:${port}/api/ping`); up = (await r.json()).ok === true; } catch { /* retry */ }
    }
    assert.ok(up, "daemon up");

    const r1 = await post("/api/request", { id: "req-1", action: "ping", params: {} });
    assert.equal(r1.ok, true);
    assert.equal(r1.message, "pong");
    const r2 = await post("/api/request", { id: "req-1", action: "ping", params: {} });
    assert.equal(r2.already, true);

    const m = await post("/api/models", { provider: "workbuddy", items: [{ id: "glm-5.2", name: "GLM-5.2", efforts: ["low"], defaultEffort: "low", rate: 0.5 }] });
    assert.equal(m.ok, true);

    await post("/api/model_rest", { key: "u1|glm-5.2", until: Date.now() + 60000 });
    const list = await post("/api/model_rest/list", {});
    assert.ok(list.map["u1|glm-5.2"] > 0);

    await post("/api/log", { channel: "system", level: "info", msg: "hello from host" });

    const snap = await post("/api/snapshot", {});
    assert.equal(snap.ok, true);
    assert.equal(snap.snapshot.models.workbuddy.items[0].id, "glm-5.2");
    assert.ok(snap.snapshot.taskSweep);
    assert.ok(snap.snapshot.receipts["req-1"]);
    assert.ok(snap.snapshot.logs.some((l) => l.msg === "hello from host"));
    assert.ok(snap.snapshot.modelRest["u1|glm-5.2"] > 0);
  } finally {
    try { child.kill(); } catch { /* ignore */ }
    await sleep(200);
  }
});

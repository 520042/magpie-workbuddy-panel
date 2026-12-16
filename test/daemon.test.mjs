import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const entry = fileURLToPath(new URL("../lib/daemon.mjs", import.meta.url));

test("daemon: ping / status / action / snapshot", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wbp-daemon-"));
  const port = 47991;
  const child = spawn(process.execPath, [entry], {
    stdio: "ignore",
    env: { ...process.env, WBP_MAGPIE_DIR: dir, WBP_PORT: String(port), WBP_PROVIDER: "workbuddy", WBP_OPTIONS: JSON.stringify({ daemonPort: port }) },
  });
  try {
    let ping = null;
    for (let i = 0; i < 40; i++) {
      await sleep(150);
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/ping`);
        ping = await r.json();
        if (ping?.ok) break;
      } catch { /* retry */ }
    }
    assert.ok(ping?.ok, "daemon should answer ping");
    assert.equal(ping.version, "0.2.0");

    const st = await (await fetch(`http://127.0.0.1:${port}/api/status`)).json();
    assert.equal(st.ok, true);

    const opt = await (await fetch(`http://127.0.0.1:${port}/api/options`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ options: { autoTravel: false, promptMode: "custom" } }),
    })).json();
    assert.equal(opt.ok, true);

    const act = await (await fetch(`http://127.0.0.1:${port}/api/action`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "ping", params: {} }),
    })).json();
    assert.equal(act.ok, true);
    assert.equal(act.message, "pong");

    const unknown = await (await fetch(`http://127.0.0.1:${port}/api/action`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "nope", params: {} }),
    })).json();
    assert.equal(unknown.ok, false);

    // 快照写入 page/data.js
    const dataFile = fileURLToPath(new URL("../page/data.js", import.meta.url));
    let ok = false;
    for (let i = 0; i < 20; i++) {
      if (existsSync(dataFile)) {
        const txt = readFileSync(dataFile, "utf8");
        if (txt.includes("globalThis.WBPANEL")) { ok = true; break; }
      }
      await sleep(150);
    }
    assert.ok(ok, "page/data.js snapshot should be written");
  } finally {
    try { child.kill(); } catch { /* ignore */ }
    await sleep(200);
  }
});

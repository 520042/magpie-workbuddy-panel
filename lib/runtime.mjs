// lib/runtime.mjs — 进程内共享运行时：Store + UpstreamClient + tasks API + engine + scheduler。
// 按 magpieDir 缓存，options 每次调用可更新。
import { getStore, defaultDataDir } from "./state.mjs";
import { UpstreamClient } from "./upstream/client.mjs";
import { makeApi } from "./tasks/api.mjs";
import { makeEngine } from "./tasks/engine.mjs";
import { makeScheduler } from "./schedule.mjs";

const runtimes = new Map();

export function getRuntime({ magpieDir, options = {}, providerId = "workbuddy" }) {
  const dir = defaultDataDir(magpieDir);
  let rt = runtimes.get(dir);
  if (!rt) {
    const store = getStore(dir);
    const client = new UpstreamClient({
      sanitize: options.sanitize !== false,
      log: (...a) => store.log("system", "debug", a.join(" ")),
    });
    const api = makeApi(client);
    const engine = makeEngine({ client, store, api, log: (lv, m) => store.log("tasks", lv, m) });
    rt = { dir, magpieDir, store, client, api, engine, options: { ...options }, providerId, scheduler: null };
    rt.scheduler = makeScheduler({
      magpieDir, store, client, options: rt.options,
      log: (lv, m) => store.log("system", lv, m),
    });
    runtimes.set(dir, rt);
  }
  rt.options = { ...rt.options, ...options };
  rt.providerId = providerId;
  if (rt.scheduler) rt.scheduler.options = rt.options;
  return rt;
}

export function resetRuntimes() {
  runtimes.clear();
}

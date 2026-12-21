#!/usr/bin/env node
/**
 * test-hooks.mjs —— 直接调插件钩子做验证（不经过 Magpie UI）
 *
 * 为什么需要：Magpie 的 action / checkin 只能在 GUI 里点，命令行没有入口。
 * 这个脚本用假 getAuth 直接调用钩子，验证返回值形状对不对。
 * 顺带验证网关离线、地址解析、模型映射等边界。
 *
 * 用法：
 *   node tools/test-hooks.mjs                                  # 默认连 17864 的模拟服务
 *   node tools/test-hooks.mjs http://127.0.0.1:7863 test_key    # 连真实网关
 */

const [, , baseArg, keyArg] = process.argv;
const BASE = (baseArg || "http://127.0.0.1:17864").replace(/\/+$/, "");
const KEY = keyArg || "testkey";

const pluginPath = new URL("../bridge/index.mjs", import.meta.url).href;

const C = process.stdout.isTTY
  ? { r: "\x1b[0m", b: "\x1b[1m", dim: "\x1b[2m", red: "\x1b[31m", grn: "\x1b[32m", yel: "\x1b[33m" }
  : { r: "", b: "", dim: "", red: "", grn: "", yel: "" };

let pass = 0, fail = 0;
function check(name, cond, detail = "") {
  if (cond) { pass++; console.log(`  ${C.grn}✓${C.r} ${name}`); }
  else { fail++; console.log(`  ${C.red}✗${C.r} ${name}${detail ? `  ${C.dim}${detail}${C.r}` : ""}`); }
}

/** 模拟 Magpie 传给钩子的 config 对象 */
function fakeConfig() {
  return { provider: {} };
}

async function main() {
  const mod = await import(pluginPath);
  const factory = mod.default ?? mod.Plugin;
  if (typeof factory !== "function") {
    console.error(`${C.red}插件没有默认导出一个函数${C.r}`);
    process.exit(1);
  }

  // 模拟登录凭据：地址 + 密钥空格分隔
  const auth = { type: "api", key: `${BASE} ${KEY}` };
  const getAuth = async () => auth;

  const hooks = await factory({ directory: process.cwd() }, {});

  console.log(`\n${C.b}插件钩子验证${C.r}  ${C.dim}→ ${BASE}${C.r}`);
  console.log("─".repeat(60));

  // ── config ──
  {
    const cfg = fakeConfig();
    await hooks.config(cfg);
    const p = cfg.provider?.wbbridge;
    check("config 声明了 wbbridge provider", !!p, p ? "" : "provider 未创建");
    check("api 指向网关 /v1", String(p?.api || "").endsWith("/v1"), p?.api);
    check("带 openai-compatible SDK", p?.npm === "@ai-sdk/openai-compatible", p?.npm);
  }

  // ── loader ──
  {
    const r = await hooks.auth.loader(getAuth);
    check("loader 返回 baseURL", String(r?.baseURL || "").endsWith("/v1"), r?.baseURL);
    check("loader 带 apiKey", typeof r?.apiKey === "string" && r.apiKey.length > 0, r?.apiKey ? "已设置" : "缺失");
    check("loader 不覆盖 fetch（直通）", r?.fetch === undefined, r?.fetch ? "覆盖了 fetch" : "");
  }

  // ── usage ──
  let usageResult;
  {
    usageResult = await hooks.auth.usage(getAuth);
    const w = usageResult?.windows ?? [];
    check("usage 返回窗口", w.length > 0, `共 ${w.length} 个`);
    check("usage 无 error", !usageResult?.error, usageResult?.error);

    const total = w.find((x) => x.name === "总积分");
    check("有「总积分」窗口", !!total);
    check("总积分带 amount（绝对值）", Number.isFinite(total?.amount), `amount=${total?.amount}`);
    check("总积分带 limit（分母）", Number.isFinite(total?.limit), `limit=${total?.limit}`);

    const aside = w.filter((x) => x.aside);
    check("有 aside 窗口（只展示不路由）", aside.length > 0, `${aside.length} 个`);

    const realm = w.filter((x) => x.name === "国内域" || x.name === "国际域");
    check("按域拆分窗口存在", realm.length > 0, realm.map((x) => x.name).join(","));

    // 关键回归：不能同时给 used 和 amount 缺失
    const bad = w.find((x) => x.limit !== undefined && x.amount === undefined && x.used === undefined);
    check("不存在「有分母无分子」的窗口", !bad, bad ? bad.name : "");
  }

  // ── action: console（保留原项目入口）──
  {
    const r = await hooks.auth.action(getAuth, "console");
    check("action(console) 返回 url", typeof r?.url === "string", r?.url);
    check("url 指向原项目 /panel/", String(r?.url || "").endsWith("/panel/"), r?.url);
  }

  // ── action: recheck ──
  {
    const r = await hooks.auth.action(getAuth, "recheck");
    check("action(recheck) 返回 message", typeof r?.message === "string", (r?.message || "").slice(0, 40));
  }

  // ── provider.models ──
  {
    const provider = { models: {} };
    const models = await hooks.provider.models(provider, { auth });
    const keys = Object.keys(models || {});
    check("models 拉到模型", keys.length > 0, `${keys.length} 个`);
    const m = models[keys[0]];
    check("模型有 id/name", !!m?.id && !!m?.name, m?.id);
    check("模型有 context/output 限制", m?.limit?.context > 0 && m?.limit?.output > 0,
      `ctx=${m?.limit?.context} out=${m?.limit?.output}`);
    check("模型 api.url 指向网关", String(m?.api?.url || "").includes("/v1"), m?.api?.url);
    check("模型带 capabilities", !!m?.capabilities, m?.capabilities ? "" : "缺失");
  }

  // ── 网关离线时的行为（用不可达端口）──
  {
    const deadAuth = async () => ({ type: "api", key: "http://127.0.0.1:1 deadkey" });
    const r = await hooks.auth.usage(deadAuth);
    check("网关离线时返回 error 而非崩溃", typeof r?.error === "string", (r?.error || "").slice(0, 50));
    check("网关离线时 windows 为空", Array.isArray(r?.windows) && r.windows.length === 0);
    const provider = { models: { keep: { id: "keep" } } };
    const m = await hooks.provider.models(provider, { auth: await deadAuth() });
    check("网关离线时回退到已有模型列表", !!m?.keep, "回退成功");
  }

  console.log("─".repeat(60));
  console.log(`${pass} 通过 · ${fail} 失败`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error(`\n${C.red}测试崩溃：${e?.stack || e}${C.r}`);
  process.exit(1);
});

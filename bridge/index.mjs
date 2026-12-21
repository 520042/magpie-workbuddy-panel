/**
 * magpie-workbuddy-bridge —— 把本机 workbuddy2api 网关桥接成 Magpie 供应商
 *
 * 设计原则：**这个插件不懂 WorkBuddy 协议，一行都不懂。**
 *
 *   Magpie ──loader(baseURL)──► workbuddy2api ──► 腾讯上游
 *                │                    │
 *                │                    └── 账号池 / 改写 / SSE / 重试 / 冷却 / 签到
 *                └── auth.usage 只读 /status 拿积分
 *
 * 它只做四件事：
 *   1. config      声明一个 provider，api 指向本机网关
 *   2. loader      直通：baseURL 指向网关，请求原样转发（不改写、不重建 SSE）
 *   3. usage       读 GET /status 的 credits 字段 → 转成 Magpie 窗口
 *   4. models      读 GET /v1/models → 转成 Magpie 模型表
 *
 * 原项目（Go 程序）完全独立：它有新版本，你换二进制/重启即可，本插件不用改。
 * 只有当 workbuddy2api 的 HTTP 接口形状变了，才需要动这个文件的 PROBE 段。
 * 那个接口形状由 tools/check-bridge.mjs 盯住。
 */

const PROVIDER = "wbbridge"; // 不能用 workbuddy/id：Magpie 对内置 provider id 有写死的默认 api，会覆盖 config

/* ────────────────────────── 配置与工具 ────────────────────────── */

const str = (v, d = "") => (typeof v === "string" && v.trim() ? v.trim() : d);
const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);

/** 去掉末尾斜杠，避免拼出 //status */
const trimBase = (u) => str(u).replace(/\/+$/, "");

function opts(options) {
  const o = options ?? {};
  return {
    baseURL: trimBase(o.baseURL) || "http://127.0.0.1:7863",
    apiKey: str(o.apiKey) || "test_key",
    refreshSec: Math.max(30, num(o.creditRefreshSec, 300)),
  };
}

/**
 * 带超时的 JSON 请求。
 * 网关在本机，但服务可能没启动 —— 不能挂死 Magpie 的 UI 线程。
 */
async function apiGET(base, key, path, ms = 8000) {
  const res = await fetch(`${base}${path}`, {
    method: "GET",
    headers: { authorization: `Bearer ${key}`, accept: "application/json" },
    signal: AbortSignal.timeout(ms),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* 非 JSON（例如 502 的 HTML 错误页）—— 交给上层当错误处理 */
  }
  return { ok: res.ok, status: res.status, json, text };
}

/** 数字格式化：积分是整数，但留个口子给小数 */
function fmt(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return "—";
  return v.toLocaleString("zh-CN", { maximumFractionDigits: 2 });
}

/** 把秒数转成人话，用于「多久后刷新」 */
function humanSecs(s) {
  if (s < 90) return `${Math.round(s)} 秒`;
  if (s < 5400) return `${Math.round(s / 60)} 分钟`;
  if (s < 172800) return `${(s / 3600).toFixed(1)} 小时`;
  return `${(s / 86400).toFixed(1)} 天`;
}

/* ────────────────────────── 服务可达性 ────────────────────────── */

/**
 * 从 auth.key 解析出 { base, key }。
 *
 * Magpie 的 auth 只有一个 key 字段，但网关需要「地址 + 密钥」两个值。
 * 支持三种填法：
 *   "http://127.0.0.1:7863 test_key"   → 地址 + 密钥（空格分隔）
 *   "http://127.0.0.1:7863|test_key"   → 地址 + 密钥（管道分隔）
 *   "test_key"                          → 只有密钥，地址用插件默认值
 */
function resolveEndpoint(cfg, auth) {
  let base = cfg.baseURL;
  let key = cfg.apiKey;

  const raw = typeof auth?.key === "string" ? auth.key.trim() : "";
  if (raw) {
    const m = raw.match(/^(https?:\/\/[^\s|]+)[\s|]+(\S+)$/);
    if (m) {
      base = trimBase(m[1]);
      key = m[2].trim();
    } else if (/^https?:\/\//.test(raw)) {
      base = trimBase(raw);
    } else {
      key = raw;
    }
  }
  // auth.baseURL 显式给了就优先（某些 Magpie 版本会带这个字段）
  if (typeof auth?.baseURL === "string" && auth.baseURL.trim()) {
    base = trimBase(auth.baseURL);
  }
  return { base, key };
}

/**
 * 探测网关是否在线。缓存结果，避免每个钩子都打一次网络。
 * 注意：必须接受 base 参数 —— 不能固定用默认地址，否则用户改了地址就失效。
 */
function makePinger() {
  const cache = new Map(); // `${base}|${key}` → { at, online, reason }
  const inflight = new Map();

  return async function ping(base, key, force = false) {
    const id = `${base}|${key}`;
    const now = Date.now();
    const hit = cache.get(id);
    if (!force && hit && now - hit.at < 15_000) return hit;
    if (inflight.has(id)) return inflight.get(id);

    const task = (async () => {
      let result;
      try {
        // /healthz 不需要鉴权，专门用来判活
        const r = await apiGET(base, key, "/healthz", 4000);
        result = r.ok
          ? { at: now, online: true, reason: "" }
          : { at: now, online: false, reason: `网关返回 HTTP ${r.status}` };
      } catch (e) {
        result = {
          at: now,
          online: false,
          reason:
            e?.name === "TimeoutError"
              ? `连不上 ${base}（超时）`
              : `连不上 ${base}（${e?.message ?? "未知错误"}）`,
        };
      } finally {
        inflight.delete(id);
      }
      cache.set(id, result);
      return result;
    })();

    inflight.set(id, task);
    return task;
  };
}

/* ────────────────────────── 积分 → 窗口 ────────────────────────── */

/**
 * 把 /status 的响应转成 Magpie 的 windows[]。
 *
 * 关键口径（实测过的坑，见方案 §14）：
 *   · used + limit 同时给 → Magpie 自己算百分比，remaining 是「百分比」不是绝对值
 *   · 只给 amount / balance 不给 limit → Magpie 原样显示绝对值
 *   · aside:true → 只展示，不参与路由排序
 *
 * 所以：
 *   · 「总积分」窗口给 used+limit（画进度条，让人一眼看出用了多少）
 *   · 「可用额度」窗口只给 amount（避免重复算百分比，纯数字展示）
 *   · 「分域」窗口给 amount + aside（cn/global 积分不同源，不能相加，单独列）
 */
function windowsFromStatus(status) {
  const c = status?.credits ?? {};
  const accounts = Array.isArray(status?.accounts) ? status.accounts : [];

  const available = num(c.available);
  const quota = num(c.quota);
  const snapshot = num(c.snapshot);

  const windows = [];

  // ① 总积分：直接报「可用 / 总额度」。
  //
  // 实测坑（§14.4）：如果只给 used + limit，Magpie 会把 used 当百分比基数算，
  // 且 remaining 归 0（因为没给 amount）。正确的写法是给 amount = 可用量 + limit = 总额度，
  // Magpie 自己算 used = limit - amount 与百分比。
  if (quota > 0) {
    windows.push({
      name: "总积分",
      amount: available,
      limit: quota,
      unit: "credits",
      group: true,
    });
  } else {
    // 额度未知（旧 state 或上游没返回 credits_total）：只报可用量，不编造分母
    windows.push({
      name: "可用积分",
      amount: available,
      unit: "credits",
      group: true,
    });
  }

  // ② 可用额度（纯绝对值，aside 不参与路由）
  windows.push({
    name: "可用额度",
    amount: available,
    unit: "credits",
    aside: true,
    display: `${fmt(available)} 可用`,
  });

  // ③ 按域拆分：cn 与 global 不同源，绝不求和
  const byRealm = c.by_realm ?? {};
  for (const [realm, agg] of Object.entries(byRealm)) {
    if (!agg) continue;
    const label = realm === "cn" ? "国内域" : realm === "global" ? "国际域" : realm;
    windows.push({
      name: label,
      amount: num(agg.available),
      ...(num(agg.quota) > 0 ? { limit: num(agg.quota) } : {}),
      unit: "credits",
      aside: true,
      display: `${fmt(agg.available)} 可用`,
    });
  }

  // ④ 禁用号的历史快照（如果和可用量不同，说明有「死钱」，值得单独提示）
  if (snapshot > available) {
    windows.push({
      name: "含禁用号快照",
      amount: snapshot,
      unit: "credits",
      aside: true,
      display: `${fmt(snapshot - available)} 已不可用`,
    });
  }

  return windows;
}

/** 用账号明细做一张「账号数」窗口，用于判断号池健康度 */
function accountWindow(status) {
  const accounts = Array.isArray(status?.accounts) ? status.accounts : [];
  if (!accounts.length) return null;
  const normal = accounts.filter((a) => !a.disabled && !a.cooling && !a.reserve_blocked).length;
  const cooling = accounts.filter((a) => a.cooling && !a.disabled).length;
  const disabled = accounts.filter((a) => a.disabled).length;
  const parts = [`共 ${accounts.length}`];
  if (normal) parts.push(`正常 ${normal}`);
  if (cooling) parts.push(`冷却 ${cooling}`);
  if (disabled) parts.push(`停用 ${disabled}`);
  return {
    name: "账号",
    amount: accounts.length,
    unit: "个",
    aside: true,
    display: parts.join(" · "),
  };
}

/* ────────────────────────── 模型映射 ────────────────────────── */

/**
 * /v1/models 的一条 → Magpie 的 Model。
 *
 * workbuddy2api 返回的是 OpenAI 形状（id / object / owned_by …），
 * 但它可能带 workbuddy 特有的扩展字段（context_window / max_tokens / reasoning / tool_call）。
 * 缺字段时给保守默认值，绝不猜大。
 */
function toMagpieModel(row, base) {
  if (!row || typeof row.id !== "string" || !row.id.trim()) return null;
  const id = row.id.trim();

  // 前缀 + 冒号（cn:xxx）在 Magpie 里会被当成 model id 的一部分，安全；
  // 但斜杠会被当成分隔符，替换掉。
  const safeId = id.replace(/\//g, "-");

  const ctx = num(row.context_window ?? row.context_length ?? row.context, 32768);
  const out = num(row.max_tokens ?? row.max_output_tokens ?? row.output, 4096);

  const efforts = Array.isArray(row.reasoning_efforts)
    ? row.reasoning_efforts
    : Array.isArray(row.reasoning?.efforts)
      ? row.reasoning.efforts
      : [];
  const variants = {};
  for (const e of efforts) {
    const key = typeof e === "string" ? e : e?.id;
    if (typeof key === "string" && key.trim()) variants[key] = { reasoningEffort: key };
  }

  const reasoning = typeof row.reasoning === "boolean" ? row.reasoning : efforts.length > 0;
  const toolcall = typeof row.tool_call === "boolean" ? row.tool_call
    : typeof row.toolcall === "boolean" ? row.toolcall : true;

  return {
    id: safeId,
    providerID: PROVIDER,
    name: typeof row.name === "string" && row.name.trim() ? row.name : id,
    api: { id: safeId, url: base, npm: "@ai-sdk/openai-compatible" },
    limit: { context: Math.max(1024, ctx), output: Math.max(256, out) },
    capabilities: {
      temperature: true,
      reasoning,
      toolcall,
      attachment: false,
      input: { text: true, image: row.vision === true, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
    },
    options: {},
    headers: {},
    variants,
    status: "active",
    release_date: "",
  };
}

/* ────────────────────────── 插件主体 ────────────────────────── */

export default async function workbuddyBridge(input, options = {}) {
  const cfg = opts(options);
  const ping = makePinger();

  // 登录时填过的地址记下来，作为「钩子拿不到 auth 时」的兜底。
  // 场景：provider.models 的某些 Magpie 版本不给 ctx.auth，
  // 而用户显然已经在登录时填过真实地址了 —— 没必要让他再配一遍。
  let lastKnownBase = cfg.baseURL;
  let lastKnownKey = cfg.apiKey;
  const rememberEndpoint = (base, key) => {
    if (base) lastKnownBase = base;
    if (key) lastKnownKey = key;
  };
  const endpointFor = (auth) => {
    const r = resolveEndpoint({ ...cfg, baseURL: lastKnownBase, apiKey: lastKnownKey }, auth);
    rememberEndpoint(r.base, r.key);
    return r;
  };

  // 模型目录缓存：别每次 UI 刷新都打网关
  let modelCache = null; // { at, base, models }
  const MODEL_TTL = 120_000;

  async function fetchModels(base, key) {
    if (modelCache && modelCache.base === base && Date.now() - modelCache.at < MODEL_TTL) {
      return modelCache.models;
    }
    const r = await apiGET(base, key, "/v1/models");
    if (!r.ok || !Array.isArray(r.json?.data)) {
      throw new Error(
        r.status === 401 || r.status === 403
          ? `网关鉴权失败（HTTP ${r.status}）—— 检查插件设置里的 apiKey`
          : `拿不到模型目录（HTTP ${r.status}）`,
      );
    }
    const models = {};
    for (const row of r.json.data) {
      const m = toMagpieModel(row, `${base}/v1`);
      if (m) models[m.id] = m;
    }
    modelCache = { at: Date.now(), base, models };
    return models;
  }

  return {
    /**
     * 声明 provider。api 指向本机网关 —— Magpie 的所有请求都打到那里，
     * 由 workbuddy2api 负责改写/SSE/重试/选号。
     */
    async config(c) {
      c.provider ??= {};
      c.provider[PROVIDER] ??= {
        name: "WorkBuddy（本机网关）",
        npm: "@ai-sdk/openai-compatible",
        api: `${cfg.baseURL}/v1`,
        models: {},
      };
      // 用户手动改过 api 地址时不覆盖（尊重用户设置）
      if (!str(c.provider[PROVIDER].api)) {
        c.provider[PROVIDER].api = `${cfg.baseURL}/v1`;
      }
    },

    auth: {
      provider: PROVIDER,
      maxConcurrency: 3,

      /**
       * 登录方式：不在这里做 OAuth。
       * 账号登录在原项目里（它的 /panel/ 管理台或 cmd/login）。
       * 这里只让用户填网关地址 + 密钥，也就是「连上已经在跑的网关」。
       */
      methods: [
        {
          type: "api",
          label: "本机网关地址与 API Key",
          placeholder: "http://127.0.0.1:7863  test_key",
        },
      ],

      /**
       * loader：直通。
       * 返回 baseURL 指向网关即可 —— 不覆盖 fetch，让 Magpie 自己发请求。
       * 这样 SSE、工具调用、图片全部原样工作，我们零风险。
       */
      async loader(getAuth) {
        const auth = await getAuth();
        if (!auth) return {};
        const { base, key } = endpointFor(auth);
        return {
          baseURL: `${base}/v1`,
          apiKey: key,
          headers: {},
        };
      },

      /**
       * usage：这是你需求 2 的落点。
       * 只读 GET /status，把 credits 转成窗口。
       */
      async usage(getAuth) {
        const auth = await getAuth();
        const { base, key } = endpointFor(auth);

        // 网关没起时不要静默返回空数组 —— 明确告诉用户原因
        const alive = await ping(base, key);
        if (!alive.online) {
          return {
            plan: "WorkBuddy 本机网关",
            error: alive.reason,
            windows: [],
            actions: [{ id: "recheck", label: "重新检测" }],
          };
        }

        let r;
        try {
          r = await apiGET(base, key, "/status");
        } catch (e) {
          return {
            plan: "WorkBuddy 本机网关",
            error: e?.name === "TimeoutError" ? "读取积分超时" : `读取积分失败：${e?.message ?? ""}`,
            windows: [],
          };
        }

        if (r.status === 401 || r.status === 403) {
          return {
            plan: "WorkBuddy 本机网关",
            error: `网关鉴权失败（HTTP ${r.status}）—— 检查 API Key`,
            windows: [],
          };
        }
        if (!r.ok || !r.json) {
          return {
            plan: "WorkBuddy 本机网关",
            error: `网关返回 HTTP ${r.status}`,
            windows: [],
          };
        }

        const status = r.json;
        const windows = windowsFromStatus(status);
        const acc = accountWindow(status);
        if (acc) windows.push(acc);

        const accounts = Array.isArray(status.accounts) ? status.accounts : [];
        const healthy = accounts.filter((a) => !a.disabled && !a.cooling).length;

        return {
          plan: `WorkBuddy 网关 · ${accounts.length} 个账号（${healthy} 可用）`,
          windows,
          actions: [
            { id: "refresh", label: "刷新积分" },
            {
              id: "console",
              label: "打开网关面板",
              labels: { en: "Open gateway panel" },
            },
          ],
        };
      },

      /**
       * action：把「打开面板」做成 Magpie 里的一个按钮。
       * 这是你要求的「在 Magpie 里直接点击就跳转到原项目入口」。
       */
      async action(getAuth, id) {
        const auth = await getAuth();
        const { base, key } = endpointFor(auth);

        if (id === "refresh") {
          modelCache = null;
          await ping(base, key, true);
          return { message: "已刷新。供应商页稍等几秒会自动重新读取。" };
        }
        if (id === "recheck") {
          const alive = await ping(base, key, true);
          return {
            message: alive.online
              ? "网关在线。"
              : `${alive.reason}。确认 workbuddy2api 已启动，或检查插件设置里的 baseURL。`,
          };
        }
        if (id === "console") {
          // 原项目的管理台在 /panel/ —— 这就是"保留原项目入口"
          return { url: `${base}/panel/`, message: "已在浏览器打开原项目的管理面板。" };
        }
        return {};
      },
    },

    provider: {
      id: PROVIDER,

      /**
       * models：动态从网关拿。
       * 失败时原样返回 provider.models（回退），不让 provider 变空。
       */
      async models(provider, ctx) {
        try {
          // ctx.auth 是当前账号的登录信息（参考项目 magpie-our-free-model 同样用法）。
          // 拿不到就退回插件默认配置 —— 不能因为一次取不到就清空模型列表。
          const auth = ctx?.auth ?? {};
          const { base, key } = endpointFor(auth);
          const models = await fetchModels(base, key);
          if (!Object.keys(models).length) return provider.models ?? {};
          return models;
        } catch {
          // 网关没起 / 拿不到目录：保留 Magpie 已有的模型列表，不清空
          return provider.models ?? {};
        }
      },
    },
  };
}

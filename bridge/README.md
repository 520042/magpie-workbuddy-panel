# 桥接版：把 workbuddy2api 当后台，插件只做薄壳

> 这份文档对应 `bridge/` 目录。它与仓库根目录的 `index.mjs`（**重写协议版**，直接对接腾讯上游）
> 是两条**并行**的实现路线，互不替代，可以同时安装、按需切换。

---

## 1. 两套实现的关系

| | 重写协议版（根目录 `index.mjs`） | 桥接版（`bridge/`） |
|---|---|---|
| 对接谁 | 腾讯 WorkBuddy 上游 | 本机 `workbuddy2api` 网关 |
| 协议实现 | 自己写（`lib/upstream/*.mjs`，约 4000 行） | **不写，原项目全包** |
| 账号池 | 插件内管理 | 原项目管理 |
| 签到/成长任务 | 插件内实现 | 原项目实现 |
| 面板 | 插件 7 视图页面 | 原项目 `/panel/`（动作按钮跳转） |
| 代码量 | ~4000 行 | **534 行** |
| 原项目升级 | 要跟着改 | **换二进制重启即可** |
| 适用场景 | 只有 WorkBuddy 账号，想要一个插件搞定全部 | 已经在跑 workbuddy2api，想让 Magpie 接进去 |

**为什么保留两条路线**：桥接版依赖你先起一个 Go 网关进程；重写协议版不需要。
前者「薄、稳、原项目升级零成本」，后者「单插件、无外部依赖」。按你的部署方式选。

## 2. 架构

```
Magpie ──loader(baseURL)──► workbuddy2api ──► 腾讯上游
   │                           │
   │                           └── 账号池 / 改写 / SSE / 重试 / 冷却 / 签到
   └── auth.usage 只读 GET /status 拿积分
```

插件只做四件事：

| 钩子 | 做什么 |
|---|---|
| `config` | 声明 provider，api 指向网关 |
| `loader` | 直通 `{baseURL, apiKey}`，**不覆盖 fetch** |
| `usage` | `GET /status` → 转成 Magpie 窗口 |
| `provider.models` | `GET /v1/models` → 转成 Magpie 模型 |

**插件不懂 WorkBuddy 协议，一行都不懂。**

## 3. 关键接口：`GET /status` 的 `credits` 块

`workbuddy2api` 的 `internal/server/handler.go` 里，作者已经替外部集成准备好了：

```go
// credits 顶层积分汇总：把「可用量」直接摊到接口根部，外部集成（如面板/费用
// 插件）不必自己遍历 accounts 再求和 —— 那种做法每个消费方都要重复实现，
// 且极易漏掉「禁用号的 credits 已是 0、credits_raw 是快照」的语义差别。
//
// available = 健康/冷却/暂停号的可用积分（禁用号已是 0）；
// snapshot  = 含禁用号快照的总量（= 把死钱也算进去的旧口径，仅供诊断对照）；
// quota     = 可用号的总额度。
```

所以插件侧**零计算**，直接读 `credits.{available, snapshot, quota, by_realm}`。

## 4. 安装与使用

```bash
# 1. 起网关（原项目，独立运行，独立升级）
cd workbuddy2api-panel
go run ./cmd/server -config config.json      # 默认 127.0.0.1:7863

# 2. 先验证接口（推荐）
node tools/probe-status.mjs http://127.0.0.1:7863 test_key

# 3. 装桥接插件
magpie plugin add github:520042/magpie-workbuddy-panel/bridge

# 4. 登录：填「地址 空格 密钥」
magpie plugin login wbbridge
#   http://127.0.0.1:7863 test_key

# 5. 验证
magpie providers             # 期望：N of N models
magpie quota wbbridge        # 期望：总积分 / 可用额度 / 分域 / 账号数
```

地址与密钥的三种填法：

| 填法 | 效果 |
|---|---|
| `http://127.0.0.1:7863 test_key` | 地址 + 密钥（推荐） |
| `http://127.0.0.1:7863\|test_key` | 同上，管道分隔 |
| `test_key` | 只用密钥，地址取插件默认值（7863） |

## 5. 在 Magpie 里看到的积分

`magpie quota wbbridge --json` 实测回显：

```json
{
  "plan": "WorkBuddy 网关 · 4 个账号（2 可用）",
  "windows": [
    { "name": "总积分", "used": 77.42, "remaining": 22.57, "amount": 5420, "limit": 7000 },
    { "name": "可用额度", "amount": 5420, "display": "5,420 可用", "aside": true },
    { "name": "国内域", "amount": 4220, "limit": 5000, "display": "4,220 可用", "aside": true },
    { "name": "国际域", "amount": 1200, "limit": 2000, "display": "1,200 可用", "aside": true },
    { "name": "含禁用号快照", "amount": 5940, "display": "520 已不可用", "aside": true },
    { "name": "账号", "amount": 4, "display": "共 4 · 正常 2 · 冷却 1 · 停用 1", "aside": true }
  ],
  "actions": [
    { "id": "refresh", "label": "刷新积分" },
    { "id": "console", "label": "打开网关面板" }
  ]
}
```

`console` 动作打开原项目的 `/panel/` —— **原项目入口完整保留**。

## 6. 实测踩到的四个坑（改代码时别再踩）

### 6.1 `workbuddy` 这个 provider id 不能用

```
WorkBuddy  workbuddy  copilot.tencent.com   ← 被 Magpie 内置默认值覆盖
```

Magpie 对内置 provider id（`workbuddy` / `openai` / `anthropic` 等）有写死的默认 `api`，
插件 `config` 里设的值不生效。**用自定义 id `wbbridge`。**

顺带：用 `workbuddy` 这个 id 登录会触发 Magpie **内置**的封号风险确认弹窗。

### 6.2 `usage` 里的地址必须来自 `getAuth()`

不能固定用 `cfg.baseURL`（默认 7863），否则用户填了别的地址就显示「连不上」。

### 6.3 `provider.models` 有时拿不到 `ctx.auth`

不同 Magpie 版本行为不一致。解法是记住上次成功解析的地址做兜底：

```js
let lastKnownBase = cfg.baseURL;
const endpointFor = (auth) => {
  const r = resolveEndpoint({ ...cfg, baseURL: lastKnownBase }, auth);
  if (r.base) lastKnownBase = r.base;
  return r;
};
```

### 6.4 `used` + `limit` 但缺 `amount` → 进度条显示 0%

```json
{ "used": 1580, "limit": 7000, "remaining": 0 }    // ← 错，显示 0%
{ "amount": 5420, "limit": 7000, "remaining": 22.57 } // ← 对
```

必须给 `amount`（分子）+ `limit`（分母），Magpie 自己算百分比。
`.github/workflows/verify.yml` 里有一条专门的形状回归断言盯这个。

## 7. 自动追上游变化

`.github/workflows/upstream-sync.yml` 每天 UTC 03:17 跑 `tools/check-upstream.mjs`：

1. 比对 `upstream.lock.json` 里锁定的上游文件 blob SHA
2. 有变化 → 自动 bump 基线、开 PR（分支 `upstream/sync-<日期>`）
3. 同时开 Issue 提醒，正文列出「哪些契约变了、该改哪个插件文件」

`upstream.lock.json` 只锁 4 条契约（桥接只依赖 HTTP 接口形状）：

| 契约 | 依赖什么 |
|---|---|
| `http-routes` | 端点路径（`/status`、`/v1/models`、`/panel/`） |
| `status-credits` | `/status` 的 `credits` 字段 |
| `account-status` | 账号 `Status` 的 `credits`/`realm`/`disabled`/`cooling` |
| `model-catalog` | `/v1/models` 的字段 |

本地手动跑：

```bash
node tools/check-upstream.mjs          # 看报告
node tools/check-upstream.mjs --bump   # 复核后推进基线
node tools/check-upstream.mjs --json   # 机器可读
```

## 8. 风险

1. **账号封禁风险真实存在。** Magpie 内置提示写明腾讯会封禁「在 WorkBuddy 之外被使用的账号」，
   国际版已有通过其他 agent 被封的案例。风险由使用者承担。
2. **网关必须一直运行。** 插件是薄壳，网关挂了就没模型没积分
   （已做优雅降级：显示「连不上 127.0.0.1:7863」+ 重新检测按钮，但不会自己拉起网关）。
3. **只接自己授权的账号。**

## 9. 许可

MIT。协议知识参考自：

- [workbuddy2api-panel](https://github.com/misakano7545/workbuddy2api-panel)（MIT, © misakano7545 / linguo2625469 / Sliverkiss）
- [MiraiHub](https://github.com/xiaofan6ya/MiraiHub)（MIT, © HanHan666666 / Chris）
- 架构思路参考 [magpie-our-free-model](https://github.com/mu-zi-lee/magpie-our-free-model)（MIT, © mu-zi-lee）

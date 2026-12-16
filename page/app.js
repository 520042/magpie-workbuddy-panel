// app.js — WorkBuddy 面板（沙箱页）。数据来自 data.js 快照；动作经 magpie.options.set({request}) 触发。
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var view = "accounts";
  var pending = null;
  var pendingTimer = null;
  var usageData = null;
  var usageError = "";
  var cfgDirty = false;
  var ui = { taskCode: "chat_5", logCh: "" };

  // 与 index.mjs 的 opt(name, default) 默认值保持一致（页面显示兜底用）
  var DEFAULTS = {
    promptMode: "custom", promptText: "", hiddenModels: "", daemonPort: "47863",
    activityHours: "10", travelHours: "9,21", growthHours: "1", keepaliveHours: "22",
    blackcatHours: "23", compensationHours: "9,21", sweepHours: "9",
    autoActivity: false, autoTravel: false, autoGrowth: false, autoKeepalive: false,
    autoBlackcat: false, autoCompensation: false, autoSweep: false
  };

  var ACTION_LABELS = {
    checkin: "全量签到", balance: "刷新余额", travel: "猫猫旅行", activity: "活跃上报",
    streak: "连登兑换+抽奖", compensation: "检查补偿", sweep: "扫描并补领",
    growth: "成长任务", probe: "探活", tick: "立即跑定时器",
    refresh_snapshot: "刷新快照", save_config: "保存配置"
  };

  var TASK_TITLES = {
    chat_5: "chat_5 — 上报 5 条对话活跃事件",
    first_buddy: "first_buddy — 解锁第一只 Buddy",
    "Model_chat_GLM5.2": "Model_chat_GLM5.2 — GLM-5.2 对话并上报",
    RichMeow_Chat: "RichMeow_Chat — 桌面指纹事件链",
    Buddy_App: "Buddy_App — 进入 Buddy 应用事件链",
    Buddy_App_QQ: "Buddy_App_QQ — 同 Buddy_App（覆盖 QQ）",
    automation_1: "automation_1 — 定时任务创建事件",
    Library_read: "Library_read — 读资料库介绍",
    template_5: "template_5 — 5 组模板使用事件",
    playbook_prompt: "playbook_prompt — 灵感案例 Prompt 事件",
    create_canvas: "create_canvas — 画布创建/打开事件",
    Hp_Appearance: "Hp_Appearance — 主题皮肤生效事件",
    black_cat: "black_cat — 夜猫子夜间对话"
  };
  var TASK_CODES = Object.keys(TASK_TITLES);

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function snap() {
    return window.WBPANEL || {
      accounts: [], credits: {}, logs: [], lastRuns: {}, modelRest: {}, receipts: {},
      options: {}, creditHistory: [], models: {}, taskSweep: { at: 0, stats: null },
    };
  }
  function fmtTime(t) {
    if (!t) return "-";
    try { return new Date(t).toLocaleString("zh-CN", { hour12: false }); } catch (e) { return String(t); }
  }
  function fmtNum(n) {
    if (n == null || n === "") return "-";
    var x = Number(n);
    if (!isFinite(x)) return esc(String(n));
    return x.toLocaleString("zh-CN");
  }
  function shortId(s) { return String(s || "").slice(0, 8); }
  function acctName(a) {
    var n = a.nickname || a.accountId || shortId(a.uid);
    var k = String(a.key || "");
    var i = k.indexOf("#");
    if (i >= 0) return n + " (" + k.slice(i + 1).slice(0, 24) + ")";
    return n;
  }
  function typeLabel(t) {
    if (t === "oauth") return "OAuth 登录";
    if (t === "api") return "API Key";
    return t || "-";
  }
  function actionLabel(a) { return ACTION_LABELS[a] || a || "动作"; }
  function resultsSummary(rs) {
    if (!Array.isArray(rs) || !rs.length) return "-";
    var errs = rs.filter(function (x) { return x && x.error; });
    return rs.length + " 个账号" + (errs.length ? " · 失败 " + errs.length : "");
  }

  function showPending() {
    var el = $("pending");
    if (!pending) { el.hidden = true; return; }
    el.hidden = false;
    if (pending.local) {
      el.className = "pending " + (pending.err ? "err" : "ok");
      el.textContent = pending.text || "";
      return;
    }
    var s = snap();
    var r = (s.receipts || {})[pending.id];
    el.className = "pending" + (r ? (r.status === "ok" ? " ok" : " err") : "");
    if (r) el.textContent = "动作 " + actionLabel(r.action) + "：" + (r.status === "ok" ? "完成" : "失败") + (r.message ? " — " + r.message : "");
    else el.textContent = "已提交动作 " + actionLabel(pending.action) + "，等待后台执行…";
  }
  function clearPendingSoon(ms) {
    clearTimeout(pendingTimer);
    pendingTimer = setTimeout(function () { pending = null; showPending(); }, ms);
  }
  function flash(text, isErr) {
    pending = { local: true, text: text, err: !!isErr };
    showPending();
    clearPendingSoon(5000);
  }

  async function sendAction(action, params) {
    var id = "r" + Date.now() + Math.random().toString(36).slice(2, 6);
    pending = { id: id, action: action };
    showPending();
    clearPendingSoon(15000);
    try {
      var opts = (await magpie.options.get()) || {};
      await magpie.options.set(Object.assign({}, opts, { request: { id: id, action: action, params: params || {} } }));
    } catch (e) {
      pending = null;
      var el = $("pending");
      el.hidden = false; el.className = "pending err";
      el.textContent = "提交动作失败：" + (e && e.message ? e.message : e);
      clearPendingSoon(8000);
    }
  }

  function btn(label, action, params, cls) {
    return '<button class="btn ' + (cls || "") + '" data-action="' + esc(action) + '" data-params="' + esc(JSON.stringify(params || {})) + '" type="button">' + esc(label) + "</button>";
  }

  function renderAccounts() {
    var s = snap();
    var accts = s.accounts || [];
    var cn = accts.filter(function (a) { return a.realm === "cn"; }).length;
    var intl = accts.filter(function (a) { return a.realm === "global"; }).length;
    var html = '<div class="kpis">' +
      '<div class="kpi"><div class="v">' + accts.length + '</div><div class="k">账号总数</div></div>' +
      '<div class="kpi"><div class="v">' + cn + '</div><div class="k">国内站</div></div>' +
      '<div class="kpi"><div class="v">' + intl + '</div><div class="k">国际站</div></div>' +
      '<div class="kpi"><div class="v">' + Object.keys(s.modelRest || {}).length + '</div><div class="k">模型冷却项</div></div>' +
      '</div>';
    html += '<div class="card"><h3>批量操作</h3><div class="row">' +
      btn("全量签到", "checkin", {}, "primary") + btn("刷新余额", "balance") + btn("猫猫旅行", "travel") +
      btn("活跃上报", "activity") + btn("连登兑换+抽奖", "streak") + btn("检查补偿", "compensation") +
      btn("扫描补领", "sweep") + btn("立即跑定时器", "tick", { force: true }) +
      '</div></div>';
    html += "<table><thead><tr><th>账号</th><th>域</th><th>类型</th><th>凭据到期</th><th>最近余额</th><th>操作</th></tr></thead><tbody>";
    if (!accts.length) html += '<tr><td colspan="6" class="muted">没有已登录的 WorkBuddy 账号（先在 Providers 页登录 workbuddy / workbuddy-ai）。</td></tr>';
    for (var i = 0; i < accts.length; i++) {
      var a = accts[i];
      var c = (s.credits || {})[a.uid];
      var bal = c ? (fmtNum(c.remain) + " / " + (c.total === -1 ? "不限" : fmtNum(c.total)) + ' <span class="muted">' + esc(fmtTime(c.t)) + "</span>") : '<span class="muted">-</span>';
      var exp = a.expires ? (a.expired ? '<span class="tag bad">已过期</span>' : esc(fmtTime(a.expires))) : "-";
      html += "<tr><td><strong>" + esc(acctName(a)) + '</strong><br><span class="mono muted">' + esc(shortId(a.uid)) + "</span></td>" +
        "<td>" + (a.realm === "global" ? "国际站" : "国内站") + "</td><td>" + esc(typeLabel(a.type)) + (a.enterprise ? ' <span class="tag">企业</span>' : "") + "</td>" +
        "<td>" + exp + "</td><td>" + bal + "</td>" +
        '<td class="row">' + btn("签到", "checkin", { uid: a.uid }) + btn("余额", "balance", { uid: a.uid }) + btn("旅行", "travel", { uid: a.uid }) +
        btn("活跃", "activity", { uid: a.uid }) + btn("成长", "growth", { uid: a.uid }) + btn("补偿", "compensation", { uid: a.uid }) + btn("探活", "probe", { uid: a.uid }) +
        "</td></tr>";
    }
    html += "</tbody></table>";
    return html;
  }

  function renderUsage() {
    var html = '<div class="card"><h3>用量（magpie 平台全局 · 近 7 天）</h3>';
    if (usageError) html += '<p class="muted">读取 magpie 用量失败：' + esc(usageError) + "</p>";
    if (usageData) {
      var u = usageData || {};
      html += '<div class="kpis">' +
        '<div class="kpi"><div class="v">' + fmtNum(u.calls) + '</div><div class="k">调用次数</div></div>' +
        '<div class="kpi"><div class="v">' + fmtNum(u.errors) + '</div><div class="k">错误数</div></div>' +
        '<div class="kpi"><div class="v">' + fmtNum(u.input) + '</div><div class="k">输入 tokens</div></div>' +
        '<div class="kpi"><div class="v">' + fmtNum(u.output) + '</div><div class="k">输出 tokens</div></div>' +
        '<div class="kpi"><div class="v">' + fmtNum(u.cacheRead) + '</div><div class="k">缓存读取</div></div>' +
        '<div class="kpi"><div class="v">' + fmtNum(u.cost) + '</div><div class="k">成本（USD）</div></div>' +
        '</div>';
      var list = Array.isArray(u.models) ? u.models : [];
      if (list.length) {
        html += "<table><thead><tr><th>模型</th><th>调用</th><th>输入</th><th>输出</th><th>成本</th></tr></thead><tbody>";
        list.forEach(function (m) {
          html += "<tr><td class='mono'>" + esc(m.model || m.id || "") + "</td><td>" + fmtNum(m.calls) + "</td><td>" + fmtNum(m.input) + "</td><td>" + fmtNum(m.output) + "</td><td>" + fmtNum(m.cost) + "</td></tr>";
        });
        html += "</tbody></table>";
      } else {
        html += '<p class="muted">暂无模型明细</p>';
      }
    } else if (!usageError) {
      html += '<p class="muted">正在读取 magpie 用量汇总（usage:summary）…</p>';
    }
    html += "</div>";
    return html;
  }

  function renderPackages() {
    var s = snap();
    var hist = s.creditHistory || [];
    var accts = s.accounts || [];
    var latest = {};
    hist.forEach(function (h) { latest[h.uid] = h; });
    var html = '<div class="card"><h3>各账号最新余额</h3><table><thead><tr><th>账号</th><th>域</th><th>剩余</th><th>总额</th><th>最近到期</th><th>时间</th></tr></thead><tbody>';
    if (!accts.length) html += '<tr><td colspan="6" class="muted">暂无数据（先点「刷新余额」）</td></tr>';
    accts.forEach(function (a) {
      var h = latest[a.uid] || (s.credits || {})[a.uid];
      var eb = h && h.buckets && h.buckets.length ? h.buckets[0] : null;
      html += "<tr><td>" + esc(acctName(a)) + "</td><td>" + (a.realm === "global" ? "国际站" : "国内站") + "</td><td>" + (h ? fmtNum(h.remain) : "-") + "</td><td>" + (h ? (h.total === -1 ? "不限" : fmtNum(h.total)) : "-") + "</td><td>" + (eb ? esc(eb.date + " · " + fmtNum(eb.remain)) : "-") + "</td><td>" + (h ? esc(fmtTime(h.t)) : "-") + "</td></tr>";
    });
    html += "</tbody></table></div>";

    var withB = [];
    accts.forEach(function (a) {
      var h = latest[a.uid];
      if (h && Array.isArray(h.buckets) && h.buckets.length) withB.push({ a: a, h: h });
    });
    html += '<div class="card"><h3>积分到期构成（最近一次刷新）</h3>';
    if (!withB.length) html += '<p class="muted">暂无构成数据（点一次「刷新余额」后生成）</p>';
    else {
      html += "<table><thead><tr><th>账号</th><th>到期日</th><th>到期剩余</th></tr></thead><tbody>";
      withB.forEach(function (x) {
        x.h.buckets.forEach(function (b) {
          html += "<tr><td>" + esc(acctName(x.a)) + "</td><td>" + esc(b.date || "") + "</td><td>" + fmtNum(b.remain) + "</td></tr>";
        });
      });
      html += "</tbody></table>";
    }
    html += "</div>";

    var recent = hist.slice(-50).reverse();
    html += '<div class="card"><h3>积分历史（最近 ' + recent.length + ' 条）</h3><table><thead><tr><th>时间</th><th>账号</th><th>剩余</th><th>总额</th></tr></thead><tbody>';
    if (!recent.length) html += '<tr><td colspan="4" class="muted">暂无记录</td></tr>';
    recent.forEach(function (h) {
      var a = accts.find(function (x) { return x.uid === h.uid; });
      html += "<tr><td>" + esc(fmtTime(h.t)) + "</td><td>" + esc(a ? acctName(a) : shortId(h.uid)) + "</td><td>" + fmtNum(h.remain) + "</td><td>" + (h.total === -1 ? "不限" : fmtNum(h.total)) + "</td></tr>";
    });
    html += "</tbody></table></div>";
    return html;
  }

  function renderTasks() {
    var s = snap();
    var html = '<div class="card"><h3>任务中心</h3><div class="row">' +
      btn("扫描并补领", "sweep", {}, "primary") + btn("全部成长任务（全账号）", "growth", {}) + btn("活跃上报", "activity") + btn("猫猫旅行", "travel") +
      '</div><div class="row" style="margin-top:8px"><label class="muted" for="taskCode">单任务：</label><select id="taskCode">' +
      TASK_CODES.map(function (c) {
        return '<option value="' + esc(c) + '"' + (ui.taskCode === c ? " selected" : "") + ">" + esc(TASK_TITLES[c] || c) + "</option>";
      }).join("") +
      '</select>' + btn("对全部账号执行", "growth", { code: "__SELECTED__" }) + "</div></div>";

    var runs = s.lastRuns || {};
    var rows = Object.keys(runs).filter(function (k) { return k.indexOf(":") < 0 && runs[k] && runs[k].at; });
    rows.sort(function (a, b) { return (runs[b].at || 0) - (runs[a].at || 0); });
    html += '<div class="card"><h3>最近任务结果</h3>';
    if (!rows.length) html += '<p class="muted">暂无记录（点上面的按钮或等待定时任务后出现）</p>';
    else {
      html += "<table><thead><tr><th>任务</th><th>时间</th><th>结果</th><th>账号</th></tr></thead><tbody>";
      rows.slice(0, 20).forEach(function (k) {
        var v = runs[k];
        var n = Array.isArray(v.results) ? v.results.length : 0;
        html += "<tr><td>" + esc(actionLabel(k)) + (v.manual ? ' <span class="tag">手动</span>' : "") + "</td><td>" + esc(fmtTime(v.at)) + "</td><td>" + esc(resultsSummary(v.results)) + "</td><td>" + n + "</td></tr>";
      });
      html += "</tbody></table>";
    }
    html += "</div>";

    var rc = s.receipts || {};
    var rids = Object.keys(rc).filter(function (k) { return rc[k] && rc[k].at; });
    rids.sort(function (a, b) { return (rc[b].at || 0) - (rc[a].at || 0); });
    html += '<div class="card"><h3>最近动作回执</h3>';
    if (!rids.length) html += '<p class="muted">暂无</p>';
    else {
      html += "<table><thead><tr><th>时间</th><th>动作</th><th>状态</th><th>消息</th></tr></thead><tbody>";
      rids.slice(0, 10).forEach(function (id) {
        var r = rc[id];
        html += "<tr><td>" + esc(fmtTime(r.at)) + "</td><td>" + esc(actionLabel(r.action)) + "</td><td>" + (r.status === "ok" ? '<span class="tag ok">完成</span>' : '<span class="tag bad">失败</span>') + "</td><td>" + esc(r.message || "") + "</td></tr>";
      });
      html += "</tbody></table>";
    }
    html += "</div>";

    var sw = s.taskSweep || {};
    html += '<div class="card"><h3>最近补领扫描</h3>';
    if (!sw.at) html += '<p class="muted">暂无（点「扫描并补领」后出现）</p>';
    else html += "<p>" + esc(fmtTime(sw.at)) + " · " + esc(resultsSummary(sw.stats)) + "</p>";
    html += "</div>";
    return html;
  }

  function renderModels() {
    var s = snap();
    var models = s.models || {};
    var provs = Object.keys(models);
    var html = "";
    if (!provs.length) html += '<div class="card"><h3>模型</h3><p class="muted">暂无模型缓存：打开 Providers 页或发一次请求后，宿主会把模型清单上报到快照。</p></div>';
    provs.forEach(function (pid) {
      var box = models[pid] || {};
      var items = Array.isArray(box.items) ? box.items : [];
      html += '<div class="card"><h3>' + esc(pid) + " · " + items.length + " 个模型" + (box.at ? ' <span class="muted">' + esc(fmtTime(box.at)) + "</span>" : "") + "</h3>";
      if (!items.length) html += '<p class="muted">暂无</p>';
      else {
        html += "<table><thead><tr><th>模型</th><th>名称</th><th>上下文</th><th>输出上限</th><th>档位</th><th>默认档</th><th>倍率</th></tr></thead><tbody>";
        items.forEach(function (m) {
          html += "<tr><td class='mono'>" + esc(m.id) + "</td><td>" + esc(m.name || "") + "</td><td>" + fmtNum(m.context) + "</td><td>" + fmtNum(m.maxTokens) + "</td><td>" + esc((m.efforts || []).join(", ")) + "</td><td>" + esc(m.defaultEffort || "") + "</td><td>" + esc(m.rate || "") + "</td></tr>";
        });
        html += "</tbody></table>";
      }
      html += "</div>";
    });
    var rest = s.modelRest || {};
    html += '<div class="card"><h3>6004 模型级冷却表</h3><table><thead><tr><th>账号|模型</th><th>恢复时间</th><th>剩余</th></tr></thead><tbody>';
    var keys = Object.keys(rest);
    if (!keys.length) html += '<tr><td colspan="3" class="muted">暂无</td></tr>';
    keys.forEach(function (k) {
      var until = rest[k];
      var left = Math.max(0, until - Date.now());
      html += "<tr><td class='mono'>" + esc(k) + "</td><td>" + esc(fmtTime(until)) + "</td><td>" + Math.ceil(left / 60000) + " 分钟</td></tr>";
    });
    html += "</tbody></table></div>";
    return html;
  }

  function renderConfig() {
    var o = snap().options || {};
    function val(k) {
      return (o[k] !== undefined && o[k] !== null && o[k] !== "") ? o[k] : DEFAULTS[k];
    }
    function inp(key, label, type) {
      return "<label>" + esc(label) + '</label><input id="opt_' + key + '" type="' + (type || "text") + '" value="' + esc(val(key)) + '">';
    }
    function chk(key, label) {
      return '<label class="check">' + esc(label) + '</label><input id="opt_' + key + '" type="checkbox"' + (o[key] === true ? " checked" : "") + ">";
    }
    var mode = String(val("promptMode"));
    var modes = [
      ["custom", "custom — 替换全部 system 提示词"],
      ["append", "append — 追加一条 system 提示词"],
      ["passthrough", "passthrough — 不改提示词"]
    ];
    var html = '<div class="card"><h3>插件选项（写入 magpie 的包选项）</h3><div class="form" id="cfgForm">' +
      "<label>提示词模式</label><select id='opt_promptMode'>" +
      modes.map(function (m) { return "<option value='" + m[0] + "'" + (mode === m[0] ? " selected" : "") + ">" + esc(m[1]) + "</option>"; }).join("") + "</select>" +
      "<label>自定义提示词（留空用内置）</label><textarea id='opt_promptText' rows='4'>" + esc(val("promptText") || "") + "</textarea>" +
      inp("hiddenModels", "隐藏模型（逗号分隔）") +
      inp("daemonPort", "daemon 端口", "number") +
      chk("autoActivity", "自动活跃上报") + inp("activityHours", "活跃小时（逗号分隔）", "text") +
      chk("autoTravel", "自动猫猫旅行") + inp("travelHours", "旅行小时（逗号分隔）") +
      chk("autoGrowth", "自动成长任务") + inp("growthHours", "成长小时（逗号分隔）") +
      chk("autoKeepalive", "自动保活刷新") + inp("keepaliveHours", "保活小时（逗号分隔）") +
      chk("autoBlackcat", "自动夜猫子") + inp("blackcatHours", "夜猫子小时（逗号分隔）") +
      chk("autoCompensation", "自动补偿检查") + inp("compensationHours", "补偿小时（逗号分隔）") +
      chk("autoSweep", "自动扫描补领") + inp("sweepHours", "补领小时（逗号分隔）") +
      '</div><div class="row" style="margin-top:10px"><button class="btn primary" id="saveCfg" type="button">保存选项</button><span class="muted">保存会触发插件宿主重启一次（正常现象）。</span></div></div>';
    return html;
  }

  function renderLogs() {
    var s = snap();
    var logs = (s.logs || []).slice().reverse().filter(function (l) { return !ui.logCh || l.channel === ui.logCh; });
    var html = '<div class="card"><h3>运行日志（最近 ' + logs.length + ' 条）</h3><div class="row" style="margin-bottom:8px">' +
      '<select id="logCh">' + [["", "全部频道"], ["system", "system"], ["tasks", "tasks"], ["daemon", "daemon"]].map(function (o) {
        return '<option value="' + o[0] + '"' + (ui.logCh === o[0] ? " selected" : "") + ">" + o[1] + "</option>";
      }).join("") + "</select>" +
      btn("刷新快照", "refresh_snapshot") + "</div>" +
      '<pre class="log" id="logBox">' + (logs.length ? logs.map(function (l) {
        return esc(fmtTime(l.t) + " [" + (l.channel || "-") + "/" + (l.level || "info") + "] " + l.msg);
      }).join("\n") : "暂无日志") + "</pre></div>";
    return html;
  }

  function render() {
    var s = snap();
    $("ver").textContent = s.version ? "v" + s.version : "";
    $("gen").textContent = s.generated ? "快照 " + fmtTime(s.generated) : "暂无快照";
    var html = "";
    if (view === "accounts") html = renderAccounts();
    else if (view === "usage") html = renderUsage();
    else if (view === "packages") html = renderPackages();
    else if (view === "taskscenter") html = renderTasks();
    else if (view === "models") html = renderModels();
    else if (view === "config") html = renderConfig();
    else if (view === "logs") html = renderLogs();
    $("view").innerHTML = html;
    showPending();
    bind();
  }

  function bind() {
    document.querySelectorAll("#view [data-action]").forEach(function (b) {
      b.onclick = function () {
        var action = b.getAttribute("data-action");
        var params = {};
        try { params = JSON.parse(b.getAttribute("data-params") || "{}"); } catch (e) { params = {}; }
        if (action === "growth" && params.code === "__SELECTED__") {
          var sel = $("taskCode");
          params.code = sel ? sel.value : (ui.taskCode || "chat_5");
        }
        sendAction(action, params);
      };
    });
    var taskSel = $("taskCode");
    if (taskSel) taskSel.onchange = function () { ui.taskCode = taskSel.value; };
    var logCh = $("logCh");
    if (logCh) logCh.onchange = function () { ui.logCh = logCh.value; render(); };
    var cfgForm = $("cfgForm");
    if (cfgForm) {
      var mark = function () { cfgDirty = true; };
      cfgForm.addEventListener("input", mark);
      cfgForm.addEventListener("change", mark);
    }
    var save = $("saveCfg");
    if (save) save.onclick = async function () {
      try {
        var opts = (await magpie.options.get()) || {};
        var patch = {};
        var emptyOk = { promptText: true, hiddenModels: true };
        ["promptMode", "promptText", "hiddenModels", "daemonPort", "activityHours", "travelHours", "growthHours", "keepaliveHours", "blackcatHours", "compensationHours", "sweepHours"].forEach(function (k) {
          var el = $("opt_" + k);
          if (!el) return;
          var v = String(el.value == null ? "" : el.value).trim();
          if (k === "daemonPort") {
            var n = Number(v);
            patch[k] = (Number.isInteger(n) && n >= 1 && n <= 65535) ? n : Number(DEFAULTS.daemonPort);
            return;
          }
          if (v === "" && !emptyOk[k]) { patch[k] = DEFAULTS[k]; return; }
          patch[k] = v;
        });
        ["autoActivity", "autoTravel", "autoGrowth", "autoKeepalive", "autoBlackcat", "autoCompensation", "autoSweep"].forEach(function (k) {
          var el = $("opt_" + k);
          if (el) patch[k] = !!el.checked;
        });
        var next = Object.assign({}, opts, patch);
        delete next.request;
        await magpie.options.set(next);
        cfgDirty = false;
        flash("配置已保存（插件宿主会重启一次，属正常现象）");
      } catch (e) {
        flash("保存失败：" + (e && e.message ? e.message : e), true);
      }
    };
  }

  async function reload() {
    if (window.__wbLoadData) await window.__wbLoadData();
    render();
  }

  async function loadUsage() {
    try {
      if (typeof magpie === "undefined" || !magpie || !magpie.read) { usageError = "bridge 无 read"; return; }
      usageData = await magpie.read("usage:summary", { period: "7d" });
      usageError = "";
    } catch (e) { usageError = (e && e.message) ? e.message : String(e); }
  }

  function isEditingField() {
    var el = document.activeElement;
    if (!el || !el.closest) return false;
    if (!el.closest("#view")) return false;
    var tag = el.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
  }

  async function start() {
    try { if (window.magpie && magpie.ready) await magpie.ready; } catch (e) { /* ignore */ }
    document.querySelectorAll("#tabs .tab").forEach(function (t) {
      t.onclick = function () {
        document.querySelectorAll("#tabs .tab").forEach(function (x) { x.classList.remove("on"); });
        t.classList.add("on");
        view = t.getAttribute("data-view");
        cfgDirty = false;
        render();
        if (view === "usage") { loadUsage().then(render); }
      };
    });
    $("refresh").onclick = function () {
      reload().then(function () { if (view === "usage") loadUsage().then(render); });
    };
    await reload();
    if (view === "usage") { loadUsage().then(render); }
    // 每 3 秒重读快照：只在「没有在编辑」且「配置页无未保存改动」时重绘，避免清空输入/下拉/滚动
    setInterval(function () {
      if (!window.__wbLoadData) return;
      window.__wbLoadData().then(function () {
        var s = snap();
        if (pending && pending.id && !pending.seen && (s.receipts || {})[pending.id]) {
          pending.seen = true;
          showPending();
          clearPendingSoon(8000);
        }
        if (view === "config" && cfgDirty) return;
        if (isEditingField()) return;
        render();
      });
    }, 3000);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();

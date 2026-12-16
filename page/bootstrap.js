// bootstrap.js — 加载/重载 data.js 快照（沙箱页无网络，只能读同目录文件）。
(function () {
  var prevScript = null;
  window.__wbLoadData = function () {
    return new Promise(function (resolve) {
      try { if (prevScript && prevScript.parentNode) prevScript.parentNode.removeChild(prevScript); } catch (e) { /* ignore */ }
      var s = document.createElement("script");
      s.src = "data.js?t=" + Date.now();
      prevScript = s;
      s.onload = function () { resolve(true); };
      s.onerror = function () { resolve(false); };
      document.head.appendChild(s);
      setTimeout(function () { resolve(Boolean(window.WBPANEL)); }, 1500);
    });
  };
})();

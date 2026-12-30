// magpie-share sidebar page — login, status, provider toggles
(async () => {
  await magpie.ready;

  const $ = (s) => document.getElementById(s);
  const unauth = $("unauth");
  const loginForm = $("loginForm");
  const dashboard = $("dashboard");
  const msg = $("msg");

  const base = magpie.service || "http://127.0.0.1:19520/";
  async function api(path, opts = {}) {
    const res = await fetch(base + path, opts);
    return res.json();
  }

  function show(el) { el.style.display = "block"; }
  function hide(el) { el.style.display = "none"; }
  let showingLogin = false;

  // --- show login form ---
  $("btnShowLogin").addEventListener("click", () => {
    hide(unauth);
    show(loginForm);
    showingLogin = true;
    $("u").focus();
  });

  // --- cancel login ---
  $("btnCancel").addEventListener("click", () => {
    hide(loginForm);
    show(unauth);
    showingLogin = false;
    msg.style.display = "none";
  });

  // --- login ---
  $("btnLogin").addEventListener("click", async () => {
    const u = $("u").value.trim(), p = $("p").value;
    if (!u || !p) { showMsg("请输入用户名和密码", "err"); return; }
    $("btnLogin").disabled = true;
    $("btnLogin").textContent = "登录中...";
    try {
      const d = await api("api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: u, password: p }) });
      if (d.ok) {
        showingLogin = false;
        showMsg("登录成功！" + d.user, "ok");
        setTimeout(loadStatus, 800);
      } else {
        showMsg(d.error || "登录失败", "err");
        $("btnLogin").disabled = false;
        $("btnLogin").textContent = "登录 / 注册";
      }
    } catch {
      showMsg("连接失败", "err");
      $("btnLogin").disabled = false;
      $("btnLogin").textContent = "登录 / 注册";
    }
  });

  // --- logout ---
  $("btnLogout").addEventListener("click", async () => {
    try { await api("api/logout", { method: "POST" }); } catch {}
    showingLogin = false;
    hide(dashboard);
    show(unauth);
    $("u").value = "";
    $("p").value = "";
  });

  function showMsg(t, c) { msg.textContent = t; msg.className = "msg " + c; }

  // --- load status ---
  async function loadStatus() {
    try {
      const s = await api("api/status");
      if (!s.loggedIn) {
        if (!showingLogin) {
          hide(loginForm);
          hide(dashboard);
          show(unauth);
        }
        return;
      }
      // logged in → show dashboard
      hide(unauth);
      hide(loginForm);
      show(dashboard);
      $("dbUser").textContent = s.user || "—";
      $("dbStatus").textContent = s.connected ? "已连接" : "未连接";
      $("dbDot").className = "status " + (s.connected ? "online" : "offline");

      // Load providers from magpie + toggle state from host
      try {
        const [provs, toggles] = await Promise.all([
          magpie.read("providers:list"),
          api("api/providers")
        ]);
        const enabled = toggles.enabled || {};
        const list = $("providerList");
        if (!provs || !provs.length) { list.innerHTML = '<p class="hint">暂无供应商</p>'; return; }
        list.innerHTML = provs.map(p => {
          const on = enabled[p.id] !== false;
          return `<div class="row">
            <span class="provider-name">${esc(p.name || p.id)}</span>
            <label class="toggle">
              <input type="checkbox" data-pid="${esc(p.id)}" ${on ? "checked" : ""}>
              <span class="slider"></span>
            </label>
          </div>`;
        }).join("");

        list.querySelectorAll("input[type=checkbox]").forEach(cb => {
          cb.addEventListener("change", async () => {
            try {
              await api("api/providers/toggle", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ id: cb.dataset.pid, enabled: cb.checked })
              });
            } catch {}
          });
        });
      } catch {}
    } catch {
      if (!showingLogin) {
        hide(loginForm);
        hide(dashboard);
        show(unauth);
      }
      setTimeout(loadStatus, 2000);
    }
  }

  function esc(s) { return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;"); }

  loadStatus();
  setInterval(loadStatus, 5000);
})();
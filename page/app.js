// magpie-share sidebar page — login, status, provider toggles
(async () => {
  await magpie.ready;

  const $ = (s) => document.getElementById(s);
  const loginForm = $("loginForm");
  const dashboard = $("dashboard");
  const msg = $("msg");

  // Desktop window gets no magpie.service; web gets a proxied path
  const base = magpie.service || "http://127.0.0.1:19520/";
  async function api(path, opts = {}) {
    const res = await fetch(base + path, opts);
    return res.json();
  }

  function show(el) { el.style.display = "block"; }
  function hide(el) { el.style.display = "none"; }

  // --- login form ---
  $("btnLogin").addEventListener("click", async () => {
    const u = $("u").value.trim(), p = $("p").value;
    if (!u || !p) { showMsg("请输入用户名和密码", "err"); return; }
    $("btnLogin").disabled = true;
    $("btnLogin").textContent = "登录中...";
    try {
      const d = await api("api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: u, password: p }) });
      if (d.ok) { showMsg("登录成功！" + d.user, "ok"); setTimeout(loadStatus, 800); }
      else { showMsg(d.error || "登录失败", "err"); $("btnLogin").disabled = false; $("btnLogin").textContent = "登录 / 注册"; }
    } catch { showMsg("连接失败", "err"); $("btnLogin").disabled = false; $("btnLogin").textContent = "登录 / 注册"; }
  });

  // --- logout ---
  $("btnLogout").addEventListener("click", async () => {
    try { await api("api/logout", { method: "POST" }); } catch {}
    hide(dashboard);
    show(loginForm);
    msg.style.display = "none";
    $("u").value = "";
    $("p").value = "";
  });

  function showMsg(t, c) { msg.textContent = t; msg.className = "msg " + c; }

  // --- load status ---
  async function loadStatus() {
    try {
      const s = await api("api/status");
      if (!s.loggedIn) {
        hide(dashboard);
        show(loginForm);
        return;
      }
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
          const on = enabled[p.id] !== false; // default enabled
          return `<div class="row">
            <span class="provider-name">${esc(p.name || p.id)}</span>
            <label class="toggle">
              <input type="checkbox" data-pid="${esc(p.id)}" ${on ? "checked" : ""}>
              <span class="slider"></span>
            </label>
          </div>`;
        }).join("");

        // Toggle handler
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
      } catch (e) { $("providerList").innerHTML = '<p class="hint">无法加载供应商列表</p>'; }
    } catch (e) {
      // Host not ready yet — retry
      hide(dashboard);
      show(loginForm);
      setTimeout(loadStatus, 2000);
    }
  }

  function esc(s) { return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;"); }

  // Initial load + poll for status changes
  loadStatus();
  setInterval(loadStatus, 5000);
})();
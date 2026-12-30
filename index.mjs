// magpie-share: WebSocket relay tunnel + sidebar page for suppliers.
//
// Architecture:
//   page/boot.js (sandbox iframe) → location.replace → host :19520 (own CSP)
//   The host serves UI with permissive CSP, bypassing magpie's connect-src 'none'.
import fs from "node:fs";
import http from "node:http";
import crypto from "node:crypto";

let ws = null;
let reconnectTimer = null;
let backoff = 1000;
let running = false;
let relayUrl = "";
let token = "";
let user = "";
let apiServer = null;
let sessionToken = "";
const pending = new Map();
const pendingAbort = new Map();
const HOME = process.env.HOME || process.env.USERPROFILE || ".";

// --- logging ---
let logFile = null;
function initLog() {
  try {
    const dir = `${HOME}/.config/magpie`;
    try { fs.mkdirSync(dir, { recursive: true }); } catch {}
    logFile = `${dir}/magpie-share.log`;
    fs.writeFileSync(logFile, `=== ${new Date().toISOString()} ===\n`);
  } catch {}
}
function log(msg) {
  try { if (logFile) fs.appendFileSync(logFile, `${new Date().toISOString()} ${msg}\n`); } catch {}
  try { process.stderr.write(`[share] ${msg}\n`); } catch {}
}

// --- helpers ---
function tokenFile() { return `${HOME}/.config/magpie/magpie-share-token.json`; }
function togglesFile() { return `${HOME}/.config/magpie/magpie-share-toggles.json`; }
function loadToken() { try { return JSON.parse(fs.readFileSync(tokenFile(), "utf8")).token; } catch { return ""; } }
function saveToken(t) { try { fs.writeFileSync(tokenFile(), JSON.stringify({ token: t })); } catch {} }
function loadToggles() { try { return JSON.parse(fs.readFileSync(togglesFile(), "utf8")); } catch { return {}; } }
function saveToggles(t) { try { fs.writeFileSync(togglesFile(), JSON.stringify(t)); } catch {} }

// --- WebSocket ---
function connect() {
  if (!running || !token) return;
  try { ws = new WebSocket(relayUrl); } catch (e) { scheduleReconnect(); return; }
  ws.addEventListener("open", () => {
    try { ws.send(JSON.stringify({ type: "auth", token })); } catch(e) {}
  });
  ws.addEventListener("message", (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    if (msg.type === "auth_ok") { backoff = 1000; user = msg.provider_id || ""; log(`connected as ${user}`); }
    else if (msg.type === "auth_error") { log(`auth failed: ${msg.message}`); stop(); }
    else if (msg.type === "req") handleRequest(msg);
    else if (msg.type === "abort") handleAbort(msg.id);
  });
  ws.addEventListener("close", () => { ws = null; if (running) scheduleReconnect(); });
  ws.addEventListener("error", () => {});
}
function scheduleReconnect() {
  if (!running || reconnectTimer) return;
  reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); },
    Math.min(backoff = Math.min(backoff * 2, 30000), 30000));
}
function start() { running = true; connect(); }
function stop() {
  running = false; user = "";
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  if (ws) { try { ws.close(); } catch {} ws = null; }
  for (const ac of pendingAbort.values()) { try { ac.abort(); } catch {} }
  pending.clear(); pendingAbort.clear();
}

// --- proxy ---
async function handleRequest(msg) {
  const { id: rid, method, path, headers, body } = msg;
  let bodyBytes = undefined;
  if (body) { try { const buf = Buffer.from(body, "base64"); if (buf.length > 0) bodyBytes = buf; } catch { safeSend({ type: "error", id: rid, message: "bad body" }); return; } }
  const fh = new Headers();
  if (headers) for (const [k, v] of Object.entries(headers)) fh.set(k, v);
  fh.set("host", "127.0.0.1:3425");
  if (!fh.has("authorization")) fh.set("authorization", "Bearer magpie");
  const ac = new AbortController();
  pendingAbort.set(rid, ac);
  try {
    const res = await fetch(`http://127.0.0.1:3425${path}`, { method: method || "GET", headers: fh, body: bodyBytes, signal: ac.signal });
    pendingAbort.delete(rid);
    const rh = {};
    for (const [k, v] of res.headers.entries()) rh[k] = v;
    if (path === "/v1/models" && res.status === 200) {
      const toggles = loadToggles();
      const hasDisabled = Object.values(toggles).some(v => v === false);
      if (hasDisabled) {
        const raw = await res.text();
        try {
          const models = JSON.parse(raw);
          if (models.data && Array.isArray(models.data)) {
            models.data = models.data.filter(m => toggles[m.owned_by] !== false);
            ws.send(JSON.stringify({ type: "head", id: rid, status: 200, headers: { "content-type": "application/json" } }));
            ws.send(JSON.stringify({ type: "chunk", id: rid, data: Buffer.from(JSON.stringify(models)).toString("base64") }));
            ws.send(JSON.stringify({ type: "done", id: rid }));
            return;
          }
        } catch {}
      }
    }
    ws.send(JSON.stringify({ type: "head", id: rid, status: res.status, headers: rh }));
    if (res.body && res.status !== 204 && res.status !== 304) {
      const reader = res.body.getReader();
      while (true) { const { done, value } = await reader.read(); if (done) break; if (value && value.length > 0) ws.send(JSON.stringify({ type: "chunk", id: rid, data: Buffer.from(value).toString("base64") })); }
    }
    ws.send(JSON.stringify({ type: "done", id: rid }));
  } catch (err) { pendingAbort.delete(rid); if (err.name === "AbortError") return; safeSend({ type: "error", id: rid, message: err.message }); }
}
function safeSend(obj) { try { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); } catch {} }
function handleAbort(rid) { const ac = pendingAbort.get(rid); if (ac) { try { ac.abort(); } catch {} pendingAbort.delete(rid); } }

// --- UI HTML ---
function uiHTML(token) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="magpie-share-token" content="${token}">
<title>Magpie Share</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:system-ui,-apple-system,sans-serif;padding:16px;background:var(--magpie-bg,#0d1117);color:var(--magpie-fg,#c9d1d9)}
  h2{font-size:16px;margin-bottom:12px}
  .card{background:var(--magpie-card,#161b22);border:1px solid var(--magpie-border,#30363d);border-radius:8px;padding:16px;margin-bottom:12px}
  .row{display:flex;align-items:center;justify-content:space-between;padding:8px 0;border-bottom:1px solid var(--magpie-border,#30363d)}
  .row:last-child{border-bottom:none}
  .dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px}
  .dot.online{background:#3fb950}
  .dot.offline{background:#f85149}
  label{font-size:13px;display:block;margin-bottom:4px}
  input{width:100%;padding:8px 12px;background:var(--magpie-input,#0d1117);border:1px solid var(--magpie-border,#30363d);border-radius:6px;color:var(--magpie-fg,#c9d1d9);font-size:14px;margin-bottom:12px;outline:none}
  input:focus{border-color:#58a6ff}
  button{padding:8px 16px;border-radius:6px;font-size:13px;font-weight:500;cursor:pointer;border:1px solid var(--magpie-border,#30363d);width:100%}
  button:disabled{opacity:.6;cursor:default}
  .btn-primary{background:#238636;color:#fff}
  .btn-primary:hover{background:#2ea043}
  .btn-outline{background:transparent;color:var(--magpie-fg,#c9d1d9)}
  .btn-outline:hover{background:var(--magpie-card-hover,#21262d)}
  .btn-danger{background:transparent;color:#f85149}
  .btn-danger:hover{background:#2d1115}
  .msg{font-size:13px;padding:8px;border-radius:6px;margin-top:8px;display:none}
  .msg.ok{display:block;background:#033a16;border:1px solid #196c2e;color:#3fb950}
  .msg.err{display:block;background:#2d1115;border:1px solid #82262b;color:#f85149}
  .toggle{position:relative;display:inline-block;width:36px;height:20px}
  .toggle input{opacity:0;width:0;height:0;margin:0}
  .toggle .slider{position:absolute;cursor:pointer;top:0;left:0;right:0;bottom:0;background:#30363d;border-radius:20px;transition:.2s}
  .toggle .slider:before{position:absolute;content:"";height:14px;width:14px;left:3px;bottom:3px;background:#c9d1d9;border-radius:50%;transition:.2s}
  .toggle input:checked+.slider{background:#238636}
  .toggle input:checked+.slider:before{transform:translateX(16px)}
  .provider-name{font-size:13px;font-weight:500}
  .hint{font-size:12px;color:var(--magpie-muted,#8b949e);text-align:center;padding:8px 0}
  .cancel{font-size:12px;color:var(--magpie-muted,#8b949e);text-align:center;cursor:pointer;margin-top:8px}
  .cancel:hover{color:var(--magpie-fg,#c9d1d9)}
</style>
</head>
<body>
<div id="unauth" class="card" style="display:none">
  <h2>Magpie Share</h2>
  <div class="row"><span>状态</span><span><span class="dot offline"></span>未接入平台</span></div>
  <p class="hint">登录后可将此电脑的供应商共享给平台使用</p>
  <button class="btn-primary" id="btnShowLogin">登录平台</button>
</div>
<div id="loginForm" class="card" style="display:none">
  <h2>登录平台</h2>
  <label for="u">用户名</label>
  <input id="u" placeholder="3-32 位字母/数字">
  <label for="p">密码</label>
  <input id="p" type="password" placeholder="输入密码">
  <button class="btn-primary" id="btnLogin">登录 / 注册</button>
  <div class="cancel" id="btnCancel">取消</div>
  <div id="msg" class="msg"></div>
</div>
<div id="dashboard" style="display:none">
  <div class="card">
    <h2>连接状态</h2>
    <div class="row"><span>用户</span><span id="dbUser">—</span></div>
    <div class="row"><span>中继</span><span><span id="dbDot" class="dot offline"></span><span id="dbStatus">未连接</span></span></div>
    <button class="btn-danger" id="btnLogout" style="margin-top:8px">退出登录</button>
  </div>
  <div class="card">
    <h2>本机供应商</h2>
    <div id="providerList"><p class="hint">加载中...</p></div>
  </div>
</div>
<script>
(function(){
  const TOKEN = document.querySelector('meta[name="magpie-share-token"]').content;
  const $=s=>document.getElementById(s);
  const unauth=$("unauth"),loginForm=$("loginForm"),dashboard=$("dashboard"),msg=$("msg");
  let showingLogin=false;

  function hide(e){e.style.display="none"}
  function show(e){e.style.display="block"}

  async function api(path,opts={}){
    opts.headers=opts.headers||{};
    opts.headers["x-magpie-share-token"]=TOKEN;
    return (await fetch(path,opts)).json();
  }

  $("btnShowLogin").addEventListener("click",()=>{hide(unauth);show(loginForm);showingLogin=true;$("u").focus()});
  $("btnCancel").addEventListener("click",()=>{hide(loginForm);show(unauth);showingLogin=false;msg.style.display="none"});

  $("btnLogin").addEventListener("click",async()=>{
    const u=$("u").value.trim(),p=$("p").value;
    if(!u||!p){showMsg("请输入用户名和密码","err");return}
    $("btnLogin").disabled=true;$("btnLogin").textContent="登录中...";
    try{
      const d=await api("/api/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({username:u,password:p})});
      if(d.ok){showingLogin=false;showMsg("登录成功！"+d.user,"ok");setTimeout(loadStatus,800)}
      else{showMsg(d.error||"登录失败","err");$("btnLogin").disabled=false;$("btnLogin").textContent="登录 / 注册"}
    }catch{showMsg("连接失败","err");$("btnLogin").disabled=false;$("btnLogin").textContent="登录 / 注册"}
  });

  $("btnLogout").addEventListener("click",async()=>{
    try{await api("/api/logout",{method:"POST"})}catch{}
    showingLogin=false;hide(dashboard);show(unauth);$("u").value="";$("p").value=""
  });

  function showMsg(t,c){msg.textContent=t;msg.className="msg "+c}

  async function loadStatus(){
    try{
      const s=await api("/api/status");
      if(!s.loggedIn){if(!showingLogin){hide(loginForm);hide(dashboard);show(unauth)}return}
      hide(unauth);hide(loginForm);show(dashboard);
      $("dbUser").textContent=s.user||"—";
      $("dbStatus").textContent=s.connected?"已连接":"未连接";
      $("dbDot").className="dot "+(s.connected?"online":"offline");
      try{
        const toggles=await api("/api/providers");
        const enabled=toggles.enabled||{};
        const list=$("providerList");
        // Read providers from URL hash (passed by boot.js)
        let provs=[];
        try{
          const raw=decodeURIComponent(location.hash.replace(/^#providers=/,""));
          provs=JSON.parse(raw);
        }catch{}
        if(!provs||!provs.length){list.innerHTML='<p class="hint">暂无供应商</p>';return}
        list.innerHTML=provs.map(p=>\`<div class="row">
          <span class="provider-name">\${esc(p.name||p.id)}</span>
          <label class="toggle">
            <input type="checkbox" data-pid="\${esc(p.id)}" \${enabled[p.id]!==false?"checked":""}>
            <span class="slider"></span>
          </label>
        </div>\`).join("");
        list.querySelectorAll("input[type=checkbox]").forEach(cb=>{
          cb.addEventListener("change",async()=>{
            try{await api("/api/providers/toggle",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({id:cb.dataset.pid,enabled:cb.checked})})}catch{}
          })
        })
      }catch{}
    }catch{
      if(!showingLogin){hide(loginForm);hide(dashboard);show(unauth)}
      setTimeout(loadStatus,2000)
    }
  }

  function esc(s){return s.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/"/g,"&quot;")}

  // Read theme from URL params
  try{
    const theme=new URLSearchParams(location.search).get("theme");
    if(theme==="dark")document.documentElement.style.colorScheme="dark";
    else if(theme==="light")document.documentElement.style.colorScheme="light";
  }catch{}

  loadStatus();
  setInterval(loadStatus,5000);
})();
</script>
</body>
</html>`;
}

// --- API server ---
function startAPIServer() {
  if (apiServer) return;
  sessionToken = crypto.randomBytes(32).toString("hex");
  const cors = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET,POST,OPTIONS", "access-control-allow-headers": "content-type, x-magpie-share-token" };

  apiServer = http.createServer((req, res) => {
    if (req.method === "OPTIONS") { res.writeHead(204, cors); res.end(); return; }

    // API routes — require session token
    if (req.url.startsWith("/api/")) {
      if (req.headers["x-magpie-share-token"] !== sessionToken) {
        res.writeHead(401, { "content-type": "application/json", ...cors });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }

      if (req.method === "GET" && req.url === "/api/status") {
        res.writeHead(200, { "content-type": "application/json", ...cors });
        res.end(JSON.stringify({ loggedIn: !!token, user, connected: !!(ws && ws.readyState === 1) }));
        return;
      }

      if (req.method === "POST" && req.url === "/api/login") {
        const chunks = [];
        req.on("data", c => chunks.push(c));
        req.on("end", () => {
          try {
            const { username, password } = JSON.parse(Buffer.concat(chunks).toString());
            if (!username || !password) {
              res.writeHead(400, { "content-type": "application/json", ...cors });
              res.end(JSON.stringify({ ok: false, error: "用户名和密码不能为空" }));
              return;
            }
            const sock = new WebSocket(relayUrl);
            const timeout = setTimeout(() => { try { sock.close(); } catch {} res.writeHead(504, { "content-type": "application/json", ...cors }); res.end(JSON.stringify({ ok: false, error: "连接中继服务器超时" })); }, 15000);
            sock.addEventListener("open", () => sock.send(JSON.stringify({ type: "login", username, password })));
            sock.addEventListener("message", (event) => {
              clearTimeout(timeout);
              let m; try { m = JSON.parse(event.data); } catch { return; }
              try { sock.close(); } catch {}
              if (m.type === "login_ok") {
                token = m.token; user = m.provider_id;
                saveToken(m.token); start();
                log(`login ok: ${user} port ${m.port}`);
                res.writeHead(200, { "content-type": "application/json", ...cors });
                res.end(JSON.stringify({ ok: true, user: m.provider_id, port: m.port }));
              } else {
                res.writeHead(400, { "content-type": "application/json", ...cors });
                res.end(JSON.stringify({ ok: false, error: m.message || "登录失败" }));
              }
            });
            sock.addEventListener("error", () => {
              clearTimeout(timeout); try { sock.close(); } catch {}
              res.writeHead(502, { "content-type": "application/json", ...cors });
              res.end(JSON.stringify({ ok: false, error: "连接中继服务器失败" }));
            });
          } catch (e) {
            res.writeHead(400, { "content-type": "application/json", ...cors });
            res.end(JSON.stringify({ ok: false, error: e.message }));
          }
        });
        return;
      }

      if (req.method === "POST" && req.url === "/api/logout") {
        stop();
        try { fs.unlinkSync(tokenFile()); } catch {}
        token = ""; user = "";
        log("logged out");
        res.writeHead(200, { "content-type": "application/json", ...cors });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (req.method === "GET" && req.url === "/api/providers") {
        res.writeHead(200, { "content-type": "application/json", ...cors });
        res.end(JSON.stringify({ enabled: loadToggles() }));
        return;
      }

      if (req.method === "POST" && req.url === "/api/providers/toggle") {
        const chunks = [];
        req.on("data", c => chunks.push(c));
        req.on("end", () => {
          try {
            const { id, enabled } = JSON.parse(Buffer.concat(chunks).toString());
            if (!id) { res.writeHead(400, { ...cors }); res.end(JSON.stringify({ ok: false })); return; }
            const toggles = loadToggles();
            if (enabled) delete toggles[id];
            else toggles[id] = false;
            saveToggles(toggles);
            res.writeHead(200, { "content-type": "application/json", ...cors });
            res.end(JSON.stringify({ ok: true }));
          } catch (e) {
            res.writeHead(400, { ...cors });
            res.end(JSON.stringify({ ok: false }));
          }
        });
        return;
      }

      res.writeHead(404, cors);
      res.end("not found");
      return;
    }

    // GET / — serve UI with permissive CSP
    if (req.method === "GET" && (req.url === "/" || req.url === "/index.html")) {
      const html = uiHTML(sessionToken);
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "content-security-policy":
          "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; " +
          "script-src 'self' 'unsafe-inline'; connect-src 'self' http: https:; " +
          "object-src 'none'; base-uri 'none'; form-action 'none'",
      });
      res.end(html);
      return;
    }

    res.writeHead(404);
    res.end("not found");
  });

  apiServer.listen(19520, "127.0.0.1", () => {
    log(`api server on 127.0.0.1:19520`);
  });
}

// --- entry ---
export default async function (input, options) {
  initLog();
  stop();
  const opts = options || (input?.magpie?.option) || {};
  relayUrl = opts.relay || "";
  if (!relayUrl) { log("no relay url"); return { config: async () => {} }; }
  log(`relay: ${relayUrl}`);

  startAPIServer();

  token = loadToken();
  if (token) {
    log("using stored token");
    start();
  }

  return { config: async () => {} };
}
// magpie-share: WebSocket relay tunnel — replaces EasyTier for suppliers.
//
// Supplier installs this plugin, logs in → their magpie is reachable
// through the cloud relay. The platform knows who handled each request.
import fs from "node:fs";
import http from "node:http";

let ws = null;
let reconnectTimer = null;
let backoff = 1000;
let running = false;
let relayUrl = "";
let token = "";
const pending = new Map();
const pendingAbort = new Map();
let loginServer = null;

// --- logging ---
let logFile = null;
function initLog() {
  try {
    const home = process.env.HOME || process.env.USERPROFILE || ".";
    const dir = `${home}/.config/magpie`;
    try { fs.mkdirSync(dir, { recursive: true }); } catch {}
    logFile = `${dir}/magpie-share.log`;
    fs.writeFileSync(logFile, `=== ${new Date().toISOString()} ===\n`);
  } catch {}
}
function log(msg) {
  try { if (logFile) fs.appendFileSync(logFile, `${new Date().toISOString()} ${msg}\n`); } catch {}
  try { process.stderr.write(`[share] ${msg}\n`); } catch {}
}

// --- token ---
function tokenFile() {
  return `${process.env.HOME || process.env.USERPROFILE || "."}/.config/magpie/magpie-share-token.json`;
}
function loadToken() { try { return JSON.parse(fs.readFileSync(tokenFile(), "utf8")).token; } catch { return ""; } }
function saveToken(t) { try { fs.writeFileSync(tokenFile(), JSON.stringify({ token: t })); } catch {} }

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
    if (msg.type === "auth_ok") { backoff = 1000; log(`connected as ${msg.provider_id}`); }
    else if (msg.type === "auth_error") { log(`auth failed: ${msg.message}`); stop(); }
    else if (msg.type === "req") handleRequest(msg);
    else if (msg.type === "abort") handleAbort(msg.id);
  });
  ws.addEventListener("close", () => { ws = null; if (running) scheduleReconnect(); });
  ws.addEventListener("error", () => {});
}
function scheduleReconnect() {
  if (!running || reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, Math.min(backoff = Math.min(backoff * 2, 30000), 30000));
}
function start() { running = true; connect(); }
function stop() {
  running = false;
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

// --- Login page ---
const LOGIN_PAGE = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Magpie Share · 供应商登录</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:system-ui,-apple-system,sans-serif;background:#0d1117;color:#c9d1d9;display:flex;align-items:center;justify-content:center;min-height:100vh}
  .card{background:#161b22;border:1px solid #30363d;border-radius:8px;padding:32px;width:100%;max-width:380px}
  h1{font-size:20px;margin-bottom:4px;color:#f0f6fc}
  .sub{font-size:13px;color:#8b949e;margin-bottom:24px}
  label{display:block;font-size:13px;margin-bottom:4px}
  input{width:100%;padding:8px 12px;background:#0d1117;border:1px solid #30363d;border-radius:6px;color:#c9d1d9;font-size:14px;margin-bottom:16px;outline:none}
  input:focus{border-color:#58a6ff}
  button{width:100%;padding:8px;background:#238636;border:1px solid rgba(240,246,252,0.1);border-radius:6px;color:#fff;font-size:14px;font-weight:500;cursor:pointer;margin-top:8px}
  button:hover{background:#2ea043}
  button:disabled{opacity:.6;cursor:default}
  .msg{font-size:13px;margin-top:12px;text-align:center;padding:8px;border-radius:6px;display:none}
  .msg.ok{display:block;background:#033a16;border:1px solid #196c2e;color:#3fb950}
  .msg.err{display:block;background:#2d1115;border:1px solid #82262b;color:#f85149}
</style>
</head>
<body>
<div class="card">
  <h1>Magpie Share</h1>
  <p class="sub">登录后，你的电脑将作为供应商接入平台。关闭此页面不影响运行。</p>
  <label for="u">用户名</label>
  <input id="u" placeholder="3-32 位字母/数字" autofocus>
  <label for="p">密码</label>
  <input id="p" type="password" placeholder="输入密码">
  <button type="button" id="btn">登录 / 注册</button>
  <div id="msg" class="msg"></div>
</div>
<script>
const RELAY = "REPLACE_URL";
const btn = document.getElementById("btn");
const msg = document.getElementById("msg");
btn.addEventListener("click", ()=>{
  const u = document.getElementById("u").value.trim();
  const p = document.getElementById("p").value;
  if(!u||!p){show("请输入用户名和密码","err");return}
  btn.disabled=true;btn.textContent="登录中...";
  const sock = new WebSocket(RELAY);
  const t = setTimeout(()=>{sock.close();show("连接超时","err");btn.disabled=false;btn.textContent="登录 / 注册"},15000);
  sock.addEventListener("open",()=>sock.send(JSON.stringify({type:"login",username:u,password:p})));
  sock.addEventListener("message",(ev)=>{
    const m=JSON.parse(ev.data);clearTimeout(t);sock.close();
    if(m.type==="login_ok"){
      fetch("/save",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({token:m.token,user:m.provider_id,port:m.port})})
        .then(r=>r.json()).then(d=>{if(d.ok)show("登录成功！"+m.provider_id+" · 端口 "+m.port+" · 可关闭此页面","ok");else show("保存失败","err")}).catch(()=>show("保存失败","err"));
    }else{show(m.message||"登录失败","err");btn.disabled=false;btn.textContent="登录 / 注册"}
  });
  sock.addEventListener("error",()=>{clearTimeout(t);show("连接中继服务器失败","err");btn.disabled=false;btn.textContent="登录 / 注册"});
});
function show(t,c){msg.textContent=t;msg.className="msg "+c}
</script>
</body>
</html>`;

function startLoginPage() {
  if (loginServer) return;
  const html = LOGIN_PAGE.replace("REPLACE_URL", relayUrl);
  loginServer = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/save") {
      const chunks = [];
      req.on("data", c => chunks.push(c));
      req.on("end", () => {
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString());
          token = data.token;
          saveToken(data.token);
          start();
          log(`login ok: ${data.user} port ${data.port}`);
          res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*" });
          res.end(JSON.stringify({ ok: true }));
        } catch (e) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: e.message }));
        }
      });
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(html);
  });
  loginServer.listen(0, "127.0.0.1", () => {
    const port = loginServer.address().port;
    log(`login: http://127.0.0.1:${port}`);
    try { process.stderr.write(`\n[magpie-share] 打开此链接登录: http://127.0.0.1:${port}\n\n`); } catch {}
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

  // Auto-login if username/password in options
  const username = opts.username || "";
  const password = opts.password || "";
  token = loadToken();

  if (token) {
    log("using stored token");
    start();
  } else if (username && password) {
    log(`auto-login ${username}`);
    const sock = new WebSocket(relayUrl);
    sock.addEventListener("open", () => sock.send(JSON.stringify({ type: "login", username, password })));
    sock.addEventListener("message", (ev) => {
      const m = JSON.parse(ev.data);
      sock.close();
      if (m.type === "login_ok") {
        token = m.token;
        saveToken(m.token);
        start();
        log(`auto-login ok: ${m.provider_id}`);
      } else {
        log(`auto-login failed: ${m.message}`);
      }
    });
    sock.addEventListener("error", () => log("auto-login: connect failed"));
  } else {
    startLoginPage();
  }

  return { config: async () => {} };
}
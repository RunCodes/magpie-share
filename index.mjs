// magpie-share: WebSocket relay tunnel + sidebar page for suppliers.
//
// Supplier installs this plugin → sidebar page for login & provider toggles.
// The plugin creates a WS tunnel to a cloud relay, proxying requests from
// the platform to this magpie. No VPN, no public IP needed.
import fs from "node:fs";
import http from "node:http";
import { spawn } from "node:child_process";

let ws = null;
let reconnectTimer = null;
let backoff = 1000;
let running = false;
let relayUrl = "";
let token = "";
let user = "";
const pending = new Map();
const pendingAbort = new Map();
let apiServer = null;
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

// --- helpers ---
const HOME = process.env.HOME || process.env.USERPROFILE || ".";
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
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, Math.min(backoff = Math.min(backoff * 2, 30000), 30000));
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

    // Filter model list based on provider toggles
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

// --- Page API server (port 19520) ---
function startAPIServer() {
  if (apiServer) return;
  apiServer = http.createServer((req, res) => {
    const cors = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET,POST,OPTIONS", "access-control-allow-headers": "content-type" };
    if (req.method === "OPTIONS") { res.writeHead(204, cors); res.end(); return; }

    // GET /api/status
    if (req.method === "GET" && req.url === "/api/status") {
      res.writeHead(200, { "content-type": "application/json", ...cors });
      res.end(JSON.stringify({ loggedIn: !!token, user, connected: !!(ws && ws.readyState === 1) }));
      return;
    }

    // POST /api/login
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

    // POST /api/logout
    if (req.method === "POST" && req.url === "/api/logout") {
      stop();
      try { fs.unlinkSync(tokenFile()); } catch {}
      token = ""; user = "";
      log("logged out");
      res.writeHead(200, { "content-type": "application/json", ...cors });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    // GET /api/providers
    if (req.method === "GET" && req.url === "/api/providers") {
      res.writeHead(200, { "content-type": "application/json", ...cors });
      res.end(JSON.stringify({ enabled: loadToggles() }));
      return;
    }

    // POST /api/providers/toggle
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
          log(`provider ${id} ${enabled ? "enabled" : "disabled"}`);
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
  });
  apiServer.listen(19520, "127.0.0.1", () => {
    log("api server on 127.0.0.1:19520");
  });
}

// --- entry ---
export default async function (input, options) {
  initLog();
  stop();
  const opts = options || (input?.magpie?.option) || {};
  relayUrl = opts.relay || "";
  if (!relayUrl) { log("no relay url — set --option relay=ws://..."); return { config: async () => {} }; }
  log(`relay: ${relayUrl}`);

  // Always start API server for the sidebar page
  startAPIServer();

  token = loadToken();
  if (token) {
    log("using stored token");
    start();
  }

  return { config: async () => {} };
}
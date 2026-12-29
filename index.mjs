// magpie-share v4: plugin with magpie-native auth UI
import fs from "node:fs";

let ws = null;
let reconnectTimer = null;
let backoff = 1000;
let running = false;
let relayUrl = "";
let token = "";
let apiUrl = "";
const pending = new Map();
const pendingAbort = new Map();

// --- logging ---
let logFile = null;
function initLog() {
  try {
    const home = process.env.HOME || process.env.USERPROFILE || ".";
    const dir = `${home}/.config/magpie`;
    try { fs.mkdirSync(dir, { recursive: true }); } catch {}
    logFile = `${dir}/magpie-share.log`;
    fs.writeFileSync(logFile, `=== started ${new Date().toISOString()} ===\n`);
  } catch {}
}

function log(msg) {
  try { if (logFile) fs.appendFileSync(logFile, `${new Date().toISOString()} ${msg}\n`); } catch {}
  try { process.stderr.write(`[share] ${msg}\n`); } catch {}
}

// --- token storage ---
function tokenFile() {
  const home = process.env.HOME || process.env.USERPROFILE || ".";
  return `${home}/.config/magpie/magpie-share-token.json`;
}

function loadToken() {
  try { return JSON.parse(fs.readFileSync(tokenFile(), "utf8")).token; } catch { return ""; }
}

function saveToken(t) {
  try { fs.writeFileSync(tokenFile(), JSON.stringify({ token: t })); } catch {}
}

// --- relay API ---
function apiBase() {
  return relayUrl.replace(/^ws/, "http").replace("8443", "8444");
}

async function callRelayAPI(path, body) {
  const res = await fetch(`${apiBase()}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `API ${res.status}`);
  return data;
}

// --- WebSocket ---
function connect() {
  if (!running || !token) return;
  log(`connecting to ${relayUrl}`);

  try { ws = new WebSocket(relayUrl); } catch (e) {
    log(`connect error: ${e.message}`);
    scheduleReconnect();
    return;
  }

  ws.addEventListener("open", () => {
    log("ws open, sending auth");
    try { ws.send(JSON.stringify({ type: "auth", token })); } catch(e) { log(`auth send FAILED: ${e.message}`); }
  });

  ws.addEventListener("message", (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    if (msg.type === "auth_ok") {
      backoff = 1000;
      log(`authenticated as ${msg.provider_id}`);
    } else if (msg.type === "auth_error") {
      log(`auth failed: ${msg.message}`);
      stop();
    } else if (msg.type === "req") {
      handleRequest(msg);
    } else if (msg.type === "abort") {
      handleAbort(msg.id);
    }
  });

  ws.addEventListener("close", () => {
    log(`ws closed`);
    ws = null;
    if (running) scheduleReconnect();
  });

  ws.addEventListener("error", (e) => {
    log(`ws error: ${e.message || String(e)}`);
  });
}

function scheduleReconnect() {
  if (!running || reconnectTimer) return;
  const wait = Math.min(backoff, 30000);
  backoff = Math.min(backoff * 2, 30000);
  log(`reconnect in ${Math.round(wait / 1000)}s`);
  reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, wait);
}

function start() { running = true; connect(); }

function stop() {
  running = false;
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  if (ws) { try { ws.close(); } catch {} ws = null; }
  for (const ac of pendingAbort.values()) { try { ac.abort(); } catch {} }
  pending.clear();
  pendingAbort.clear();
}

// --- request proxying ---
async function handleRequest(msg) {
  const { id: rid, method, path, headers, body } = msg;

  let bodyBytes = undefined;
  if (body) {
    try {
      const buf = Buffer.from(body, "base64");
      if (buf.length > 0) bodyBytes = buf;
    } catch {
      safeSend({ type: "error", id: rid, message: "bad body" });
      return;
    }
  }

  const fh = new Headers();
  if (headers) for (const [k, v] of Object.entries(headers)) fh.set(k, v);
  fh.set("host", "127.0.0.1:3425");
  if (!fh.has("authorization")) fh.set("authorization", "Bearer magpie");

  const ac = new AbortController();
  pendingAbort.set(rid, ac);

  try {
    const res = await fetch(`http://127.0.0.1:3425${path}`, {
      method: method || "GET", headers: fh, body: bodyBytes, signal: ac.signal,
    });
    pendingAbort.delete(rid);

    const rh = {};
    for (const [k, v] of res.headers.entries()) rh[k] = v;
    ws.send(JSON.stringify({ type: "head", id: rid, status: res.status, headers: rh }));

    if (res.body && res.status !== 204 && res.status !== 304) {
      const reader = res.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.length > 0) {
          ws.send(JSON.stringify({ type: "chunk", id: rid, data: Buffer.from(value).toString("base64") }));
        }
      }
    }
    ws.send(JSON.stringify({ type: "done", id: rid }));
  } catch (err) {
    pendingAbort.delete(rid);
    if (err.name === "AbortError") return;
    log(`[${rid}] fetch error: ${err.message}`);
    safeSend({ type: "error", id: rid, message: err.message });
  }
}

function safeSend(obj) {
  try { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); } catch {}
}

function handleAbort(rid) {
  const ac = pendingAbort.get(rid);
  if (ac) { try { ac.abort(); } catch {} pendingAbort.delete(rid); }
}

// --- plugin entry ---
export default async function (input, options) {
  initLog();
  stop();
  const opts = options || (input?.magpie?.option) || {};
  relayUrl = opts.relay || "";
  log(`loaded relay=${relayUrl}`);

  if (!relayUrl) {
    log("missing relay url");
    return { config: async () => {} };
  }

  // Check for stored token from previous login
  token = loadToken();
  if (token) {
    log("using stored token");
    start();
    return { config: async () => {} };
  }

  // No stored key — expose auth methods for login UI
  return {
    auth: {
      provider: "magpie-share",
      single: true,
      methods: [{
        type: "api",
        label: "登录",
        prompts: [
          { key: "username", label: "用户名", type: "text" },
          { key: "password", label: "密码", type: "password" },
        ],
        authorize: async (inputs, ctx) => {
          log(`authorize called, user=${inputs.username}`);
          // Try login first, fall back to register
          let data;
          try {
            data = await callRelayAPI("/api/login", {
              username: inputs.username,
              password: inputs.password,
            });
            log("login ok");
          } catch (e) {
            if (e.message.includes("bad credentials") || e.message.includes("401")) {
              log("login failed, trying register");
              data = await callRelayAPI("/api/register", {
                username: inputs.username,
                password: inputs.password,
              });
              log("register ok");
            } else {
              return { type: "failed", error: e.message };
            }
          }
          token = data.token;
          saveToken(token);
          start();
          return { type: "success", key: token, refresh: token };
        },
      }],
    },
    config: async () => {},
  };
}
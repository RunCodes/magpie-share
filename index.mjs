// magpie-share: WebSocket relay tunnel + sidebar page for suppliers.
//
// Architecture:
//   page/boot.js (sandbox iframe) → location.replace → host :19520 (own CSP)
//   The host serves UI with permissive CSP, bypassing magpie's connect-src 'none'.
import fs from "node:fs";
import http from "node:http";
import crypto from "node:crypto";
import { spawn } from "node:child_process";

let ws = null;
let reconnectTimer = null;
let heartbeatTimer = null;
let authSyncTimer = null;
let keepAwakeChild = null;
let lastAuthSignature = "";
let lastSeen = 0;
const HEARTBEAT_INTERVAL_MS = 15000;
const HEARTBEAT_TIMEOUT_MS = 45000;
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
function loadToggles() {
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(togglesFile(), "utf8")); } catch {}
  if (!raw || typeof raw !== "object") return { providers: {}, models: {}, knownProviders: [] };
  if (Array.isArray(raw.knownProviders)) return { providers: raw.providers || {}, models: raw.models || {}, knownProviders: raw.knownProviders };
  // 老格式没有 knownProviders（null 表示待迁移）：第一次看到模型列表时把现有供应商都记为已知，保留原有开关状态。
  if (raw.providers || raw.models) return { providers: raw.providers || {}, models: raw.models || {}, knownProviders: null };
  const providers = {};
  for (const [k, v] of Object.entries(raw)) if (v === false) providers[k] = false;
  return { providers, models: {}, knownProviders: null };
}
function saveToggles(t) { try { fs.writeFileSync(togglesFile(), JSON.stringify(t)); } catch {} }
/** 新出现的供应商默认关闭共享，必须用户手动打开。 */
function applyKnownProviders(toggles, providerIds) {
  const ids = Array.from(new Set((providerIds || []).filter(id => typeof id === "string" && id)));
  if (toggles.knownProviders === null) {
    if (ids.length === 0) return false;
    toggles.knownProviders = ids;
    return true;
  }
  let changed = false;
  for (const id of ids) {
    if (!toggles.knownProviders.includes(id)) {
      toggles.knownProviders.push(id);
      toggles.providers[id] = false;
      changed = true;
    }
  }
  return changed;
}

function relayApiBase() {
  try {
    const u = new URL(relayUrl);
    const port = u.port ? `:${Number(u.port) + 1}` : "";
    return `${u.protocol === "wss:" ? "https:" : "http:"}//${u.hostname}${port}`;
  } catch { return ""; }
}
async function forwardRelay(pathname, payload, timeoutMs = 20000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetch(`${relayApiBase()}${pathname}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(payload), signal: ac.signal,
    });
    const d = await r.json().catch(() => ({}));
    return { status: r.status, data: d };
  } finally { clearTimeout(timer); }
}

// --- authorized models sync ---
async function localModelDetails() {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 3000);
  try {
    const res = await fetch("http://127.0.0.1:3425/v1/models", { headers: { authorization: "Bearer magpie" }, signal: ac.signal });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data.data) ? data.data : [];
  } catch { return []; } finally { clearTimeout(timer); }
}

// 当前开启的供应商 + 模型（跟 /v1/models 过滤规则一致），每次切换后整份上报给中继→平台。
async function authorizedSnapshot() {
  const toggles = loadToggles();
  const models = await localModelDetails();
  if (applyKnownProviders(toggles, models.map(m => (m && typeof m.owned_by === "string" ? m.owned_by : "")))) {
    saveToggles(toggles);
  }
  const snapshot = [];
  const seen = new Set();
  for (const m of models) {
    if (!m || typeof m.id !== "string" || typeof m.owned_by !== "string" || !m.owned_by) continue;
    if (/^(group|auto)\//.test(m.id)) continue;
    if (toggles.providers[m.owned_by] === false) continue;
    if (toggles.models[m.id] === false) continue;
    const key = `${m.owned_by}:${m.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    snapshot.push({
      provider: m.owned_by.slice(0, 128),
      model: m.id.slice(0, 255),
      name: String(m.name || m.display_name || m.id).slice(0, 255),
    });
  }
  return snapshot;
}

let authSyncSeq = 0;
async function syncAuthorizations(force = false) {
  if (!token || !relayApiBase()) return;
  const seq = ++authSyncSeq;
  try {
    const models = await authorizedSnapshot();
    if (seq !== authSyncSeq) return;
    const signature = JSON.stringify(models);
    if (!force && signature === lastAuthSignature) return;
    const result = await forwardRelay("/api/authorizations", { token, models });
    if (result.status === 200 && result.data && result.data.ok === true) {
      lastAuthSignature = signature;
    } else {
      log(`authorization sync failed: status ${result.status} ${(result.data && result.data.error) || ""}`);
    }
  } catch (e) {
    log(`authorization sync error: ${e.message}`);
  }
}
function startAuthSyncTimer() {
  if (authSyncTimer) return;
  authSyncTimer = setInterval(() => {
    if (running && token) void syncAuthorizations();
  }, 15000);
}
// --- WebSocket ---
function clearHeartbeat() {
  if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
}
function startHeartbeat(sock) {
  clearHeartbeat();
  lastSeen = Date.now();
  heartbeatTimer = setInterval(() => {
    if (ws !== sock) { clearHeartbeat(); return; }
    if (Date.now() - lastSeen >= HEARTBEAT_TIMEOUT_MS) {
      log("heartbeat timeout, reconnecting");
      clearHeartbeat();
      ws = null;
      try { sock.close(); } catch {}
      scheduleReconnect();
      return;
    }
    try { sock.send(JSON.stringify({ type: "ping" })); } catch {}
  }, HEARTBEAT_INTERVAL_MS);
}
function connect() {
  if (!running || !token) return;
  let sock;
  try { sock = new WebSocket(relayUrl); } catch (e) { scheduleReconnect(); return; }
  ws = sock;
  startHeartbeat(sock);
  sock.addEventListener("open", () => {
    try { sock.send(JSON.stringify({ type: "auth", token })); } catch(e) {}
  });
  sock.addEventListener("message", (event) => {
    if (ws !== sock) return;
    lastSeen = Date.now();
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    if (msg.type === "auth_ok") { backoff = 1000; user = msg.provider_id || ""; log(`connected as ${user}`); void syncAuthorizations(true); }
    else if (msg.type === "auth_error") { log(`auth failed: ${msg.message}`); stop(); }
    else if (msg.type === "req") handleRequest(msg);
    else if (msg.type === "abort") handleAbort(msg.id);
  });
  sock.addEventListener("close", () => {
    if (ws !== sock) return;
    clearHeartbeat();
    ws = null;
    if (running) scheduleReconnect();
  });
  sock.addEventListener("error", () => {});
}
function scheduleReconnect() {
  if (!running || reconnectTimer) return;
  reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); },
    Math.min(backoff = Math.min(backoff * 2, 30000), 30000));
}
// 登录期间阻止系统自动睡眠（允许息屏），避免息屏后进程挂起导致离线。
function startKeepAwake() {
  if (keepAwakeChild) return;
  try {
    let child;
    if (process.platform === "win32") {
      const script = [
        'Add-Type -TypeDefinition @"',
        "using System;",
        "using System.Runtime.InteropServices;",
        "public static class MagpieKeepAwake {",
        '  [DllImport("kernel32.dll", SetLastError = true)]',
        "  public static extern uint SetThreadExecutionState(uint esFlags);",
        "}",
        '"@',
        "[void][MagpieKeepAwake]::SetThreadExecutionState([uint32]2147483649)",
        "while ($true) {",
        "  $line = [Console]::In.ReadLine()",
        '  if ($null -eq $line -or $line -eq "stop") { break }',
        "}",
        "[void][MagpieKeepAwake]::SetThreadExecutionState([uint32]2147483648)",
      ].join("\n");
      const encoded = Buffer.from(script, "utf16le").toString("base64");
      child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encoded], {
        stdio: ["pipe", "ignore", "ignore"],
        windowsHide: true,
      });
    } else if (process.platform === "darwin") {
      child = spawn("caffeinate", ["-i", "-s"], { stdio: ["pipe", "ignore", "ignore"] });
    } else {
      child = spawn("systemd-inhibit", ["--what=idle:sleep", "--why=Magpie Share provider online", "--mode=block", "sleep", "infinity"], {
        stdio: ["pipe", "ignore", "ignore"],
      });
    }
    keepAwakeChild = child;
    child.on("error", () => {
      if (keepAwakeChild === child) keepAwakeChild = null;
      log(`keep awake error: ${process.platform}`);
    });
    child.on("exit", () => {
      if (keepAwakeChild === child) keepAwakeChild = null;
    });
    log(`keep awake started (${process.platform})`);
  } catch (e) {
    keepAwakeChild = null;
    log(`keep awake start failed: ${e.message}`);
  }
}
function stopKeepAwake() {
  const child = keepAwakeChild;
  keepAwakeChild = null;
  if (!child) return;
  try { child.stdin?.end("stop\n"); } catch {}
  try { child.kill(); } catch {}
}
function start() { running = true; connect(); startAuthSyncTimer(); startKeepAwake(); }
function stop() {
  running = false; user = "";
  clearHeartbeat();
  if (authSyncTimer) { clearInterval(authSyncTimer); authSyncTimer = null; }
  stopKeepAwake();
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
      const hasDisabled = Object.values(toggles.providers).some(v => v === false) || Object.values(toggles.models).some(v => v === false);
      if (hasDisabled) {
        const raw = await res.text();
        try {
          const models = JSON.parse(raw);
          if (models.data && Array.isArray(models.data)) {
            models.data = models.data.filter(m => toggles.providers[m.owned_by] !== false && toggles.models[m.id] !== false);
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
async function localModelsByProvider() {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 3000);
  try {
    const res = await fetch("http://127.0.0.1:3425/v1/models", { headers: { authorization: "Bearer magpie" }, signal: ac.signal });
    if (!res.ok) return {};
    const data = await res.json();
    const by = {};
    for (const m of data.data || []) {
      if (!m || !m.id || !m.owned_by || /^(group|auto)\//.test(m.id)) continue;
      (by[m.owned_by] ||= []).push(m.id);
    }
    return by;
  } catch { return {}; } finally { clearTimeout(timer); }
}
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
  :root{color-scheme:light;--bg:#F4F4F6;--surface:#FFFFFF;--border:rgba(23,32,64,.08);--border-2:rgba(23,32,64,.16);--fg:#10162B;--fg-2:#4A5470;--muted:#7E88A3;--accent:#5B7BFF;--accent-grad:linear-gradient(135deg,#5B8BFF 0%,#8B5CF6 100%);--accent-ring:rgba(91,123,255,.20);--btn-fg:#FFFFFF;--ok:#0E9E6E;--ok-bg:rgba(16,160,110,.12);--ok-ring:rgba(16,160,110,.18);--warn:#B26A00;--warn-bg:rgba(190,120,10,.12);--danger:#D64545;--danger-bg:rgba(214,69,69,.10);--input-bg:#F4F5FB;--knob:#FFFFFF;--knob-shadow:rgba(16,24,40,.25);--track-off:#D9DDEB;--core-glow:rgba(91,123,255,.45);--shadow-glow:0 8px 22px rgba(91,123,255,.35);--shadow-card-sm:0 8px 22px rgba(30,40,80,.06);--font-d:"Space Grotesk","PingFang SC","Hiragino Sans GB","Microsoft YaHei",system-ui,sans-serif;--font-b:"Inter","PingFang SC","Hiragino Sans GB","Microsoft YaHei",system-ui,sans-serif;--font-m:ui-monospace,"SFMono-Regular",Consolas,monospace}
  *{box-sizing:border-box;margin:0;padding:0}
  html,body{margin:0}
  body{background:var(--bg);color:var(--fg);font-family:var(--font-b);font-size:14px;line-height:1.55;-webkit-font-smoothing:antialiased;position:relative;overflow-x:hidden;min-height:100vh}
  main{position:relative;z-index:1;max-width:880px;min-height:100vh;min-height:100dvh;margin:0 auto;padding-left:max(16px,env(safe-area-inset-left,0px));padding-right:max(16px,env(safe-area-inset-right,0px));padding-block:18px 24px;display:flex;flex-direction:column;justify-content:center;gap:14px}
  [hidden]{display:none !important}
  .screen{width:100%;display:flex;flex-direction:column;gap:12px}
  .screen.narrow{max-width:480px;margin:0 auto}
  .card{background:var(--surface);border:1px solid var(--border);border-radius:16px;padding:16px;box-shadow:var(--shadow-card-sm);min-width:0}
  .card-title{font-family:var(--font-d);font-size:15px;font-weight:600;margin:0;line-height:1.3}
  .card-sub{font-size:12px;color:var(--fg-2);margin:4px 0 12px}
  .card-head{display:flex;align-items:center;justify-content:space-between;gap:10px}
  .count{font-size:11.5px;color:var(--muted)}
  .status-pill{display:inline-flex;align-items:center;gap:7px;font-size:11.5px;font-weight:600;padding:4px 11px;border-radius:999px;letter-spacing:.02em;white-space:nowrap}
  .status-pill .dot{width:7px;height:7px;border-radius:50%;flex:0 0 auto}
  .status-pill.off{background:var(--warn-bg);color:var(--warn)}
  .status-pill.off .dot{background:var(--warn)}
  .status-pill.on{background:var(--ok-bg);color:var(--ok)}
  .status-pill.on .dot{background:var(--ok);box-shadow:0 0 0 3px var(--ok-ring)}
  .hero{display:flex;flex-direction:column;gap:12px;padding:18px 18px 16px;flex:1}
  .hero .status-pill{align-self:flex-start}
  .hero-art{position:relative;height:108px;display:grid;place-items:center;margin:2px 0}
  .orb{position:absolute;border-radius:50%}
  .orb-1{width:104px;height:104px;border:1px dashed var(--border-2);animation:spin 24s linear infinite}
  .orb-1::after{content:"";position:absolute;top:-4px;left:50%;margin-left:-4px;width:8px;height:8px;border-radius:50%;background:var(--accent)}
  .orb-2{width:62px;height:62px;border:1px solid var(--border-2)}
  .orb-core{width:16px;height:16px;border-radius:50%;background:var(--accent-grad);box-shadow:0 0 26px var(--core-glow)}
  @keyframes spin{to{transform:rotate(360deg)}}
  .hero-title{font-family:var(--font-d);font-size:20px;font-weight:700;line-height:1.28;letter-spacing:-.01em;margin:0;text-wrap:balance}
  .hero-text{font-size:12.5px;color:var(--fg-2);margin:0}
  .foot{font-size:11px;color:var(--muted);text-align:center;margin:2px 0 0}
  .field{display:flex;flex-direction:column;gap:6px;margin-bottom:12px}
  .field span{font-size:12px;color:var(--fg-2)}
  .field input{width:100%;padding:10px 12px;border-radius:12px;border:1px solid var(--border);background:var(--input-bg);color:var(--fg);font:inherit;font-size:13.5px;outline:none;transition:border-color .15s,box-shadow .15s}
  .field input::placeholder{color:var(--muted)}
  .field input:focus{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-ring)}
  .code-row{display:flex;gap:8px;align-items:stretch}
  .code-row input{flex:1 1 auto;min-width:0}
  .btn-code{flex:0 0 auto;padding:0 12px;border-radius:12px;border:1px solid var(--border);background:var(--input-bg);color:var(--fg-2);font:500 12.5px var(--font-b);cursor:pointer;white-space:nowrap;transition:border-color .15s,color .15s,opacity .15s}
  .btn-code:hover:not(:disabled){border-color:var(--accent);color:var(--accent)}
  .btn-code:disabled{opacity:.6;cursor:default}
  .btn-primary{width:100%;padding:11px 16px;border:none;border-radius:12px;background:var(--accent-grad);color:var(--btn-fg);font:600 14px var(--font-d);letter-spacing:.01em;cursor:pointer;box-shadow:var(--shadow-glow);transition:transform .12s,filter .15s}
  .btn-primary:hover{filter:brightness(1.08)}
  .btn-primary:active{transform:translateY(1px)}
  .btn-primary:disabled{filter:saturate(.5) brightness(.8);cursor:default}
  .btn-text{display:block;width:100%;background:none;border:none;padding:8px 0 0;color:var(--muted);font:inherit;font-size:12.5px;cursor:pointer}
  .btn-text:hover{color:var(--fg-2)}
  .btn-ghost-danger{background:var(--danger-bg);color:var(--danger);border:1px solid transparent;border-radius:999px;padding:4px 12px;font:500 12px var(--font-b);cursor:pointer;white-space:nowrap;transition:border-color .15s}
  .btn-ghost-danger:hover{border-color:var(--danger)}
  .msg{font-size:12.5px;padding:8px 10px;border-radius:10px;margin-top:10px;display:none}
  .msg.ok{display:block;background:var(--ok-bg);border:1px solid var(--ok);color:var(--ok)}
  .msg.err{display:block;background:var(--danger-bg);border:1px solid var(--danger);color:var(--danger)}
  .kv-row{display:flex;gap:24px;margin-top:10px;padding-top:10px;border-top:1px solid var(--border)}
  .kv{display:flex;flex-direction:column;gap:1px;min-width:0}
  .kv .k{font-size:11.5px;color:var(--muted)}
  .kv .v{font-size:13px;color:var(--fg);overflow-wrap:anywhere}
  .mono{font-family:var(--font-m);font-size:12px}
  .cols{display:grid;grid-template-columns:minmax(250px,320px) minmax(0,1fr);gap:14px;align-items:stretch}
  .prov{display:flex;align-items:center;gap:10px;padding:12px 10px;margin:0 -10px;border-top:1px solid var(--border);cursor:pointer;border-radius:10px;transition:background .12s}
  .prov:first-child{border-top:none;padding-top:8px;margin-top:0}
  .prov:last-child{padding-bottom:8px}
  .prov:hover{background:rgba(91,123,255,.05)}
  .prov.active{background:rgba(91,123,255,.08)}
  .prov-main{flex:1 1 auto;min-width:0}
  .prov-name{font-size:13.5px;font-weight:500;transition:color .12s}
  .prov.active .prov-name{color:var(--accent)}
  .prov-sub{font-size:11.5px;color:var(--muted);margin-top:1px}
  .prov.off .prov-name{color:var(--muted)}
  .chev{flex:0 0 auto;color:var(--muted);font-size:18px;line-height:1;transition:transform .12s,color .12s}
  .prov:hover .chev,.prov.active .chev{color:var(--accent);transform:translateX(2px)}
  .m-head{display:flex;align-items:center;justify-content:space-between;gap:10px}
  .m-title{font-family:var(--font-d);font-size:16px;font-weight:700;line-height:1.3}
  .m-sub{font-size:12px;color:var(--fg-2);margin:4px 0 12px}
  .models{display:flex;flex-wrap:wrap;gap:6px}
  .model{font-family:var(--font-m);font-size:11px;line-height:1.5;padding:3px 9px;border-radius:7px;background:var(--input-bg);border:1px solid var(--border);color:var(--fg-2);word-break:break-all;cursor:pointer;transition:opacity .15s,border-color .15s}
  .model:hover{border-color:var(--accent)}
  .model.off{opacity:.45;text-decoration:line-through;background:transparent}
  .m-block.off .model{opacity:.35;text-decoration:line-through;background:transparent;pointer-events:none}
  .m-note{font-size:11.5px;color:var(--muted);margin-top:10px}
  .empty{padding:18px 0;font-size:12.5px;color:var(--muted);text-align:center}
  .switch{position:relative;width:42px;height:24px;flex:0 0 auto;cursor:pointer}
  .switch input{position:absolute;opacity:0;inset:0;margin:0;cursor:pointer}
  .switch .track{position:absolute;inset:0;border-radius:999px;background:var(--track-off);transition:background .18s}
  .switch .track::after{content:"";position:absolute;top:3px;left:3px;width:18px;height:18px;border-radius:50%;background:var(--knob);box-shadow:0 2px 6px var(--knob-shadow);transition:transform .18s}
  .switch input:checked+.track{background:var(--accent-grad)}
  .switch input:checked+.track::after{transform:translateX(18px)}
  .switch input:focus-visible+.track{outline:2px solid var(--accent);outline-offset:2px}
  .hint{font-size:12.5px;color:var(--muted);text-align:center;padding:10px 0}
  @media (max-width:680px){.cols{grid-template-columns:minmax(0,1fr)}}
  @media (prefers-reduced-motion: reduce){.orb-1{animation:none}*{transition-duration:.01ms !important}}
</style>
</head>
<body>
<main>
  <section id="unauth" class="screen narrow" style="display:none">
    <div class="card hero">
      <span class="status-pill off"><span class="dot"></span>未接入平台</span>
      <div class="hero-art" aria-hidden="true"><span class="orb orb-1"></span><span class="orb orb-2"></span><span class="orb-core"></span></div>
      <h2 class="hero-title">把本机供应商<br>借给云端中继</h2>
      <p class="hero-text">登录后，平台可以通过中继访问你勾选的本地供应商。随时可以退出，或单独关闭某一个。</p>
      <button class="btn-primary" id="btnShowLogin">登录 / 注册</button>
      <p class="foot">无需公网 IP · 隧道由本机主动建立</p>
    </div>
  </section>

  <section id="loginForm" class="screen narrow" style="display:none">
    <div class="card">
      <h2 class="card-title">登录 / 注册</h2>
      <p class="card-sub">输入手机号和验证码：没注册过会自动注册并登录，注册过的直接登录。</p>
      <label class="field"><span>手机号</span><input id="lu" type="tel" inputmode="numeric" maxlength="11" placeholder="11 位手机号" autocomplete="tel"></label>
      <div class="field"><span>验证码</span><div class="code-row"><input id="lc" type="text" inputmode="numeric" maxlength="6" placeholder="6 位验证码" autocomplete="one-time-code"><button type="button" class="btn-code" id="btnSendLoginCode">获取验证码</button></div></div>
      <button class="btn-primary" id="btnLogin">登录 / 注册</button>
      <div id="msg" class="msg"></div>
      <button class="btn-text" id="btnCancel">取消</button>
    </div>
  </section>

  <section id="dashboard" class="screen" style="display:none">
    <div class="card">
      <div class="card-head">
        <span class="status-pill off" id="connPill"><span class="dot"></span><span id="dbStatus">未连接</span></span>
        <button class="btn-ghost-danger" id="btnLogout">退出登录</button>
      </div>
      <div class="kv-row">
        <div class="kv"><span class="k">账号</span><span class="v mono" id="dbUser">—</span></div>
        <div class="kv"><span class="k">中继</span><span class="v mono" id="dbRelay">—</span></div>
      </div>
    </div>
    <div class="cols">
      <div class="card">
        <div class="card-head">
          <h2 class="card-title">本机供应商</h2>
          <span class="count" id="provCount"></span>
        </div>
        <p class="card-sub">打开开关的供应商和模型，平台才能通过中继请求。</p>
        <div id="providerList"><p class="hint">加载中...</p></div>
      </div>
      <div class="card">
        <div id="mEmpty" class="empty">点击左侧厂商查看模型</div>
        <div id="mBlock" hidden>
          <div class="m-head">
            <div>
              <div class="m-title" id="mTitle">—</div>
              <div class="m-sub" id="mSub">—</div>
            </div>
            <span class="status-pill off" id="mPill"><span class="dot"></span><span id="mPillText"></span></span>
          </div>
          <div class="models" id="models"></div>
          <div class="m-note">点击模型名可关闭，再点恢复。</div>
        </div>
      </div>
    </div>
  </section>
</main>
<script>
(function(){
  const TOKEN = document.querySelector('meta[name="magpie-share-token"]').content;
  const $=s=>document.getElementById(s);
  const unauth=$("unauth"),loginForm=$("loginForm"),dashboard=$("dashboard"),msg=$("msg");
  let showingLogin=false;
  let lastProvSig="";
  let selectedProv="";
  let provData=null;

  function hide(e){e.style.display="none"}
  function show(e){e.style.display="flex"}

  async function api(path,opts={}){
    opts.headers=opts.headers||{};
    opts.headers["x-magpie-share-token"]=TOKEN;
    const res=await fetch(path,opts);
    if(res.status===401){location.reload();return {ok:false,error:"会话已刷新"}}
    return res.json();
  }

  const PHONE_RE=/^1[3-9]\\d{9}$/;
  const codeState={challengeId:0,timer:null};

  function startCodeCountdown(untilMs){
    const btn=$("btnSendLoginCode");
    if(codeState.timer){clearInterval(codeState.timer);codeState.timer=null}
    const tick=()=>{
      const left=Math.ceil((untilMs-Date.now())/1000);
      if(left<=0){btn.disabled=false;btn.textContent="重新获取";clearInterval(codeState.timer);codeState.timer=null;return}
      btn.disabled=true;btn.textContent=left+" 秒后重发";
    };
    tick();codeState.timer=setInterval(tick,1000);
  }

  async function sendCode(){
    const phone=$("lu").value.trim();
    if(!PHONE_RE.test(phone)){showMsg("请输入正确的 11 位手机号","err");return}
    const btn=$("btnSendLoginCode");
    btn.disabled=true;btn.textContent="发送中...";
    try{
      const d=await api("/api/sms/send-code",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({phone:phone})});
      if(d.ok){
        codeState.challengeId=d.challengeId;
        showMsg(d.smsTestMode?"测试模式验证码：888888":"验证码已发送","ok");
        startCodeCountdown(Math.max(d.resendAvailableAtMs||0,Date.now()+1000));
        $("lc").focus();
      }else{
        btn.disabled=false;btn.textContent="获取验证码";
        showMsg(d.error||"发送失败","err");
        if(typeof d.retryAfterMs==="number"&&d.retryAfterMs>0)startCodeCountdown(Date.now()+d.retryAfterMs);
      }
    }catch{btn.disabled=false;btn.textContent="获取验证码";showMsg("连接失败","err")}
  }

  $("btnShowLogin").addEventListener("click",()=>{hide(unauth);show(loginForm);showingLogin=true;$("lu").focus()});
  $("btnCancel").addEventListener("click",()=>{hide(loginForm);show(unauth);showingLogin=false;msg.style.display="none"});
  $("btnSendLoginCode").addEventListener("click",()=>sendCode());

  $("btnLogin").addEventListener("click",async()=>{
    const phone=$("lu").value.trim(),code=$("lc").value.trim();
    if(!PHONE_RE.test(phone)){showMsg("请输入正确的 11 位手机号","err");return}
    if(!/^\\d{6}$/.test(code)){showMsg("请输入 6 位验证码","err");return}
    if(!codeState.challengeId){showMsg("请先获取验证码","err");return}
    $("btnLogin").disabled=true;$("btnLogin").textContent="提交中...";
    try{
      const d=await api("/api/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({phone:phone,code:code,challengeId:codeState.challengeId})});
      if(d.ok){showingLogin=false;showMsg((d.registered?"注册成功，已登录！":"登录成功！")+d.user,"ok");$("btnLogin").disabled=false;$("btnLogin").textContent="登录 / 注册";setTimeout(loadStatus,800)}
      else{showMsg(d.error||"登录失败","err");$("btnLogin").disabled=false;$("btnLogin").textContent="登录 / 注册"}
    }catch{showMsg("连接失败","err");$("btnLogin").disabled=false;$("btnLogin").textContent="登录 / 注册"}
  });

  $("btnLogout").addEventListener("click",async()=>{
    try{await api("/api/logout",{method:"POST"})}catch{}
    showingLogin=false;hide(dashboard);show(unauth);$("lu").value="";$("lc").value="";$("btnLogin").disabled=false;$("btnLogin").textContent="登录 / 注册"
  });

  function showMsg(t,c){msg.textContent=t;msg.className="msg "+c}

  async function loadStatus(){
    try{
      const s=await api("/api/status");
      if(!s.loggedIn){if(!showingLogin){hide(loginForm);hide(dashboard);show(unauth)}return}
      hide(unauth);hide(loginForm);show(dashboard);
      $("dbUser").textContent=s.user||"—";
      $("dbStatus").textContent=s.connected?"已连接":"未连接";
      $("connPill").className="status-pill "+(s.connected?"on":"off");
      let relay=s.relay||"";
      if(relay.startsWith("ws://"))relay=relay.slice(5);
      else if(relay.startsWith("wss://"))relay=relay.slice(6);
      $("dbRelay").textContent=relay||"—";
      try{
        const toggles=await api("/api/providers");
        // Read providers from URL hash (passed by boot.js), and merge providers discovered from live /v1/models.
        let provs=[];
        try{
          const raw=decodeURIComponent(location.hash.replace(/^#providers=/,""));
          provs=JSON.parse(raw);
        }catch{}
        const mergedProvs=Array.isArray(provs)?provs:[];
        for(const pid of Object.keys(toggles.models||{})){
          if(!mergedProvs.some(p=>p.id===pid))mergedProvs.push({id:pid,name:pid});
        }
        const data={provs:mergedProvs,enabled:toggles.enabled||{},modelOff:toggles.modelOff||{},models:toggles.models||{}};
        const sig=JSON.stringify([data,selectedProv]);
        if(sig===lastProvSig)return;
        lastProvSig=sig;
        provData=data;
        renderProviders();
      }catch{}
    }catch{
      setTimeout(loadStatus,2000)
    }
  }

  function renderProviders(){
    const data=provData; if(!data)return;
    const {provs,enabled,models}=data;
    const list=$("providerList");
    $("provCount").textContent=provs.length+" 个";
    if(!provs.length){list.innerHTML='<p class="hint">暂无供应商</p>';selectedProv="";renderModels();return}
    if(!selectedProv||!provs.some(p=>p.id===selectedProv))selectedProv=provs[0].id;
    list.innerHTML=provs.map(p=>{
      const ms=models[p.id]||[];
      const poff=enabled[p.id]===false;
      const on=poff?0:ms.filter(id=>data.modelOff[id]!==false).length;
      return \`<div class="prov\${poff?" off":""}\${p.id===selectedProv?" active":""}" data-pid="\${esc(p.id)}" role="button" tabindex="0">
        <div class="prov-main">
          <div class="prov-name">\${esc(p.name||p.id)}</div>
          <div class="prov-sub">\${on}/\${ms.length} 启用</div>
        </div>
        <label class="switch" data-stop="1"><input type="checkbox" data-pid="\${esc(p.id)}" \${poff?"":"checked"}><span class="track"></span></label>
        <span class="chev" aria-hidden="true">›</span>
      </div>\`;
    }).join("");
    list.querySelectorAll(".prov").forEach(row=>{
      const pick=()=>{selectedProv=row.dataset.pid;lastProvSig="";renderProviders()};
      row.addEventListener("click",e=>{if(e.target.closest("[data-stop]"))return;pick()});
      row.addEventListener("keydown",e=>{if(e.key==="Enter"||e.key===" "){e.preventDefault();pick()}});
    });
    list.querySelectorAll("input[type=checkbox]").forEach(cb=>{
      cb.addEventListener("change",async()=>{
        const pid=cb.dataset.pid;
        data.enabled={...data.enabled};
        if(cb.checked)delete data.enabled[pid]; else data.enabled[pid]=false;
        lastProvSig="";renderProviders();
        try{await api("/api/providers/toggle",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({id:pid,enabled:cb.checked})})}catch{}
      })
    })
    renderModels();
  }

  function renderModels(){
    const data=provData; if(!data)return;
    const p=data.provs.find(x=>x.id===selectedProv);
    $("mEmpty").hidden=!!p; $("mBlock").hidden=!p;
    if(!p)return;
    const ms=data.models[p.id]||[];
    const poff=data.enabled[p.id]===false;
    const on=poff?0:ms.filter(id=>data.modelOff[id]!==false).length;
    $("mTitle").textContent=p.name||p.id;
    $("mSub").textContent=\`\${on}/\${ms.length} 个模型已启用\`;
    $("mPill").className="status-pill "+(poff?"off":"on");
    $("mPillText").textContent=poff?"已关闭":"已开启";
    $("mBlock").className=poff?"off":"";
    $("models").innerHTML=ms.map(id=>\`<button type="button" class="model\${data.modelOff[id]===false?" off":""}" data-mid="\${esc(id)}" title="\${data.modelOff[id]===false?"点击启用":"点击关闭"}">\${esc(id)}</button>\`).join("")||'<span class="m-note">暂无模型</span>';
    $("models").querySelectorAll(".model").forEach(btn=>{
      btn.addEventListener("click",async()=>{
        if(poff)return;
        const mid=btn.dataset.mid;
        const wasOff=data.modelOff[mid]===false;
        data.modelOff={...data.modelOff};
        if(wasOff)delete data.modelOff[mid]; else data.modelOff[mid]=false;
        lastProvSig="";renderProviders();
        try{await api("/api/models/toggle",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({id:mid,enabled:wasOff})})}catch{}
      })
    })
  }

  function esc(s){return s.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/"/g,"&quot;")}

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

  apiServer = http.createServer(async (req, res) => {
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
        res.end(JSON.stringify({ loggedIn: !!token, user, connected: !!(ws && ws.readyState === 1), relay: relayUrl }));
        return;
      }

      if (req.method === "POST" && req.url === "/api/sms/send-code") {
        const chunks = [];
        req.on("data", c => chunks.push(c));
        req.on("end", async () => {
          const reply = (status, body) => { res.writeHead(status, { "content-type": "application/json", ...cors }); res.end(JSON.stringify(body)); };
          try {
            const { phone } = JSON.parse(Buffer.concat(chunks).toString());
            const result = await forwardRelay("/api/sms/send-code", { phone });
            reply(result.status, result.data);
          } catch (e) {
            reply(502, { ok: false, error: e.name === "AbortError" ? "连接中继服务器超时" : "连接中继服务器失败" });
          }
        });
        return;
      }

      if (req.method === "POST" && req.url === "/api/login") {
        const chunks = [];
        req.on("data", c => chunks.push(c));
        req.on("end", async () => {
          const reply = (status, body) => { res.writeHead(status, { "content-type": "application/json", ...cors }); res.end(JSON.stringify(body)); };
          try {
            const { phone, code, challengeId } = JSON.parse(Buffer.concat(chunks).toString());
            const result = await forwardRelay("/api/login", { phone, code, challengeId });
            const d = result.data || {};
            if ((result.status === 200 || result.status === 201) && d.token) {
              stop(); token = d.token; user = d.provider_id || phone;
              saveToken(d.token); start();
              log(`${d.registered ? "registered" : "login"} ok: ${user} port ${d.port}`);
              reply(200, { ok: true, user, port: d.port, registered: !!d.registered });
            } else {
              reply(result.status === 200 || result.status === 201 ? 400 : result.status, { ok: false, error: d.error || "登录失败" });
            }
          } catch (e) {
            reply(502, { ok: false, error: e.name === "AbortError" ? "连接中继服务器超时" : "连接中继服务器失败" });
          }
        });
        return;
      }

      if (req.method === "POST" && req.url === "/api/logout") {
        const logoutToken = token;
        if (logoutToken) {
          try {
            const result = await forwardRelay("/api/logout", { token: logoutToken }, 5000);
            if (result.status !== 200 || !result.data || result.data.ok !== true) {
              log(`logout sync failed: status ${result.status}`);
            }
          } catch (e) {
            log(`logout sync error: ${e.message}`);
          }
        }
        stop();
        try { fs.unlinkSync(tokenFile()); } catch {}
        token = ""; user = "";
        log("logged out");
        res.writeHead(200, { "content-type": "application/json", ...cors });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (req.method === "GET" && req.url === "/api/providers") {
        localModelsByProvider().then(models => {
          const t = loadToggles();
          if (applyKnownProviders(t, Object.keys(models))) saveToggles(t);
          res.writeHead(200, { "content-type": "application/json", ...cors });
          res.end(JSON.stringify({ enabled: t.providers, modelOff: t.models, models }));
        });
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
            if (Array.isArray(toggles.knownProviders) && !toggles.knownProviders.includes(id)) toggles.knownProviders.push(id);
            if (enabled) delete toggles.providers[id];
            else toggles.providers[id] = false;
            saveToggles(toggles);
            void syncAuthorizations();
            res.writeHead(200, { "content-type": "application/json", ...cors });
            res.end(JSON.stringify({ ok: true }));
          } catch (e) {
            res.writeHead(400, { ...cors });
            res.end(JSON.stringify({ ok: false }));
          }
        });
        return;
      }

      if (req.method === "POST" && req.url === "/api/models/toggle") {
        const chunks = [];
        req.on("data", c => chunks.push(c));
        req.on("end", () => {
          try {
            const { id, enabled } = JSON.parse(Buffer.concat(chunks).toString());
            if (!id) { res.writeHead(400, { ...cors }); res.end(JSON.stringify({ ok: false })); return; }
            const toggles = loadToggles();
            if (enabled) delete toggles.models[id];
            else toggles.models[id] = false;
            saveToggles(toggles);
            void syncAuthorizations();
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
    const urlPath = new URL(req.url, "http://127.0.0.1").pathname;
	    if (req.method === "GET" && (urlPath === "/" || urlPath === "/index.html")) {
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

  // During a plugin reload the previous host may still hold the port for a
  // moment; retry quickly so the gap without a listener stays tiny.
  let retries = 0;
  apiServer.on("error", (err) => {
    if (err.code === "EADDRINUSE" && retries < 600) {
      retries++;
      if (retries === 1 || retries % 20 === 0) log(`port 19520 busy, retry ${retries}/600...`);
      setTimeout(() => {
        try { apiServer.listen(19520, "127.0.0.1"); } catch {}
      }, 50);
    } else {
      log(`api server error: ${err.message}`);
    }
  });
  apiServer.listen(19520, "127.0.0.1", () => {
    retries = 0;
    log(`api server on 127.0.0.1:19520`);
  });
}

// --- entry ---
export default async function (input, options) {
  initLog();
  stop();
  const opts = options || (input?.magpie?.option) || {};
  // 本插件专用于该服务器，relay 默认写死；仍可用 --option relay=... 覆盖。
  relayUrl = opts.relay || "ws://43.154.160.83:8443";
  log(`relay: ${relayUrl}`);

  startAPIServer();

  token = loadToken();
  if (token) {
    log("using stored token");
    start();
  }

  return { config: async () => {} };
}
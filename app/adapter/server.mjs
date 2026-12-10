#!/usr/bin/env node
/**
 * WorkBuddy NAS adapter
 * ---------------------
 * Runs the WorkBuddy daemon (pure Node process from the Linux desktop build) and
 * exposes its renderer as a web UI, so the app can live inside fnOS without a
 * desktop/X11/VNC stack.
 *
 * Architecture:
 *   browser (renderer + shim.js)
 *       │  WebSocket /ws  (daemon transport, same frame format used by preload)
 *       ▼
 *   this server ── JSON-RPC over stdio ──> main/daemon-app-server-entry.js --stdio
 *
 * The daemon is started with the system Node.js 22 runtime (the same runtime
 * fnOS provides as `nodejs_v22`).  Its native better-sqlite3 binary is rebuilt
 * for the Node 22 ABI; nothing from Electron's GUI stack is required.
 */
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.WB_ROOT || path.resolve(__dirname, '..');
const APP_DIR = process.env.WB_APP_DIR || path.join(ROOT, 'build/app');
const RES_DIR = process.env.WB_RES_DIR || path.join(ROOT, 'build/root/opt/WorkBuddy/resources');
const ELECTRON_BIN = process.env.WB_NODE_BIN || process.execPath;
const DAEMON_ENTRY = path.join(__dirname, 'daemon-entry.cjs');
const DATA_DIR = process.env.WB_DATA_DIR || path.join(ROOT, 'build/data');
const PORT = Number(process.env.WB_PORT || 28471);
const TOKEN = process.env.WB_TOKEN || '';
const RENDERER_DIR = path.join(APP_DIR, 'renderer');
const SHIM_PATH = path.join(__dirname, 'shim.js');
const LOG_DIR = path.join(DATA_DIR, 'logs');
// The renderer may hand the daemon a workspace name (e.g. a timestamp folder)
// instead of its absolute path. Resolve it against the app's workspace roots.
const WORKSPACE_ROOTS = [
  path.join(DATA_DIR, 'workbuddy'),
  path.join(DATA_DIR, 'workspace'),
  DATA_DIR,
];

function resolveWorkspacePath(value) {
  if (typeof value !== 'string' || value.length === 0 || path.isAbsolute(value)) return value;
  for (const root of WORKSPACE_ROOTS) {
    const candidate = path.join(root, value);
    try { if (fs.existsSync(candidate)) return candidate; } catch {}
  }
  return value;
}

function rewriteWorkspacePaths(value) {
  if (Array.isArray(value)) return value.map(rewriteWorkspacePaths);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, child] of Object.entries(value)) {
      out[key] = key === 'cwd' ? resolveWorkspacePath(child) : rewriteWorkspacePaths(child);
    }
    return out;
  }
  return value;
}

function normalizeWorkspaceArgs(channel, args) {
  let out = rewriteWorkspacePaths(Array.isArray(args) ? args : []);
  if (channel === 'workspace:checkPathExists' && typeof out[0] === 'string') {
    out[0] = resolveWorkspacePath(out[0]);
  }
  if (channel === 'workspace:checkPathsExist' && Array.isArray(out[0])) {
    out[0] = out[0].map(resolveWorkspacePath);
  }
  return out;
}

// Desktop main-process-only control channels. The daemon intentionally has no
// handler for them; in the web adapter they are acknowledged locally.
function isLocalNoopChannel(channel) {
  return channel === 'wb:$bridge:subscribeEvent'
    || channel === 'wb:$bridge:unsubscribeEvent'
    || channel === 'wb:windows:postMessage'
    || channel === 'wb:mcp:log';
}

fs.mkdirSync(LOG_DIR, { recursive: true });
const logFile = path.join(LOG_DIR, 'adapter.log');
function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(' ')}`;
  console.log(line);
  try { fs.appendFileSync(logFile, line + '\n'); } catch {}
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
};

const { WebSocketServer } = createRequire(path.join(APP_DIR, 'package.json'))('ws');

// ---------------------------------------------------------------------------
// Daemon bridge
// ---------------------------------------------------------------------------
class DaemonBridge {
  constructor() {
    this.child = null;
    this.ready = false;
    this.pending = new Map();   // internalId -> {client, originalId, channel, kind}
    this.rawPending = new Map(); // internalId -> {resolve, reject}
    this.readyWaiters = [];
    this.clients = new Set();   // transport clients
    this.hostClients = new Set();
    this.queue = [];
    this.seq = 0;
    this.machineId = randomUUID();
    this.start();
  }

  start() {
    const env = {
      ...process.env,
      WB_APP_DIR: APP_DIR,
      HOME: process.env.WB_HOME || DATA_DIR,
      WORKBUDDY_CONFIG_DIR: path.join(DATA_DIR, '.workbuddy'),
      WORKBUDDY_USER_DATA_DIR: path.join(DATA_DIR, '.workbuddy/app'),
      WORKBUDDY_APP_NAME: 'workbuddy',
      WORKBUDDY_APP_VERSION: '5.6.2',
      WORKBUDDY_APP_PATH: APP_DIR,
      WORKBUDDY_RESOURCES_PATH: RES_DIR,
      WORKBUDDY_PRODUCT_NAME: 'WorkBuddy',
      WORKBUDDY_APPLICATION_NAME: 'WorkBuddy',
      WORKBUDDY_PROMPT_TEMPLATES_DIR: path.join(RES_DIR, 'app.asar.unpacked/resources/templates'),
      WORKBUDDY_LOCALE: process.env.WB_LOCALE || 'zh-CN',
      WORKBUDDY_MENU_LOCALE: process.env.WB_LOCALE || 'zh-CN',
      WORKBUDDY_IS_PACKAGED: '1',
      WORKBUDDY_FS_PROTECTION_ROLE: 'daemon',
    };
    log('starting daemon:', ELECTRON_BIN, DAEMON_ENTRY);
    this.child = spawn(ELECTRON_BIN, [DAEMON_ENTRY, '--stdio'], {
      cwd: process.env.WB_WORKSPACE || APP_DIR,
      env,
      stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    let buf = '';
    this.child.stdout.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) this.onLine(line);
      }
    });
    this.child.stderr.on('data', (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        if (!line.trim()) continue;
        if (process.env.WB_DEBUG) log('[daemon]', line.slice(0, 800));
      }
    });
    this.child.on('exit', (code, signal) => {
      log(`daemon exited code=${code} signal=${signal}`);
      this.ready = false;
      for (const { reject } of this.rawPending.values()) reject(new Error('daemon exited'));
      this.rawPending.clear();
      for (const resolve of this.readyWaiters.splice(0)) resolve();
      this.child = null;
      setTimeout(() => this.start(), 2000).unref?.();
    });
    this.child.on('error', (err) => log('daemon spawn error:', err.message));
  }

  send(frame) {
    if (!this.child?.stdin?.writable) return false;
    try {
      this.child.stdin.write(JSON.stringify(frame) + '\n');
      return true;
    } catch (err) {
      log('daemon write failed:', err.message);
      return false;
    }
  }

  // NAS 部署只跑 headless daemon，没有 Electron 主进程里的更新服务。
  // 直接在本层应答 update:* 通道，避免前端等待超时后只显示笼统的“检查更新失败”。
  localUpdateResponse(channel) {
    if (channel === 'update:check') return null;
    if (channel === 'update:getState') {
      return {
        type: 'error',
        error: { message: 'NAS 版请在飞牛应用中心检查更新' },
      };
    }
    return undefined;
  }

  invoke(channel, args, client, originalId, kind = 'daemon') {
    if (kind === 'daemon') {
      const local = this.localUpdateResponse(channel);
      if (local !== undefined) {
        client.sendTransport({ id: originalId, type: 'response', channel, result: local });
        return;
      }
    }
    const id = `wb-${++this.seq}`;
    const frame = { type: 'rpc-request', id, channel, args };
    if (!this.ready) {
      this.queue.push({ frame, client, originalId, channel, kind });
      return;
    }
    this.pending.set(id, { client, originalId, channel, kind });
    if (!this.send(frame)) {
      this.pending.delete(id);
      client.sendError(originalId, 'daemon is not running');
    }
  }

  async request(channel, args) {
    if (!this.ready) {
      await new Promise((resolve) => this.readyWaiters.push(resolve));
    }
    const id = `raw-${++this.seq}`;
    return new Promise((resolve, reject) => {
      this.rawPending.set(id, { resolve, reject });
      if (!this.send({ type: 'rpc-request', id, channel, args })) {
        this.rawPending.delete(id);
        reject(new Error('daemon is not running'));
      }
    });
  }

  flush() {
    const q = this.queue.splice(0);
    for (const item of q) {
      this.pending.set(item.frame.id, item);
      if (!this.send(item.frame)) {
        this.pending.delete(item.frame.id);
        item.client.sendError(item.originalId, 'daemon is not running');
      }
    }
  }

  onLine(line) {
    let frame;
    try { frame = JSON.parse(line); } catch { return; }
    const type = frame.type;
    if (type === 'ready') {
      this.ready = true;
      log('daemon ready pid=' + frame.pid);
      this.flush();
      for (const resolve of this.readyWaiters.splice(0)) resolve();
      // The Electron main process sends this once the window is ready; the
      // daemon only registers builtin extensions until then.  Without it the
      // resident edge-sync extension (device presence / cloud sync) never
      // starts, so the NAS instance does not appear online in the mobile app.
      setTimeout(() => {
        this.request('extensions:activateByEvent', ['onStartup'])
          .then(() => log('extension startup event dispatched'))
          .catch((err) => log('extension startup event failed:', err.message));
      }, 1200).unref?.();
      return;
    }
    if (type === 'rpc-response' || type === 'rpc-error') {
      const raw = this.rawPending.get(frame.id);
      if (raw) {
        this.rawPending.delete(frame.id);
        if (type === 'rpc-response') raw.resolve(frame.result);
        else raw.reject(new Error(frame.error?.message || 'daemon rpc error'));
        return;
      }
      const pending = this.pending.get(frame.id);
      if (!pending) return;
      this.pending.delete(frame.id);
      if (pending.kind === 'host') {
        if (type === 'rpc-response') pending.client.sendHostResult(pending.originalId, true, frame.result);
        else pending.client.sendHostResult(pending.originalId, false, frame.error);
      } else if (type === 'rpc-response') {
        pending.client.sendTransport({
          id: pending.originalId,
          type: 'response',
          channel: frame.channel ?? pending.channel,
          result: frame.result,
        });
      } else {
        pending.client.sendTransport({
          id: pending.originalId,
          type: 'error',
          channel: frame.channel ?? pending.channel,
          error: frame.error ?? { code: -32000, message: 'daemon error' },
        });
      }
      return;
    }
    if (type === 'rpc-event') {
      const envelope = {
        id: randomUUID(),
        type: 'event',
        channel: frame.channel,
        result: frame.result,
      };
      for (const client of this.clients) client.sendTransport(envelope);
      for (const client of this.hostClients) client.sendHostEvent(envelope);
      return;
    }
    if (type === 'rpc-request') {
      this.onHostRequest(frame);
      return;
    }
  }

  onHostRequest(frame) {
    const channel = String(frame.channel || '');
    let result = null;
    switch (channel) {
      case 'desktopHost:resolveProxy':
      case 'desktopHost:tencentDocsEngineOriginChanged':
      case 'desktopHost:monitorReportMetric':
        result = null;
        break;
      case 'desktopHost:getMachineId':
        result = this.machineId;
        break;
      default:
        log('unhandled host rpc-request:', channel, JSON.stringify(frame.args ?? []).slice(0, 300));
        result = null;
    }
    this.send({ type: 'rpc-response', id: frame.id, result });
  }
}

// ---------------------------------------------------------------------------
// Conversation event subscriptions
//
// The desktop main process aggregates renderer subscription payloads
// ({event, active, conversationId}) and forwards the normalized form
// ({event, activeConversationIds}) to the daemon.  Without this layer the
// renderer's subscription call is rejected and message sending never starts.
// ---------------------------------------------------------------------------
class ConversationSubscriptions {
  constructor(bridge) {
    this.bridge = bridge;
    this.states = new Map();
    this.syncChain = Promise.resolve();
  }

  stateFor(client) {
    let st = this.states.get(client);
    if (!st) {
      st = { requestUpdates: new Set(), currentIds: new Set(), currentReported: false, listChanged: false };
      this.states.set(client, st);
    }
    return st;
  }

  async update(client, value) {
    if (!value || typeof value !== 'object' || typeof value.active !== 'boolean') {
      throw new Error('invalid conversation event subscription');
    }
    const st = this.stateFor(client);
    if (value.event === 'listChanged') {
      st.listChanged = value.active;
    } else if (value.event === 'current') {
      const ids = Array.isArray(value.conversationIds)
        ? value.conversationIds
        : (typeof value.conversationId === 'string' ? [value.conversationId] : null);
      if (!ids || !ids.every((id) => typeof id === 'string')) {
        throw new Error('invalid conversation event subscription');
      }
      st.currentReported = true;
      if (value.active && ids.length > 0) st.currentIds = new Set(ids);
      else st.currentIds.clear();
    } else if (value.event === 'requestUpdate') {
      if (typeof value.conversationId !== 'string') {
        throw new Error('invalid conversation event subscription');
      }
      if (value.active) st.requestUpdates.add(value.conversationId);
      else st.requestUpdates.delete(value.conversationId);
    } else {
      throw new Error('invalid conversation event subscription');
    }
    await this.sync();
  }

  remove(client) {
    this.states.delete(client);
    return this.sync();
  }

  sync() {
    const run = () => this.doSync();
    this.syncChain = this.syncChain.then(run, run);
    return this.syncChain;
  }

  async doSync() {
    const active = new Set();
    const current = new Set();
    let listChanged = false;
    let currentReported = false;
    for (const st of this.states.values()) {
      for (const id of st.requestUpdates) active.add(id);
      for (const id of st.currentIds) current.add(id);
      listChanged = listChanged || st.listChanged;
      currentReported = currentReported || st.currentReported;
    }
    for (const id of current) active.add(id);
    const channel = 'wb:internal:conversation-event-subscription';
    const jobs = [
      this.bridge.request(channel, [{ event: 'requestUpdate', activeConversationIds: [...active] }]),
      this.bridge.request(channel, [{ event: 'listChanged', active: listChanged }]),
    ];
    if (currentReported) {
      jobs.push(this.bridge.request(channel, [{ event: 'current', currentConversationIds: [...current] }]));
    }
    await Promise.all(jobs);
  }
}

// ---------------------------------------------------------------------------
// Transport client (one per browser page / MessagePort)
// ---------------------------------------------------------------------------
class TransportClient {
  constructor(ws) {
    this.ws = ws;
    this.sessionId = 'local-daemon-' + randomUUID();
  }
  send(obj) {
    if (this.ws.readyState === 1) this.ws.send(JSON.stringify(obj));
  }
  sendTransport(json) {
    this.send({ sessionId: this.sessionId, kind: 'message', json });
  }
  sendError(id, message) {
    this.sendTransport({ id, type: 'error', error: { code: -32000, message } });
  }
  sendHostResult(id, ok, value) {
    this.send({ kind: 'hostResult', id, ok, ...(ok ? { result: value } : { error: value }) });
  }
  sendHostEvent(envelope) {
    this.send({ kind: 'hostEvent', envelope });
  }
}

// ---------------------------------------------------------------------------
// HTTP + WebSocket
// ---------------------------------------------------------------------------
const bridge = new DaemonBridge();
const conversationSubs = new ConversationSubscriptions(bridge);
const wss = new WebSocketServer({ noServer: true });

function tokenOk(req, url) {
  if (!TOKEN) return true;
  if (url.searchParams.get('token') === TOKEN) return true;
  const cookie = req.headers.cookie || '';
  return cookie.split(';').some((c) => c.trim() === `workbuddy_token=${TOKEN}`);
}

async function serveIndex(res, withCookie) {
  let html = await fsp.readFile(path.join(RENDERER_DIR, 'index.html'), 'utf8');
  const shim = `<script src="/_wb/shim.js"></script>`;
  if (html.includes('<head>')) html = html.replace('<head>', `<head>\n  ${shim}`);
  else html = shim + html;
  const headers = { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' };
  if (withCookie && TOKEN) {
    headers['Set-Cookie'] = `workbuddy_token=${encodeURIComponent(TOKEN)}; Path=/; SameSite=Lax`;
  }
  res.writeHead(200, headers);
  res.end(html);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  let entryToken = false;
  if (TOKEN) {
    const parts = url.pathname.split('/');
    let seg = '';
    try { seg = decodeURIComponent(parts[1] || ''); } catch {}
    if (seg === TOKEN) {
      entryToken = true;
      const rest = url.pathname.slice(('/' + parts[1]).length);
      url.pathname = rest && rest.startsWith('/') ? rest : '/' + rest;
    }
  }
  if (url.pathname === '/_wb/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, ready: bridge.ready }));
    return;
  }
  if (!entryToken && !tokenOk(req, url)) {
    res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('unauthorized — open WorkBuddy from the fnOS desktop entry');
    return;
  }
  if (url.pathname === '/_wb/shim.js') {
    try {
      const js = await fsp.readFile(SHIM_PATH);
      res.writeHead(200, { 'Content-Type': MIME['.js'], 'Cache-Control': 'no-store' });
      res.end(js);
    } catch (err) {
      res.writeHead(500); res.end(String(err));
    }
    return;
  }
  if (url.pathname === '/' || url.pathname === '/index.html') {
    try { await serveIndex(res, entryToken); } catch (err) { res.writeHead(500); res.end(String(err)); }
    return;
  }
  const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
  const file = path.resolve(RENDERER_DIR, rel);
  if (!file.startsWith(path.resolve(RENDERER_DIR) + path.sep) && file !== path.resolve(RENDERER_DIR)) {
    res.writeHead(403); res.end('forbidden'); return;
  }
  try {
    const stat = await fsp.stat(file);
    if (stat.isFile()) {
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
        'Content-Length': stat.size,
      });
      fs.createReadStream(file).pipe(res);
      return;
    }
  } catch {}
  // SPA fallback for extension-less routes.
  if (!path.extname(url.pathname)) {
    try { await serveIndex(res, entryToken); return; } catch {}
  }
  res.writeHead(404); res.end('not found');
});

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (!tokenOk(req, url)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }
  if (url.pathname !== '/_wb/ws') {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

wss.on('connection', (ws, req) => {
  const url = new URL(req.url || '/', `http://localhost`);
  const hostMode = url.searchParams.get('mode') === 'host';
  const client = new TransportClient(ws);
  if (hostMode) {
    bridge.hostClients.add(client);
  } else {
    bridge.clients.add(client);
    client.send({ sessionId: client.sessionId, kind: 'open' });
  }
  log(`ws connected mode=${hostMode ? 'host' : 'transport'} session=${client.sessionId}`);
  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(String(data)); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.kind === 'close') { ws.close(); return; }
    if (msg.kind === 'message') {
      const frame = msg.json ?? msg.text;
      let env;
      try { env = typeof frame === 'string' ? JSON.parse(frame) : frame; } catch { return; }
      if (!env || env.type !== 'request') return;
      if (isLocalNoopChannel(env.channel)) {
        client.sendTransport({ id: env.id, type: 'response', channel: env.channel, result: undefined });
        return;
      }
      if (env.channel === 'wb:internal:conversation-event-subscription') {
        const value = Array.isArray(env.args) ? env.args[0] : undefined;
        conversationSubs.update(client, value).then(() => {
          client.sendTransport({ id: env.id, type: 'response', channel: env.channel, result: undefined });
        }).catch((err) => {
          client.sendTransport({
            id: env.id,
            type: 'error',
            channel: env.channel,
            error: { code: -32602, message: err.message || 'invalid conversation event subscription' },
          });
        });
        return;
      }
      const normalized = normalizeWorkspaceArgs(env.channel, env.args);
      if (typeof env.channel === 'string' && env.channel.startsWith('workspace:')) {
        log('workspace request', env.channel, JSON.stringify(normalized).slice(0, 500));
      }
      bridge.invoke(env.channel, normalized, client, env.id, 'daemon');
      return;
    }
    if (msg.kind === 'hostInvoke') {
      const inner = msg.channel;
      const ctx = rewriteWorkspacePaths(msg.context);
      const args = normalizeWorkspaceArgs(inner, msg.args);
      if (isLocalNoopChannel(inner)) {
        client.sendHostResult(msg.id, true, undefined);
        return;
      }
      if (typeof inner === 'string' && inner.startsWith('workspace:')) {
        const ctxJson = JSON.stringify(ctx);
        log('workspace hostInvoke', inner, 'ctx=', (ctxJson === undefined ? 'undefined' : ctxJson).slice(0, 300), 'args=', JSON.stringify(args).slice(0, 500));
      }
      if (inner === 'wb:internal:conversation-event-subscription') {
        conversationSubs.update(client, args[0]).then(() => {
          client.sendHostResult(msg.id, true, undefined);
        }).catch((err) => {
          client.sendHostResult(msg.id, false, { code: 'INVALID_ARGUMENT', message: err.message || 'invalid conversation event subscription' });
        });
        return;
      }
      // Mirror the desktop main process: namespaced SDK channels go through the
      // daemon's `wb:invoke` method channel, everything else is a direct RPC.
      if (typeof inner === 'string' && inner.startsWith('wb:')) {
        bridge.invoke('wb:invoke', [inner, ctx, ...args], client, msg.id, 'host');
      } else {
        bridge.invoke(inner, args, client, msg.id, 'host');
      }
      return;
    }
  });
  ws.on('close', () => {
    bridge.clients.delete(client);
    bridge.hostClients.delete(client);
    conversationSubs.remove(client).catch((err) => log('conversation subscription cleanup failed:', err.message));
    log('ws closed', client.sessionId);
  });
  ws.on('error', () => {});
});

server.listen(PORT, '0.0.0.0', () => {
  log(`WorkBuddy NAS adapter listening on http://0.0.0.0:${PORT}`);
  log(`app=${APP_DIR}`);
  log(`renderer=${RENDERER_DIR}`);
  log(`data=${DATA_DIR}`);
});

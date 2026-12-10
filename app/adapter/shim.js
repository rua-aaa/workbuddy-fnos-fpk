/*
 * WorkBuddy NAS browser shim.
 *
 * The desktop renderer expects the Electron preload to expose
 * `window.workbuddyDesktop` plus a handful of `__wb*` globals, and it asks the
 * preload for a MessagePort connected to the daemon.  In the NAS build there is
 * no preload, so this script provides the same surface and bridges the
 * MessagePort traffic to the adapter server over WebSocket.
 */
(function () {
  'use strict';

  // LAN HTTP origins (e.g. http://<NAS-IP>:28471) are not secure contexts,
  // so browsers do not expose crypto.randomUUID there.  The renderer calls it
  // directly for loginSessionId and other IDs; without this the login click
  // throws before any request is sent.
  (function ensureRandomUUID() {
    try {
      var c = window.crypto || (window.crypto = {});
      if (typeof c.randomUUID === 'function') return;
      c.randomUUID = function () {
        var b = new Uint8Array(16);
        if (typeof c.getRandomValues === 'function') c.getRandomValues(b);
        else for (var i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
        b[6] = (b[6] & 0x0f) | 0x40;
        b[8] = (b[8] & 0x3f) | 0x80;
        var h = Array.prototype.map.call(b, function (x) {
          return x.toString(16).padStart(2, '0');
        }).join('');
        return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
      };
    } catch (e) {}
  })();

  var APP_VERSION = '5.6.2';
  var pathToken = (location.pathname.split('/')[1] || '');
  var TOKEN = new URLSearchParams(location.search).get('token') || pathToken;
  var WS_BASE = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/_wb/ws';
  if (TOKEN) WS_BASE += '?token=' + encodeURIComponent(TOKEN);

  function wsUrl(mode) {
    return WS_BASE + (WS_BASE.indexOf('?') >= 0 ? '&' : '?') + 'mode=' + mode;
  }

  function uid() {
    if (crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'wb-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  }

  function machineId() {
    var key = 'workbuddy.nas.machineId';
    try {
      var v = localStorage.getItem(key);
      if (!v) { v = uid(); localStorage.setItem(key, v); }
      return v;
    } catch (e) { return 'nas-machine'; }
  }

  // -------------------------------------------------------------------------
  // Event bus (preload's `host.events` / `__wbOn` / `ipcRenderer.on`)
  // -------------------------------------------------------------------------
  var hostEventHandlers = new Map();   // event -> Set(handler)
  var wbEventHandlers = new Map();     // channel -> Set(handler)
  var ipcEventHandlers = new Map();    // channel -> Set(handler)
  var wbEventBridgeCallbacks = new Set();

  function addHandler(map, key, handler) {
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(handler);
    return function () { map.get(key) && map.get(key).delete(handler); };
  }
  function emit(map, key, payload) {
    var set = map.get(key);
    if (!set) return;
    for (var handler of Array.from(set)) {
      try { handler(payload); } catch (e) { console.error('[wb-shim] event handler failed', key, e); }
    }
  }

  function showAuthBanner(url) {
    window.__wbAuthUrl = url;
    try {
      // Best-effort: the event arrives after the click, so popup blockers may
      // reject this.  The banner stays available either way.
      window.open(url, '_blank', 'noopener,noreferrer');
    } catch (e) {}
    var id = 'wb-auth-banner';
    var old = document.getElementById(id);
    if (old) old.remove();
    var box = document.createElement('div');
    box.id = id;
    box.style.cssText = [
      'position:fixed', 'top:14px', 'left:50%', 'transform:translateX(-50%)',
      'z-index:2147483647', 'max-width:min(720px,92vw)', 'box-sizing:border-box',
      'padding:12px 16px', 'border-radius:10px', 'background:#0f6f5c', 'color:#fff',
      'font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif',
      'box-shadow:0 8px 28px rgba(0,0,0,.28)', 'display:flex', 'gap:12px',
      'align-items:center', 'flex-wrap:wrap'
    ].join(';');
    var text = document.createElement('span');
    text.textContent = 'WorkBuddy 需要登录。若浏览器没有自动打开，请点击右侧按钮完成登录。';
    var link = document.createElement('a');
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = '打开登录页';
    link.style.cssText = 'color:#fff;font-weight:600;text-decoration:underline;white-space:nowrap';
    var close = document.createElement('button');
    close.type = 'button';
    close.textContent = '关闭';
    close.style.cssText = 'margin-left:auto;background:rgba(255,255,255,.16);border:0;color:#fff;padding:4px 10px;border-radius:6px;cursor:pointer';
    close.onclick = function () { box.remove(); };
    box.appendChild(text);
    box.appendChild(link);
    box.appendChild(close);
    document.body.appendChild(box);
  }

  function emitDaemonEvent(channel, result) {
    if (channel === 'authUrlChanged' && result && result.authUrl) showAuthBanner(result.authUrl);
    if (channel === 'wb:event') {
      var event = result && result.event;
      var payload = result && result.payload;
      if (event === 'authUrlChanged' && payload && payload.authUrl) showAuthBanner(payload.authUrl);
      if (typeof event === 'string') {
        for (var cb of Array.from(wbEventBridgeCallbacks)) {
          try { cb(event, payload); } catch (e) { console.error('[wb-shim] event bridge failed', e); }
        }
        emit(wbEventHandlers, event, payload);
        emit(hostEventHandlers, event, payload);
        emit(hostEventHandlers, 'workbuddy:event:' + event, payload);
        emit(ipcEventHandlers, event, payload);
      }
      return;
    }
    emit(wbEventHandlers, channel, result);
    emit(hostEventHandlers, channel, result);
    emit(ipcEventHandlers, channel, result);
  }

  // -------------------------------------------------------------------------
  // Host invoke (preload's `ipcRenderer.invoke('wb:invoke', ...)`)
  // -------------------------------------------------------------------------
  var hostWs = null;
  var hostReady = false;
  var hostSeq = 0;
  var hostPending = new Map();
  var hostQueue = [];

  function ensureHostWs() {
    if (hostWs && (hostWs.readyState === 0 || hostWs.readyState === 1)) return;
    hostReady = false;
    hostWs = new WebSocket(wsUrl('host'));
    hostWs.onopen = function () {
      hostReady = true;
      var q = hostQueue.splice(0);
      for (var item of q) {
        try { hostWs.send(JSON.stringify(item)); } catch (e) { itemReject(item, e); }
      }
    };
    hostWs.onmessage = function (ev) {
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.kind === 'hostResult') {
        var pending = hostPending.get(msg.id);
        if (!pending) return;
        hostPending.delete(msg.id);
        if (msg.ok) pending.resolve(msg.result);
        else pending.reject(new Error(msg.error && msg.error.message ? msg.error.message : 'host invoke failed'));
        return;
      }
      if (msg.kind === 'hostEvent' && msg.envelope) {
        emitDaemonEvent(msg.envelope.channel, msg.envelope.result);
      }
    };
    hostWs.onclose = function () {
      hostReady = false;
      for (var [id, p] of hostPending) {
        p.reject(new Error('host bridge closed'));
        hostPending.delete(id);
      }
    };
    hostWs.onerror = function () { /* onclose handles cleanup */ };
  }

  function itemReject(item, err) {
    var p = hostPending.get(item.id);
    if (p) { hostPending.delete(item.id); p.reject(err); }
  }

  function hostInvoke(channel, context) {
    var args = Array.prototype.slice.call(arguments, 2);
    ensureHostWs();
    var id = 'host-' + (++hostSeq) + '-' + uid();
    return new Promise(function (resolve, reject) {
      hostPending.set(id, { resolve: resolve, reject: reject });
      var msg = { kind: 'hostInvoke', id: id, channel: channel, context: context, args: args };
      var text = JSON.stringify(msg);
      if (hostReady && hostWs && hostWs.readyState === 1) {
        try { hostWs.send(text); } catch (e) { hostPending.delete(id); reject(e); }
      } else {
        hostQueue.push(msg);
      }
    });
  }

  // -------------------------------------------------------------------------
  // Daemon transport (MessagePort <-> WebSocket)
  // -------------------------------------------------------------------------
  function connectDaemonPort(port) {
    var ws = new WebSocket(wsUrl('transport'));
    var sessionId = null;
    var opened = false;
    var closed = false;

    function close(reason) {
      if (closed) return;
      closed = true;
      try { ws.close(); } catch (e) {}
      try { port.postMessage({ sessionId: sessionId || '', kind: 'close', code: 1000, reason: reason || 'transport closed' }); } catch (e) {}
      try { port.close(); } catch (e) {}
    }

    ws.onmessage = function (ev) {
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.kind === 'open') {
        sessionId = msg.sessionId;
        opened = true;
        try { port.postMessage({ sessionId: sessionId, kind: 'open' }); } catch (e) { close('port closed'); }
        return;
      }
      if (!opened) return;
      if (msg.kind === 'message' || msg.kind === 'close' || msg.kind === 'error') {
        try { port.postMessage(msg); } catch (e) { close('port closed'); }
      }
    };
    ws.onclose = function () {
      if (opened) close('daemon bridge closed');
    };
    ws.onerror = function () {
      if (!opened) close('daemon bridge unavailable');
    };
    port.onmessage = function (event) {
      if (closed) return;
      var data = event.data;
      if (!data || typeof data !== 'object') return;
      if (data.kind === 'close') { close('client closed'); return; }
      if (data.kind === 'message') {
        // NAS 部署没有 Electron 主进程的更新服务，update:* 通道无人应答。
        // 在这里直接回一个明确的“请在飞牛应用中心更新”，避免前端等 12 秒后
        // 只弹出笼统的“检查更新失败”。shim 每次请求都会重新读取，无需重启。
        var env = data.json || null;
        if (typeof env === 'string') { try { env = JSON.parse(env); } catch (e) { env = null; } }
        if (env && typeof env === 'object' && env.type === 'request' && opened) {
          var localResult;
          var locallyHandled = true;
          if (env.channel === 'update:check') localResult = null;
          else if (env.channel === 'update:getState') localResult = {
            type: 'error',
            error: { message: 'NAS 版请在飞牛应用中心检查更新' }
          };
          else locallyHandled = false;
          if (locallyHandled) {
            try {
              port.postMessage({
                sessionId: sessionId,
                kind: 'message',
                json: { id: env.id, type: 'response', channel: env.channel, result: localResult }
              });
            } catch (e) { close('port closed'); }
            return;
          }
        }
        var payload = { kind: 'message' };
        if (data.json !== undefined) payload.json = data.json;
        else if (data.text !== undefined) payload.text = data.text;
        else if (data.binaryBase64 !== undefined) payload.binaryBase64 = data.binaryBase64;
        try {
          if (ws.readyState === 1) ws.send(JSON.stringify(payload));
        } catch (e) { close('send failed'); }
      }
    };
    port.start && port.start();
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window) return;
    var data = event.data;
    if (!data || typeof data !== 'object' || data.type !== 'workbuddy:open-local-daemon-transport-port') return;
    var port = event.ports && event.ports[0];
    if (port) connectDaemonPort(port);
  });

  // -------------------------------------------------------------------------
  // Clipboard / dialog helpers
  // -------------------------------------------------------------------------
  var nativeClipboardReadText = navigator.clipboard && navigator.clipboard.readText ? navigator.clipboard.readText.bind(navigator.clipboard) : null;
  var nativeClipboardWriteText = navigator.clipboard && navigator.clipboard.writeText ? navigator.clipboard.writeText.bind(navigator.clipboard) : null;

  var debug = window.__wbDebug = { openUrls: [], errors: [], clipboard: [] };
  window.addEventListener('error', function (e) {
    debug.errors.push(String(e.message || e.error || 'error'));
  });
  window.addEventListener('unhandledrejection', function (e) {
    debug.errors.push('unhandledrejection: ' + String(e.reason && (e.reason.stack || e.reason.message) || e.reason));
  });

  function clipboardReadText() {
    if (nativeClipboardReadText) return nativeClipboardReadText().catch(function () { return ''; });
    return Promise.resolve('');
  }
  function clipboardWriteText(text) {
    debug.clipboard.push(String(text == null ? '' : text));
    if (nativeClipboardWriteText) {
      return nativeClipboardWriteText(String(text == null ? '' : text)).catch(function () {});
    }
    try {
      var ta = document.createElement('textarea');
      ta.value = String(text == null ? '' : text);
      ta.style.position = 'fixed'; ta.style.left = '-9999px';
      document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove();
    } catch (e) {}
    return Promise.resolve();
  }
  var nativeWindowOpen = window.open.bind(window);
  window.open = function (url, target, features) {
    debug.openUrls.push(String(url));
    try { return nativeWindowOpen(url, target, features); } catch (e) { debug.errors.push('window.open: ' + e.message); return null; }
  };

  function downloadDataUrl(dataUrl, name) {
    try {
      var a = document.createElement('a');
      a.href = dataUrl;
      a.download = name || 'download';
      document.body.appendChild(a); a.click(); a.remove();
      return true;
    } catch (e) { return false; }
  }

  var currentWindow = {
    minimize: function () { return Promise.resolve(); },
    maximize: function () { return Promise.resolve(); },
    close: function () { window.close(); return Promise.resolve(); },
    isMaximized: function () { return Promise.resolve(false); },
    isFullscreen: function () { return Promise.resolve(!!document.fullscreenElement); },
    isDevToolsOpened: function () { return Promise.resolve(false); },
    setFullscreen: function (flag) {
      try {
        if (flag && document.documentElement.requestFullscreen) return document.documentElement.requestFullscreen().then(function () {});
        if (!flag && document.exitFullscreen) return document.exitFullscreen().catch(function () {});
      } catch (e) {}
      return Promise.resolve();
    },
    saveFileAs: function () { return Promise.resolve(false); },
    printContent: function () { try { window.print(); } catch (e) {} return Promise.resolve(); },
    toggleFullscreen: function () {
      return currentWindow.setFullscreen(!document.fullscreenElement).then(function () { return !!document.fullscreenElement; });
    },
    openStartupAnalysis: function () { return Promise.resolve(); },
    startDrag: function () { return Promise.resolve(); },
    stopDrag: function () { return Promise.resolve(); },
    onMaximizeChange: function (handler) { return function () {}; },
    onFocusChange: function (handler) {
      var on = function () { handler(true); };
      var off = function () { handler(false); };
      window.addEventListener('focus', on); window.addEventListener('blur', off);
      return function () { window.removeEventListener('focus', on); window.removeEventListener('blur', off); };
    },
    onFullscreenChange: function (handler) {
      var fn = function () { handler(!!document.fullscreenElement); };
      document.addEventListener('fullscreenchange', fn);
      return function () { document.removeEventListener('fullscreenchange', fn); };
    },
    onDevToolsOpenedChange: function (handler) { return function () {}; }
  };

  function ipcInvoke(channel) {
    var args = Array.prototype.slice.call(arguments, 1);
    switch (channel) {
      case '__bootstrap': return Promise.resolve({});
      case 'app:getOpenUrlRendererGeneration': return Promise.resolve(0);
      case 'app:consumePendingOpenUrls': return Promise.resolve([]);
      case 'app:consumePendingWechatChatHistoryChips': return Promise.resolve([]);
      case 'app:ackWechatChatHistoryChip': return Promise.resolve(true);
      case 'workbuddy:machineId': return Promise.resolve(machineId());
      case 'workbuddy:network:isOnline': return Promise.resolve(navigator.onLine);
      case 'workbuddy:window:isMaximized': return Promise.resolve(false);
      case 'workbuddy:window:isFullscreen': return Promise.resolve(!!document.fullscreenElement);
      case 'workbuddy:window:isDevToolsOpened': return Promise.resolve(false);
      case 'workbuddy:window:toggleFullscreen': return currentWindow.toggleFullscreen();
      case 'workbuddy:clipboard:readText': return clipboardReadText();
      case 'workbuddy:clipboard:writeText': return clipboardWriteText(args[0]);
      case 'workbuddy:clipboard:readImage': return Promise.resolve(null);
      case 'workbuddy:clipboard:writeImage': return Promise.resolve(true);
      case 'workbuddy:clipboard:write': return clipboardWriteText(args[0] && args[0].text);
      case 'workbuddy:notification:isSupported': return Promise.resolve(typeof Notification !== 'undefined');
      case 'workbuddy:notification:requestRegistration': return Promise.resolve(true);
      case 'workbuddy:notification:send': {
        try {
          var n = args[0] || {};
          if (typeof Notification !== 'undefined') new Notification(n.title || 'WorkBuddy', { body: n.body || '' });
        } catch (e) {}
        return Promise.resolve(true);
      }
      case 'workbuddy:local-model:list': return Promise.resolve([]);
      case 'workbuddy:local-model:llama-status': return Promise.resolve({ ready: false, cpu: '', memoryGB: 0, variant: 'cpu', arch: 'x64' });
      case 'workbuddy:local-model:deployment-plan': return Promise.resolve({});
      case 'workbuddy:local-model:start-download':
      case 'workbuddy:local-model:pause-download':
      case 'workbuddy:local-model:toggle-enabled':
      case 'workbuddy:local-model:start-llama-download':
      case 'workbuddy:local-model:delete-llama':
      case 'workbuddy:local-model:delete-model':
      case 'workbuddy:local-model:set-engine-keep-alive': return Promise.resolve(true);
      case 'workbuddy:renderer:getPerformanceMetrics': return Promise.resolve({});
      case 'workbuddy:window:saveFileAs': return Promise.resolve(false);
      case 'workbuddy:window:printContent': return currentWindow.printContent();
      case 'workbuddy:opener:openUrl':
      case 'workbuddy:opener:openUrlInBrowser': {
        try { window.open(String(args[0] || ''), '_blank', 'noopener,noreferrer'); } catch (e) {}
        return Promise.resolve(true);
      }
      case 'dialog:saveImage': return Promise.resolve(downloadDataUrl(args[0], args[1]));
      case 'workbuddy:local-daemon-transport:port': return Promise.resolve();
      default:
        if (channel === 'wb:invoke') return hostInvoke.apply(null, args);
        return Promise.resolve(null);
    }
  }

  var ipcRenderer = {
    invoke: ipcInvoke,
    send: function (channel) {
      if (channel === 'renderer:ready') console.info('[wb-shim] renderer:ready');
    },
    sendSync: function (channel) {
      if (channel === 'app:getOpenUrlRendererGeneration') return 0;
      if (channel === 'workbuddy:window:isMaximized') return false;
      if (channel === 'workbuddy:window:isFullscreen') return false;
      if (channel === 'workbuddy:window:isDevToolsOpened') return false;
      if (channel === 'workbuddy:host-platform:get-sync') {
        return { platform: 'linux', arch: 'x64', hostArch: 'x64', appVersion: APP_VERSION, configDir: '/data/.workbuddy', isDev: false, probe: { resolvedBy: 'browser' } };
      }
      return null;
    },
    postMessage: function (channel, message, transfer) {
      if (channel === 'workbuddy:local-daemon-transport:port' && transfer && transfer[0]) connectDaemonPort(transfer[0]);
    },
    on: function (channel, listener) { return addHandler(ipcEventHandlers, channel, function (payload) { listener({}, payload); }); },
    once: function (channel, listener) {
      var off = addHandler(ipcEventHandlers, channel, function (payload) { off(); listener({}, payload); });
      return off;
    },
    removeListener: function (channel, listener) {
      var set = ipcEventHandlers.get(channel);
      if (set) set.delete(listener);
    },
    off: function (channel, listener) {
      var set = ipcEventHandlers.get(channel);
      if (set) set.delete(listener);
    }
  };

  var desktopHost = {
    platform: 'linux',
    appVersion: APP_VERSION,
    configDir: '/data/.workbuddy',
    isDev: false,
    machineId: function () { return Promise.resolve(machineId()); },
    network: {
      isOnline: function () { return Promise.resolve(navigator.onLine); },
      onStateChanged: function (handler) {
        var on = function () { handler(true); };
        var off = function () { handler(false); };
        window.addEventListener('online', on); window.addEventListener('offline', off);
        return function () { window.removeEventListener('online', on); window.removeEventListener('offline', off); };
      }
    },
    app: {
      getBootstrapInfo: function () { return Promise.resolve({}); },
      getPendingDisplayLanguageMigration: function () { return Promise.resolve(null); },
      completeDisplayLanguageMigration: function () { return Promise.resolve(); },
      consumePendingOpenUrls: function () { return Promise.resolve([]); },
      consumePendingWechatChatHistoryChips: function () { return Promise.resolve([]); },
      ackWechatChatHistoryChip: function () { return Promise.resolve(true); }
    },
    invoke: function (command, args) { return Promise.resolve(null); },
    events: {
      on: function (event, handler) {
        return addHandler(hostEventHandlers, event, handler);
      }
    },
    window: { getCurrentWindow: function () { return currentWindow; } },
    opener: {
      openUrl: function (url) { try { window.open(String(url), '_blank', 'noopener,noreferrer'); } catch (e) {} return Promise.resolve(true); },
      openUrlInBrowser: function (url) { try { window.open(String(url), '_blank', 'noopener,noreferrer'); } catch (e) {} return Promise.resolve(true); }
    },
    browserData: { clear: function () { return Promise.resolve(); } },
    browserDeviceEmulation: { set: function () { return Promise.resolve(); } },
    localFile: { open: function () { return Promise.resolve(null); } },
    dialog: {
      open: function (options) {
        return new Promise(function (resolve) {
          try {
            var input = document.createElement('input');
            input.type = 'file';
            input.multiple = !!(options && options.properties && options.properties.indexOf('multiSelections') >= 0);
            if (options && options.properties && options.properties.indexOf('openDirectory') >= 0) input.webkitdirectory = true;
            if (options && Array.isArray(options.filters)) {
              var exts = [];
              for (var f of options.filters) if (f && Array.isArray(f.extensions)) exts = exts.concat(f.extensions);
              if (exts.length) input.accept = exts.map(function (e) { return '.' + e; }).join(',');
            }
            input.onchange = function () {
              var files = Array.from(input.files || []);
              if (!files.length) return resolve({ canceled: true, filePaths: [] });
              resolve({ canceled: false, filePaths: files.map(function (f) { return f.name; }), files: files });
            };
            input.click();
          } catch (e) { resolve({ canceled: true, filePaths: [] }); }
        });
      },
      showMessageBox: function (options) {
        var buttons = options && Array.isArray(options.buttons) ? options.buttons : [];
        var text = (options && options.message) || '';
        var response = 0;
        try {
          if (buttons.length > 1 && typeof window.confirm === 'function') response = window.confirm(text) ? 0 : Math.max(0, buttons.length - 1);
        } catch (e) {}
        return Promise.resolve({ response: response, checkboxChecked: false });
      },
      saveImage: function (dataUrl, name) { return Promise.resolve(downloadDataUrl(dataUrl, name)); }
    },
    clipboard: {
      readText: clipboardReadText,
      readImage: function () { return Promise.resolve(null); },
      writeText: clipboardWriteText,
      writeImage: function () { return Promise.resolve(true); },
      write: function (payload) { return clipboardWriteText(payload && payload.text); }
    },
    notification: {
      isSupported: function () { return Promise.resolve(typeof Notification !== 'undefined'); },
      requestRegistration: function () { return Promise.resolve(true); },
      sendNotification: function (payload) {
        try { if (typeof Notification !== 'undefined') new Notification((payload && payload.title) || 'WorkBuddy', { body: (payload && payload.body) || '' }); } catch (e) {}
        return Promise.resolve(true);
      }
    },
    globalShortcut: {
      updateToggleWindow: function () { return Promise.resolve(true); },
      onRegistrationStatus: function (handler) { return function () {}; }
    },
    localModels: {
      list: function () { return Promise.resolve([]); },
      startDownload: function () { return Promise.resolve(); },
      pauseDownload: function () { return Promise.resolve(); },
      toggleEnabled: function () { return Promise.resolve(); },
      onProgress: function (handler) { return function () {}; },
      getLlamaStatus: function () { return Promise.resolve({ ready: false, cpu: '', memoryGB: 0, variant: 'cpu', arch: 'x64' }); },
      startLlamaDownload: function () { return Promise.resolve(); },
      deleteLlamaServer: function () { return Promise.resolve(); },
      deleteModel: function () { return Promise.resolve(); },
      getDeploymentPlan: function () {
        return Promise.resolve({
          hardwareEligible: false,
          engine: {
            ready: false,
            needsUpdate: false,
            keepAlive: false,
            variant: 'cpu',
            variantDisplayName: 'CPU',
            deployStatus: null
          },
          models: [],
          system: {}
        });
      },
      setEngineKeepAlive: function () { return Promise.resolve(); },
      onPlanUpdate: function (handler) { return function () {}; }
    },
    performance: { getRendererMetrics: function () { return Promise.resolve({}); } },
    ipcRenderer: ipcRenderer
  };

  // -------------------------------------------------------------------------
  // Globals exposed by the preload
  // -------------------------------------------------------------------------
  window.workbuddyDesktop = desktopHost;
  window.vscode = { webUtils: { getPathForFile: function () { return ''; } } };
  window.__hostPlatform = Object.freeze({ platform: 'linux', arch: 'x64', hostArch: 'x64' });
  window.__hostPlatformProbe = Object.freeze({ resolvedBy: 'browser' });
  window.__WORKBUDDY_VERSION__ = APP_VERSION;
  window.__workbuddyStartupPerfD = { drain: function () { return []; } };
  window.__workbuddyDevtoolsTerminal = { attach: function () { return function () {}; } };
  window.__workbuddyResourceMonitor = { on: function () { return function () {}; } };

  window.__wbInvoke = function (channel, context) {
    var callArgs = Array.prototype.slice.call(arguments);
    return hostInvoke.apply(null, callArgs).catch(function (err) {
      throw err instanceof Error ? err : new Error(String(err));
    });
  };
  window.__wbOn = function (channel, listener) {
    return addHandler(wbEventHandlers, channel, listener);
  };
  window.__wbOff = function (channel, listener) {
    var set = wbEventHandlers.get(channel);
    if (set) set.delete(listener);
  };
  window.__wbEventBridge = function (callback) {
    wbEventBridgeCallbacks.add(callback);
    return function () { wbEventBridgeCallbacks.delete(callback); };
  };
  window.__wbBrowserPreviewSurfaceAck = function () {};
  window.__setShortcutRecordingState = function () {};
  window.__openStartupAnalysis = function () {};
  window.__getStartupTraceid = function () { return Promise.resolve(''); };
  window.__signalStartupFirstPaint = function () { return Promise.resolve(); };
  window.__signalFirstLocalListRendered = function () { return Promise.resolve(); };
  window.__signalConversationIntent = function () { return Promise.resolve(false); };
  window.__onRemoteWindowCloseRequest = function () { return function () {}; };
  window.__markRemoteWindowCloseReady = function () { return Promise.resolve(); };
  window.__confirmRemoteWindowClose = function () { return Promise.resolve(); };
  window.__cancelRemoteWindowClose = function () { return Promise.resolve(); };
  window.__getTdocImportPreloadUrl = function () { return Promise.resolve(''); };
  window.__getTdocPreviewPreloadUrl = function () { return Promise.resolve(''); };
  window.__getHostWebviewPreloadUrl = function () { return Promise.resolve(''); };
  window.__getLexiangWebviewPreloadUrl = function () { return Promise.resolve(''); };
  window.__getClientMenuPreloadUrl = function () { return Promise.resolve(''); };
  window.__setTencentDocsLanguage = function () { return Promise.resolve(); };
  window.__setTencentDocsTheme = function () { return Promise.resolve(); };

  // The renderer patches navigator.clipboard to the host bridge in Electron.
  try {
    if (navigator.clipboard) {
      navigator.clipboard.writeText = function (text) { return clipboardWriteText(text); };
    }
  } catch (e) {}

  // Connect the host event channel early so daemon events are not missed.
  ensureHostWs();

  // Hide the Electron-only window controls (minimize / maximize / close).
  // In fnOS the app lives in an iframe, so these buttons have no meaning.
  try {
    var wbStyle = document.createElement('style');
    wbStyle.id = 'wb-nas-style';
    wbStyle.textContent = '#workbuddy-window-controls-container{display:none!important}';
    (document.head || document.documentElement).appendChild(wbStyle);
  } catch (e) {}

  console.info('[wb-shim] WorkBuddy NAS bridge installed');
})();

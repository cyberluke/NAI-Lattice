/*!
 * NAI Lattice analytical extension SDK v1.
 *
 * Runs INSIDE a sandboxed extension iframe (opaque origin, no network egress).
 * All host access is a bounded postMessage protocol; this file has no
 * dependencies and never touches the parent DOM.
 *
 * Usage:
 *   const nai = NaiModule.create({
 *     moduleId: 'nai.vendor.module',   // or naiModule from the URL
 *     instanceId: 'nai.vendor.module@1',
 *     onInit(info) { ... },
 *     onTheme(tokens) { ... },
 *     onContext(context) { ... },
 *     onIntent(intent, context) { ... },
 *     onTicker(state) { ... },         // ticker.read only
 *   });
 *   const rows = await nai.recent({ limit: 200, filter: { q: 'inference.' } });
 *   nai.subscribe({ q: 'inference.' }, (records, meta) => { ... });
 *   const state = await nai.ticker.refresh();
 *   const phase = nai.ticker.phaseReference();  // { epochWallMs, now() }
 *
 * The host appends `naiModule`, `naiInstance`, `naiModuleVersion` and
 * `naiSdkVersion` to the package entry URL, so a packaged module normally only
 * passes the callbacks.
 */
(function (global) {
  'use strict';

  var PROTOCOL_VERSION = 1;
  var SDK_VERSION = 1;
  var REQUEST_TIMEOUT_MS = 20000;
  var HELLO_INTERVAL_MS = 150;
  var HELLO_ATTEMPTS = 60;

  function safeObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function create(options) {
    var opts = options || {};
    var params = new URLSearchParams(global.location.search);
    var moduleId = opts.moduleId || params.get('naiModule') || '';
    var instanceId = opts.instanceId || params.get('naiInstance') || '';
    var initialized = false;
    var disposed = false;
    var initInfo = null;
    var helloTimer = null;
    var helloAttempts = 0;
    var requestId = 0;
    var pending = new Map();
    var subscriptions = new Map();
    var applyTheme = opts.applyTheme !== false;
    var lastTicker = null;
    var tickerListeners = new Set();

    function post(message) {
      try {
        global.parent.postMessage(message, '*');
      } catch (error) {
        // A closing host must not throw inside module code.
      }
    }

    function hello() {
      if (initialized || disposed) return;
      post({
        v: PROTOCOL_VERSION,
        kind: 'hello',
        moduleId: moduleId,
        instanceId: instanceId,
      });
      helloAttempts += 1;
      if (helloAttempts < HELLO_ATTEMPTS) {
        helloTimer = global.setTimeout(hello, HELLO_INTERVAL_MS);
      }
    }

    function stopHello() {
      if (helloTimer !== null) {
        global.clearTimeout(helloTimer);
        helloTimer = null;
      }
    }

    function applyTokens(tokens) {
      if (!applyTheme || !safeObject(tokens)) return;
      var root = global.document.documentElement;
      Object.keys(tokens).forEach(function (name) {
        if (name.indexOf('--nai-') !== 0) return;
        var value = tokens[name];
        if (typeof value === 'string' && value.length > 0) {
          root.style.setProperty(name, value);
        }
      });
      root.setAttribute('data-nai-theme', 'nai.theme.v1');
    }

    function request(method, params) {
      return new Promise(function (resolve, reject) {
        if (disposed) {
          reject(new Error('module is disposed'));
          return;
        }
        requestId += 1;
        var id = 'r' + requestId;
        var timer = global.setTimeout(function () {
          pending.delete(id);
          reject(new Error('host request timed out: ' + method));
        }, REQUEST_TIMEOUT_MS);
        pending.set(id, {
          resolve: function (value) {
            global.clearTimeout(timer);
            resolve(value);
          },
          reject: function (error) {
            global.clearTimeout(timer);
            reject(error);
          },
        });
        post({
          v: PROTOCOL_VERSION,
          kind: 'request',
          id: id,
          method: method,
          params: params,
        });
      });
    }

    function setTicker(state) {
      if (!safeObject(state)) return;
      lastTicker = state;
      if (typeof opts.onTicker === 'function') opts.onTicker(state);
      tickerListeners.forEach(function (listener) {
        try {
          listener(state);
        } catch (error) {
          // A consumer callback must not break the bridge.
        }
      });
    }

    function hydrate(info) {
      initialized = true;
      stopHello();
      initInfo = info;
      applyTokens(info.theme && info.theme.tokens);
      if (typeof opts.onInit === 'function') opts.onInit(info);
      if (safeObject(info.fdc3) && safeObject(info.fdc3.currentContexts)) {
        if (typeof opts.onContext === 'function') {
          Object.keys(info.fdc3.currentContexts).forEach(function (type) {
            var context = info.fdc3.currentContexts[type];
            if (safeObject(context)) opts.onContext(context);
          });
        }
      }
      if (safeObject(info.ticker)) setTicker(info.ticker);
    }

    function onMessage(event) {
      if (event.source !== global.parent) return;
      var message = event.data;
      if (!safeObject(message) || message.v !== PROTOCOL_VERSION) return;
      if (message.kind === 'init') {
        hydrate(message);
        return;
      }
      if (message.kind === 'response') {
        var entry = pending.get(message.id);
        if (!entry) return;
        pending.delete(message.id);
        if (message.ok) {
          entry.resolve(message.result);
        } else {
          var detail = safeObject(message.error) ? message.error : {};
          var error = new Error(detail.message || 'host request failed');
          error.code = detail.code || 'host_error';
          entry.reject(error);
        }
        return;
      }
      if (message.kind !== 'event') return;
      var data = message.data;
      switch (message.event) {
        case 'theme':
          applyTokens(data && data.tokens);
          if (typeof opts.onTheme === 'function') opts.onTheme(data);
          break;
        case 'context':
          if (safeObject(data) && safeObject(data.context) && typeof opts.onContext === 'function') {
            opts.onContext(data.context);
          }
          break;
        case 'intent':
          if (safeObject(data) && typeof opts.onIntent === 'function') {
            opts.onIntent(data.intent, data.context);
          }
          break;
        case 'config':
          if (typeof opts.onConfig === 'function') opts.onConfig(data || {});
          break;
        case 'investigation':
          if (typeof opts.onWindow === 'function') opts.onWindow(data || {});
          break;
        case 'connection':
          if (typeof opts.onConnection === 'function') opts.onConnection(data || {});
          break;
        case 'ticker':
          setTicker(data);
          break;
        case 'telemetry.batch': {
          if (!safeObject(data)) break;
          var sub = subscriptions.get(data.subscriptionId);
          if (sub && typeof sub.handler === 'function') {
            sub.handler(data.records || [], {
              subscriptionId: data.subscriptionId,
              dropped: data.dropped || 0,
              nextSequence: data.nextSequence || 0,
            });
          }
          break;
        }
        case 'telemetry.gap':
          if (safeObject(data)) {
            var gapSub = subscriptions.get(data.subscriptionId);
            if (gapSub && typeof gapSub.onGap === 'function') gapSub.onGap(data);
            else if (typeof opts.onGap === 'function') opts.onGap(data);
          }
          break;
        case 'dispose':
          disposed = true;
          stopHello();
          pending.forEach(function (entry) {
            entry.reject(new Error('host disposed the module'));
          });
          pending.clear();
          subscriptions.clear();
          lastTicker = null;
          tickerListeners.clear();
          if (typeof opts.onDispose === 'function') opts.onDispose();
          break;
        default:
          break;
      }
    }

    function ensureScrollbarTheme() {
      if (!global.document || !global.document.head) return;
      if (global.document.getElementById('nai-sdk-scrollbars')) return;
      var style = global.document.createElement('style');
      style.id = 'nai-sdk-scrollbars';
      style.textContent =
        '*{scrollbar-width:thin;scrollbar-color:var(--nai-scrollbar-thumb,#566779) transparent;}' +
        '*::-webkit-scrollbar{width:10px;height:10px;}' +
        '*::-webkit-scrollbar-track{background:var(--nai-panel-2,#0d1117);}' +
        '*::-webkit-scrollbar-thumb{border:1px solid var(--nai-panel-2,#0d1117);border-radius:0;background:var(--nai-scrollbar-thumb,#566779);}' +
        '*::-webkit-scrollbar-thumb:hover{background:var(--nai-accent,#19c2d8);}' +
        '*::-webkit-scrollbar-corner{background:transparent;}';
      global.document.head.appendChild(style);
    }

    global.addEventListener('message', onMessage);
    ensureScrollbarTheme();
    hello();

    var api = {
      sdkVersion: SDK_VERSION,
      get initialized() {
        return initialized;
      },
      get info() {
        return initInfo;
      },
      request: request,
      recent: function (params) {
        return request('telemetry.recent', params || {});
      },
      query: function (params) {
        return request('telemetry.query', params);
      },
      subscribe: function (filter, handler, onGap) {
        var handle = { handler: handler, onGap: onGap };
        var active = true;
        var promise = request('telemetry.subscribe', { filter: filter || {} }).then(
          function (result) {
            if (!safeObject(result) || typeof result.subscriptionId !== 'string') {
              throw new Error('subscribe response is invalid');
            }
            handle.subscriptionId = result.subscriptionId;
            if (active) subscriptions.set(result.subscriptionId, handle);
            else {
              request('telemetry.unsubscribe', {
                subscriptionId: result.subscriptionId,
              }).catch(function () {});
            }
            return result;
          },
        );
        return {
          promise: promise,
          unsubscribe: function () {
            active = false;
            if (handle.subscriptionId) {
              subscriptions.delete(handle.subscriptionId);
              request('telemetry.unsubscribe', {
                subscriptionId: handle.subscriptionId,
              }).catch(function () {});
            }
          },
        };
      },
      broadcast: function (context) {
        return request('fdc3.broadcast', { context: context });
      },
      raiseIntent: function (intent, context) {
        return request('fdc3.raiseIntent', { intent: intent, context: context });
      },
      getDirectory: function () {
        return request('fdc3.getDirectory', {});
      },
      getInvestigation: function () {
        return request('investigation.get', {});
      },
      setTimeRange: function (range) {
        return request('investigation.setTimeRange', range);
      },
      focusTrace: function (traceId) {
        return request('investigation.focusTrace', { traceId: traceId });
      },
      saveConfig: function (config) {
        return request('config.save', { config: config });
      },
      openModule: function (moduleIdToOpen) {
        return request('catalog.open', { moduleId: moduleIdToOpen });
      },
      status: function () {
        return request('host.status', {});
      },
      ticker: {
        /** Last state received from the host; null until init/ticker.read data. */
        getState: function () {
          return lastTicker;
        },
        /** Ask for a fresh state (config, pause and phase reference). */
        refresh: function () {
          return request('ticker.state', {}).then(function (state) {
            setTicker(state);
            return state;
          });
        },
        /**
         * Subscribe to config/pause/reduced-motion changes. The initial state
         * is delivered once it is known; returns an unsubscribe function.
         */
        onChange: function (listener) {
          if (typeof listener !== 'function') return function () {};
          tickerListeners.add(listener);
          if (lastTicker !== null) listener(lastTicker);
          return function () {
            tickerListeners.delete(listener);
          };
        },
        /** Global pause; requires the ticker.control capability. */
        setPaused: function (paused) {
          return request('ticker.setPaused', { paused: paused === true });
        },
        /**
         * A shared phase reference: host epoch mapped to wall time. The iframe
         * can compute its own phase without sharing performance.now() with the
         * parent. Returns null until a ticker state is available.
         */
        phaseReference: function () {
          if (!safeObject(lastTicker) || !safeObject(lastTicker.phase)) return null;
          var phase = lastTicker.phase;
          return {
            schema: phase.schema,
            epochWallMs: phase.epochWallMs,
            quantumMs: phase.quantumMs,
            velocityPxPerSecond: phase.velocityPxPerSecond,
            now: function () {
              return Math.max(0, Date.now() - phase.epochWallMs);
            },
          };
        },
      },
      reportState: function (status, detail) {
        post({
          v: PROTOCOL_VERSION,
          kind: 'event',
          event: 'state',
          data: { status: status, detail: detail || '' },
        });
      },
      dispose: function () {
        disposed = true;
        stopHello();
        global.removeEventListener('message', onMessage);
      },
    };

    return api;
  }

  global.NaiModule = {
    version: SDK_VERSION,
    protocol: PROTOCOL_VERSION,
    create: create,
  };
})(window);

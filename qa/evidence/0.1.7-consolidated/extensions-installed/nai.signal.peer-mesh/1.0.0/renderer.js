/* Pinned NAI SIGNAL renderer loader.
 *
 * This file does not reimplement Mahjong or the research surface. It loads the
 * exact release-pinned assets served by the Lattice host, supplies the
 * bridge-backed services the released renderer expects, and preserves its
 * Three.js scene, topology, hover reveal and dossier interactions.
 */
(function () {
  'use strict';

  var ASSET_BASE = '/lattice/api/signal/renderer/';
  var SHARED_SCRIPTS = [
    'mesh-safety.js',
    'iconsax-ui.js',
    'peer-mesh-contracts.js',
    'peer-mesh-analytics.js',
    'peer-field-topology.js',
    'peer-field-reveal.js',
    'peer-field-kinematics.js',
  ];
  var ENDPOINTS = {
    '/api/mesh': 'mesh',
    '/api/mesh/field': 'mesh/field',
    '/api/mesh/connections': 'mesh/connections',
    '/api/mesh/analytics': 'mesh/analytics',
    '/api/mesh/relation': 'mesh/relation',
    '/api/mesh/document': 'mesh/document',
    '/api/mesh/observations': 'mesh/observations',
  };
  var scriptCache = {};
  var cssCache = {};

  function loadScript(name) {
    if (scriptCache[name]) return scriptCache[name];
    scriptCache[name] = new Promise(function (resolve, reject) {
      var script = document.createElement('script');
      script.src = ASSET_BASE + name;
      script.async = false;
      script.onload = function () { resolve(); };
      script.onerror = function () {
        reject(new Error('pinned renderer asset failed to load: ' + name));
      };
      document.head.appendChild(script);
    });
    return scriptCache[name];
  }

  function loadCss(name) {
    if (cssCache[name]) return;
    cssCache[name] = true;
    var link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = ASSET_BASE + name;
    document.head.appendChild(link);
  }

  function loadAll(names) {
    return names.reduce(function (chain, name) {
      return chain.then(function () { return loadScript(name); });
    }, Promise.resolve());
  }

  function createDataClient(options) {
    var prefix = 'renderer-' + Math.random().toString(16).slice(2) + ':';
    var serial = 0;
    var keys = new Set();
    var disposed = false;
    var pinnedSnapshot = options.snapshot || null;
    var cache = new Map();

    function endpointFor(path) {
      var clean = String(path || '').split('?')[0];
      var endpoint = ENDPOINTS[clean];
      if (!endpoint) throw new Error('renderer requested an unsupported SIGNAL endpoint');
      return endpoint;
    }

    function request(path, params) {
      if (disposed) return Promise.reject(new Error('renderer data client is disposed'));
      var endpoint = endpointFor(path);
      var input = {};
      if (params && typeof params === 'object') {
        Object.keys(params).forEach(function (key) {
          var value = params[key];
          if (value !== undefined && value !== null && value !== '') input[key] = value;
        });
      }
      if (options.language === 'cs' || options.language === 'en') input.lang = options.language;
      if (endpoint === 'mesh/field' || endpoint === 'mesh/connections' || endpoint === 'mesh/analytics' ||
          endpoint === 'mesh/relation' || endpoint === 'mesh/document' || endpoint === 'mesh/observations' || endpoint === 'mesh') {
        if (!input.q && options.query) input.q = options.query;
      }
      if (!input.presentation && (endpoint === 'mesh/connections' || endpoint === 'mesh/field')) {
        input.presentation = 'connections-default/1';
      }
      if (!input.snapshot && pinnedSnapshot) input.snapshot = pinnedSnapshot;
      if (endpoint === 'mesh/observations' && !input.snapshot) {
        return Promise.reject(new Error('observations require a pinned peer-mesh snapshot'));
      }
      var cacheKey = endpoint + '|' + JSON.stringify(input);
      if (cache.has(cacheKey)) return cache.get(cacheKey);
      var key = prefix + (++serial);
      keys.add(key);
      var promise = Promise.resolve(options.requestJson(endpoint, input, {
        key: key,
        investigationId: options.investigationId,
        timeoutMs: endpoint === 'mesh/field' ? 60000 : 45000,
      })).then(function (result) {
        keys.delete(key);
        var data = result && Object.prototype.hasOwnProperty.call(result, 'data') ? result.data : result;
        var meta = result && result.meta ? result.meta : null;
        if (meta && typeof meta.snapshotId === 'string' && /^[a-f0-9]{64}$/.test(meta.snapshotId)) {
          pinnedSnapshot = meta.snapshotId;
        }
        if (data && typeof data.snapshotId === 'string' && /^[a-f0-9]{64}$/.test(data.snapshotId)) {
          pinnedSnapshot = data.snapshotId;
        }
        if (options.onMeta && meta) options.onMeta(meta, endpoint);
        if (cache.size > 12) {
          var oldest = cache.keys().next();
          if (!oldest.done) cache.delete(oldest.value);
        }
        cache.set(cacheKey, Promise.resolve(data));
        return data;
      }).catch(function (error) {
        keys.delete(key);
        cache.delete(cacheKey);
        throw error;
      });
      cache.set(cacheKey, promise);
      return promise;
    }

    function reset() {
      keys.forEach(function (key) {
        try { options.cancel(key); } catch {}
      });
      keys.clear();
      cache.clear();
    }

    function destroy() {
      reset();
      disposed = true;
    }

    return {
      request: request,
      reset: reset,
      destroy: destroy,
      get snapshot() { return pinnedSnapshot; },
    };
  }

  function createServices(options) {
    var data = createDataClient({
      query: options.query,
      language: options.language,
      snapshot: options.snapshot,
      investigationId: options.investigationId,
      requestJson: options.requestJson,
      cancel: options.cancel,
      onMeta: options.onMeta,    });
    var events = {
      track: function () { /* Lattice does not forward renderer telemetry. */ },
      flush: function () { return Promise.resolve(); },
      exposure: function () { /* no remote exposure beacon */ },
      on: function () { return function () {}; },
    };
    var models = {
      route: function () {
        return Promise.resolve({
          available: false,
          reason: 'local model routing is not configured for this Lattice module',
        });
      },
      available: false,
    };
    return {
      data: data,
      events: events,
      models: models,
      destroy: function () { data.destroy(); },
    };
  }

  function modelPorts() {
    return {
      consent: function () {
        return { analytics: false, modelRouting: false, remoteArtifacts: false };
      },
      subscribeConsent: function () {
        return function () {};
      },
      budget: { maxTokens: 0, maxCostUsd: 0, maxLatencyMs: 0 },
      artifactStore: null,
      adapters: [],
    };
  }

  function experiment() {
    return {
      id: 'lattice-signal',
      variantId: 'lattice-pinned',
      reason: 'lattice-host-pinned-renderer',
      renderer: { id: 'C', version: 'peer-field/9', contract: 'peer-mesh-renderer/1' },
      modelPolicy: { enabled: false, reason: 'no local model route in this module' },
      telemetry: { enabled: false },
    };
  }

  async function mountPeerField(options) {
    loadCss('peer-mesh.css');
    loadCss('peer-field-c3.css');
    await loadAll(SHARED_SCRIPTS.concat(['peer-field-c3.js']));
    if (!window.PeerMeshRenderers) throw new Error('pinned peer-mesh registry is unavailable');
    var renderer = window.PeerMeshRenderers.resolve('C', 'peer-field/9');
    var services = createServices(options);
    var controller;
    try {
      controller = renderer.mount({
        host: options.host,
        query: options.query,
        language: options.language,
        snapshot: options.snapshot,
        services: services,
        experiment: experiment(),
        modelPorts: modelPorts(),
      });
    } catch (error) {
      services.destroy();
      throw error;
    }
    return {
      update: function (query) {
        if (controller && typeof controller.update === 'function') controller.update(query);
      },
      snapshot: function () {
        return services.data.snapshot;
      },
      destroy: function () {
        try { if (controller && typeof controller.destroy === 'function') controller.destroy(); } catch {}
        services.destroy();
      },
    };
  }

  async function mountResearch(options) {
    loadCss('peer-mesh.css');
    await loadAll(SHARED_SCRIPTS.concat(['peer-mesh.js']));
    if (!window.PeerMeshResearch || typeof window.PeerMeshResearch.mount !== 'function') {
      throw new Error('pinned SIGNAL research renderer is unavailable');
    }
    var services = createServices(options);
    var initialState = {};
    if (options.focus && typeof options.focus === 'object') {
      if (typeof options.focus.relationId === 'string') initialState.selected = options.focus.relationId;
      if (typeof options.focus.mode === 'string') initialState.mode = options.focus.mode;
      if (Array.isArray(options.focus.labels) && options.focus.labels.length >= 2) {
        initialState.control = '';
      }
    }
    if (options.pinned && options.pinned.relationId) initialState.selected = options.pinned.relationId;
    var controller = window.PeerMeshResearch.mount({
      host: options.host,
      query: options.query,
      language: options.language,
      snapshot: options.snapshot,
      initialState: initialState,
      services: services,
      onSearch: function (query) {
        if (options.onSearch) options.onSearch(query);
      },
      onClose: function () {
        if (options.onClose) options.onClose();
      },
    });
    return {
      update: function (query) {
        if (controller && typeof controller.update === 'function') controller.update(query);
      },
      snapshot: function () {
        return services.data.snapshot;
      },
      destroy: function () {
        try { if (controller && typeof controller.destroy === 'function') controller.destroy(); } catch {}
        services.destroy();
      },
    };
  }

  window.NaiSignalRenderer = {
    mount: function (view, options) {
      if (!options || !(options.host instanceof Element)) {
        return Promise.reject(new Error('renderer host is missing'));
      }
      if (view === 'peer-mesh') return mountPeerField(options);
      if (view === 'research' || view === 'dossier') return mountResearch(options);
      return Promise.reject(new Error('unsupported renderer view: ' + view));
    },
  };
})();

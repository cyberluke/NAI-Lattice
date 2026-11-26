/*
 * Perspective analytical viewer — draft module implementation.
 *
 * Read-only by construction:
 *   - rows come from the host's bounded telemetry.query bridge;
 *   - at most 20,000 rows are held in this frame's memory;
 *   - no row data is persisted; only window/filter/limit preferences are saved;
 *   - there is no network egress (extension CSP connect-src 'none').
 *
 * Rendering preference:
 *   1. a staged NaiPerspective adapter (vendor/perspective/adapter.js);
 *   2. the staged Perspective UMD bundles + <perspective-viewer>;
 *   3. a bounded HTML fallback that says the runtime is not staged.
 */
(function () {
  'use strict';

  var MAX_ROWS = 20000;
  var DEFAULT_LIMIT = 5000;
  var COLUMNS = ['timestamp', 'level', 'component', 'message', 'trace', 'sequence', 'caller'];

  var nai = null;
  var state = {
    windowMinutes: 15,
    component: '',
    q: '',
    limit: DEFAULT_LIMIT,
    themeTokens: {},
    investigation: null,
    useSharedWindow: true,
    rows: [],
    renderer: null,
    loading: false,
  };

  function el(id) {
    return document.getElementById(id);
  }

  function setNotice(text, tone) {
    var node = el('notice');
    node.textContent = text || '';
    node.className = 'notice' + (tone ? ' notice--' + tone : '');
    node.hidden = text === '';
  }

  function setSourceState(text, tone) {
    var node = el('source-state');
    node.textContent = text;
    node.className = 'chip' + (tone ? ' chip--' + tone : '');
  }

  function windowBounds() {
    var now = Date.now();
    var investigation = state.investigation;
    if (state.useSharedWindow && investigation && typeof investigation.sinceMs === 'number') {
      return {
        sinceMs: investigation.sinceMs,
        untilMs:
          typeof investigation.untilMs === 'number' && investigation.untilMs > 0
            ? investigation.untilMs
            : now,
      };
    }
    return {
      sinceMs: now - state.windowMinutes * 60 * 1000,
      untilMs: now,
    };
  }

  function filter() {
    var value = {};
    if (state.component.trim().length > 0) value.component = state.component.trim();
    if (state.q.trim().length > 0) value.q = state.q.trim();
    return value;
  }

  function toRows(records) {
    var rows = [];
    var limit = Math.max(1, Math.min(MAX_ROWS, state.limit));
    for (var i = 0; i < records.length && rows.length < limit; i += 1) {
      var record = records[i] || {};
      var ts = Number(record.timestamp_utc_ms);
      rows.push({
        timestamp: new Date(Number.isFinite(ts) ? ts : 0),
        level: String(record.level || 'info'),
        component: String(record.component || 'unknown'),
        message: String(record.message || ''),
        trace: record.trace_id ? String(record.trace_id) : '',
        sequence: Number(record.runtime_sequence) || 0,
        caller: record.caller ? String(record.caller) : '',
      });
    }
    return rows;
  }

  function fallbackRender(rows) {
    var tbody = el('fallback-rows');
    var table = el('fallback-table');
    tbody.replaceChildren();
    for (var i = 0; i < rows.length; i += 1) {
      var row = rows[i];
      var tr = document.createElement('tr');
      var cells = [
        row.timestamp.toISOString(),
        row.level,
        row.component,
        row.message,
        row.trace,
      ];
      for (var c = 0; c < cells.length; c += 1) {
        var td = document.createElement('td');
        td.textContent = cells[c];
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    table.hidden = rows.length === 0;
    el('empty').hidden = rows.length !== 0;
  }

  function disposeRenderer() {
    if (state.renderer && typeof state.renderer.dispose === 'function') {
      try {
        state.renderer.dispose();
      } catch (error) {
        // A failed renderer dispose must not break the panel teardown.
      }
    }
    state.renderer = null;
    el('perspective-host').replaceChildren();
  }

  function renderFallback(rows, reason) {
    disposeRenderer();
    el('perspective-host').hidden = true;
    fallbackRender(rows);
    setNotice(
      reason +
        ' Bounded fallback table is active; no analytical runtime was started.',
      'warn',
    );
  }

  async function renderPerspective(rows) {
    var host = el('perspective-host');
    var adapter = window.NaiPerspective;
    var arrowIpc = window.__NAI_PERSPECTIVE_ARROW_IPC__;
    if (
      adapter &&
      typeof adapter.renderArrow === 'function' &&
      arrowIpc &&
      typeof arrowIpc.byteLength === 'number'
    ) {
      disposeRenderer();
      el('fallback-table').hidden = true;
      el('empty').hidden = true;
      host.hidden = false;
      state.renderer = await adapter.renderArrow({
        container: host,
        ipc: arrowIpc,
        themeTokens: state.themeTokens,
      });
      setNotice('Loading bounded Arrow IPC through the staged adapter.', '');
      return;
    }
    if (adapter && typeof adapter.render === 'function') {
      disposeRenderer();
      el('fallback-table').hidden = true;
      el('empty').hidden = rows.length !== 0;
      host.hidden = rows.length === 0;
      state.renderer = await adapter.render({
        container: host,
        rows: rows,
        columns: COLUMNS,
        themeTokens: state.themeTokens,
      });
      setNotice('', '');
      return;
    }

    var api = window.perspective;
    if (
      api &&
      typeof window.customElements !== 'undefined' &&
      window.customElements.get('perspective-viewer') !== undefined
    ) {
      var viewer = document.createElement('perspective-viewer');
      host.replaceChildren(viewer);
      el('fallback-table').hidden = true;
      el('empty').hidden = rows.length !== 0;
      host.hidden = rows.length === 0;
      var table = null;
      if (typeof api.table === 'function') {
        table = await api.table(rows);
      } else if (typeof api.worker === 'function') {
        var worker = await api.worker();
        table = await worker.table(rows);
      }
      if (table === null || typeof viewer.load !== 'function') {
        throw new Error('Perspective bundles did not expose table/viewer');
      }
      await viewer.load(table);
      state.renderer = {
        dispose: function () {
          host.replaceChildren();
          if (typeof table.delete === 'function') table.delete();
        },
      };
      setNotice('', '');
      return;
    }

    renderFallback(
      rows,
      'Perspective runtime is not staged in this package (vendor/perspective).',
    );
  }

  async function refresh() {
    if (state.loading) return;
    state.loading = true;
    setSourceState('querying', 'pending');
    setNotice('', '');
    try {
      var bounds = windowBounds();
      var result = await nai.query({
        sinceMs: bounds.sinceMs,
        untilMs: bounds.untilMs,
        limit: Math.max(1, Math.min(MAX_ROWS, state.limit)),
        filter: filter(),
      });
      var rows = toRows(Array.isArray(result.records) ? result.records : []);
      state.rows = rows;
      await renderPerspective(rows);
      var coverage = result.complete === true ? 'complete' : 'bounded';
      if (result.truncated === true) coverage = 'truncated at limit';
      setSourceState('ready', 'ok');
      setNotice(
        'Loaded ' +
          rows.length +
          ' rows (' +
          coverage +
          ', ' +
          (result.pages || 0) +
          ' host pages).',
        rows.length === 0 ? 'warn' : '',
      );
    } catch (error) {
      state.rows = [];
      disposeRenderer();
      fallbackRender([]);
      setSourceState('error', 'bad');
      setNotice(
        'Query failed: ' + (error && error.message ? error.message : 'unknown error'),
        'bad',
      );
    } finally {
      state.loading = false;
      updateSummary();
    }
  }

  function updateSummary() {
    el('row-summary').textContent =
      state.rows.length + ' rows in memory · ' + state.limit + ' row bound';
    var bounds = windowBounds();
    el('provenance').textContent =
      'source: telemetry.query · ' +
      new Date(bounds.sinceMs).toISOString() +
      ' → ' +
      new Date(bounds.untilMs).toISOString() +
      ' · not a durable store';
  }

  function readControls() {
    state.windowMinutes = Number(el('window').value) || 15;
    state.component = el('component').value || '';
    state.q = el('query').value || '';
    state.useSharedWindow = false;
    var limit = Number(el('query').dataset.limit || state.limit);
    state.limit = Math.max(100, Math.min(MAX_ROWS, limit || DEFAULT_LIMIT));
  }

  function persistConfig() {
    if (!nai || typeof nai.saveConfig !== 'function') return;
    void nai.saveConfig({
      windowMinutes: String(state.windowMinutes),
      component: state.component,
      q: state.q,
      limit: state.limit,
    });
  }

  function applyConfig(config) {
    if (!config || typeof config !== 'object') return;
    if (config.windowMinutes) state.windowMinutes = Number(config.windowMinutes) || 15;
    if (typeof config.component === 'string') state.component = config.component;
    if (typeof config.q === 'string') state.q = config.q;
    if (typeof config.limit === 'number') {
      state.limit = Math.max(100, Math.min(MAX_ROWS, config.limit));
    }
    el('window').value = String(state.windowMinutes);
    el('component').value = state.component;
    el('query').value = state.q;
    el('query').dataset.limit = String(state.limit);
  }

  function bindControls() {
    el('refresh').addEventListener('click', function () {
      readControls();
      persistConfig();
      void refresh();
    });
    el('window').addEventListener('change', function () {
      readControls();
      persistConfig();
      void refresh();
    });
    el('component').addEventListener('change', function () {
      readControls();
      persistConfig();
      void refresh();
    });
    el('query').addEventListener('change', function () {
      readControls();
      persistConfig();
      void refresh();
    });
  }

  function init(info) {
    state.investigation = info.investigation || null;
    state.useSharedWindow = Boolean(info.investigation);
    state.themeTokens = (info.theme && info.theme.tokens) || {};
    applyConfig(info.config || {});
    el('query').dataset.limit = String(state.limit);
    bindControls();
    setSourceState('ready', 'ok');
    updateSummary();
    void refresh();
  }

  function dispose() {
    state.rows = [];
    disposeRenderer();
    el('fallback-rows').replaceChildren();
  }

  nai = NaiModule.create({
    onInit: init,
    onTheme: function (event) {
      state.themeTokens = (event && event.tokens) || {};
    },
    onWindow: function (windowState) {
      state.investigation = windowState || null;
      state.useSharedWindow = true;
      updateSummary();
      void refresh();
    },
    onConfig: function (config) {
      applyConfig(config);
      void refresh();
    },
    onDispose: dispose,
  });

  window.addEventListener('beforeunload', dispose);
})();

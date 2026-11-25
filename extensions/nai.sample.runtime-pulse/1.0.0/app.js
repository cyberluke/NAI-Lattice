/*
 * Runtime Pulse — a third-party-shaped sample extension.
 *
 * It imports nothing from Lattice, uses only the public `NaiModule` SDK, and
 * proves the contract a vendor would ship: package manifest → sandboxed frame →
 * capability-scoped telemetry → FDC3 intent/context → themed UI.
 */
(function () {
  'use strict';

  var state = {
    info: null,
    window: null,
    connection: 'unknown',
    tokenCount: 0,
    lastContext: '',
    records: [],
    error: null,
    ticker: null,
    tickerUnsubscribe: null,
  };

  function $(id) { return document.getElementById(id); }
  function setText(id, value) { var el = $(id); if (el) el.textContent = value; }
  function isRecord(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
  function asNumber(value) { return typeof value === 'number' && Number.isFinite(value) ? value : null; }

  function range() {
    var windowState = isRecord(state.window) ? state.window : {};
    var since = asNumber(windowState.sinceMs);
    var until = asNumber(windowState.untilMs);
    if (windowState.mode === 'fixed' && since !== null && since > 0) {
      return { since: since, until: until !== null && until > since ? until : Date.now(), mode: 'fixed' };
    }
    var end = Date.now();
    return { since: end - 15 * 60 * 1000, until: end, mode: 'live' };
  }

  function describeWindow() {
    var w = range();
    return w.mode.toUpperCase() + ' · ' + new Date(w.since).toLocaleTimeString([], { hour12: false }) +
      ' → ' + new Date(w.until).toLocaleTimeString([], { hour12: false });
  }

  function status(message, tone) {
    var el = $('status');
    el.textContent = message;
    el.className = 'status' + (tone ? ' ' + tone : '');
  }

  function render() {
    var errors = state.records.filter(function (record) {
      return record.level === 'warn' || record.level === 'error';
    }).length;
    var traces = state.records.filter(function (record) {
      return typeof record.trace_id === 'string' && record.trace_id.length > 0;
    }).length;
    setText('records', String(state.records.length));
    setText('errors', String(errors));
    setText('traces', String(traces));
    setText('window', describeWindow());
    setText('connection', state.connection);
    setText('theme', state.tokenCount + ' host tokens applied');
    setText('context', state.lastContext || 'none');
    var ticker = state.ticker;
    setText(
      'ticker',
      ticker === null
        ? 'ticker.read not granted'
        : 'tickers ' + (ticker.config && ticker.config.enabled === false ? 'off' : ticker.paused ? 'paused' : 'live') +
          ' · shared phase ' + Math.round(nai.ticker.phaseReference() ? nai.ticker.phaseReference().now() : 0) + ' ms',
    );
    if (state.error) {
      status(state.error, 'bad');
    } else if (state.records.length === 0) {
      status('Connected. No records in the shared window; the sample displays evidence, not invention.', 'warn');
    } else {
      status('Connected. ' + state.records.length + ' records measured over the shared investigation window.');
    }
  }

  function load() {
    if (state.info === null) return;
    var r = range();
    nai.recent({ limit: 2000 }).then(function (result) {
      state.records = Array.isArray(result.records) ? result.records : [];
      state.connection = result.connection || state.connection;
      state.error = null;
      render();
      nai.reportState('ready', state.records.length + ' records in the shared window');
    }).catch(function (error) {
      state.error = 'Telemetry read failed: ' + (error.message || 'error');
      render();
      nai.reportState('degraded', state.error);
    });
    nai.status().then(function (info) {
      state.connection = info.connection || state.connection;
      render();
    }).catch(function () {});
    void r;
  }

  function resolveDirectory() {
    nai.getDirectory().then(function (directory) {
      var apps = Array.isArray(directory.apps) ? directory.apps.length : 0;
      var intents = Array.isArray(directory.intents) ? directory.intents.length : 0;
      setText('directory', apps + ' apps · ' + intents + ' intents');
      status('Application directory resolved through FDC3: ' + apps + ' apps, ' + intents + ' intents.');
    }).catch(function (error) {
      status('Directory resolution failed: ' + (error.message || 'error'), 'bad');
    });
  }

  function focusLatestTrace() {
    var withTrace = state.records.filter(function (record) {
      return typeof record.trace_id === 'string' && record.trace_id.length > 0;
    });
    if (withTrace.length === 0) {
      status('No trace-addressed record in the loaded window.', 'warn');
      return;
    }
    var traceId = withTrace[withTrace.length - 1].trace_id;
    nai.raiseIntent('InspectExecutionChain', {
      type: 'nai.lattice.trace',
      traceId: traceId,
      id: { traceId: traceId },
    }).then(function () {
      status('InspectExecutionChain resolved for ' + traceId.slice(0, 20) + '.');
    }).catch(function (error) {
      status('Intent failed: ' + (error.message || 'no app'), 'bad');
    });
  }

  function broadcast() {
    nai.broadcast({
      type: 'nai.sample.pulse',
      records: state.records.length,
      window: range(),
    }).then(function () {
      setText('context', 'nai.sample.pulse broadcast');
      status('Broadcast nai.sample.pulse on the Lattice app channel.');
    }).catch(function (error) {
      status('Broadcast denied: ' + (error.message || 'error'), 'bad');
    });
  }

  function attach() {
    $('refresh').addEventListener('click', load);
    $('directory-refresh').addEventListener('click', resolveDirectory);
    $('focus-trace').addEventListener('click', focusLatestTrace);
    $('broadcast').addEventListener('click', broadcast);
  }

  attach();
  var nai = NaiModule.create({
    onInit: function (info) {
      state.info = info;
      state.window = info.investigation;
      state.connection = info.connection ? info.connection.state : 'unknown';
      state.tokenCount = Object.keys((info.theme && info.theme.tokens) || {}).length;
      if (isRecord(info.ticker)) state.ticker = info.ticker;
      render();
      load();
      resolveDirectory();
      if (state.window && state.window.mode === 'live') {
        nai.subscribe({}, function (records) {
          var bySequence = new Map();
          state.records.concat(records).forEach(function (record) {
            if (record && typeof record.runtime_sequence === 'number') bySequence.set(record.runtime_sequence, record);
          });
          state.records = Array.from(bySequence.values()).sort(function (a, b) {
            return a.runtime_sequence - b.runtime_sequence;
          });
          render();
        }, function () {});
      }
    },
    onWindow: function (windowState) {
      state.window = windowState;
      render();
      load();
    },
    onContext: function (context) {
      state.lastContext = context && context.type ? context.type : 'unknown';
      render();
    },
    onIntent: function (intent) {
      status('Intent received: ' + intent);
    },
    onTheme: function (theme) {
      state.tokenCount = Object.keys((theme && theme.tokens) || {}).length;
      render();
    },
    onDispose: function () {
      if (typeof state.tickerUnsubscribe === 'function') {
        state.tickerUnsubscribe();
        state.tickerUnsubscribe = null;
      }
    },
  });
  if (nai.ticker && typeof nai.ticker.onChange === 'function') {
    state.tickerUnsubscribe = nai.ticker.onChange(function (next) {
      state.ticker = next;
      render();
    });
  }
})();

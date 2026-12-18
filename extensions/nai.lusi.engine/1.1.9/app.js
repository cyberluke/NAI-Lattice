/*
 * LUSI Engine — independent NAI Lattice analytical extension.
 *
 * Reads only real LUSI fabric telemetry from the Lattice data plane
 * (`nai.lattice.fabric` events, payload.source === "lusi"). It never calls a
 * provider, never enables remote inference and never invents a metric: fields
 * the fabric does not expose are labelled "not instrumented".
 */
(function () {
  'use strict';

  var PRESET_MS = {
    '5m': 5 * 60 * 1000,
    '15m': 15 * 60 * 1000,
    '30m': 30 * 60 * 1000,
    '1h': 60 * 60 * 1000,
    '4h': 4 * 60 * 60 * 1000,
    '12h': 12 * 60 * 60 * 1000,
    '24h': 24 * 60 * 60 * 1000,
    '7d': 7 * 24 * 60 * 60 * 1000,
  };
  var LUSI_QUERY = '.';
  // The host query exposes a message substring, not a payload.source filter.
  // Query the LUSI event families explicitly; a q='.' scan over 7 days drags
  // every unrelated record through the bridge and times out.
  var LUSI_FAMILIES = ['inference.', 'speech.', 'worker.', 'model.', 'queue.', 'lease.', 'provider.'];
  var MAX_RECORDS = 4000;
  var MAX_TABLE_ROWS = 200;

  var state = {
    info: null,
    config: { defaultWindow: '15m', showEvents: true, providerFilter: '' },
    window: { mode: 'live', sinceMs: null, untilMs: null, preset: 'LIVE' },
    linked: true,
    localWindow: null,
    connection: { state: 'unknown', cursor: 0 },
    records: [],
    seen: new Set(),
    range: null,
    query: null,
    error: null,
    loading: false,
    loadGeneration: 0,
    loadInFlight: false,
    reloadQueued: false,
    loadTimer: null,
    renderTimer: null,
    lastActivity: null,
    lastActivityAt: 0,
    lastActivityLoading: false,
    subscription: null,
    statusTimer: null,
    selectedModel: null,
    focusedOperation: null,
    focusedProvider: null,
    focusedTrace: null,
    lastConnectionState: 'unknown',
    ticker: null,
    tickerSubscription: null,
    fdc3: 'FDC3: idle',
    lastReport: '',
    endpoint: null,
    endpointFetchedAt: null,
    endpointError: null,
    endpointLoading: false,
    inspectedModelId: null,
  };

  var nai = null;

  function $(id) {
    return document.getElementById(id);
  }

  function setText(id, value) {
    var el = $(id);
    if (el !== null) el.textContent = value;
  }

  function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function pick(obj, names) {
    if (!isRecord(obj)) return undefined;
    for (var i = 0; i < names.length; i += 1) {
      var value = obj[names[i]];
      if (value !== undefined && value !== null && value !== '') return value;
    }
    return undefined;
  }

  function asNumber(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '') {
      var n = Number(value);
      return Number.isFinite(n) ? n : null;
    }
    return null;
  }

  function parsePayload(value) {
    if (isRecord(value)) return value;
    if (typeof value === 'string') {
      try {
        var parsed = JSON.parse(value);
        return isRecord(parsed) ? parsed : null;
      } catch (error) {
        return null;
      }
    }
    return null;
  }

  function toLusiEvent(record) {
    if (!isRecord(record)) return null;
    var payload = parsePayload(record.payload);
    if (payload === null) return null;
    if (pick(payload, ['source']) !== 'lusi') return null;
    var event = payload.event;
    if (!isRecord(event)) return null;
    var type = String(pick(event, ['eventType', 'event_type']) || pick(payload, ['message']) || record.message || '');
    if (
      type.indexOf('inference.') !== 0 &&
      type.indexOf('worker.') !== 0 &&
      type.indexOf('speech.') !== 0 &&
      type.indexOf('model.') !== 0 &&
      type.indexOf('queue.') !== 0 &&
      type.indexOf('lease.') !== 0 &&
      type.indexOf('provider.') !== 0
    ) return null;
    var extras = isRecord(event.extras) ? event.extras : {};
    return {
      seq: asNumber(record.runtime_sequence) || 0,
      ts: asNumber(record.timestamp_utc_ms) || 0,
      type: type,
      operationId: String(pick(event, ['operationId', 'operation_id']) || ''),
      providerId: String(pick(event, ['providerId', 'provider_id']) || ''),
      modelId: String(pick(event, ['modelId', 'model_id']) || ''),
      capability: String(pick(event, ['capability']) || ''),
      policyVersion: String(pick(event, ['policyVersion', 'policy_version']) || ''),
      region: String(pick(event, ['region']) || ''),
      originKind: String(pick(event, ['originKind', 'origin_kind']) || ''),
      latencyMs: asNumber(pick(event, ['latencyMs', 'latency_ms', 'durationMs', 'duration_ms'])),
      ttftMs: asNumber(pick(event, ['ttftMs', 'ttft_ms'])),
      usageInputTokens: asNumber(pick(event, ['usageInputTokens', 'usage_input_tokens'])),
      usageOutputTokens: asNumber(pick(event, ['usageOutputTokens', 'usage_output_tokens'])),
      errorCode: String(pick(event, ['errorCode', 'error_code']) || ''),
      traceId: String(record.trace_id || pick(event, ['traceId', 'trace_id']) || ''),
      // Span identity is required to split a request from its child work. An
      // empty value is a point event and must stay empty.
      spanId: String(pick(event, ['spanId', 'span_id']) || ''),
      parentSpanId: String(pick(event, ['parentSpanId', 'parent_span_id']) || ''),
      spanKind: String(pick(event, ['spanKind', 'span_kind']) || ''),
      instanceId: String(pick(event, ['instanceId', 'instance_id']) || ''),
      status: String(pick(event, ['status']) || ''),
      extras: extras,
      level: String(record.level || 'info'),
    };
  }

  function normalizeConfig(raw) {
    raw = isRecord(raw) ? raw : {};
    var windowPreset = String(raw.defaultWindow || '15m');
    if (!PRESET_MS[windowPreset]) windowPreset = '15m';
    return {
      defaultWindow: windowPreset,
      showEvents: raw.showEvents !== false,
      providerFilter: typeof raw.providerFilter === 'string' ? raw.providerFilter.trim() : '',
    };
  }

  function currentRange() {
    var windowState = state.linked ? state.window : state.localWindow || state.window;
    if (!isRecord(windowState)) windowState = state.window || {};
    var since = asNumber(windowState.sinceMs);
    var until = asNumber(windowState.untilMs);
    if (windowState.mode === 'fixed' && since !== null && since > 0) {
      return {
        mode: 'fixed',
        since: since,
        until: until !== null && until > since ? until : Date.now(),
        preset: String(windowState.preset || 'CUSTOM'),
      };
    }
    var lookback = PRESET_MS[state.config.defaultWindow] || PRESET_MS['15m'];
    var end = Date.now();
    return {
      mode: 'live',
      since: end - lookback,
      until: end,
      preset: 'LIVE',
      lookback: state.config.defaultWindow,
    };
  }

  function formatCount(value) {
    if (value === null || value === undefined) return '—';
    if (value >= 1000000) return (value / 1000000).toFixed(1) + 'M';
    if (value >= 10000) return (value / 1000).toFixed(1) + 'k';
    return String(Math.round(value));
  }

  function formatMs(value) {
    if (value === null || value === undefined) return '—';
    if (value < 10) return value.toFixed(1) + ' ms';
    return Math.round(value) + ' ms';
  }

  function formatTime(ts) {
    if (!ts) return '—';
    var d = new Date(ts);
    return d.toLocaleTimeString([], { hour12: false });
  }

  function formatRelative(ts) {
    var delta = Math.max(0, Date.now() - ts);
    var minutes = Math.floor(delta / 60000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return minutes + 'm ago';
    var hours = Math.floor(minutes / 60);
    if (hours < 24) return hours + 'h ' + (minutes % 60) + 'm ago';
    return Math.floor(hours / 24) + 'd ago';
  }

  function formatDateTime(ts) {
    if (!ts) return '—';
    var d = new Date(ts);
    return d.toLocaleString([], { hour12: false });
  }

  function formatRange(range) {
    return formatDateTime(range.since) + ' → ' + formatDateTime(range.until);
  }

  function percentile(values, p) {
    if (!values.length) return null;
    var sorted = values.slice().sort(function (a, b) {
      return a - b;
    });
    var index = (sorted.length - 1) * p;
    var low = Math.floor(index);
    var high = Math.ceil(index);
    if (low === high) return sorted[low];
    return sorted[low] + (sorted[high] - sorted[low]) * (index - low);
  }

  function collectCache(value, prefix, depth, sink) {
    if (!isRecord(value) || depth > 2) return;
    Object.keys(value).forEach(function (key) {
      var item = value[key];
      var path = prefix ? prefix + '.' + key : key;
      if (isRecord(item) && depth < 2) {
        collectCache(item, path, depth + 1, sink);
        return;
      }
      if (typeof item !== 'number' && typeof item !== 'boolean' && typeof item !== 'string') return;
      sink.fields.add(path);
      if (key === 'hits' && typeof item === 'number') {
        sink.hits += item;
        sink.known = true;
      } else if (key === 'misses' && typeof item === 'number') {
        sink.misses += item;
        sink.known = true;
      } else if (key === 'hit' && typeof item === 'boolean') {
        if (item) sink.hits += 1;
        else sink.misses += 1;
        sink.known = true;
      }
    });
  }

  function analyse(records, range) {
    var rawEvents = records.filter(function (event) {
      return event.ts >= range.since && event.ts <= range.until + 2000;
    });
    var events = rawEvents.slice();
    if (state.config.providerFilter.length > 0) {
      var needle = state.config.providerFilter.toLowerCase();
      events = events.filter(function (event) {
        return event.providerId.toLowerCase().indexOf(needle) !== -1;
      });
    }
    events.sort(function (a, b) {
      return a.ts - b.ts;
    });

    var started = 0;
    var completed = 0;
    var failed = 0;
    var latencies = [];
    var ttfts = [];
    var inputTokens = 0;
    var outputTokens = 0;
    var operations = new Map();
    var models = new Map();
    var providers = new Map();
    var versions = new Set();
    var commits = new Set();
    var policies = new Set();
    var capabilities = new Set();
    var regions = new Set();
    var cacheEvidence = 0;
    var cacheHits = 0;
    var cacheMisses = 0;
    var cacheFieldNames = new Set();
    var cacheStatsKnown = false;
    var failures = [];
    var devices = new Set();
    var queues = [];
    var prefills = [];
    var decodes = [];
    var contextUtil = [];

    function bump(map, key, ts) {
      if (!key) return;
      var entry = map.get(key) || { key: key, count: 0, lastTs: 0 };
      entry.count += 1;
      entry.lastTs = Math.max(entry.lastTs, ts);
      map.set(key, entry);
    }

    for (var i = 0; i < events.length; i += 1) {
      var event = events[i];
      var isOperation = /^(inference|speech)\./.test(event.type);
      if (isOperation) {
        if (/started$/.test(event.type)) started += 1;
        else if (/completed$/.test(event.type)) completed += 1;
        else if (/failed$/.test(event.type)) failed += 1;
        // A speech span is emitted once, at completion. It is its own request
        // only when it has no parent span; child spans belong to that request.
        if (event.type.indexOf('speech.') === 0 && !event.parentSpanId && !/(started|completed|failed)$/.test(event.type)) {
          started += 1;
          if (event.status === 'error' || event.status === 'failed' || event.status === 'cancelled') failed += 1;
          else completed += 1;
        }
        if (event.latencyMs !== null) latencies.push(event.latencyMs);
        if (event.ttftMs !== null) ttfts.push(event.ttftMs);
        if (event.usageInputTokens !== null) inputTokens += event.usageInputTokens;
        if (event.usageOutputTokens !== null) outputTokens += event.usageOutputTokens;
      }
      bump(models, event.modelId, event.ts);
      bump(providers, event.providerId, event.ts);

      var extras = event.extras || {};
      var engine = isRecord(extras.engine) ? extras.engine : null;
      var version = pick(extras, ['engineVersion', 'engine_version']) || (engine ? pick(engine, ['version']) : null);
      var commit = pick(extras, ['engineCommit', 'engine_commit']) || (engine ? pick(engine, ['commit']) : null);
      if (version) versions.add(String(version));
      if (commit) commits.add(String(commit));
      if (event.policyVersion) policies.add(event.policyVersion);
      if (event.capability) capabilities.add(event.capability);
      if (event.region) regions.add(event.region);

      var cache = extras.cache;
      if (isRecord(cache)) {
        cacheEvidence += 1;
        // Count hit/miss statistics once per operation, on its terminal event.
        if (/completed$/.test(event.type) || /failed$/.test(event.type)) {
          var stats = { hits: 0, misses: 0, known: false, fields: new Set() };
          collectCache(cache, '', 0, stats);
          cacheHits += stats.hits;
          cacheMisses += stats.misses;
          cacheStatsKnown = cacheStatsKnown || stats.known;
          stats.fields.forEach(function (name) {
            cacheFieldNames.add(name);
          });
        }
      }
      var device = pick(extras, ['device', 'deviceId', 'device_id', 'deviceAssignment']);
      if (device) devices.add(typeof device === 'string' ? device : JSON.stringify(device));
      var queue = asNumber(pick(extras, ['queueDepth', 'queue_depth', 'queueUtilization', 'queue_utilization']));
      if (queue !== null) queues.push(queue);
      var prefill = asNumber(pick(extras, ['prefillMs', 'prefill_ms']));
      if (prefill !== null) prefills.push(prefill);
      var decode = asNumber(pick(extras, ['decodeMs', 'decode_ms']));
      if (decode !== null) decodes.push(decode);
      var contextValue = asNumber(pick(extras, ['contextUtilization', 'context_utilization']));
      if (contextValue !== null) contextUtil.push(contextValue);

      if (event.operationId && isOperation) {
        var op = operations.get(event.operationId) || {
          id: event.operationId,
          provider: '',
          model: '',
          firstTs: event.ts,
          lastTs: event.ts,
          state: 'ACTIVE',
          latency: null,
          ttft: null,
          input: null,
          output: null,
          traceId: '',
          error: '',
          type: '',
        };
        op.lastTs = Math.max(op.lastTs, event.ts);
        op.provider = event.providerId || op.provider;
        op.model = event.modelId || op.model;
        op.type = event.type;
        if (event.latencyMs !== null) op.latency = event.latencyMs;
        if (event.ttftMs !== null) op.ttft = event.ttftMs;
        if (event.usageInputTokens !== null) op.input = event.usageInputTokens;
        if (event.usageOutputTokens !== null) op.output = event.usageOutputTokens;
        if (event.traceId) op.traceId = event.traceId;
        if (/failed$/.test(event.type)) {
          op.state = 'FAILED';
          op.error = event.errorCode || 'error';
          failures.push({ ts: event.ts, operationId: event.operationId, provider: event.providerId, model: event.modelId, code: event.errorCode || 'error' });
        } else if (/completed$/.test(event.type)) {
          op.state = 'COMPLETED';
        } else if (/started$/.test(event.type)) {
          op.state = 'ACTIVE';
        } else if (event.type.indexOf('speech.') === 0 || event.type === 'worker.request' || event.type.indexOf('model.') === 0) {
          if (event.status === 'error' || event.status === 'failed') {
            op.state = 'FAILED';
            op.error = event.errorCode || 'error';
            failures.push({ ts: event.ts, operationId: event.operationId, provider: event.providerId, model: event.modelId, code: event.errorCode || 'error' });
          } else {
            op.state = 'COMPLETED';
          }
        }
        operations.set(event.operationId, op);
      }
    }

    var ops = Array.from(operations.values()).sort(function (a, b) {
      return b.lastTs - a.lastTs;
    });
    var active = ops.filter(function (op) {
      return op.state === 'ACTIVE';
    }).length;

    return {
      events: events,
      rawCount: rawEvents.length,
      started: started,
      completed: completed,
      failed: failed,
      active: active,
      latencies: latencies,
      ttfts: ttfts,
      p50Latency: percentile(latencies, 0.5),
      p95Latency: percentile(latencies, 0.95),
      p50Ttft: percentile(ttfts, 0.5),
      inputTokens: inputTokens,
      outputTokens: outputTokens,
      operations: ops,
      models: Array.from(models.values()).sort(function (a, b) { return b.count - a.count; }),
      providers: Array.from(providers.values()).sort(function (a, b) { return b.count - a.count; }),
      versions: Array.from(versions),
      commits: Array.from(commits),
      policies: Array.from(policies),
      capabilities: Array.from(capabilities),
      regions: Array.from(regions),
      cacheEvidence: cacheEvidence,
      cacheHits: cacheHits,
      cacheMisses: cacheMisses,
      cacheStatsKnown: cacheStatsKnown,
      cacheFieldCount: cacheFieldNames.size,
      failures: failures.sort(function (a, b) { return b.ts - a.ts; }),
      devices: Array.from(devices),
      queue: queues.length ? percentile(queues, 0.5) : null,
      prefill: prefills.length ? percentile(prefills, 0.5) : null,
      decode: decodes.length ? percentile(decodes, 0.5) : null,
      contextUtilization: contextUtil.length ? percentile(contextUtil, 0.5) : null,
      traceCount: ops.filter(function (op) { return op.traceId; }).length,
      workers: analyseWorkers(events, range),
    };
  }

  function analyseWorkers(events, range) {
    var workers = {
      requestCount: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
      restarts: 0,
      active: 0,
      pids: new Set(),
      generations: new Set(),
      models: new Set(),
      devices: new Set(),
      capabilities: new Set(),
      workerNames: new Set(),
      contained: null,
      coldLoads: [],
      warmLatencies: [],
      telemetry: state.connection.state || 'unknown',
      leasesAcquired: 0,
      leasesReleased: 0,
      queueAdmitted: 0,
      queueRejected: 0,
      queueWaitings: [],
      queueInFlight: 0,
      queueWaiting: 0,
      queueCapacity: null,
    };
    var latestByName = new Map();
    events.forEach(function (event) {
      var extras = isRecord(event.extras) ? event.extras : {};
      var workerName = String(pick(extras, ['worker']) || '');
      if (workerName) workers.workerNames.add(workerName);
      var pid = pick(extras, ['pid']);
      if (pid !== undefined && pid !== null && pid !== '') workers.pids.add(String(pid));
      var generation = pick(event, ['instanceId', 'instance_id']) || pick(extras, ['generation', 'workerGeneration', 'instance_id']);
      if (generation) workers.generations.add(String(generation));
      var model = event.modelId || pick(extras, ['model']);
      if (model) workers.models.add(String(model));
      var device = pick(extras, ['device', 'deviceId', 'device_id']);
      if (device) workers.devices.add(String(device));
      var capabilities = extras.capabilities;
      if (isRecord(capabilities)) {
        Object.keys(capabilities).forEach(function (key) {
          if (capabilities[key]) workers.capabilities.add(key);
        });
      }
      if (typeof extras.jobContained === 'boolean') workers.contained = extras.jobContained;
      var waitMs = asNumber(pick(extras, ['queueWaitMs', 'queue_wait_ms']));
      if (waitMs !== null && event.type.indexOf('inference.') === 0) workers.queueWaitings.push(waitMs);
      var terminalInference = /^inference\.(completed|failed)$/.test(event.type);
      var terminalSpeech = event.type.indexOf('speech.') === 0 && !event.parentSpanId && !/(started|completed|failed)$/.test(event.type);
      if (terminalInference || terminalSpeech) {
        workers.requestCount += 1;
        if (event.status === 'error' || event.status === 'failed' || /failed$/.test(event.type)) workers.failed += 1;
        else if (event.status === 'cancelled') workers.cancelled += 1;
        else workers.completed += 1;
        if (event.latencyMs !== null) workers.warmLatencies.push(event.latencyMs);
      }
      if (/worker\.(start|started)$/.test(event.type)) {
        if (workerName) latestByName.set(workerName, 'active');
        if (asNumber(extras.restarts) !== null && asNumber(extras.restarts) > 0) workers.restarts += 1;
      } else if (/worker\.(stopped|terminated)$/.test(event.type)) {
        if (workerName) latestByName.set(workerName, 'stopped');
        if (event.status === 'error' || /failed/.test(String(pick(extras, ['reason']) || ''))) workers.failed += 1;
        if (String(pick(extras, ['reason']) || '') === 'cancelled') workers.cancelled += 1;
      } else if (/worker\.restarted$/.test(event.type)) {
        workers.restarts += 1;
      } else if (/worker\.request$/.test(event.type)) {
        workers.requestCount += 1;
        if (event.status === 'error') workers.failed += 1;
        else workers.completed += 1;
        if (event.latencyMs !== null) workers.warmLatencies.push(event.latencyMs);
      } else if (/model\.load$/.test(event.type)) {
        if (event.latencyMs !== null) workers.coldLoads.push(event.latencyMs);
      } else if (/model\.inference$/.test(event.type)) {
        if (event.latencyMs !== null) workers.warmLatencies.push(event.latencyMs);
      } else if (event.type === 'lease.acquire') {
        workers.leasesAcquired += 1;
      } else if (event.type === 'lease.release') {
        workers.leasesReleased += 1;
      } else if (event.type === 'queue.wait') {
        if (event.latencyMs !== null) workers.queueWaitings.push(event.latencyMs);
      } else if (event.type === 'queue.admitted') {
        workers.queueAdmitted += 1;
        var admittedInFlight = asNumber(extras.inFlight);
        if (admittedInFlight !== null) workers.queueInFlight = admittedInFlight;
        var admittedWaiting = asNumber(extras.waiting);
        if (admittedWaiting !== null) workers.queueWaiting = admittedWaiting;
        var admittedCapacity = asNumber(extras.capacity);
        if (admittedCapacity !== null) workers.queueCapacity = admittedCapacity;
      } else if (event.type === 'queue.rejected') {
        workers.queueRejected += 1;
        var rejectedInFlight = asNumber(extras.inFlight);
        if (rejectedInFlight !== null) workers.queueInFlight = rejectedInFlight;
        var rejectedWaiting = asNumber(extras.waiting);
        if (rejectedWaiting !== null) workers.queueWaiting = rejectedWaiting;
        var rejectedCapacity = asNumber(extras.capacity);
        if (rejectedCapacity !== null) workers.queueCapacity = rejectedCapacity;
      } else if (event.type === 'queue.release') {
        var releasedInFlight = asNumber(extras.inFlight);
        if (releasedInFlight !== null) workers.queueInFlight = releasedInFlight;
        var releasedCapacity = asNumber(extras.capacity);
        if (releasedCapacity !== null) workers.queueCapacity = releasedCapacity;
      }
    });
    latestByName.forEach(function (value) {
      if (value === 'active') workers.active += 1;
    });
    workers.pids = Array.from(workers.pids);
    workers.generations = Array.from(workers.generations);
    workers.models = Array.from(workers.models);
    workers.devices = Array.from(workers.devices);
    workers.capabilities = Array.from(workers.capabilities);
    workers.workerNames = Array.from(workers.workerNames);
    workers.coldLoadP50 = percentile(workers.coldLoads, 0.5);
    workers.warmP50 = percentile(workers.warmLatencies, 0.5);
    workers.warmP95 = percentile(workers.warmLatencies, 0.95);
    var minutes = Math.max(1 / 60, (range.until - range.since) / 60000);
    workers.throughputPerMinute = workers.requestCount / minutes;
    workers.failureRate = workers.requestCount > 0 ? (workers.failed / workers.requestCount) * 100 : null;
    workers.cancellationRate = workers.requestCount > 0 ? (workers.cancelled / workers.requestCount) * 100 : null;
    workers.activeLeases = Math.max(0, workers.leasesAcquired - workers.leasesReleased);
    workers.queueWaitP50 = percentile(workers.queueWaitings, 0.5);
    return workers;
  }
  function chooseBucketMs(span) {
    var candidates = [10000, 30000, 60000, 120000, 300000, 600000, 1800000, 3600000];
    for (var i = 0; i < candidates.length; i += 1) {
      if (span / candidates[i] <= 160) return candidates[i];
    }
    return candidates[candidates.length - 1];
  }

  function bucketize(analysis, range) {
    var span = Math.max(1, range.until - range.since);
    var bucketMs = chooseBucketMs(span);
    var start = Math.floor(range.since / bucketMs) * bucketMs;
    var buckets = [];
    var byStart = new Map();
    for (var ts = start; ts <= range.until; ts += bucketMs) {
      var bucket = { t: ts, count: 0, errors: 0, completed: 0, latency: [] };
      buckets.push(bucket);
      byStart.set(ts, bucket);
    }
    analysis.events.forEach(function (event) {
      var index = Math.floor((event.ts - start) / bucketMs);
      if (index < 0) index = 0;
      if (index >= buckets.length) index = buckets.length - 1;
      var bucket = buckets[index];
      if (!bucket) return;
      // Speech spans are emitted once, at completion, exactly like analyse().
      // Charting only `inference.*` made speech-only windows report events but
      // render an empty chart.
      var speechTerminal = event.type.indexOf('speech.') === 0 &&
        !event.parentSpanId && !/(started|completed|failed)$/.test(event.type);
      var failedEvent = /failed$/.test(event.type) ||
        (speechTerminal && (event.status === 'error' || event.status === 'failed' || event.status === 'cancelled'));
      var completedEvent = /completed$/.test(event.type) || (speechTerminal && !failedEvent);
      if (/started$/.test(event.type) || speechTerminal) bucket.count += 1;
      if (completedEvent) {
        bucket.completed += 1;
        if (event.latencyMs !== null) bucket.latency.push(event.latencyMs);
      }
      if (failedEvent) bucket.errors += 1;
    });
    return { buckets: buckets, bucketMs: bucketMs };
  }

  function svgEl(name, attrs) {
    var el = document.createElementNS('http://www.w3.org/2000/svg', name);
    Object.keys(attrs || {}).forEach(function (key) {
      el.setAttribute(key, String(attrs[key]));
    });
    return el;
  }

  function drawChart(container, data, kind) {
    container.textContent = '';
    if (!data || data.buckets.length === 0) {
      var empty = document.createElement('div');
      empty.className = 'chart-empty';
      empty.textContent = 'no buckets';
      container.appendChild(empty);
      return;
    }
    var buckets = data.buckets;
    var hasData = buckets.some(function (bucket) {
      return bucket.count > 0 || bucket.completed > 0 || bucket.errors > 0 || bucket.latency.length > 0;
    });
    if (!hasData) {
      var noData = document.createElement('div');
      noData.className = 'chart-empty';
      noData.textContent = 'no inference or speech spans in this window';
      container.appendChild(noData);
      return;
    }
    var plot = { w: 640, h: 140, left: 36, right: 6, top: 8, bottom: 16 };
    var innerW = plot.w - plot.left - plot.right;
    var innerH = plot.h - plot.top - plot.bottom;
    var maxValue = 0;
    buckets.forEach(function (bucket) {
      if (kind === 'rate') {
        maxValue = Math.max(maxValue, bucket.count, bucket.errors);
      } else {
        bucket.latency.forEach(function (value) {
          maxValue = Math.max(maxValue, value);
        });
      }
    });
    if (maxValue <= 0) maxValue = 1;

    var svg = svgEl('svg', {
      viewBox: '0 0 ' + plot.w + ' ' + plot.h,
      preserveAspectRatio: 'none',
      role: 'img',
    });
    for (var grid = 0; grid <= 3; grid += 1) {
      var y = plot.top + (innerH * grid) / 3;
      svg.appendChild(svgEl('line', {
        x1: plot.left,
        y1: y,
        x2: plot.left + innerW,
        y2: y,
        stroke: 'var(--line)',
        'stroke-width': 1,
      }));
      var label = svgEl('text', {
        x: 2,
        y: y + 3,
        fill: 'var(--dim)',
        'font-size': 8,
        'font-family': 'var(--font-mono)',
      });
      var gridValue = maxValue * (1 - grid / 3);
      label.textContent = kind === 'latency' ? Math.round(gridValue) + 'ms' : formatCount(gridValue);
      svg.appendChild(label);
    }

    if (kind === 'rate') {
      var barWidth = innerW / buckets.length;
      buckets.forEach(function (bucket, index) {
        var x = plot.left + index * barWidth;
        var total = bucket.count;
        var height = (total / maxValue) * innerH;
        if (height > 0) {
          svg.appendChild(svgEl('rect', {
            x: x + Math.min(1, barWidth * 0.15),
            y: plot.top + innerH - height,
            width: Math.max(1, barWidth - Math.min(2, barWidth * 0.3)),
            height: height,
            fill: 'var(--accent)',
            opacity: 0.72,
          }));
        }
        if (bucket.errors > 0) {
          var errorHeight = (bucket.errors / maxValue) * innerH;
          svg.appendChild(svgEl('rect', {
            x: x + Math.min(1, barWidth * 0.15),
            y: plot.top + innerH - errorHeight,
            width: Math.max(1, barWidth - Math.min(2, barWidth * 0.3)),
            height: errorHeight,
            fill: 'var(--bad)',
          }));
        }
      });
    } else {
      function series(values, color) {
        var segments = [];
        var current = [];
        values.forEach(function (value, index) {
          if (value === null) {
            if (current.length > 0) {
              segments.push(current);
              current = [];
            }
            return;
          }
          var x = plot.left + (index + 0.5) * (innerW / buckets.length);
          current.push({ x: x, y: plot.top + innerH - (value / maxValue) * innerH });
        });
        if (current.length > 0) segments.push(current);
        segments.forEach(function (segment) {
          if (segment.length > 1) {
            svg.appendChild(svgEl('polyline', {
              points: segment.map(function (point) { return point.x + ',' + point.y; }).join(' '),
              fill: 'none',
              stroke: color,
              'stroke-width': 1.4,
              'vector-effect': 'non-scaling-stroke',
            }));
          }
          segment.forEach(function (point) {
            svg.appendChild(svgEl('circle', { cx: point.x, cy: point.y, r: 2, fill: color }));
          });
        });
      }
      var p50Values = [];
      var p95Values = [];
      buckets.forEach(function (bucket) {
        p50Values.push(bucket.latency.length ? percentile(bucket.latency, 0.5) : null);
        p95Values.push(bucket.latency.length ? percentile(bucket.latency, 0.95) : null);
      });
      series(p95Values, 'var(--warn)');
      series(p50Values, 'var(--accent)');
    }

    var labels = [buckets[0], buckets[Math.floor(buckets.length / 2)], buckets[buckets.length - 1]];
    labels.forEach(function (bucket, index) {
      if (!bucket) return;
      var x = index === 0 ? plot.left : index === 1 ? plot.left + innerW / 2 : plot.left + innerW;
      var text = svgEl('text', {
        x: index === 2 ? x - 2 : x,
        y: plot.h - 3,
        fill: 'var(--dim)',
        'font-size': 8,
        'font-family': 'var(--font-mono)',
        'text-anchor': index === 0 ? 'start' : index === 1 ? 'middle' : 'end',
      });
      text.textContent = formatTime(bucket.t);
      svg.appendChild(text);
    });

    container.appendChild(svg);
    var tooltip = document.createElement('div');
    tooltip.className = 'chart-tooltip';
    tooltip.hidden = true;
    container.appendChild(tooltip);

    container.onpointermove = function (event) {
      var rect = container.getBoundingClientRect();
      if (rect.width <= 0) return;
      var relative = (event.clientX - rect.left) / rect.width;
      var index = Math.max(0, Math.min(buckets.length - 1, Math.floor(relative * buckets.length)));
      var bucket = buckets[index];
      if (!bucket) return;
      tooltip.hidden = false;
      tooltip.style.left = Math.min(rect.width - 150, Math.max(0, event.clientX - rect.left + 8)) + 'px';
      tooltip.style.top = '8px';
      var lines = [formatTime(bucket.t)];
      if (kind === 'rate') {
        lines.push('started ' + bucket.count + ' · failed ' + bucket.errors);
      } else {
        lines.push('p50 ' + formatMs(percentile(bucket.latency, 0.5)));
        lines.push('p95 ' + formatMs(percentile(bucket.latency, 0.95)));
        lines.push('n ' + bucket.latency.length);
      }
      tooltip.textContent = lines.join('\n');
    };
    container.onpointerleave = function () {
      tooltip.hidden = true;
    };
  }

  function factRow(label, value, unavailable) {
    var row = document.createElement('div');
    var dt = document.createElement('dt');
    dt.textContent = label;
    var dd = document.createElement('dd');
    dd.textContent = value;
    if (unavailable) dd.className = 'is-unavailable';
    dd.title = value;
    row.appendChild(dt);
    row.appendChild(dd);
    return row;
  }

  function endpointBase(lusi) {
    if (!lusi) return null;
    if (typeof lusi.baseUrl === 'string' && lusi.baseUrl) return lusi.baseUrl;
    if (typeof lusi.port === 'number' && Number.isFinite(lusi.port)) {
      return 'http://127.0.0.1:' + lusi.port;
    }
    return null;
  }

  function renderEndpoint() {
    var facts = $('endpoint-facts');
    if (facts === null) return;
    facts.textContent = '';
    var apis = $('endpoint-apis');
    var note = $('endpoint-note');
    apis.textContent = '';
    apis.className = 'endpoint-apis';
    if (state.endpointLoading) {
      facts.appendChild(factRow('endpoint', 'loading host metrics…', true));
      note.textContent = 'Reading the sanitised models/v1 discovery from the host.';
      return;
    }
    if (state.endpointError !== null) {
      facts.appendChild(factRow('endpoint', state.endpointError, true));
      note.textContent = 'Host metrics did not answer; no URL, port or API is invented.';
      return;
    }
    var lusi = state.endpoint;
    if (!lusi) {
      facts.appendChild(factRow('endpoint', 'not reported by host metrics', true));
      note.textContent = 'The host did not report a lusi block; endpoint facts stay unknown.';
      return;
    }
    var base = endpointBase(lusi);
    facts.appendChild(factRow('loopback URL', base || 'not reported', !base));
    facts.appendChild(factRow('protocol', lusi.protocol || 'models/v1', !lusi.protocol));
    facts.appendChild(factRow('port', typeof lusi.port === 'number' ? String(lusi.port) : 'not reported', typeof lusi.port !== 'number'));
    facts.appendChild(factRow('API version', lusi.apiVersion || 'not reported', !lusi.apiVersion));
    facts.appendChild(factRow('instance', lusi.instanceId || 'not reported', !lusi.instanceId));
    facts.appendChild(factRow('pid', typeof lusi.pid === 'number' ? String(lusi.pid) : 'not reported', typeof lusi.pid !== 'number'));
    facts.appendChild(factRow('discovery', lusi.discoveryPath || 'not reported', !lusi.discoveryPath));
    if (lusi.contractHash) {
      facts.appendChild(factRow('contract', String(lusi.contractHash).slice(0, 16) + '…'));
    }
    if (lusi.policyMode || lusi.policyVersion) {
      facts.appendChild(factRow('policy', [lusi.policyMode || 'default', lusi.policyVersion ? 'v' + lusi.policyVersion : ''].filter(Boolean).join(' · ')));
    }
    if (isRecord(lusi.readiness)) {
      var overall = isRecord(lusi.readiness.overall) ? lusi.readiness.overall : lusi.readiness;
      var readyLabel = typeof overall.state === 'string'
        ? overall.state
        : (overall.ok === true ? 'ready' : overall.ok === false ? 'degraded' : 'reported');
      facts.appendChild(factRow('readiness', readyLabel, overall.ok === false));
    }
    var laneErrors = isRecord(lusi.laneErrors) ? lusi.laneErrors : null;
    if (laneErrors && Object.keys(laneErrors).length > 0) {
      var errText = Object.keys(laneErrors).map(function (k) { return k + ': ' + laneErrors[k]; }).join('; ');
      facts.appendChild(factRow('lane errors', errText, true));
    }
    if (lusi.ollamaCompat && lusi.ollamaCompat.baseUrl) {
      facts.appendChild(factRow(
        'ollama-compatible',
        lusi.ollamaCompat.baseUrl + (lusi.ollamaCompat.model ? ' · ' + lusi.ollamaCompat.model : ''),
      ));
    }
    var list = Array.isArray(lusi.apis) ? lusi.apis : [];
    if (list.length === 0) {
      var empty = document.createElement('span');
      empty.className = 'muted';
      empty.textContent = 'No API path published; the host GET /v1/models liveness probe is the only known endpoint.';
      apis.appendChild(empty);
    } else {
      list.forEach(function (api) {
        if (!api || typeof api.path !== 'string') return;
        var row = document.createElement('div');
        row.className = 'endpoint-api';
        var code = document.createElement('code');
        code.textContent = (api.method || 'GET') + ' ' + api.path;
        row.appendChild(code);
        if (api.description) {
          var description = document.createElement('span');
          description.className = 'muted';
          description.textContent = api.description;
          row.appendChild(description);
        }
        apis.appendChild(row);
      });
    }
    note.textContent = 'Loopback endpoint, port and declared API paths from the host-sanitised models/v1 discovery. Tokens and credentials are never included.';
  }

  var CANONICAL_LANE_SLOTS = [
    { key: 'cuda', slot: 'dGPU CUDA', deviceClass: 'dGPU', backend: 'cuda' },
    { key: 'vulkan', slot: 'Vulkan', deviceClass: 'dGPU', backend: 'vulkan' },
    { key: 'igpu', slot: 'iGPU', deviceClass: 'iGPU', backend: 'openvino' },
    { key: 'npu', slot: 'NPU', deviceClass: 'NPU', backend: 'npu' },
    { key: 'winml', slot: 'WinML', deviceClass: 'WinML', backend: 'winml' },
    { key: 'foundry', slot: 'Foundry', deviceClass: 'Foundry', backend: 'foundry' },
    { key: 'webgpu', slot: 'WebGPU', deviceClass: 'WebGPU', backend: 'webgpu' },
    { key: 'wasm', slot: 'WASM', deviceClass: 'WASM', backend: 'wasm' },
    { key: 'cpu', slot: 'CPU', deviceClass: 'CPU', backend: 'cpu' },
    { key: 'cloud', slot: 'Cloud', deviceClass: 'Cloud', backend: 'cloud' },
  ];

  function formatGiB(bytes) {
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '—';
    if (bytes === 0) return '0 B';
    if (bytes >= 1024 * 1024 * 1024) return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' GiB';
    if (bytes >= 1024 * 1024) return Math.round(bytes / (1024 * 1024)) + ' MiB';
    return Math.round(bytes / 1024) + ' KiB';
  }

  function matchCanonicalKey(step) {
    var slot = String((step && step.slot) || '').toLowerCase();
    var cls = String((step && step.deviceClass) || '').toLowerCase();
    var backend = String((step && step.backend) || '').toLowerCase();
    if (slot.indexOf('cuda') >= 0 || backend === 'cuda') return 'cuda';
    if (slot.indexOf('vulkan') >= 0 || backend === 'vulkan') return 'vulkan';
    if (slot.indexOf('igpu') >= 0 || cls === 'igpu') return 'igpu';
    if (slot.indexOf('npu') >= 0 || cls === 'npu' || backend === 'npu') return 'npu';
    if (slot.indexOf('winml') >= 0 || cls === 'winml' || backend === 'winml') return 'winml';
    if (slot.indexOf('foundry') >= 0 || cls === 'foundry' || backend === 'foundry') return 'foundry';
    if (slot.indexOf('webgpu') >= 0 || cls === 'webgpu' || backend === 'webgpu') return 'webgpu';
    if (slot.indexOf('wasm') >= 0 || cls === 'wasm' || backend === 'wasm') return 'wasm';
    if (slot.indexOf('cloud') >= 0 || cls === 'cloud' || backend === 'cloud') return 'cloud';
    if (slot === 'cpu' || cls === 'cpu' || backend === 'cpu') return 'cpu';
    return null;
  }

  function buildModelSlots(model) {
    var rawSteps = Array.isArray(model && model.laneSteps) ? model.laneSteps : [];
    var byKey = {};
    var extras = [];
    rawSteps.forEach(function (step) {
      if (!isRecord(step)) return;
      var key = matchCanonicalKey(step);
      if (key && !byKey[key]) {
        byKey[key] = step;
      } else {
        extras.push(step);
      }
    });
    var result = CANONICAL_LANE_SLOTS.map(function (canon) {
      var found = byKey[canon.key];
      if (found) {
        return {
          slot: found.slot || canon.slot,
          deviceClass: found.deviceClass || canon.deviceClass,
          backend: found.backend || canon.backend,
          state: String(found.state || 'unavailable'),
          highlighted: found.highlighted === true || String(found.state || '').toLowerCase() === 'active',
        };
      }
      var resUpper = String(model.residency || model.residencyState || '').toUpperCase();
      var hasConfirmedExec =
        model.executionMeasured === true ||
        resUpper === 'ACTIVE' ||
        resUpper === 'WARM_READY' ||
        asNumber(model.p50LatencyMs) !== null;
      var inferredActive =
        hasConfirmedExec &&
        ((String(model.deviceClass || '').toLowerCase() === canon.deviceClass.toLowerCase()) ||
         (String(model.provider || '').toLowerCase().indexOf(canon.key) >= 0));
      return {
        slot: canon.slot,
        deviceClass: canon.deviceClass,
        backend: canon.backend,
        state: inferredActive ? 'active' : 'unavailable',
        highlighted: inferredActive,
      };
    });
    extras.forEach(function (extra) {
      result.push({
        slot: String(extra.slot || extra.deviceClass || 'slot'),
        deviceClass: String(extra.deviceClass || ''),
        backend: String(extra.backend || ''),
        state: String(extra.state || 'unavailable'),
        highlighted: extra.highlighted === true || String(extra.state || '').toLowerCase() === 'active',
      });
    });
    return result;
  }

  function resolveEffectiveResidency(model, devices) {
    var devId = String(model.actualPhysicalDevice || model.deviceId || model.physicalResourceId || '');
    var matchedDev = Array.isArray(devices)
      ? devices.find(function (d) { return isRecord(d) && String(d.id || '') === devId; })
      : null;
    if (matchedDev && String(matchedDev.status || '').toUpperCase() === 'QUARANTINED') {
      return 'QUARANTINED';
    }
    var execState = String(model.executionState || '').toLowerCase();
    var rawRes = String(model.residency || model.residencyState || 'ABSENT');
    if (execState === 'draining' || rawRes.toLowerCase() === 'draining') {
      return 'Draining';
    }
    return rawRes.toUpperCase();
  }

  function residencyBadgeClass(resText) {
    var norm = String(resText || '').toUpperCase();
    if (norm === 'ACTIVE') return ' is-active';
    if (norm === 'DEVICE_RESIDENT') return ' is-device-resident';
    if (norm === 'WARM_READY' || norm === 'BACKEND_PREPARED') return ' is-warm';
    if (norm === 'HOST_CACHED') return ' is-host-cached';
    if (norm === 'DRAINING') return ' is-draining';
    if (norm === 'QUARANTINED') return ' is-quarantined';
    return ' is-absent';
  }

  function resolvePlacementFacts(model, lanes, devices) {
    var lane = Array.isArray(lanes) && model.workload
      ? lanes.find(function (l) { return isRecord(l) && String(l.workload || '') === String(model.workload || ''); })
      : null;
    var requestedPlacement = String(
      model.requestedPlacement ||
      model.placement ||
      (lane && (lane.requestedPlacement || lane.defaultPlacement)) ||
      'Elastic'
    );
    var resUpper = String(model.residency || model.residencyState || '').toUpperCase();
    var confirmedExecution =
      model.executionMeasured === true ||
      resUpper === 'ACTIVE' ||
      resUpper === 'WARM_READY' ||
      asNumber(model.p50LatencyMs) !== null;
    var actualBackendVal = model.actualBackend || (confirmedExecution
      ? (model.executionProvider || model.provider || (lane && (lane.actualBackend || lane.activeBackend || lane.activeProvider)) || model.runtime)
      : null);
    var actualBackend = actualBackendVal ? String(actualBackendVal) : 'unmeasured';
    var rawDevVal = model.actualPhysicalDevice || (confirmedExecution
      ? (model.deviceId || model.physicalResourceId || (lane && lane.activeDevice))
      : null);
    var rawDevId = rawDevVal ? String(rawDevVal) : 'unmeasured';
    var matchedDev = rawDevVal && Array.isArray(devices)
      ? devices.find(function (d) { return isRecord(d) && String(d.id || '') === rawDevId; })
      : null;
    var actualPhysicalDevice = matchedDev && matchedDev.name
      ? matchedDev.name + ' (' + rawDevId + ')'
      : (rawDevVal ? rawDevId : 'Unmeasured (not yet executed)');
    var relocateTargets = [];
    if (lane && Array.isArray(lane.steps)) {
      lane.steps.forEach(function (step) {
        if (!isRecord(step)) return;
        var st = String(step.status || 'unavailable').toLowerCase();
        var targetId = String(step.device || step.deviceClass || '');
        if (!targetId) return;
        relocateTargets.push({
          target: targetId,
          backend: String(step.provider || step.backend || 'auto'),
          status: st,
          reason: step.reason ? String(step.reason) : null,
        });
      });
    }
    return {
      requestedPlacement: requestedPlacement,
      actualBackend: actualBackend,
      actualPhysicalDevice: actualPhysicalDevice,
      rawDeviceId: rawDevId,
      matchedDevice: matchedDev,
      relocateTargets: relocateTargets,
    };
  }

  function openModelInspector(model) {
    if (!isRecord(model)) return;
    state.inspectedModelId = String(model.id || '');
    renderModelInspector(model);
  }

  function closeModelInspector() {
    state.inspectedModelId = null;
    var backdrop = $('orch-modal');
    if (backdrop !== null) backdrop.hidden = true;
  }

  function renderModelInspector(model) {
    var backdrop = $('orch-modal');
    var body = $('orch-modal-body');
    if (backdrop === null || body === null) return;
    if (!model) {
      backdrop.hidden = true;
      return;
    }
    var orch = state.endpoint && isRecord(state.endpoint.orchestrator) ? state.endpoint.orchestrator : null;
    var devices = orch && Array.isArray(orch.physicalDevices) ? orch.physicalDevices : [];
    var lanes = orch && Array.isArray(orch.priorityLanes) ? orch.priorityLanes : [];
    var facts = resolvePlacementFacts(model, lanes, devices);
    var effResidency = resolveEffectiveResidency(model, devices);

    setText('orch-modal-title', model.name || model.id || 'Model Inspector');
    setText('orch-modal-subtitle', [model.id, model.workload, effResidency].filter(Boolean).join(' · '));
    body.textContent = '';

    var overviewSection = document.createElement('section');
    overviewSection.className = 'orch-modal-section';
    var hOverview = document.createElement('h3');
    hOverview.textContent = 'EXECUTION PLACEMENT & TELEMETRY';
    overviewSection.appendChild(hOverview);
    var dl = document.createElement('dl');
    dl.className = 'facts fact-grid';
    dl.appendChild(factRow('model id', String(model.id || '—')));
    dl.appendChild(factRow('workload', String(model.workload || '—')));
    dl.appendChild(factRow('residency', effResidency));
    dl.appendChild(factRow('requestedPlacement', facts.requestedPlacement));
    dl.appendChild(factRow('actualBackend', facts.actualBackend));
    dl.appendChild(factRow('actualPhysicalDevice', facts.actualPhysicalDevice));
    dl.appendChild(factRow('artifact', String(model.artifact || '—')));
    dl.appendChild(factRow('runtime', String(model.runtime || '—')));
    dl.appendChild(factRow('provider', String(model.provider || '—')));
    dl.appendChild(factRow('migration mode', String(model.migrationMode || '—')));
    dl.appendChild(factRow('quarantine / health', facts.matchedDevice
      ? String(facts.matchedDevice.status || 'READY') +
        (asNumber(facts.matchedDevice.healthGeneration) !== null ? ' (gen ' + facts.matchedDevice.healthGeneration + ')' : '') +
        (facts.matchedDevice.quarantineReason ? ' — ' + facts.matchedDevice.quarantineReason : '')
      : '—'));
    dl.appendChild(factRow('relocation paths', facts.relocateTargets.length
      ? facts.relocateTargets.map(function (t) { return t.target + ' [' + t.backend + ':' + t.status + ']'; }).join(', ')
      : 'POST /v1/orchestrator/workload/{id}/relocate'));
    dl.appendChild(factRow('memory', formatGiB(asNumber(model.memoryBytes))));
    dl.appendChild(factRow('p50 / p95 latency', formatMs(asNumber(model.p50LatencyMs)) + ' / ' + formatMs(asNumber(model.p95LatencyMs))));
    dl.appendChild(factRow('RTF', asNumber(model.rtf) !== null ? asNumber(model.rtf).toFixed(3) : '—'));
    dl.appendChild(factRow('tok/s', asNumber(model.tokPerSec) !== null ? asNumber(model.tokPerSec).toFixed(1) : '—'));
    overviewSection.appendChild(dl);
    body.appendChild(overviewSection);

    var laneSection = document.createElement('section');
    laneSection.className = 'orch-modal-section';
    var hLanes = document.createElement('h3');
    hLanes.textContent = 'EXECUTION SLOTS (ACTIVE TARGET HIGHLIGHTED)';
    laneSection.appendChild(hLanes);
    var track = document.createElement('div');
    track.className = 'orch-lane-track';
    buildModelSlots(model).forEach(function (step) {
      var cell = document.createElement('div');
      var st = String(step.state || 'unavailable').toLowerCase();
      cell.className = 'orch-slot is-' + st + (step.highlighted ? ' is-highlighted' : '');
      var sName = document.createElement('span');
      sName.className = 'orch-slot-name';
      sName.textContent = (step.highlighted ? '● ' : '') + step.slot;
      var sState = document.createElement('span');
      sState.className = 'orch-slot-state';
      sState.textContent = st;
      cell.appendChild(sName);
      cell.appendChild(sState);
      track.appendChild(cell);
    });
    laneSection.appendChild(track);
    body.appendChild(laneSection);

    var details = isRecord(model.details) ? model.details : {};
    var detailKeys = Object.keys(details);
    var detailsSection = document.createElement('section');
    detailsSection.className = 'orch-modal-section';
    var hDetails = document.createElement('h3');
    hDetails.textContent = 'ARTIFACTS, PRECISION, DSP & MODEL DETAILS';
    detailsSection.appendChild(hDetails);
    if (detailKeys.length === 0) {
      var emptyDetails = document.createElement('p');
      emptyDetails.className = 'muted';
      emptyDetails.textContent = 'No extended model metadata reported by orchestrator.';
      detailsSection.appendChild(emptyDetails);
    } else {
      var detailList = document.createElement('dl');
      detailList.className = 'facts fact-grid';
      detailKeys.forEach(function (k) {
        var val = details[k];
        if (val !== null && typeof val !== 'object') {
          detailList.appendChild(factRow(k, String(val)));
        }
      });
      if (detailList.childNodes.length > 0) detailsSection.appendChild(detailList);
      var hasNested = detailKeys.some(function (k) { return details[k] !== null && typeof details[k] === 'object'; });
      if (hasNested) {
        var pre = document.createElement('pre');
        pre.className = 'orch-details-pre';
        pre.textContent = JSON.stringify(details, null, 2);
        detailsSection.appendChild(pre);
      }
    }
    body.appendChild(detailsSection);

    backdrop.hidden = false;
  }

  function renderOrchestrator() {
    var devicesEl = $('orch-devices');
    var lanesEl = $('orch-priority-lanes');
    var modelsEl = $('orch-model-lanes');
    var browserPill = $('orch-browser-pill');
    if (devicesEl === null || lanesEl === null || modelsEl === null) return;

    var orch = state.endpoint && isRecord(state.endpoint.orchestrator) ? state.endpoint.orchestrator : null;
    if (!orch) {
      setText('orch-schema', 'lusi.orchestrator.overview/v1');
      setText('orch-authority', 'lusi.host.kelvin');
      setText('orch-summary', state.endpointLoading ? 'querying orchestrator…' : 'orchestrator overview not exposed by current LUSI host');
      setText('orch-devices-count', '0');
      setText('orch-lanes-count', '0');
      setText('orch-models-count', '0');
      if (browserPill !== null) browserPill.hidden = true;
      devicesEl.textContent = '';
      lanesEl.textContent = '';
      modelsEl.textContent = '';
      var emptyMsg = document.createElement('div');
      emptyMsg.className = 'muted';
      emptyMsg.textContent = 'Waiting for LUSI /v1/orchestrator/overview (lusi.orchestrator.overview/v1) via host metrics.';
      modelsEl.appendChild(emptyMsg);
      return;
    }

    setText('orch-schema', orch.schema || 'lusi.orchestrator.overview/v1');
    setText('orch-authority', orch.authority || 'lusi.host.kelvin');

    var devices = Array.isArray(orch.physicalDevices) ? orch.physicalDevices : [];
    var lanes = Array.isArray(orch.priorityLanes) ? orch.priorityLanes : [];
    var models = Array.isArray(orch.loadedModels) ? orch.loadedModels : [];
    var endpoints = Array.isArray(orch.browserEndpoints) ? orch.browserEndpoints : [];

    setText('orch-devices-count', String(devices.length));
    setText('orch-lanes-count', String(lanes.length));
    setText('orch-models-count', String(models.length));
    setText('orch-summary', (orch.version ? 'v' + orch.version + ' · ' : '') + devices.length + ' devices · ' + lanes.length + ' lanes · ' + models.length + ' models');

    if (browserPill !== null) {
      if (endpoints.length > 0) {
        var activeEp = endpoints.find(function (ep) {
          return ep && (ep.webgpuActive === true || ep.isLuidCorrelated === true || Boolean(ep.backend));
        }) || endpoints[0];
        var epClient = activeEp.clientName || activeEp.client || 'Browser';
        var epBackend = activeEp.backend || (activeEp.webgpuActive ? 'WebGPU' : 'standby');
        var epDevice = activeEp.adapterName || activeEp.correlatedResourceId || activeEp.dxgiAdapterLuid || activeEp.adapterLuid || '';
        var epActive = activeEp.webgpuActive === true || activeEp.isLuidCorrelated === true;
        var label = epClient + ' · ' + epBackend +
          (epDevice ? ' on ' + epDevice : '') +
          (activeEp.modelId ? ' (' + activeEp.modelId + ')' : '');
        browserPill.textContent = label;
        browserPill.className = 'orch-browser-pill' + (epActive ? ' is-active' : '');
        browserPill.hidden = false;
      } else {
        browserPill.hidden = true;
      }
    }

    devicesEl.textContent = '';
    if (devices.length === 0) {
      var noDev = document.createElement('span');
      noDev.className = 'muted';
      noDev.textContent = 'No physical devices reported.';
      devicesEl.appendChild(noDev);
    } else {
      devices.forEach(function (dev) {
        if (!isRecord(dev)) return;
        var card = document.createElement('article');
        var st = String(dev.status || 'UNKNOWN').toLowerCase();
        card.className = 'orch-device-card' +
          (st === 'ready' ? ' is-ready' : st === 'busy' ? ' is-busy' : st === 'quarantined' ? ' is-quarantined' : '');
        var head = document.createElement('div');
        head.className = 'orch-device-head';
        var name = document.createElement('span');
        name.className = 'orch-device-name';
        name.textContent = (dev.name || dev.id) + ' [' + (dev.class || 'CPU') + ']';
        var badge = document.createElement('span');
        badge.className = 'orch-qos';
        badge.textContent = String(dev.status || 'UNKNOWN');
        head.appendChild(name);
        head.appendChild(badge);
        card.appendChild(head);

        var used = asNumber(dev.vramUsedBytes);
        var budget = asNumber(dev.vramBudgetBytes);
        var util = asNumber(dev.utilizationPct);
        var meta = document.createElement('div');
        meta.className = 'orch-device-meta';
        var parts = [String(dev.id || '')];
        if (dev.vendor) parts.push(String(dev.vendor));
        if (util !== null) parts.push(util.toFixed(0) + '% util');
        if (used !== null && budget !== null && budget > 0) {
          parts.push('VRAM ' + formatGiB(used) + ' / ' + formatGiB(budget));
        } else if (asNumber(dev.sharedRamBytes) !== null && asNumber(dev.sharedRamBytes) > 0) {
          parts.push('shared ' + formatGiB(asNumber(dev.sharedRamBytes)));
        }
        if (asNumber(dev.activeWorkloads) !== null) parts.push(String(dev.activeWorkloads) + ' active');
        if (asNumber(dev.healthGeneration) !== null) parts.push('gen ' + dev.healthGeneration);
        if (dev.quarantineReason) parts.push('quarantine: ' + dev.quarantineReason);
        meta.textContent = parts.join(' · ');
        card.appendChild(meta);

        var pct = (budget && budget > 0 && used !== null)
          ? Math.max(0, Math.min(100, (used / budget) * 100))
          : (util !== null ? Math.max(0, Math.min(100, util)) : 0);
        var meter = document.createElement('div');
        meter.className = 'orch-meter';
        var fill = document.createElement('span');
        fill.style.width = pct.toFixed(1) + '%';
        meter.appendChild(fill);
        card.appendChild(meter);

        if (Array.isArray(dev.activeModels) && dev.activeModels.length > 0) {
          var activeModels = document.createElement('div');
          activeModels.className = 'orch-device-meta';
          activeModels.textContent = 'models: ' + dev.activeModels.join(', ');
          card.appendChild(activeModels);
        }
        devicesEl.appendChild(card);
      });
    }

    lanesEl.textContent = '';
    if (lanes.length === 0) {
      var noLane = document.createElement('span');
      noLane.className = 'muted';
      noLane.textContent = 'No workload priority lanes reported.';
      lanesEl.appendChild(noLane);
    } else {
      lanes.forEach(function (lane) {
        if (!isRecord(lane)) return;
        var card = document.createElement('article');
        card.className = 'orch-priority-card';
        var head = document.createElement('div');
        head.className = 'orch-priority-head';
        var title = document.createElement('span');
        title.className = 'orch-priority-title';
        title.textContent = (lane.label || lane.workload) + ' (' + lane.workload + ')';
        var qos = document.createElement('span');
        qos.className = 'orch-qos';
        qos.textContent = lane.qos || 'Normal';
        head.appendChild(title);
        head.appendChild(qos);
        card.appendChild(head);

        var activeLine = document.createElement('div');
        activeLine.className = 'orch-device-meta';
        activeLine.textContent = 'active: ' + (lane.activeModel || 'none') +
          ' @ ' + (lane.activeDevice || 'standby') +
          (lane.activeProvider ? ' (' + lane.activeProvider + ')' : (lane.activeBackend ? ' (' + lane.activeBackend + ')' : ''));
        card.appendChild(activeLine);

        var stepsWrap = document.createElement('div');
        stepsWrap.className = 'orch-steps';
        var steps = Array.isArray(lane.steps) ? lane.steps : [];
        steps.forEach(function (step) {
          if (!isRecord(step)) return;
          var st = String(step.status || 'unavailable').toLowerCase();
          var chip = document.createElement('span');
          chip.className = 'orch-step-chip is-' + st;
          chip.textContent = '#' + (step.index !== undefined ? step.index : '?') + ' ' +
            (step.deviceClass || step.device || 'slot') +
            (step.provider ? '/' + step.provider : (step.backend ? '/' + step.backend : '')) +
            ' [' + st + ']';
          if (step.reason) chip.title = String(step.reason);
          stepsWrap.appendChild(chip);
        });
        card.appendChild(stepsWrap);
        lanesEl.appendChild(card);
      });
    }

    modelsEl.textContent = '';
    if (models.length === 0) {
      var noMod = document.createElement('span');
      noMod.className = 'muted';
      noMod.textContent = 'No loaded models reported by orchestrator.';
      modelsEl.appendChild(noMod);
    } else {
      models.forEach(function (model) {
        if (!isRecord(model)) return;
        var row = document.createElement('button');
        row.type = 'button';
        row.className = 'orch-model-row';
        row.title = 'Click to inspect ' + (model.name || model.id);
        row.addEventListener('click', function () {
          openModelInspector(model);
        });

        var top = document.createElement('div');
        top.className = 'orch-model-top';

        var ident = document.createElement('div');
        ident.className = 'orch-model-ident';
        var mName = document.createElement('span');
        mName.className = 'orch-model-name';
        mName.textContent = model.name || model.id;
        var mId = document.createElement('span');
        mId.className = 'orch-model-id';
        mId.textContent = model.id + (model.workload ? ' · ' + model.workload : '');
        var res = document.createElement('span');
        var resText = resolveEffectiveResidency(model, devices);
        res.className = 'orch-residency' + residencyBadgeClass(resText);
        res.textContent = resText;
        ident.appendChild(mName);
        ident.appendChild(mId);
        ident.appendChild(res);
        top.appendChild(ident);

        var pFacts = resolvePlacementFacts(model, lanes, devices);
        var stats = document.createElement('div');
        stats.className = 'orch-model-stats';
        var statParts = [
          'req:' + pFacts.requestedPlacement,
          'backend:' + pFacts.actualBackend,
          'dev:' + pFacts.rawDeviceId,
        ];
        if (model.artifact) statParts.push(String(model.artifact));
        if (model.migrationMode) statParts.push(String(model.migrationMode));
        if (asNumber(model.memoryBytes) !== null && asNumber(model.memoryBytes) > 0) statParts.push(formatGiB(asNumber(model.memoryBytes)));
        if (asNumber(model.p50LatencyMs) !== null && asNumber(model.p50LatencyMs) > 0) statParts.push('p50 ' + formatMs(asNumber(model.p50LatencyMs)));
        if (asNumber(model.rtf) !== null && asNumber(model.rtf) > 0) statParts.push('RTF ' + asNumber(model.rtf).toFixed(2));
        if (asNumber(model.tokPerSec) !== null && asNumber(model.tokPerSec) > 0) statParts.push(asNumber(model.tokPerSec).toFixed(1) + ' tok/s');
        stats.textContent = statParts.join(' · ') || 'inspect →';
        top.appendChild(stats);
        row.appendChild(top);

        var track = document.createElement('div');
        track.className = 'orch-lane-track';
        buildModelSlots(model).forEach(function (step) {
          var cell = document.createElement('div');
          var st = String(step.state || 'unavailable').toLowerCase();
          cell.className = 'orch-slot is-' + st + (step.highlighted ? ' is-highlighted' : '');
          var sName = document.createElement('span');
          sName.className = 'orch-slot-name';
          sName.textContent = (step.highlighted ? '● ' : '') + step.slot;
          var sState = document.createElement('span');
          sState.className = 'orch-slot-state';
          sState.textContent = st;
          cell.appendChild(sName);
          cell.appendChild(sState);
          track.appendChild(cell);
        });
        row.appendChild(track);
        modelsEl.appendChild(row);
      });
    }

    if (state.inspectedModelId) {
      var inspected = models.find(function (m) { return isRecord(m) && String(m.id) === state.inspectedModelId; });
      if (inspected) renderModelInspector(inspected);
    }
  }

  function renderRuntime(analysis) {
    var runtime = $('runtime');
    runtime.textContent = '';
    var workers = analysis.workers;
    var delivery = $('runtime-delivery');
    if (delivery !== null) {
      delivery.textContent = 'telemetry ' + workers.telemetry;
      delivery.className = 'runtime-delivery' + (workers.telemetry === 'live' ? ' is-live' : '');
    }

    var groups = [];
    var gaps = [];
    function measured(label, value) {
      return { label: label, value: value, reason: null };
    }
    function missing(label, reason) {
      return { label: label, value: '—', reason: reason };
    }
    function push(title, rows) {
      var visible = [];
      rows.forEach(function (entry) {
        if (entry.reason === null) visible.push(entry);
        else gaps.push(entry);
      });
      if (visible.length > 0) groups.push({ title: title, rows: visible });
    }

    var versionText = analysis.versions.length ? analysis.versions.join(', ') : '';
    var commitText = analysis.commits.length ? analysis.commits.map(function (c) { return String(c).slice(0, 12); }).join(', ') : '';
    var versionValue = [versionText, commitText].filter(Boolean).join(' · ');
    push('engine', [
      analysis.models.length ? measured('Observed models', analysis.models.map(function (m) { return m.key; }).join(', ')) : missing('Observed models', 'none in this window'),
      analysis.providers.length ? measured('Observed providers', analysis.providers.map(function (p) { return p.key || 'unattributed'; }).join(', ')) : missing('Observed providers', 'none in this window'),
      versionValue ? measured('Version · commit', versionValue) : missing('Version · commit', 'not reported by fabric telemetry'),
      (analysis.policies.length || analysis.regions.length)
        ? measured('Policy · region', [analysis.policies.join(', '), analysis.regions.join(', ')].filter(Boolean).join(' · '))
        : missing('Policy · region', 'not reported by fabric telemetry'),
      analysis.capabilities.length ? measured('Capability', analysis.capabilities.join(', ')) : missing('Capability', 'not reported by fabric telemetry'),
    ]);

    push('execution', [
      analysis.devices.length ? measured('Device assignment', analysis.devices.join(', ')) : missing('Device assignment', 'not instrumented by this engine'),
      analysis.contextUtilization !== null ? measured('Context utilisation', analysis.contextUtilization.toFixed(1) + '%') : missing('Context utilisation', 'not instrumented by this engine'),
      analysis.queue !== null ? measured('Queue pressure', formatMs(analysis.queue)) : missing('Queue pressure', 'not instrumented by this engine'),
      (analysis.prefill !== null || analysis.decode !== null)
        ? measured('Prefill / decode', 'prefill ' + formatMs(analysis.prefill) + ' · decode ' + formatMs(analysis.decode))
        : missing('Prefill / decode', 'not instrumented by this engine'),
      measured('Active operations', String(analysis.active)),
      analysis.cacheEvidence > 0
        ? measured('Cache evidence', analysis.cacheEvidence + ' events' + (analysis.cacheStatsKnown ? ' · ' + analysis.cacheHits + ' hits · ' + analysis.cacheMisses + ' misses' : '') + (analysis.cacheFieldCount > 0 ? ' · ' + analysis.cacheFieldCount + ' fields' : ''))
        : missing('Cache evidence', 'no measured cache facts in this window'),
    ]);

    push('workers', [
      measured('Active managed workers', String(workers.active)),
      workers.pids.length || workers.generations.length
        ? measured('Worker identity', [workers.pids.length ? 'pid ' + workers.pids.join(', ') : '', workers.generations.length ? 'generation ' + workers.generations.join(', ') : ''].filter(Boolean).join(' · '))
        : missing('Worker identity', 'not reported in this window'),
      workers.models.length ? measured('Worker models', workers.models.join(', ')) : missing('Worker models', 'not reported in this window'),
      workers.devices.length ? measured('Worker devices', workers.devices.join(', ')) : missing('Worker devices', 'not reported in this window'),
      workers.capabilities.length ? measured('Worker capabilities', workers.capabilities.join(', ')) : missing('Worker capabilities', 'not reported by the worker handshake'),
      workers.contained === null ? missing('Job containment', 'not reported in this window') : measured('Job containment', String(workers.contained)),
    ]);

    push('throughput', [
      workers.coldLoadP50 === null ? missing('Cold model load p50', 'no cold load measured in this window') : measured('Cold model load p50', formatMs(workers.coldLoadP50)),
      (workers.warmP50 === null && workers.warmP95 === null)
        ? missing('Warm inference p50 / p95', 'no warm inference measured in this window')
        : measured('Warm inference p50 / p95', formatMs(workers.warmP50) + ' / ' + formatMs(workers.warmP95)),
      measured('Throughput', workers.requestCount + ' requests · ' + (workers.throughputPerMinute >= 1 ? workers.throughputPerMinute.toFixed(1) : workers.throughputPerMinute.toFixed(3)) + ' req/min'),
      (workers.failureRate === null && workers.cancellationRate === null)
        ? missing('Failure / cancellation', 'no terminal operations in this window')
        : measured('Failure / cancellation', (workers.failureRate === null ? '—' : workers.failureRate.toFixed(1) + '%') + ' / ' + (workers.cancellationRate === null ? '—' : workers.cancellationRate.toFixed(1) + '%')),
      measured('Restarts', String(workers.restarts)),
    ]);

    push('admission', [
      measured('Leases acquired / released', workers.leasesAcquired + ' / ' + workers.leasesReleased + ' · active ' + workers.activeLeases),
      workers.queueCapacity === null ? missing('Queue capacity', 'not reported in this window') : measured('Queue capacity', String(workers.queueCapacity)),
      measured('Queue waiting / in-flight', String(workers.queueWaiting) + ' waiting / ' + String(workers.queueInFlight) + ' in-flight'),
      workers.queueWaitP50 === null ? missing('Queue wait p50', 'no admission wait measured in this window') : measured('Queue wait p50', formatMs(workers.queueWaitP50)),
      measured('Queue admitted / rejected', String(workers.queueAdmitted) + ' / ' + String(workers.queueRejected)),
    ]);

    groups.forEach(function (group) {
      var section = document.createElement('section');
      section.className = 'fact-group';
      var heading = document.createElement('h3');
      heading.textContent = group.title;
      section.appendChild(heading);
      var list = document.createElement('dl');
      list.className = 'facts fact-grid';
      group.rows.forEach(function (entry) {
        list.appendChild(factRow(entry.label, entry.value, false));
      });
      section.appendChild(list);
      runtime.appendChild(section);
    });

    if (gaps.length > 0) {
      var details = document.createElement('details');
      details.className = 'unmeasured';
      var summary = document.createElement('summary');
      summary.textContent = gaps.length + ' fact' + (gaps.length === 1 ? '' : 's') + ' not measured in this window';
      details.appendChild(summary);
      var list = document.createElement('dl');
      list.className = 'facts';
      gaps.forEach(function (entry) {
        list.appendChild(factRow(entry.label, entry.reason, true));
      });
      details.appendChild(list);
      runtime.appendChild(details);
    }
  }

  function renderProviders(analysis) {
    var providers = $('providers');
    providers.textContent = '';
    if (analysis.providers.length === 0) {
      var empty = document.createElement('span');
      empty.className = 'muted';
      empty.textContent = 'No provider-attributed events in this window.';
      providers.appendChild(empty);
    } else {
      analysis.providers.forEach(function (provider) {
        var chip = document.createElement('span');
        chip.className = 'provider' + (state.focusedProvider === provider.key ? ' is-focus' : '');
        var button = document.createElement('button');
        button.type = 'button';
        button.textContent = (provider.key || 'unattributed') + ' ×' + provider.count;
        button.title = 'Broadcast nai.lusi.provider';
        button.addEventListener('click', function () {
          selectProvider(provider.key);
        });
        chip.appendChild(button);
        providers.appendChild(chip);
      });
    }
    var note = document.createElement('div');
    note.className = 'panel-note';
    note.textContent = 'Observed activity only. Configured vs verified-live providers are owned by LUSI policy; this module does not probe them.';
    providers.appendChild(note);

    var models = $('models');
    models.textContent = '';
    if (analysis.models.length === 0) {
      var noModels = document.createElement('span');
      noModels.className = 'muted';
      noModels.textContent = 'No model-attributed events in this window.';
      models.appendChild(noModels);
      return;
    }
    analysis.models.forEach(function (model) {
      var button = document.createElement('button');
      button.type = 'button';
      button.textContent = (model.key || 'unknown') + ' ×' + model.count;
      button.className = state.selectedModel === model.key ? 'is-selected' : '';
      button.title = 'Broadcast nai.lusi.model';
      button.addEventListener('click', function () {
        selectModel(model.key);
      });
      models.appendChild(button);
    });
  }

  function renderKpis(analysis) {
    setText('kpi-requests', formatCount(analysis.started || analysis.operations.length));
    setText('kpi-requests-sub', analysis.started ? 'started events' : 'operations observed');
    setText('kpi-completed', formatCount(analysis.completed));
    setText('kpi-completed-sub', analysis.operations.length + ' distinct operations');
    setText('kpi-failed', formatCount(analysis.failed));
    setText('kpi-failed-sub', 'error rate ' + (analysis.started > 0 ? ((analysis.failed / analysis.started) * 100).toFixed(1) + '%' : '—'));
    setText('kpi-latency', formatMs(analysis.p50Latency));
    setText('kpi-ttft', formatMs(analysis.p50Ttft));
    setText('kpi-tokens', formatCount(analysis.inputTokens) + ' / ' + formatCount(analysis.outputTokens));
  }

  function renderConnection() {
    var label = 'feed ' + (state.connection.state || 'unknown');
    setText('connection', label);
    var el = $('connection');
    el.className = 'conn' + (state.connection.state === 'live' ? ' conn--live' : state.connection.state === 'error' || state.connection.state === 'offline' ? ' conn--bad' : '');
    var pulse = $('pulse');
    pulse.className = 'pulse' + (state.connection.state === 'live' ? ' pulse--live' : state.connection.state === 'retrying' ? ' pulse--warn' : state.connection.state === 'error' || state.connection.state === 'offline' ? ' pulse--bad' : '');
  }

  function applyTicker(next) {
    if (!isRecord(next)) return;
    state.ticker = next;
    renderTicker();
  }

  function renderTicker() {
    var ticker = state.ticker;
    var button = $('ticker-toggle');
    if (ticker === null) {
      setText('ticker', 'tickers —');
      if (button !== null) {
        button.disabled = true;
        button.textContent = 'PAUSE TICKERS';
      }
      return;
    }
    var config = isRecord(ticker.config) ? ticker.config : {};
    var enabled = config.enabled !== false;
    var phase = nai.ticker.phaseReference();
    var phaseText = phase === null ? '' : ' · phase ' + Math.round(phase.now()) + ' ms';
    setText('ticker', 'tickers ' + (!enabled ? 'off' : ticker.paused ? 'paused' : 'live') +
      (typeof config.velocityPxPerSecond === 'number' ? ' · ' + config.velocityPxPerSecond + ' px/s' : '') +
      phaseText);
    if (button !== null) {
      button.disabled = false;
      button.textContent = ticker.paused ? 'RESUME TICKERS' : 'PAUSE TICKERS';
      button.title = 'Global ticker pause via ticker.control';
    }
  }

  function renderTimeControl() {
    var windowState = state.linked ? state.window : (state.localWindow || state.window);
    if (!isRecord(windowState)) windowState = state.window || {};
    var live = windowState.mode !== 'fixed';
    var active = live ? 'LIVE' : String(windowState.preset || 'CUSTOM');
    var select = $('preset-select');
    var toggle = $('link-toggle');
    if (select !== null) {
      var known = false;
      for (var i = 0; i < select.options.length; i += 1) {
        if (select.options[i].value === active) known = true;
      }
      if (!known) {
        var option = document.createElement('option');
        option.value = active;
        option.textContent = active;
        select.appendChild(option);
      }
      select.value = active;
      select.disabled = state.linked;
    }
    if (toggle !== null) {
      toggle.textContent = state.linked ? 'LINKED' : 'LOCAL';
      toggle.setAttribute('aria-pressed', String(state.linked));
      toggle.title = state.linked
        ? 'Using the global investigation window. Click to unlink this module.'
        : 'Using a local investigation window. Click to return to the global window.';
    }
    var mode = $('mode');
    mode.textContent = live ? 'LIVE' : 'HISTORICAL';
    mode.className = 'mode' + (live ? '' : ' mode--fixed');
  }

  function renderTable(analysis) {
    var panel = document.querySelector('.table-panel');
    panel.hidden = !state.config.showEvents;
    var body = $('ops-body');
    body.textContent = '';
    var ops = analysis.operations.slice(0, MAX_TABLE_ROWS);
    setText('ops-count', ops.length + ' of ' + analysis.operations.length + ' ops · ' + analysis.active + ' active · ' + analysis.traceCount + ' with trace');
    var clear = $('clear-focus');
    clear.hidden = state.focusedOperation === null && state.focusedTrace === null && state.focusedProvider === null;

    if (ops.length === 0) {
      var emptyRow = document.createElement('tr');
      var emptyCell = document.createElement('td');
      emptyCell.colSpan = 9;
      emptyCell.textContent = 'No LUSI inference operations in this window.';
      emptyRow.appendChild(emptyCell);
      body.appendChild(emptyRow);
      return;
    }

    ops.forEach(function (op) {
      var row = document.createElement('tr');
      if (op.id === state.focusedOperation || (op.traceId && op.traceId === state.focusedTrace)) {
        row.className = 'is-focused';
      }
      function cell(value, className, title) {
        var td = document.createElement('td');
        td.textContent = value;
        if (className) td.className = className;
        if (title) td.title = title;
        return td;
      }
      row.appendChild(cell(formatTime(op.lastTs)));
      row.appendChild(cell(op.state, op.state === 'COMPLETED' ? 'state--ok' : op.state === 'FAILED' ? 'state--bad' : 'state--warn', op.error));
      row.appendChild(cell(op.provider || '—', '', op.provider));
      row.appendChild(cell(op.model || '—', '', op.model));
      row.appendChild(cell(formatMs(op.latency)));
      row.appendChild(cell(formatMs(op.ttft)));
      row.appendChild(cell((op.input === null ? '—' : op.input) + ' / ' + (op.output === null ? '—' : op.output)));
      var traceCell = document.createElement('td');
      if (op.traceId) {
        var trace = document.createElement('span');
        trace.className = 'trace-link';
        trace.textContent = op.traceId.slice(0, 16);
        trace.title = op.traceId + ' · raises InspectExecutionChain';
        traceCell.appendChild(trace);
      } else {
        traceCell.textContent = '—';
      }
      row.appendChild(traceCell);
      row.appendChild(cell(op.id.slice(0, 18), '', op.id));
      row.title = op.id + (op.error ? ' · ' + op.error : '');
      row.addEventListener('click', function () {
        selectOperation(op);
      });
      body.appendChild(row);
    });
  }

  function renderCharts(analysis) {
    var range = state.range || currentRange();
    var data = bucketize(analysis, range);
    var bucketLabel = data.bucketMs >= 60000 ? Math.round(data.bucketMs / 60000) + 'm' : Math.round(data.bucketMs / 1000) + 's';
    setText('rate-note', bucketLabel + ' buckets · ' + analysis.events.length + ' events');
    setText('latency-note', analysis.latencies.length + ' latency samples');
    drawChart($('chart-rate'), data, 'rate');
    drawChart($('chart-latency'), data, 'latency');
  }

  function renderBanner(analysis) {
    var banner = $('banner');
    if (state.error !== null) {
      banner.hidden = false;
      banner.className = 'banner banner--bad';
      banner.textContent = state.error;
      return;
    }
    if (state.loading && analysis.events.length === 0) {
      banner.hidden = false;
      banner.className = 'banner';
      banner.textContent = 'Querying LUSI fabric telemetry…';
      return;
    }
    if (state.connection.state !== 'live' && state.connection.state !== 'connecting' && state.connection.state !== 'unknown') {
      banner.hidden = false;
      banner.className = 'banner banner--warn';
      banner.textContent = 'Lattice feed is ' + state.connection.state + '; displayed values are the last measured window, not live.';
      return;
    }
    if (analysis.rawCount > 0 && analysis.events.length === 0 && state.config.providerFilter.length > 0) {
      banner.hidden = false;
      banner.className = 'banner banner--warn';
      banner.textContent = 'Provider filter “' + state.config.providerFilter + '” excludes every event in this window.';
      return;
    }
    if (analysis.events.length === 0) {
      banner.hidden = false;
      banner.className = 'banner';
      var live = state.endpoint !== null && state.endpoint.state === 'live';
      var last = state.lastActivity;
      if (live && last !== null) {
        banner.textContent = 'Engine live · no LUSI activity in this window. Last event ' +
          last.type + ' ' + formatRelative(last.ts) + ' (' + formatTime(last.ts) + ').';
      } else if (live) {
        banner.textContent = 'Engine live · no LUSI inference or speech activity in this window.';
      } else {
        banner.textContent = 'No LUSI activity in this window.';
      }
      if (last !== null) {
        var action = document.createElement('button');
        action.type = 'button';
        action.className = 'banner-action';
        action.textContent = 'VIEW LAST ACTIVITY';
        action.title = 'Show a 10-minute window around the last event';
        action.addEventListener('click', showLastActivity);
        banner.appendChild(action);
      }
      return;
    }
    banner.hidden = true;
  }

  function renderEvidence(analysis) {
    var range = state.range || currentRange();
    var parts = [
      'families=' + LUSI_FAMILIES.length,
      'scope=lusi',
      formatRange(range),
      analysis.events.length + ' events',
    ];
    if (state.query) {
      parts.push('pages=' + state.query.pages);
      parts.push(state.query.truncated ? 'truncated' : state.query.complete ? 'complete' : 'bounded');
      if (state.query.partial) parts.push('partial families');
    }
    if (state.config.providerFilter.length > 0) parts.push('provider~' + state.config.providerFilter);
    if (state.connection.cursor) parts.push('cursor=' + state.connection.cursor);
    setText('evidence', parts.join(' · '));
    setText('fdc3', state.fdc3);
  }

  function render() {
    var range = state.range || currentRange();
    var analysis = analyse(state.records, range);
    renderConnection();
    renderTicker();
    renderTimeControl();
    renderKpis(analysis);
    renderOrchestrator();
    renderEndpoint();
    renderRuntime(analysis);
    renderProviders(analysis);
    renderCharts(analysis);
    renderTable(analysis);
    renderBanner(analysis);
    renderEvidence(analysis);
    var engineVersion = analysis.versions.length
      ? analysis.versions.join(' · ')
      : (state.endpoint && state.endpoint.version ? state.endpoint.version : (state.info ? 'no telemetry yet' : 'connecting…'));
    var protocol = state.endpoint && state.endpoint.protocol ? state.endpoint.protocol : 'models/v1';
    setText('engine-version', engineVersion + ' · ' + protocol);
    if (analysis.events.length === 0) loadLastActivity();
    if (state.info !== null) {
      var status = state.error !== null || state.connection.state === 'error' || state.connection.state === 'offline' ? 'degraded' : 'ready';
      var detail = analysis.events.length + ' LUSI events · ' + analysis.operations.length + ' operations';
      if (status === 'degraded') detail = state.error || ('feed ' + state.connection.state);
      var reportKey = status + '|' + detail;
      if (reportKey !== state.lastReport) {
        state.lastReport = reportKey;
        nai.reportState(status, detail);
      }
    }
  }

  function scheduleRender() {
    if (state.renderTimer !== null) return;
    state.renderTimer = setTimeout(function () {
      state.renderTimer = null;
      render();
    }, 180);
  }

  function scheduleLoad() {
    if (state.loadTimer !== null) clearTimeout(state.loadTimer);
    state.loadTimer = setTimeout(function () {
      state.loadTimer = null;
      load();
    }, 150);
  }

  function applyLive(records) {
    var range = state.range;
    if (range === null) return;
    var changed = false;
    records.forEach(function (record) {
      var event = toLusiEvent(record);
      if (event === null) return;
      if (event.ts < range.since || event.ts > range.until + 60000) return;
      if (state.seen.has(event.seq)) return;
      state.seen.add(event.seq);
      state.records.push(event);
      changed = true;
    });
    if (!changed) return;
    if (state.records.length > MAX_RECORDS) {
      state.records.sort(function (a, b) { return a.ts - b.ts; });
      state.records = state.records.slice(-MAX_RECORDS);
      state.seen = new Set(state.records.map(function (event) { return event.seq; }));
    }
    scheduleRender();
  }

  function ensureSubscription() {
    if (state.range === null || state.range.mode !== 'live') {
      if (state.subscription !== null) {
        state.subscription.unsubscribe();
        state.subscription = null;
      }
      return;
    }
    if (state.subscription !== null) return;
    var handle = nai.subscribe({ q: LUSI_QUERY }, function (records) {
      applyLive(records);
    }, function (gap) {
      state.error = null;
      showTransientWarning('Lattice reported a telemetry gap (' + gap.from + ' → ' + gap.to + '); reloading the window.');
      load();
    });
    state.subscription = handle;
    handle.promise.catch(function (error) {
      if (state.subscription === handle) state.subscription = null;
      state.error = 'Live subscription failed: ' + (error.message || 'unknown error');
      scheduleRender();
    });
  }

  function showTransientWarning(message) {
    var banner = $('banner');
    banner.hidden = false;
    banner.className = 'banner banner--warn';
    banner.textContent = message;
  }

  async function load() {
    if (state.info === null) return;
    // Only one host query may run at a time. Spamming the preset buttons used
    // to stack 20 s queries and turn a slow answer into a timeout error.
    if (state.loadInFlight) {
      state.reloadQueued = true;
      return;
    }
    var range = currentRange();
    state.range = range;
    state.loading = true;
    state.error = null;
    state.loadInFlight = true;
    var generation = ++state.loadGeneration;
    if (state.range.mode !== 'live' && state.subscription !== null) {
      state.subscription.unsubscribe();
      state.subscription = null;
    }
    try {
      var results = await Promise.all(LUSI_FAMILIES.map(function (family) {
        var query = {
          sinceMs: range.since,
          untilMs: range.until,
          filter: { q: family },
          limit: 1000,
        };
        var request = typeof nai.request === 'function'
          ? nai.request('telemetry.query', query, { timeoutMs: 60000 })
          : nai.query(query);
        return request.catch(function () { return null; });
      }));
      if (generation !== state.loadGeneration) return;
      var records = [];
      var pages = 0;
      var complete = true;
      var truncated = false;
      var failedFamilies = 0;
      results.forEach(function (result) {
        if (result === null) {
          failedFamilies += 1;
          complete = false;
          return;
        }
        pages += result.pages || 0;
        if (result.complete !== true) complete = false;
        if (result.truncated === true) truncated = true;
        if (Array.isArray(result.records)) records = records.concat(result.records);
      });
      if (records.length === 0 && failedFamilies > 0) {
        throw new Error('LUSI telemetry query failed for ' + failedFamilies + ' event families');
      }
      var bySequence = new Map();
      records.forEach(function (record) {
        var event = toLusiEvent(record);
        if (event !== null) bySequence.set(event.seq, event);
      });
      // Keep live records that arrived while the historical page was in
      // flight; they are newer than the query's upper bound and must not be
      // overwritten by the response.
      state.records.forEach(function (event) {
        if (event.ts > range.until && !bySequence.has(event.seq)) {
          bySequence.set(event.seq, event);
        }
      });
      var mapped = Array.from(bySequence.values()).sort(function (a, b) {
        return a.ts - b.ts;
      });
      if (mapped.length > MAX_RECORDS) mapped = mapped.slice(mapped.length - MAX_RECORDS);
      state.records = mapped;
      state.seen = new Set(mapped.map(function (event) { return event.seq; }));
      state.query = {
        pages: pages,
        complete: complete,
        truncated: truncated,
        partial: failedFamilies > 0,
      };
      state.loading = false;
      ensureSubscription();
      if (mapped.length === 0) loadLastActivity();
      render();
    } catch (error) {
      if (generation !== state.loadGeneration) return;
      state.loading = false;
      var message = error && error.message ? error.message : 'unknown error';
      state.error = message.indexOf('timed out') >= 0
        ? 'Telemetry query timed out; keeping the last loaded window.'
        : 'Telemetry query failed: ' + message;
      render();
    } finally {
      state.loadInFlight = false;
      if (state.reloadQueued) {
        state.reloadQueued = false;
        load();
      }
    }
  }

  function loadLastActivity() {
    if (nai === null || state.lastActivityLoading) return;
    if (Date.now() - state.lastActivityAt < 30000) return;
    state.lastActivityAt = Date.now();
    state.lastActivityLoading = true;
    var families = ['inference', 'speech', 'worker', 'model', 'lease', 'queue'];
    Promise.all(families.map(function (family) {
      return nai.recent({ limit: 2000, filter: { q: family } }).then(function (result) {
        return result && Array.isArray(result.records) ? result.records : [];
      }).catch(function () {
        return [];
      });
    })).then(function (pages) {
      var latest = null;
      pages.forEach(function (page) {
        page.forEach(function (record) {
          var event = toLusiEvent(record);
          if (event === null) return;
          if (latest === null || event.ts > latest.ts) latest = event;
        });
      });
      state.lastActivity = latest;
      state.lastActivityLoading = false;
      scheduleRender();
    }).catch(function () {
      state.lastActivityLoading = false;
    });
  }

  function showLastActivity() {
    if (!state.lastActivity) return;
    var centre = state.lastActivity.ts;
    state.linked = false;
    state.localWindow = {
      mode: 'fixed',
      sinceMs: centre - 5 * 60 * 1000,
      untilMs: centre + 5 * 60 * 1000,
      preset: 'CUSTOM',
    };
    renderTimeControl();
    scheduleLoad();
  }

  function selectModel(modelId) {
    state.selectedModel = modelId;
    state.focusedTrace = null;
    state.focusedOperation = null;
    state.fdc3 = 'FDC3: nai.lusi.model → ' + (modelId || 'all');
    nai.broadcast({
      type: 'nai.lusi.model',
      modelId: modelId || '',
      window: state.range ? { sinceMs: state.range.since, untilMs: state.range.until, mode: state.range.mode } : null,
    }).catch(function (error) {
      state.fdc3 = 'FDC3 model broadcast failed: ' + (error.message || 'error');
    });
    scheduleRender();
  }

  function selectProvider(providerId) {
    state.focusedProvider = providerId;
    state.fdc3 = 'FDC3: nai.lusi.provider → ' + (providerId || 'unattributed');
    nai.broadcast({
      type: 'nai.lusi.provider',
      providerId: providerId || '',
      window: state.range ? { sinceMs: state.range.since, untilMs: state.range.until, mode: state.range.mode } : null,
    }).catch(function (error) {
      state.fdc3 = 'FDC3 provider broadcast failed: ' + (error.message || 'error');
    });
    scheduleRender();
  }

  function selectOperation(op) {
    state.focusedOperation = op.id;
    state.focusedTrace = op.traceId || null;
    state.fdc3 = 'FDC3: nai.lusi.inference → ' + op.id.slice(0, 24);
    nai.broadcast({
      type: 'nai.lusi.inference',
      operationId: op.id,
      providerId: op.provider || '',
      modelId: op.model || '',
      state: op.state,
      traceId: op.traceId || null,
      latencyMs: op.latency,
      ttftMs: op.ttft,
      window: state.range ? { sinceMs: state.range.since, untilMs: state.range.until, mode: state.range.mode } : null,
    }).catch(function (error) {
      state.fdc3 = 'FDC3 inference broadcast failed: ' + (error.message || 'error');
    });
    if (op.traceId) {
      nai.raiseIntent('InspectExecutionChain', {
        type: 'nai.lattice.trace',
        traceId: op.traceId,
        id: { traceId: op.traceId },
        operationId: op.id,
      }).then(function () {
        state.fdc3 = 'FDC3: InspectExecutionChain resolved · ' + op.traceId.slice(0, 16);
        scheduleRender();
      }).catch(function (error) {
        state.fdc3 = 'InspectExecutionChain: ' + (error.message || 'no app');
        scheduleRender();
      });
    }
    scheduleRender();
  }

  async function selectPreset(preset) {
    if (!state.linked) {
      if (preset === 'LIVE') {
        state.localWindow = { mode: 'live', sinceMs: null, untilMs: null, preset: 'LIVE' };
      } else {
        var localMs = PRESET_MS[preset];
        if (!localMs) return;
        var localUntil = Date.now();
        state.localWindow = {
          mode: 'fixed',
          sinceMs: localUntil - localMs,
          untilMs: localUntil,
          preset: preset,
        };
      }
      renderTimeControl();
      scheduleLoad();
      return;
    }
    try {
      if (preset === 'LIVE') {
        await nai.setTimeRange({ mode: 'live', preset: 'LIVE' });
        state.fdc3 = 'FDC3: nai.lattice.time-range → LIVE';
      } else {
        var ms = PRESET_MS[preset];
        if (!ms) return;
        var until = Date.now();
        await nai.setTimeRange({ mode: 'fixed', sinceMs: until - ms, untilMs: until, preset: preset });
        state.fdc3 = 'FDC3: nai.lattice.time-range → ' + preset;
      }
      scheduleRender();
    } catch (error) {
      showTransientWarning('Time-range control was denied: ' + (error.message || 'error') + '. The module did not change its window.');
    }
  }

  function toggleTimeLink() {
    state.linked = !state.linked;
    if (!state.linked) {
      state.localWindow = state.window && state.window.mode === 'fixed'
        ? {
            mode: 'fixed',
            sinceMs: state.window.sinceMs,
            untilMs: state.window.untilMs,
            preset: state.window.preset || 'CUSTOM',
          }
        : { mode: 'live', sinceMs: null, untilMs: null, preset: 'LIVE' };
      renderTimeControl();
      scheduleLoad();
      return;
    }
    state.localWindow = null;
    // Re-read the shared window on every relink. The module may have missed
    // global time-range changes while it was LOCAL, and linking must never
    // silently fall back to a stale window.
    if (nai !== null && typeof nai.getInvestigation === 'function') {
      nai.getInvestigation().then(function (result) {
        if (!state.linked) return;
        var shared = result && result.window;
        if (isRecord(shared)) {
          state.window = {
            mode: shared.mode === 'fixed' ? 'fixed' : 'live',
            sinceMs: asNumber(shared.sinceMs),
            untilMs: asNumber(shared.untilMs),
            preset: typeof shared.preset === 'string' && shared.preset
              ? shared.preset
              : (shared.mode === 'fixed' ? 'CUSTOM' : 'LIVE'),
          };
        }
        renderTimeControl();
        scheduleLoad();
      }).catch(function () {
        if (!state.linked) return;
        renderTimeControl();
        scheduleLoad();
      });
      return;
    }
    renderTimeControl();
    scheduleLoad();
  }

  function pollStatus() {
    nai.status().then(function (status) {
      var previous = state.lastConnectionState;
      state.connection = {
        state: status.connection || 'unknown',
        cursor: status.cursor || 0,
      };
      state.lastConnectionState = state.connection.state;
      if (previous !== 'live' && state.connection.state === 'live') scheduleLoad();
      else renderConnection();
      if (!state.endpointLoading && (state.endpointFetchedAt === null || Date.now() - state.endpointFetchedAt > 15000)) {
        void loadEndpoint({ silent: true });
      }
    }).catch(function () {
      state.connection = { state: 'unavailable', cursor: 0 };
      renderConnection();
    });
  }

  function attachControls() {
    var presetSelect = $('preset-select');
    if (presetSelect !== null) {
      presetSelect.addEventListener('change', function () {
        selectPreset(presetSelect.value);
      });
    }
    var linkToggle = $('link-toggle');
    if (linkToggle !== null) {
      linkToggle.addEventListener('click', toggleTimeLink);
    }
    var tickerButton = $('ticker-toggle');
    if (tickerButton !== null) {
      tickerButton.addEventListener('click', function () {
        if (state.ticker === null) return;
        tickerButton.disabled = true;
        nai.ticker.setPaused(!state.ticker.paused).then(function (result) {
          if (isRecord(result) && typeof result.paused === 'boolean') {
            state.ticker = Object.assign({}, state.ticker, { paused: result.paused });
            renderTicker();
          }
        }).catch(function (error) {
          state.fdc3 = 'Ticker control failed: ' + (error && error.message ? error.message : 'error');
          setText('fdc3', state.fdc3);
        });
        tickerButton.disabled = false;
      });
    }
    $('refresh').addEventListener('click', function () {
      load();
      void loadEndpoint();
    });
    $('open-host').addEventListener('click', function () {
      nai.raiseIntent('ShowResourceUtilization', {
        type: 'nai.lattice.component',
        component: 'lusi',
      }).then(function () {
        state.fdc3 = 'FDC3: ShowResourceUtilization resolved';
        scheduleRender();
      }).catch(function (error) {
        state.fdc3 = 'ShowResourceUtilization: ' + (error.message || 'no app');
        scheduleRender();
      });
    });
    $('open-hive').addEventListener('click', function () {
      nai.openModule('nai.cyberlukes-beehive.runtime').then(function () {
        state.fdc3 = 'Catalog: opened nai.cyberlukes-beehive.runtime';
        scheduleRender();
      }).catch(function (error) {
        state.fdc3 = 'Catalog open failed: ' + (error.message || 'not installed');
        scheduleRender();
      });
    });
    $('clear-focus').addEventListener('click', function () {
      state.focusedOperation = null;
      state.focusedTrace = null;
      state.focusedProvider = null;
      state.selectedModel = null;
      scheduleRender();
    });
    var modalClose = $('orch-modal-close');
    if (modalClose !== null) {
      modalClose.addEventListener('click', closeModelInspector);
    }
    var modalBackdrop = $('orch-modal');
    if (modalBackdrop !== null) {
      modalBackdrop.addEventListener('click', function (ev) {
        if (ev.target === modalBackdrop) closeModelInspector();
      });
    }
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' && state.inspectedModelId) closeModelInspector();
    });
  }

  async function loadEndpoint(options) {
    var silent = options && options.silent === true;
    if (nai === null) return;
    var capabilities = state.info && Array.isArray(state.info.capabilities) ? state.info.capabilities : [];
    if (capabilities.indexOf('host.metrics.read') < 0) {
      state.endpointLoading = false;
      state.endpointError = 'host.metrics.read is not declared by this extension';
      renderEndpoint();
      renderOrchestrator();
      return;
    }
    if (typeof nai.hostMetrics !== 'function') {
      state.endpointLoading = false;
      state.endpointError = 'host metrics method is missing from the extension SDK';
      renderEndpoint();
      renderOrchestrator();
      return;
    }
    if (!silent) {
      state.endpointLoading = true;
      state.endpointError = null;
      renderEndpoint();
      renderOrchestrator();
    }
    try {
      var result = await nai.hostMetrics();
      state.endpoint = result && result.metrics ? result.metrics.lusi || null : null;
      state.endpointFetchedAt = result && typeof result.fetchedAt === 'number' ? result.fetchedAt : Date.now();
      state.endpointError = null;
    } catch (error) {
      state.endpointError = error && error.message ? error.message : String(error);
    } finally {
      state.endpointLoading = false;
      renderEndpoint();
      renderOrchestrator();
      // The engine identity in the header must survive an empty telemetry
      // window; re-render once the host metrics sample is available.
      scheduleRender();
    }
  }

  function onInit(info) {
    state.info = info;
    state.config = normalizeConfig(info.config);
    state.window = isRecord(info.investigation) ? info.investigation : state.window;
    state.connection = isRecord(info.connection) ? info.connection : state.connection;
    state.lastConnectionState = state.connection.state || 'unknown';
    if (isRecord(info.ticker)) state.ticker = info.ticker;
    state.fdc3 = 'FDC3: ' + (info.fdc3 && info.fdc3.intents ? info.fdc3.intents.length : 0) + ' intents · ' +
      (info.fdc3 && info.fdc3.contexts ? info.fdc3.contexts.subscribes.length : 0) + ' context subscriptions';
    renderTimeControl();
    renderConnection();
    renderTicker();
    load();
    void loadEndpoint();
    if (state.statusTimer === null) state.statusTimer = setInterval(pollStatus, 5000);
  }

  function onWindow(windowState) {
    if (!isRecord(windowState)) return;
    if (state.linked) {
      state.window = windowState;
      scheduleLoad();
    }
    renderTimeControl();
  }

  function onContext(context) {
    if (!isRecord(context)) return;
    if (context.type === 'nai.lattice.time-range') {
      if (state.linked) {
        state.window = {
          mode: context.mode === 'fixed' ? 'fixed' : 'live',
          sinceMs: asNumber(context.sinceMs),
          untilMs: asNumber(context.untilMs),
          preset: context.preset || null,
        };
        scheduleLoad();
      }
      renderTimeControl();
      return;
    }
    if (context.type === 'nai.lattice.trace') {
      var traceId = context.traceId || (isRecord(context.id) ? context.id.traceId || context.id.trace_id : null);
      if (typeof traceId === 'string' && traceId.length > 0) {
        state.focusedTrace = traceId;
        state.focusedOperation = null;
        scheduleRender();
      }
    }
  }

  function onIntent(intent, context) {
    if (!isRecord(context)) return;
    if (intent === 'InspectModel') {
      var modelId = context.modelId;
      if (typeof modelId === 'string') {
        state.selectedModel = modelId;
        state.fdc3 = 'FDC3: InspectModel ← ' + modelId;
        scheduleRender();
      }
      return;
    }
    if (intent === 'InspectInference') {
      var operationId = context.operationId;
      if (typeof operationId === 'string') {
        state.focusedOperation = operationId;
        var op = state.records.filter(function (event) { return event.operationId === operationId; });
        if (op.length > 0 && op[op.length - 1].traceId) state.focusedTrace = op[op.length - 1].traceId;
        state.fdc3 = 'FDC3: InspectInference ← ' + operationId.slice(0, 24);
        scheduleRender();
      }
      return;
    }
    if (intent === 'InspectProvider') {
      var providerId = context.providerId;
      if (typeof providerId === 'string') {
        state.focusedProvider = providerId;
        state.fdc3 = 'FDC3: InspectProvider ← ' + providerId;
        scheduleRender();
      }
    }
  }

  function onConfig(config) {
    state.config = normalizeConfig(config);
    state.selectedModel = null;
    load();
  }

  function onDispose() {
    if (state.statusTimer !== null) {
      clearInterval(state.statusTimer);
      state.statusTimer = null;
    }
    if (state.subscription !== null) {
      state.subscription.unsubscribe();
      state.subscription = null;
    }
    if (typeof state.tickerSubscription === 'function') {
      state.tickerSubscription();
      state.tickerSubscription = null;
    }
    if (state.loadTimer !== null) clearTimeout(state.loadTimer);
    if (state.renderTimer !== null) clearTimeout(state.renderTimer);
  }

  attachControls();
  nai = NaiModule.create({
    onInit: onInit,
    onWindow: onWindow,
    onContext: onContext,
    onIntent: onIntent,
    onConfig: onConfig,
    onDispose: onDispose,
    onGap: function (gap) {
      state.error = null;
      showTransientWarning('Telemetry gap ' + gap.from + ' → ' + gap.to + '; reloading.');
      load();
    },
  });
  if (nai.ticker && typeof nai.ticker.onChange === 'function') {
    state.tickerSubscription = nai.ticker.onChange(applyTicker);
  }
})();


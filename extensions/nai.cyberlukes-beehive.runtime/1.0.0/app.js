/*
 * CyberLuke's BEEHIVE — independent NAI Lattice analytical extension.
 *
 * Reads CyberLuke's BEEHIVE LUSI fabric events from the Lattice data plane. It
 * displays only engine-provided fields (native operation, engine evidence,
 * temporal evidence, preprocessing/cache fields) and explicitly labels
 * measurements the runtime does not expose instead of manufacturing them.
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
  var LUSI_QUERY = 'inference.';
  var MAX_RECORDS = 4000;
  var MAX_TABLE_ROWS = 200;

  var state = {
    info: null,
    config: { defaultWindow: '15m', showEvents: true },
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
    loadTimer: null,
    renderTimer: null,
    subscription: null,
    statusTimer: null,
    focusedOperation: null,
    focusedTrace: null,
    focusedCacheField: null,
    modelFilter: null,
    fdc3: 'FDC3: idle',
    lastReport: '',
    lastConnectionState: 'unknown',
    ticker: null,
    tickerSubscription: null,
    moduleTicker: null,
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

  function toHiveEvent(record) {
    if (!isRecord(record)) return null;
    var payload = parsePayload(record.payload);
    if (payload === null || pick(payload, ['source']) !== 'lusi') return null;
    var event = payload.event;
    if (!isRecord(event)) return null;
    var type = String(pick(event, ['eventType', 'event_type']) || pick(payload, ['message']) || record.message || '');
    if (type.indexOf('inference.') !== 0) return null;
    var extras = isRecord(event.extras) ? event.extras : {};
    var engine = isRecord(extras.engine) ? extras.engine : null;
    var cache = isRecord(extras.cache) ? extras.cache : null;
    var temporal = isRecord(extras.temporal) ? extras.temporal : null;
    var providerId = String(pick(event, ['providerId', 'provider_id']) || '');
    var nativeOperation = String(pick(extras, ['nativeOperation', 'native_operation']) || '');
    var isHive = /beehive/i.test(providerId) || nativeOperation.length > 0 || engine !== null || cache !== null || temporal !== null;
    if (!isHive) return null;
    return {
      seq: asNumber(record.runtime_sequence) || 0,
      ts: asNumber(record.timestamp_utc_ms) || 0,
      type: type,
      operationId: String(pick(event, ['operationId', 'operation_id']) || ''),
      providerId: providerId,
      modelId: String(pick(event, ['modelId', 'model_id']) || ''),
      latencyMs: asNumber(pick(event, ['latencyMs', 'latency_ms'])),
      ttftMs: asNumber(pick(event, ['ttftMs', 'ttft_ms'])),
      inputTokens: asNumber(pick(event, ['usageInputTokens', 'usage_input_tokens'])),
      outputTokens: asNumber(pick(event, ['usageOutputTokens', 'usage_output_tokens'])),
      errorCode: String(pick(event, ['errorCode', 'error_code']) || ''),
      traceId: String(record.trace_id || pick(event, ['traceId', 'trace_id']) || ''),
      engine: engine,
      cache: cache,
      temporal: temporal,
      nativeOperation: nativeOperation,
      extras: extras,
      level: String(record.level || 'info'),
    };
  }

  function normalizeConfig(raw) {
    raw = isRecord(raw) ? raw : {};
    var windowPreset = String(raw.defaultWindow || '15m');
    if (!PRESET_MS[windowPreset]) windowPreset = '15m';
    return { defaultWindow: windowPreset, showEvents: raw.showEvents !== false };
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
    return { mode: 'live', since: end - lookback, until: end, preset: 'LIVE', lookback: state.config.defaultWindow };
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
    return new Date(ts).toLocaleTimeString([], { hour12: false });
  }

  function formatDateTime(ts) {
    if (!ts) return '—';
    return new Date(ts).toLocaleString([], { hour12: false });
  }

  function percentile(values, p) {
    if (!values.length) return null;
    var sorted = values.slice().sort(function (a, b) { return a - b; });
    var index = (sorted.length - 1) * p;
    var low = Math.floor(index);
    var high = Math.ceil(index);
    if (low === high) return sorted[low];
    return sorted[low] + (sorted[high] - sorted[low]) * (index - low);
  }

  function flattenFields(value, prefix, depth, out) {
    if (!isRecord(value)) return;
    Object.keys(value).forEach(function (key) {
      var item = value[key];
      var path = prefix ? prefix + '.' + key : key;
      if (isRecord(item) && depth < 2) {
        flattenFields(item, path, depth + 1, out);
        return;
      }
      if (typeof item === 'number' || typeof item === 'boolean' || typeof item === 'string') {
        out.push({ key: path, value: item });
      }
    });
  }

  function analyse(records, range) {
    var rawEvents = records.filter(function (event) {
      return event.ts >= range.since && event.ts <= range.until + 2000;
    });
    var events = rawEvents.slice();
    if (state.modelFilter) {
      events = events.filter(function (event) { return event.modelId === state.modelFilter; });
    }
    events.sort(function (a, b) { return a.ts - b.ts; });

    var completed = 0;
    var failed = 0;
    var latencies = [];
    var operations = new Map();
    var nativeOps = new Map();
    var models = new Map();
    var versions = new Map();
    var cacheFields = new Map();
    var temporalWindows = 0;
    var temporalTotalMs = 0;
    var coverageFirst = [];
    var coverageRetry = [];
    var failures = [];

    function bump(map, key, ts) {
      if (!key) return;
      var entry = map.get(key) || { key: key, count: 0, lastTs: 0 };
      entry.count += 1;
      entry.lastTs = Math.max(entry.lastTs, ts);
      map.set(key, entry);
    }

    events.forEach(function (event) {
      if (/completed$/.test(event.type)) completed += 1;
      if (/failed$/.test(event.type)) failed += 1;
      if (event.latencyMs !== null) latencies.push(event.latencyMs);
      bump(models, event.modelId, event.ts);
      bump(nativeOps, event.nativeOperation || (event.providerId ? 'provider:' + event.providerId : 'unattributed'), event.ts);
      if (event.engine) {
        var version = pick(event.engine, ['version']);
        var commit = pick(event.engine, ['commit']);
        var label = version ? String(version) : 'unknown-version';
        if (commit) label += ' @ ' + String(commit).slice(0, 12);
        bump(versions, label, event.ts);
      }
      if (event.temporal) {
        var windows = asNumber(pick(event.temporal, ['windowsTotal', 'windows_total', 'windows']));
        if (windows !== null) temporalWindows += windows;
        var total = asNumber(pick(event.temporal, ['totalMs', 'total_ms']));
        if (total !== null) temporalTotalMs += total;
        var coverFirst = asNumber(pick(event.temporal, ['coverageFirstPass', 'coverage_first_pass']));
        if (coverFirst !== null) coverageFirst.push(coverFirst);
        var coverRetry = asNumber(pick(event.temporal, ['coverageWithRetry', 'coverage_with_retry']));
        if (coverRetry !== null) coverageRetry.push(coverRetry);
      }
      if (event.cache) {
        var flat = [];
        flattenFields(event.cache, '', 0, flat);
        flat.forEach(function (field) {
          var existing = cacheFields.get(field.key) || { key: field.key, values: [], lastTs: 0 };
          existing.values.push(field.value);
          existing.lastTs = Math.max(existing.lastTs, event.ts);
          cacheFields.set(field.key, existing);
        });
      }
      if (event.operationId) {
        var op = operations.get(event.operationId) || {
          id: event.operationId,
          state: 'ACTIVE',
          model: '',
          provider: '',
          nativeOperation: '',
          latency: null,
          windows: null,
          coverageFirst: null,
          coverageRetry: null,
          cacheFieldCount: 0,
          traceId: '',
          lastTs: event.ts,
          error: '',
        };
        op.lastTs = Math.max(op.lastTs, event.ts);
        op.model = event.modelId || op.model;
        op.provider = event.providerId || op.provider;
        op.nativeOperation = event.nativeOperation || op.nativeOperation;
        if (event.latencyMs !== null) op.latency = event.latencyMs;
        if (event.traceId) op.traceId = event.traceId;
        if (event.temporal) {
          op.windows = asNumber(pick(event.temporal, ['windowsTotal', 'windows_total', 'windows'])) || op.windows;
          op.coverageFirst = asNumber(pick(event.temporal, ['coverageFirstPass', 'coverage_first_pass'])) || op.coverageFirst;
          op.coverageRetry = asNumber(pick(event.temporal, ['coverageWithRetry', 'coverage_with_retry'])) || op.coverageRetry;
        }
        if (event.cache) op.cacheFieldCount = Math.max(op.cacheFieldCount, Object.keys(event.cache).length);
        if (/failed$/.test(event.type)) {
          op.state = 'FAILED';
          op.error = event.errorCode || 'error';
          failures.push({ ts: event.ts, id: event.operationId, code: event.errorCode || 'error' });
        } else if (/completed$/.test(event.type)) {
          op.state = 'COMPLETED';
        } else if (/started$/.test(event.type)) {
          op.state = 'ACTIVE';
        }
        operations.set(event.operationId, op);
      }
    });

    var ops = Array.from(operations.values()).sort(function (a, b) { return b.lastTs - a.lastTs; });
    return {
      events: events,
      rawCount: rawEvents.length,
      completed: completed,
      failed: failed,
      active: ops.filter(function (op) { return op.state === 'ACTIVE'; }).length,
      latencies: latencies,
      p50Latency: percentile(latencies, 0.5),
      p95Latency: percentile(latencies, 0.95),
      operations: ops,
      nativeOps: Array.from(nativeOps.values()).sort(function (a, b) { return b.count - a.count; }),
      models: Array.from(models.values()).sort(function (a, b) { return b.count - a.count; }),
      versions: Array.from(versions.values()).sort(function (a, b) { return b.count - a.count; }),
      cacheFields: Array.from(cacheFields.values()).sort(function (a, b) { return a.key < b.key ? -1 : 1; }),
      temporalWindows: temporalWindows,
      temporalTotalMs: temporalTotalMs,
      coverageFirst: percentile(coverageFirst, 0.5),
      coverageRetry: percentile(coverageRetry, 0.5),
      failures: failures.sort(function (a, b) { return b.ts - a.ts; }),
    };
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
    for (var ts = start; ts <= range.until; ts += bucketMs) {
      buckets.push({ t: ts, count: 0, errors: 0, latency: [] });
    }
    analysis.events.forEach(function (event) {
      var index = Math.floor((event.ts - start) / bucketMs);
      if (index < 0) index = 0;
      if (index >= buckets.length) index = buckets.length - 1;
      var bucket = buckets[index];
      if (!bucket) return;
      if (/started$/.test(event.type)) bucket.count += 1;
      if (/failed$/.test(event.type)) bucket.errors += 1;
      if (/completed$/.test(event.type) && event.latencyMs !== null) bucket.latency.push(event.latencyMs);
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
    var hasData = buckets.some(function (bucket) { return bucket.count > 0 || bucket.errors > 0 || bucket.latency.length > 0; });
    if (!hasData) {
      var noData = document.createElement('div');
      noData.className = 'chart-empty';
      noData.textContent = 'no CyberLuke\'s BEEHIVE samples in this window';
      container.appendChild(noData);
      return;
    }
    var plot = { w: 640, h: 140, left: 36, right: 6, top: 8, bottom: 16 };
    var innerW = plot.w - plot.left - plot.right;
    var innerH = plot.h - plot.top - plot.bottom;
    var maxValue = 0;
    buckets.forEach(function (bucket) {
      if (kind === 'rate') maxValue = Math.max(maxValue, bucket.count, bucket.errors);
      else bucket.latency.forEach(function (value) { maxValue = Math.max(maxValue, value); });
    });
    if (maxValue <= 0) maxValue = 1;
    var svg = svgEl('svg', { viewBox: '0 0 ' + plot.w + ' ' + plot.h, preserveAspectRatio: 'none', role: 'img' });
    for (var grid = 0; grid <= 3; grid += 1) {
      var y = plot.top + (innerH * grid) / 3;
      svg.appendChild(svgEl('line', { x1: plot.left, y1: y, x2: plot.left + innerW, y2: y, stroke: 'var(--line)', 'stroke-width': 1 }));
      var label = svgEl('text', { x: 2, y: y + 3, fill: 'var(--dim)', 'font-size': 8, 'font-family': 'var(--font-mono)' });
      var gridValue = maxValue * (1 - grid / 3);
      label.textContent = kind === 'latency' ? Math.round(gridValue) + 'ms' : formatCount(gridValue);
      svg.appendChild(label);
    }
    if (kind === 'rate') {
      var barWidth = innerW / buckets.length;
      buckets.forEach(function (bucket, index) {
        var x = plot.left + index * barWidth;
        var height = (bucket.count / maxValue) * innerH;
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
            if (current.length > 0) { segments.push(current); current = []; }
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
      var p50 = [];
      var p95 = [];
      buckets.forEach(function (bucket) {
        p50.push(bucket.latency.length ? percentile(bucket.latency, 0.5) : null);
        p95.push(bucket.latency.length ? percentile(bucket.latency, 0.95) : null);
      });
      series(p95, 'var(--warn)');
      series(p50, 'var(--accent)');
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
      tooltip.textContent = kind === 'rate'
        ? formatTime(bucket.t) + '\nstarted ' + bucket.count + ' · failed ' + bucket.errors
        : formatTime(bucket.t) + '\np50 ' + formatMs(percentile(bucket.latency, 0.5)) + '\np95 ' + formatMs(percentile(bucket.latency, 0.95)) + '\nn ' + bucket.latency.length;
    };
    container.onpointerleave = function () { tooltip.hidden = true; };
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

  function renderRuntime(analysis) {
    var runtime = $('runtime');
    runtime.textContent = '';
    runtime.appendChild(factRow('Engine evidence', analysis.versions.length ? analysis.versions.map(function (v) { return v.key + ' ×' + v.count; }).join(' · ') : 'not reported by fabric telemetry', analysis.versions.length === 0));
    runtime.appendChild(factRow('Native operations', analysis.nativeOps.length ? analysis.nativeOps.map(function (op) { return op.key + ' ×' + op.count; }).join(' · ') : 'none in window', analysis.nativeOps.length === 0));
    runtime.appendChild(factRow('Temporal total', analysis.temporalTotalMs ? formatMs(analysis.temporalTotalMs) : 'not reported by this operation', analysis.temporalTotalMs === 0));
    runtime.appendChild(factRow('Coverage first / retry', analysis.coverageFirst !== null || analysis.coverageRetry !== null
      ? (analysis.coverageFirst === null ? '—' : analysis.coverageFirst.toFixed(3)) + ' / ' + (analysis.coverageRetry === null ? '—' : analysis.coverageRetry.toFixed(3))
      : 'not reported by this operation', analysis.coverageFirst === null && analysis.coverageRetry === null));
    runtime.appendChild(factRow('Kernel timing', 'not exposed by the CyberLuke\'s BEEHIVE telemetry envelope', true));
    runtime.appendChild(factRow('Memory utilisation', 'not exposed by the CyberLuke\'s BEEHIVE telemetry envelope', true));
    runtime.appendChild(factRow('Optimization decisions', analysis.cacheFields.length ? analysis.cacheFields.length + ' distinct preprocessing fields observed' : 'not reported by this operation', analysis.cacheFields.length === 0));
    runtime.appendChild(factRow('Active operations', String(analysis.active)));
    runtime.appendChild(factRow('Last failure', analysis.failures.length ? analysis.failures[0].code + ' · ' + formatTime(analysis.failures[0].ts) : 'none in window', analysis.failures.length === 0));
  }

  function renderCacheFields(analysis) {
    var container = $('cache-fields');
    container.textContent = '';
    if (analysis.cacheFields.length === 0) {
      var empty = document.createElement('span');
      empty.className = 'cache-empty';
      empty.textContent = 'No engine preprocessing/cache fields in this window.';
      container.appendChild(empty);
    } else {
      analysis.cacheFields.forEach(function (field) {
        var numbers = field.values.filter(function (value) { return typeof value === 'number'; });
        var valueText = numbers.length === field.values.length && numbers.length > 0
          ? 'last=' + numbers[numbers.length - 1]
          : String(field.values[field.values.length - 1]);
        var chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'cache-field' + (state.focusedCacheField === field.key ? ' is-focus' : '');
        var key = document.createElement('b');
        key.textContent = field.key;
        chip.appendChild(key);
        chip.appendChild(document.createTextNode(valueText));
        chip.title = 'Broadcast nai.cyberlukes-beehive.cache';
        chip.addEventListener('click', function () {
          state.focusedCacheField = field.key;
          state.fdc3 = 'FDC3: nai.cyberlukes-beehive.cache → ' + field.key;
          nai.broadcast({
            type: 'nai.cyberlukes-beehive.cache',
            field: field.key,
            value: field.values[field.values.length - 1],
            window: state.range ? { sinceMs: state.range.since, untilMs: state.range.until, mode: state.range.mode } : null,
          }).catch(function (error) {
            state.fdc3 = 'FDC3 cache broadcast failed: ' + (error.message || 'error');
          });
          scheduleRender();
        });
        container.appendChild(chip);
      });
    }
    var note = document.createElement('div');
    note.className = 'panel-note';
    note.textContent = 'Values are verbatim engine preprocessing fields. They are not converted into theoretical savings.';
    container.appendChild(note);

    var models = $('models');
    models.textContent = '';
    if (analysis.models.length === 0) {
      var none = document.createElement('span');
      none.className = 'muted';
      none.textContent = 'No model-attributed CyberLuke\'s BEEHIVE events.';
      models.appendChild(none);
      return;
    }
    analysis.models.forEach(function (model) {
      var chip = document.createElement('button');
      chip.type = 'button';
      chip.className = state.modelFilter === model.key ? 'is-selected' : '';
      chip.textContent = model.key + ' ×' + model.count;
      chip.title = 'Filter this module to the model selected in LUSI';
      chip.addEventListener('click', function () {
        state.modelFilter = state.modelFilter === model.key ? null : model.key;
        state.fdc3 = state.modelFilter ? 'FDC3 filter: model ' + model.key : 'FDC3 filter: all models';
        scheduleRender();
      });
      models.appendChild(chip);
    });
  }

  function renderKpis(analysis) {
    setText('kpi-ops', formatCount(analysis.operations.length));
    setText('kpi-ops-sub', analysis.nativeOps.length + ' native operation kinds');
    setText('kpi-completed', formatCount(analysis.completed));
    setText('kpi-failed', formatCount(analysis.failed));
    setText('kpi-failed-sub', 'error rate ' + (analysis.operations.length > 0 ? ((analysis.failed / analysis.operations.length) * 100).toFixed(1) + '%' : '—'));
    setText('kpi-latency', formatMs(analysis.p50Latency));
    setText('kpi-windows', analysis.temporalWindows ? formatCount(analysis.temporalWindows) : '—');
    setText('kpi-coverage', analysis.coverageRetry !== null ? 'retry ' + analysis.coverageRetry.toFixed(3) : 'coverage —');
    setText('kpi-cache', String(analysis.cacheFields.length));
  }

  function renderConnection() {
    setText('connection', 'feed ' + (state.connection.state || 'unknown'));
    var el = $('connection');
    el.className = 'conn' + (state.connection.state === 'live' ? ' conn--live' : state.connection.state === 'error' || state.connection.state === 'offline' ? ' conn--bad' : '');
    var pulse = $('pulse');
    pulse.className = 'pulse' + (state.connection.state === 'live' ? ' pulse--live' : state.connection.state === 'retrying' ? ' pulse--warn' : state.connection.state === 'error' || state.connection.state === 'offline' ? ' pulse--bad' : '');
  }

  function applyTicker(next) {
    if (!isRecord(next)) return;
    state.ticker = next;
    if (state.moduleTicker !== null) state.moduleTicker.setState(next);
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
    setText('ticker', 'tickers ' + (!enabled ? 'off' : ticker.paused ? 'paused' : 'live'));
    if (button !== null) {
      button.disabled = false;
      button.textContent = ticker.paused ? 'RESUME TICKERS' : 'PAUSE TICKERS';
      button.title = 'Global ticker pause via ticker.control';
    }
  }

  function updateModuleTickerText(analysis) {
    if (state.moduleTicker === null) return;
    var operations = analysis.operations || [];
    var best = '';
    for (var i = 0; i < operations.length; i += 1) {
      var op = operations[i];
      var parts = [];
      if (op.provider) parts.push(op.provider);
      if (op.model) parts.push(op.model);
      if (op.nativeOperation) parts.push(op.nativeOperation);
      if (op.id) parts.push(op.id);
      if (op.traceId) parts.push('trace ' + op.traceId);
      var candidate = parts.join(' · ');
      if (candidate.length > best.length) best = candidate;
    }
    state.moduleTicker.setText(best ? MODULE_TICKER_DEFAULT + ' · ' + best : MODULE_TICKER_DEFAULT);
  }

  function renderTimeControl() {
    var live = state.window.mode !== 'fixed';
    var active = live ? 'LIVE' : String(state.window.preset || 'CUSTOM');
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
    setText('ops-count', ops.length + ' of ' + analysis.operations.length + ' ops · ' + analysis.active + ' active');
    $('clear-focus').hidden = state.focusedOperation === null && state.focusedTrace === null && state.modelFilter === null;
    if (ops.length === 0) {
      var row = document.createElement('tr');
      var cell = document.createElement('td');
      cell.colSpan = 10;
      cell.textContent = state.modelFilter
        ? 'No CyberLuke\'s BEEHIVE operations for model ' + state.modelFilter + ' in this window.'
        : 'No CyberLuke\'s BEEHIVE operations in this window.';
      row.appendChild(cell);
      body.appendChild(row);
      return;
    }
    ops.forEach(function (op) {
      var row = document.createElement('tr');
      if (op.id === state.focusedOperation || (op.traceId && op.traceId === state.focusedTrace)) row.className = 'is-focused';
      function cell(value, className, title) {
        var td = document.createElement('td');
        td.textContent = value;
        if (className) td.className = className;
        if (title) td.title = title;
        return td;
      }
      row.appendChild(cell(formatTime(op.lastTs)));
      row.appendChild(cell(op.state, op.state === 'COMPLETED' ? 'state--ok' : op.state === 'FAILED' ? 'state--bad' : 'state--warn', op.error));
      row.appendChild(cell(op.nativeOperation || 'provider', '', op.nativeOperation));
      row.appendChild(cell(op.model || '—', '', op.model));
      row.appendChild(cell(formatMs(op.latency)));
      row.appendChild(cell(op.windows === null ? '—' : String(op.windows)));
      row.appendChild(cell(op.coverageRetry === null ? (op.coverageFirst === null ? '—' : op.coverageFirst.toFixed(3)) : op.coverageRetry.toFixed(3)));
      row.appendChild(cell(op.cacheFieldCount ? String(op.cacheFieldCount) : '—'));
      var traceCell = document.createElement('td');
      if (op.traceId) {
        var trace = document.createElement('span');
        trace.className = 'trace-link';
        trace.textContent = op.traceId.slice(0, 14);
        trace.title = op.traceId + ' · raises InspectExecutionChain';
        traceCell.appendChild(trace);
      } else {
        traceCell.textContent = '—';
      }
      row.appendChild(traceCell);
      row.appendChild(cell(op.id.slice(0, 16), '', op.id));
      row.title = op.id;
      row.addEventListener('click', function () { selectOperation(op); });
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
      banner.textContent = 'Querying CyberLuke\'s BEEHIVE telemetry…';
      return;
    }
    if (state.connection.state !== 'live' && state.connection.state !== 'connecting' && state.connection.state !== 'unknown') {
      banner.hidden = false;
      banner.className = 'banner banner--warn';
      banner.textContent = 'Lattice feed is ' + state.connection.state + '; displayed values are the last measured window.';
      return;
    }
    if (analysis.rawCount > 0 && analysis.events.length === 0 && state.modelFilter !== null) {
      banner.hidden = false;
      banner.className = 'banner banner--warn';
      banner.textContent = 'Model filter “' + state.modelFilter + '” excludes every CyberLuke\'s BEEHIVE event in this window.';
      return;
    }
    if (analysis.events.length === 0) {
      banner.hidden = false;
      banner.className = 'banner';
      banner.textContent = 'No CyberLuke\'s BEEHIVE fabric telemetry in this window. CyberLuke\'s BEEHIVE metrics appear only when a LUSI operation actually runs through the CyberLuke\'s BEEHIVE provider.';
      return;
    }
    banner.hidden = true;
  }

  function renderEvidence(analysis) {
    var range = state.range || currentRange();
    var parts = ['q=' + LUSI_QUERY, 'source=lusi', 'provider/extras~beehive', formatDateTime(range.since) + ' → ' + formatDateTime(range.until), analysis.events.length + ' events'];
    if (state.query) {
      parts.push('pages=' + state.query.pages);
      parts.push(state.query.truncated ? 'truncated' : state.query.complete ? 'complete' : 'bounded');
    }
    if (state.modelFilter) parts.push('model=' + state.modelFilter);
    if (state.connection.cursor) parts.push('cursor=' + state.connection.cursor);
    setText('evidence', parts.join(' · '));
    setText('fdc3', state.fdc3);
  }

  function render() {
    var range = state.range || currentRange();
    var analysis = analyse(state.records, range);
    renderConnection();
    renderTicker();
    updateModuleTickerText(analysis);
    renderTimeControl();
    renderKpis(analysis);
    renderRuntime(analysis);
    renderCacheFields(analysis);
    renderCharts(analysis);
    renderTable(analysis);
    renderBanner(analysis);
    renderEvidence(analysis);
    setText('engine-version', analysis.versions.length ? analysis.versions.map(function (v) { return v.key; }).join(' · ') : (state.info ? 'telemetry v1 · waiting for CyberLuke\'s BEEHIVE evidence' : 'connecting…'));
    if (state.info !== null) {
      var status = state.error !== null || state.connection.state === 'error' || state.connection.state === 'offline' ? 'degraded' : 'ready';
      var detail = analysis.events.length + ' CyberLuke\'s BEEHIVE events · ' + analysis.operations.length + ' operations';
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
      var event = toHiveEvent(record);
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
      showTransientWarning('Lattice reported a telemetry gap (' + gap.from + ' → ' + gap.to + '); reloading.');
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

  function load() {
    if (state.info === null) return;
    var range = currentRange();
    state.range = range;
    state.loading = true;
    state.error = null;
    var generation = ++state.loadGeneration;
    if (range.mode !== 'live' && state.subscription !== null) {
      state.subscription.unsubscribe();
      state.subscription = null;
    }
    nai.query({ sinceMs: range.since, untilMs: range.until, filter: { q: LUSI_QUERY }, limit: 2000 })
      .then(function (result) {
        if (generation !== state.loadGeneration) return;
        var records = Array.isArray(result.records) ? result.records : [];
        var bySequence = new Map();
        records.forEach(function (record) {
          var event = toHiveEvent(record);
          if (event !== null) bySequence.set(event.seq, event);
        });
        state.records.forEach(function (event) {
          if (event.ts > range.until && !bySequence.has(event.seq)) bySequence.set(event.seq, event);
        });
        var mapped = Array.from(bySequence.values()).sort(function (a, b) { return a.ts - b.ts; });
        state.records = mapped;
        state.seen = new Set(mapped.map(function (event) { return event.seq; }));
        state.query = { pages: result.pages, complete: result.complete === true, truncated: result.truncated === true };
        state.loading = false;
        ensureSubscription();
        render();
      })
      .catch(function (error) {
        if (generation !== state.loadGeneration) return;
        state.loading = false;
        state.error = 'Telemetry query failed: ' + (error.message || 'unknown error');
        render();
      });
  }

  function selectOperation(op) {
    state.focusedOperation = op.id;
    state.focusedTrace = op.traceId || null;
    state.fdc3 = 'FDC3: nai.cyberlukes-beehive.execution → ' + op.id.slice(0, 22);
    nai.broadcast({
      type: 'nai.cyberlukes-beehive.execution',
      operationId: op.id,
      nativeOperation: op.nativeOperation || '',
      modelId: op.model || '',
      providerId: op.provider || '',
      state: op.state,
      traceId: op.traceId || null,
      latencyMs: op.latency,
      windows: op.windows,
      coverageFirstPass: op.coverageFirst,
      coverageWithRetry: op.coverageRetry,
      window: state.range ? { sinceMs: state.range.since, untilMs: state.range.until, mode: state.range.mode } : null,
    }).catch(function (error) {
      state.fdc3 = 'FDC3 execution broadcast failed: ' + (error.message || 'error');
    });
    if (op.traceId) {
      nai.raiseIntent('InspectExecutionChain', {
        type: 'nai.lattice.trace',
        traceId: op.traceId,
        id: { traceId: op.traceId },
        operationId: op.id,
      }).then(function () {
        state.fdc3 = 'FDC3: InspectExecutionChain resolved · ' + op.traceId.slice(0, 14);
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
      showTransientWarning('Time-range control was denied: ' + (error.message || 'error'));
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
    } else {
      state.localWindow = null;
    }
    renderTimeControl();
    scheduleLoad();
  }

  function pollStatus() {
    nai.status().then(function (status) {
      var previous = state.lastConnectionState;
      state.connection = { state: status.connection || 'unknown', cursor: status.cursor || 0 };
      state.lastConnectionState = state.connection.state;
      if (previous !== 'live' && state.connection.state === 'live') scheduleLoad();
      else renderConnection();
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
    $('refresh').addEventListener('click', function () { load(); });
    $('clear-focus').addEventListener('click', function () {
      state.focusedOperation = null;
      state.focusedTrace = null;
      state.focusedCacheField = null;
      state.modelFilter = null;
      scheduleRender();
    });
  }

  function onInit(info) {
    state.info = info;
    state.config = normalizeConfig(info.config);
    state.window = isRecord(info.investigation) ? info.investigation : state.window;
    state.connection = isRecord(info.connection) ? info.connection : state.connection;
    state.lastConnectionState = state.connection.state || 'unknown';
    if (isRecord(info.ticker)) {
      state.ticker = info.ticker;
      if (state.moduleTicker !== null) state.moduleTicker.setState(info.ticker);
    }
    state.fdc3 = 'FDC3: ' + (info.fdc3 && info.fdc3.intents ? info.fdc3.intents.length : 0) + ' intents';
    renderTimeControl();
    renderConnection();
    renderTicker();
    load();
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
      return;
    }
    if (context.type === 'nai.lusi.model') {
      state.modelFilter = typeof context.modelId === 'string' && context.modelId.length > 0 ? context.modelId : null;
      state.fdc3 = state.modelFilter ? 'FDC3: model filter ← ' + state.modelFilter : 'FDC3: model filter cleared';
      scheduleRender();
    }
  }

  function onIntent(intent, context) {
    if (!isRecord(context)) return;
    if (intent === 'InspectCache') {
      var field = typeof context.field === 'string' ? context.field : null;
      state.focusedCacheField = field;
      state.fdc3 = 'FDC3: InspectCache ← ' + (field || 'cache');
      scheduleRender();
      return;
    }
    if (intent === 'InspectExecutionChain') {
      var operationId = context.operationId;
      if (typeof operationId === 'string') {
        state.focusedOperation = operationId;
        scheduleRender();
      }
    }
  }

  function onConfig(config) {
    state.config = normalizeConfig(config);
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

  var moduleTickerHost = $('host-ticker');
  if (moduleTickerHost !== null && typeof NaiModuleTicker !== 'undefined') {
    state.moduleTicker = NaiModuleTicker.create(moduleTickerHost);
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
      showTransientWarning('Telemetry gap ' + gap.from + ' → ' + gap.to + '; reloading.');
      load();
    },
  });
  if (nai.ticker && typeof nai.ticker.onChange === 'function') {
    state.tickerSubscription = nai.ticker.onChange(applyTicker);
  }
})();


/*
 * NAI Lattice docking audit instrumentation.
 *
 * Injected before page scripts by the WebView2 harness (or by CDP
 * Page.addScriptToEvaluateOnNewDocument in browser acceptance). It records
 * real pointer gestures, frame cadence, long animation frames, extension iframe
 * mounts/unmounts, EventSource subscriptions and localStorage write latency.
 *
 * No product code is imported or modified. The audit only reads the live DOM
 * and performance timeline.
 */
(function () {
  'use strict';
  if (window.__naiDockAudit) return;

  var now = function () {
    return performance.now();
  };
  var MAX_FRAMES = 60000;
  var MAX_STORAGE = 800;
  var audit = {
    version: 1,
    startedAt: now(),
    frames: [],
    longFrames: [],
    iframe: { adds: 0, removes: 0, mounts: 0, unmounts: 0, moved: 0, genericAdds: 0, genericRemoves: 0 },
    eventSource: { opened: 0, closed: 0, active: 0 },
    storage: [],
    drag: emptyDrag(),
    lastMutationAt: null,
    current: null,
    errors: [],
  };

  function emptyDrag() {
    return {
      pointerId: null,
      target: null,
      pointerDownAt: null,
      previewAt: null,
      pointerUpAt: null,
      completionAt: null,
    };
  }

  window.__naiDockAudit = {
    version: 1,
    begin: begin,
    end: end,
    snapshot: snapshot,
    reset: reset,
    state: audit,
  };

  window.addEventListener('error', function (event) {
    try {
      recordError(event.error || event.message);
    } catch (_) {
      // Never let the audit listener break the page.
    }
  });
  window.addEventListener('unhandledrejection', function (event) {
    try {
      recordError(event.reason);
    } catch (_) {
      // Ignore.
    }
  });

  function recordError(error) {
    audit.errors.push(String(error && error.stack ? error.stack : error));
    if (audit.errors.length > 40) audit.errors.shift();
  }

  function nodeElement(node) {
    return node && node.nodeType === 1 ? node : null;
  }

  function containsExtensionFrame(node) {
    var element = nodeElement(node);
    if (!element) return 0;
    var count = element.matches && element.matches('iframe.extension-frame') ? 1 : 0;
    if (element.querySelectorAll) count += element.querySelectorAll('iframe.extension-frame').length;
    return count;
  }

  var seenFrames = typeof WeakSet === 'function' ? new WeakSet() : null;
  var pendingRemovedFrames = new Set();

  function collectExtensionFrames(node) {
    var element = nodeElement(node);
    if (!element) return [];
    var frames = [];
    if (element.matches && element.matches('iframe.extension-frame')) frames.push(element);
    if (element.querySelectorAll) {
      var nested = element.querySelectorAll('iframe.extension-frame');
      for (var i = 0; i < nested.length; i += 1) frames.push(nested[i]);
    }
    return frames;
  }

  function containsAnyIframe(node) {
    var element = nodeElement(node);
    if (!element) return 0;
    var count = element.matches && element.matches('iframe') ? 1 : 0;
    if (element.querySelectorAll) count += element.querySelectorAll('iframe').length;
    return count;
  }

  function markPreview() {
    if (audit.drag.pointerDownAt === null || audit.drag.previewAt !== null) return;
    audit.drag.previewAt = now();
  }

  function hasPreviewNode() {
    return !!document.querySelector(
      '.nai-drag-ghost, .dv-tab-dragging, .dv-tab--dragging, .dv-dragged, .dv-drop-target-selection, .dv-tab-group-chip--dragging, .dv-resize-container-dragging',
    );
  }

  function isInterestingTarget(target) {
    if (!(target instanceof Element)) return false;
    return (
      target.closest('.dv-tab') !== null ||
      target.closest('.dv-void-container') !== null ||
      target.closest('.catalog-row-main') !== null ||
      target.closest('.catalog-drag') !== null ||
      target.closest('.dv-floating-titlebar') !== null ||
      target.closest('.dv-sash') !== null
    );
  }

  function targetLabel(target) {
    if (!(target instanceof Element)) return null;
    var el = target.closest(
      '.dv-tab, .dv-void-container, .catalog-row-main, .catalog-drag, .dv-floating-titlebar, .dv-sash',
    );
    if (!el) return null;
    return {
      tag: el.tagName.toLowerCase(),
      cls: typeof el.className === 'string' ? el.className : '',
      text: (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 90),
    };
  }

  // ---- frame cadence -------------------------------------------------------
  var previousFrame = now();
  function frame(ts) {
    var delta = ts - previousFrame;
    if (delta > 0 && delta < 5000) {
      audit.frames.push({ t: ts, ms: delta });
      if (audit.frames.length > MAX_FRAMES) audit.frames.splice(0, audit.frames.length - MAX_FRAMES);
    }
    previousFrame = ts;
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  // ---- long animation frames ----------------------------------------------
  try {
    var loaf = new PerformanceObserver(function (list) {
      var entries = list.getEntries();
      for (var i = 0; i < entries.length; i += 1) {
        var entry = entries[i];
        audit.longFrames.push({
          t: entry.startTime,
          duration: entry.duration,
          blocking: typeof entry.blockingDuration === 'number' ? entry.blockingDuration : null,
          styleAndLayout:
            typeof entry.styleAndLayoutStart === 'number' ? entry.styleAndLayoutStart : null,
        });
        if (audit.longFrames.length > 2000) audit.longFrames.shift();
      }
    });
    loaf.observe({ type: 'long-animation-frame', buffered: true });
  } catch (error) {
    // LoAF is not available on every WebView2 runtime; frame cadence still
    // provides p50/p95/p99 and dropped-frame estimates.
    recordError(error);
  }

  // ---- EventSource subscription accounting --------------------------------
  try {
    var NativeEventSource = window.EventSource;
    if (typeof NativeEventSource === 'function') {
      var WrappedEventSource = function (url, config) {
        var source = new NativeEventSource(url, config);
        audit.eventSource.opened += 1;
        audit.eventSource.active += 1;
        var nativeClose = source.close.bind(source);
        var closed = false;
        source.close = function () {
          if (!closed) {
            closed = true;
            audit.eventSource.closed += 1;
            audit.eventSource.active = Math.max(0, audit.eventSource.active - 1);
          }
          return nativeClose();
        };
        return source;
      };
      WrappedEventSource.prototype = NativeEventSource.prototype;
      ['CONNECTING', 'OPEN', 'CLOSED'].forEach(function (key) {
        try {
          Object.defineProperty(WrappedEventSource, key, { value: NativeEventSource[key] });
        } catch (error) {
          // Ignore read-only constants; the wrapped type still constructs.
        }
      });
      window.EventSource = WrappedEventSource;
    }
  } catch (error) {
    recordError(error);
  }

  // ---- localStorage persistence latency -----------------------------------
  try {
    var nativeSetItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      var start = now();
      try {
        return nativeSetItem.call(this, key, value);
      } finally {
        var elapsed = now() - start;
        if (typeof key === 'string' && key.indexOf('nai.lattice.') === 0) {
          audit.storage.push({ t: start, ms: elapsed, key: key });
          if (audit.storage.length > MAX_STORAGE) audit.storage.shift();
        }
      }
    };
  } catch (error) {
    recordError(error);
  }

  // ---- DOM / drag observation ---------------------------------------------
  try {
    var observer = new MutationObserver(function (records) {
      var stamp = now();
      for (var i = 0; i < records.length; i += 1) {
        var record = records[i];
        if (record.type === 'attributes') {
          var attrTarget = nodeElement(record.target);
          if (attrTarget && attrTarget.matches && attrTarget.matches('.dv-tab, .dv-resize-container, .dv-drop-target-selection')) {
            audit.lastMutationAt = stamp;
            markPreview();
          }
          continue;
        }
        for (var j = 0; j < record.addedNodes.length; j += 1) {
          var added = record.addedNodes[j];
          var addedFrames = collectExtensionFrames(added);
          for (var f = 0; f < addedFrames.length; f += 1) {
            var frame = addedFrames[f];
            audit.iframe.adds += 1;
            if (seenFrames !== null && seenFrames.has(frame)) {
              // Re-attached existing element: a move, not a fresh mount.
            } else {
              if (seenFrames !== null) seenFrames.add(frame);
              audit.iframe.mounts += 1;
            }
          }
          var genericAdds = containsAnyIframe(added);
          if (genericAdds > 0) audit.iframe.genericAdds += genericAdds;
          if (nodeElement(added)) {
            audit.lastMutationAt = stamp;
            if (hasPreviewNode()) markPreview();
          }
        }
        for (var k = 0; k < record.removedNodes.length; k += 1) {
          var removed = record.removedNodes[k];
          var removedFrames = collectExtensionFrames(removed);
          for (var r = 0; r < removedFrames.length; r += 1) {
            audit.iframe.removes += 1;
            pendingRemovedFrames.add(removedFrames[r]);
          }
          var genericRemoves = containsAnyIframe(removed);
          if (genericRemoves > 0) audit.iframe.genericRemoves += genericRemoves;
          if (nodeElement(removed)) audit.lastMutationAt = stamp;
        }
      }
      if (pendingRemovedFrames.size > 0) {
        setTimeout(function () {
          pendingRemovedFrames.forEach(function (frame) {
            if (frame.isConnected) audit.iframe.moved += 1;
            else audit.iframe.unmounts += 1;
          });
          pendingRemovedFrames.clear();
        }, 0);
      }
    });
    observer.observe(document, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style'],
    });
  } catch (error) {
    recordError(error);
  }

  function onPointerDown(event) {
    if (!isInterestingTarget(event.target)) return;
    audit.drag = emptyDrag();
    audit.drag.pointerId = event.pointerId;
    audit.drag.target = targetLabel(event.target);
    audit.drag.pointerDownAt = now();
    audit.lastMutationAt = null;
  }

  function onPointerMove(event) {
    if (audit.drag.pointerDownAt === null || event.pointerId !== audit.drag.pointerId) return;
    if (hasPreviewNode()) markPreview();
  }

  function settleCompletion() {
    var drag = audit.drag;
    if (drag.pointerUpAt === null || drag.completionAt !== null) return;
    var last = audit.lastMutationAt === null ? drag.pointerUpAt : audit.lastMutationAt;
    var quietAt = now() - last;
    if (quietAt >= 90 || now() - drag.pointerUpAt >= 5000) {
      drag.completionAt = Math.max(drag.pointerUpAt, last);
      return;
    }
    setTimeout(settleCompletion, 30);
  }

  function onPointerUp(event) {
    if (audit.drag.pointerDownAt === null || event.pointerId !== audit.drag.pointerId) return;
    audit.drag.pointerUpAt = now();
    if (audit.drag.previewAt === null && hasPreviewNode()) markPreview();
    setTimeout(settleCompletion, 30);
  }

  function onPointerCancel(event) {
    if (audit.drag.pointerId !== null && event.pointerId !== audit.drag.pointerId) return;
    if (audit.drag.pointerDownAt !== null && audit.drag.pointerUpAt === null) {
      audit.drag.pointerUpAt = now();
      audit.drag.completionAt = now();
    }
  }

  window.addEventListener('pointerdown', onPointerDown, true);
  window.addEventListener('pointermove', onPointerMove, true);
  window.addEventListener('pointerup', onPointerUp, true);
  window.addEventListener('pointercancel', onPointerCancel, true);

  // ---- statistics ----------------------------------------------------------
  function percentile(sorted, fraction) {
    if (sorted.length === 0) return null;
    var index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1));
    return sorted[index];
  }

  function frameWindow(startTime) {
    var deltas = [];
    for (var i = 0; i < audit.frames.length; i += 1) {
      var entry = audit.frames[i];
      if (entry.t >= startTime) deltas.push(entry.ms);
    }
    return deltas;
  }

  function frameStatsFrom(deltas) {
    if (deltas.length === 0) {
      return {
        frameCount: 0,
        p50Ms: null,
        p95Ms: null,
        p99Ms: null,
        maxMs: null,
        refreshHz: null,
        droppedFrames: 0,
        droppedFramePct: 0,
      };
    }
    var sorted = deltas.slice().sort(function (a, b) {
      return a - b;
    });
    var median = percentile(sorted, 0.5) || 16.67;
    var dropped = 0;
    var droppedWeighted = 0;
    for (var i = 0; i < deltas.length; i += 1) {
      if (deltas[i] > median * 1.5) dropped += 1;
      droppedWeighted += Math.max(0, Math.round(deltas[i] / median) - 1);
    }
    return {
      frameCount: deltas.length,
      p50Ms: percentile(sorted, 0.5),
      p95Ms: percentile(sorted, 0.95),
      p99Ms: percentile(sorted, 0.99),
      maxMs: sorted[sorted.length - 1],
      refreshHz: 1000 / median,
      droppedFrames: dropped,
      droppedFramePct: (dropped / deltas.length) * 100,
      estimatedMissedFrames: droppedWeighted,
    };
  }

  function storageWindow(startIndex) {
    var entries = audit.storage.slice(startIndex);
    var durations = entries.map(function (entry) {
      return entry.ms;
    });
    durations.sort(function (a, b) {
      return a - b;
    });
    return {
      count: entries.length,
      maxMs: durations.length > 0 ? durations[durations.length - 1] : null,
      p95Ms: percentile(durations, 0.95),
      keys: entries.slice(-12).map(function (entry) {
        return { key: entry.key, ms: entry.ms };
      }),
    };
  }

  function begin(label) {
    var start = now();
    audit.current = {
      label: String(label || 'dock'),
      start: start,
      iframeAdds: audit.iframe.adds,
      iframeRemoves: audit.iframe.removes,
      iframeMounts: audit.iframe.mounts,
      iframeUnmounts: audit.iframe.unmounts,
      iframeMoved: audit.iframe.moved,
      genericAdds: audit.iframe.genericAdds,
      genericRemoves: audit.iframe.genericRemoves,
      esOpened: audit.eventSource.opened,
      esClosed: audit.eventSource.closed,
      storageIndex: audit.storage.length,
      errors0: audit.errors.length,
      dragGeneration: JSON.stringify(audit.drag),
    };
    audit.drag = emptyDrag();
    audit.lastMutationAt = null;
    try {
      performance.mark('nai-dock-begin:' + audit.current.label);
    } catch (error) {
      recordError(error);
    }
    return { ok: true, label: audit.current.label };
  }

  function end(label) {
    var current = audit.current;
    if (!current) {
      return { ok: false, reason: 'begin() was not called' };
    }
    var deltas = frameWindow(current.start);
    var longWindow = audit.longFrames.filter(function (entry) {
      return entry.t >= current.start;
    });
    var drag = audit.drag;
    var preview =
      drag.pointerDownAt !== null && drag.previewAt !== null ? drag.previewAt - drag.pointerDownAt : null;
    var upToComplete =
      drag.pointerUpAt !== null && drag.completionAt !== null ? drag.completionAt - drag.pointerUpAt : null;
    var downToComplete =
      drag.pointerDownAt !== null && drag.completionAt !== null ? drag.completionAt - drag.pointerDownAt : null;
    var result = {
      ok: true,
      label: label === undefined ? current.label : String(label),
      startedAt: current.start,
      endedAt: now(),
      frame: frameStatsFrom(deltas),
      longAnimationFrames: {
        count: longWindow.length,
        maxDurationMs: longWindow.reduce(function (max, entry) {
          return Math.max(max, entry.duration);
        }, 0),
        totalBlockingMs: longWindow.reduce(function (total, entry) {
          return total + (entry.blocking || 0);
        }, 0),
        entries: longWindow.slice(-8),
      },
      pointer: {
        target: drag.target,
        previewMs: preview,
        pointerUpToCompleteMs: upToComplete,
        pointerDownToCompleteMs: downToComplete,
        noLayoutMutation:
          drag.pointerDownAt !== null && drag.pointerUpAt !== null && drag.completionAt === drag.pointerUpAt,
      },
      extensionIframes: {
        current: document.querySelectorAll('iframe.extension-frame').length,
        added: audit.iframe.adds - current.iframeAdds,
        removed: audit.iframe.removes - current.iframeRemoves,
        mounts: audit.iframe.mounts - current.iframeMounts,
        widths: Array.from(document.querySelectorAll('iframe.extension-frame')).map(function (frame) {
          return Math.round(frame.getBoundingClientRect().width);
        }),
        unmounts: audit.iframe.unmounts - current.iframeUnmounts,
        moved: audit.iframe.moved - current.iframeMoved,
        genericAdded: audit.iframe.genericAdds - current.genericAdds,
        genericRemoved: audit.iframe.genericRemoves - current.genericRemoves,
      },
      telemetry: {
        opened: audit.eventSource.opened - current.esOpened,
        closed: audit.eventSource.closed - current.esClosed,
        active: audit.eventSource.active,
      },
      persistence: storageWindow(current.storageIndex),
      errors: audit.errors.slice(current.errors0),
    };
    try {
      performance.mark('nai-dock-end:' + result.label);
      performance.measure('nai-dock:' + result.label, 'nai-dock-begin:' + result.label, 'nai-dock-end:' + result.label);
    } catch (error) {
      recordError(error);
    }
    audit.current = null;
    return result;
  }

  function snapshot() {
    var deltas = frameWindow(audit.startedAt);
    var stats = frameStatsFrom(deltas);
    var rect = document.querySelector('.dv-dockview');
    var box = rect ? rect.getBoundingClientRect() : null;
    return {
      ok: true,
      environment: {
        userAgent: navigator.userAgent,
        webView2: !!(window.chrome && window.chrome.webview),
        devicePixelRatio: window.devicePixelRatio,
        viewport: { width: window.innerWidth, height: window.innerHeight },
        dock: box
          ? { x: box.x, y: box.y, width: box.width, height: box.height }
          : null,
        reducedMotion: !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches),
      },
      frame: stats,
      longAnimationFrames: {
        count: audit.longFrames.length,
        maxDurationMs: audit.longFrames.reduce(function (max, entry) {
          return Math.max(max, entry.duration);
        }, 0),
      },
      extensionIframes: {
        current: document.querySelectorAll('iframe.extension-frame').length,
        added: audit.iframe.adds,
        removed: audit.iframe.removes,
        mounts: audit.iframe.mounts,
        unmounts: audit.iframe.unmounts,
        moved: audit.iframe.moved,
      },
      telemetry: {
        opened: audit.eventSource.opened,
        closed: audit.eventSource.closed,
        active: audit.eventSource.active,
      },
      persistence: storageWindow(0),
      errors: audit.errors.slice(-8),
    };
  }

  function reset() {
    audit.current = null;
    audit.drag = emptyDrag();
    audit.lastMutationAt = null;
    return { ok: true };
  }
})();

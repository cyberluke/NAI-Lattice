/**
 * Module-side synchronized text ticker for sandboxed NAI extensions.
 *
 * This is presentation code inside the iframe, not the host TickerEngine. It
 * consumes only the public SDK state (config + phase reference) and reproduces
 * the host motion contract: const spatial velocity, reading/end pauses, global
 * epoch phase, interaction and reduced-motion suspension. It never touches the
 * parent DOM, parent storage or BroadcastChannel.
 */
(function (global) {
  'use strict';

  function create(container) {
    if (!container) return null;
    var viewport = container.querySelector('.host-ticker__viewport');
    var content = container.querySelector('.host-ticker__content');
    if (!viewport || !content) return null;

    var state = {
      text: content.textContent || '',
      distance: 0,
      x: 0,
      phase: null,
      config: null,
      paused: false,
      reduced: false,
      raf: 0,
      hover: false,
      focus: false,
      phaseOffset: 0,
      pauseAge: 0,
      interactionAge: 0,
      minOverflow: 8,
    };

    function age() {
      if (!state.phase) return 0;
      return Math.max(0, Date.now() - state.phase.epochWallMs - state.phaseOffset);
    }

    function measure() {
      var viewportWidth = viewport.clientWidth || 0;
      var contentWidth = content.scrollWidth || 0;
      state.distance = Math.max(0, contentWidth - viewportWidth);
      state.minOverflow = state.config && typeof state.config.minOverflowPx === 'number'
        ? state.config.minOverflowPx
        : 8;
      container.classList.toggle('is-overflow', state.distance >= state.minOverflow);
    }

    function apply() {
      content.style.transform = state.x > 0.05
        ? 'translate3d(' + (-state.x).toFixed(2) + 'px, 0, 0)'
        : '';
      container.classList.toggle('is-scrolling', state.x > 0.5);
    }

    function stop() {
      if (state.raf !== 0) global.cancelAnimationFrame(state.raf);
      state.raf = 0;
    }

    function tick() {
      state.raf = 0;
      if (!state.config || state.config.enabled === false || state.reduced || state.paused) {
        apply();
        return;
      }
      var interaction = state.hover || state.focus;
      if (state.config.mode === 'interaction') {
        if (!interaction) {
          state.x = 0;
          apply();
          return;
        }
      } else if (interaction) {
        apply();
        return;
      }
      if (state.distance < state.minOverflow) {
        state.x = 0;
        apply();
        return;
      }
      var velocity = state.config.velocityPxPerSecond || 24;
      var initial = Math.max(0, state.config.initialPauseMs || 0);
      var end = Math.max(0, state.config.endPauseMs || 0);
      var travel = (state.distance / Math.max(1, velocity)) * 1000;
      var cycle = initial + travel + end;
      if (cycle <= 0) {
        apply();
        return;
      }
      var phase = ((age() % cycle) + cycle) % cycle;
      var x = 0;
      if (phase >= initial && phase < initial + travel) {
        x = ((phase - initial) / 1000) * velocity;
      } else if (phase >= initial + travel) {
        x = state.distance;
      }
      state.x = Math.max(0, Math.min(state.distance, x));
      apply();
      state.raf = global.requestAnimationFrame(tick);
    }

    function start() {
      measure();
      if (state.raf !== 0) return;
      if (!state.phase || !state.config || state.config.enabled === false || state.reduced || state.paused) {
        apply();
        return;
      }
      var interaction = state.hover || state.focus;
      if (state.config.mode === 'interaction') {
        if (!interaction) {
          state.x = 0;
          apply();
          return;
        }
      } else if (interaction) {
        return;
      }
      if (state.distance < state.minOverflow) {
        apply();
        return;
      }
      state.raf = global.requestAnimationFrame(tick);
    }

    function setState(next) {
      if (!next || typeof next !== 'object') return;
      var previousEpoch = state.phase && typeof state.phase.epochWallMs === 'number'
        ? state.phase.epochWallMs
        : null;
      var wasPaused = state.paused;
      if (wasPaused && next.paused === false) {
        state.phaseOffset += Math.max(0, age() - state.pauseAge);
      }
      if (!wasPaused && next.paused === true) {
        state.pauseAge = age();
      }
      state.phase = next.phase && typeof next.phase.epochWallMs === 'number' ? next.phase : null;
      state.config = next.config && typeof next.config === 'object' ? next.config : null;
      state.paused = next.paused === true;
      state.reduced = next.reducedMotion === true || (state.config && state.config.reducedMotion === 'on');
      if (previousEpoch !== null && (!state.phase || state.phase.epochWallMs !== previousEpoch)) {
        state.phaseOffset = 0;
      }
      if (state.paused || state.reduced) {
        stop();
        if (state.reduced || !state.config || state.config.enabled === false) {
          state.x = 0;
        }
        apply();
        return;
      }
      start();
    }

    function setText(value) {
      var next = String(value === undefined || value === null ? '' : value);
      if (next === state.text) return;
      state.text = next;
      content.textContent = next;
      container.title = next;
      measure();
      start();
    }

    function enterInteraction(kind) {
      var was = state.hover || state.focus;
      if (!was) state.interactionAge = age();
      if (kind === 'hover') state.hover = true;
      else state.focus = true;
      if (state.config && state.config.mode === 'interaction') {
        start();
        return;
      }
      stop();
      apply();
    }

    function leaveInteraction(kind) {
      if (kind === 'hover') state.hover = false;
      else state.focus = false;
      if (state.hover || state.focus) return;
      if (state.config && state.config.mode !== 'interaction') {
        state.phaseOffset += Math.max(0, age() - state.interactionAge);
      }
      start();
    }

    container.addEventListener('pointerenter', function () {
      enterInteraction('hover');
    });
    container.addEventListener('pointerleave', function () {
      leaveInteraction('hover');
    });
    container.addEventListener('focusin', function () {
      enterInteraction('focus');
    });
    container.addEventListener('focusout', function () {
      leaveInteraction('focus');
    });
    global.addEventListener('resize', function () {
      measure();
      start();
    });
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) {
        stop();
      } else {
        start();
      }
    });

    container.title = state.text;
    measure();
    return { setText: setText, setState: setState, measure: measure };
  }

  global.NaiModuleTicker = { create: create };
})(window);

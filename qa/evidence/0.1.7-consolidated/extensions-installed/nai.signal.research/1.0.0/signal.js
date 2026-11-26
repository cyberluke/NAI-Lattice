/* NAI SIGNAL module runtime.
 *
 * Runs inside the sandboxed `nai.module.v1` frame. It has no network, no token
 * and no direct remote fetch: every remote operation is a typed bridge call to
 * the native Lattice host. The released peer-mesh renderer (Three.js Mahjong)
 * is loaded from the host's SHA-256-pinned renderer namespace when the module
 * declares `signal.render`.
 */
(function () {
  'use strict';

  var VIEW = window.NAI_SIGNAL_VIEW || 'newswire';
  var SIGNAL_SCHEMA_VERSION = 1;

  var VIEW_META = {
    newswire: {
      title: 'SIGNAL Newswire',
      eyebrow: 'REMOTE INTELLIGENCE · NEWS',
      subtitle: 'Instrument-linked news with remote NAI SIGNAL translation and original-language provenance.',
    },
    research: {
      title: 'SIGNAL Research',
      eyebrow: 'REMOTE INTELLIGENCE · RESEARCH',
      subtitle: 'Peer-mesh research surface from the released NAI SIGNAL renderer.',
    },
    'peer-mesh': {
      title: 'SIGNAL Peer Mesh',
      eyebrow: 'REMOTE INTELLIGENCE · MAHJONG',
      subtitle: 'The released Three.js Mahjong field: topology, hover reveal and evidence dossier.',
    },
    connections: {
      title: 'SIGNAL Connections',
      eyebrow: 'REMOTE INTELLIGENCE · RELATIONSHIPS',
      subtitle: 'Named relationships and cautions from the SIGNAL peer-mesh service.',
    },
    momentum: {
      title: 'SIGNAL Momentum',
      eyebrow: 'REMOTE INTELLIGENCE · TRENDS',
      subtitle: 'Trend momentum and optional signed analytics. Missing analytics is reported, never invented.',
    },
    dossier: {
      title: 'SIGNAL Dossier',
      eyebrow: 'REMOTE INTELLIGENCE · EVIDENCE',
      subtitle: 'Relationship and document evidence, pinned independently of the live instrument.',
    },
    media: {
      title: 'SIGNAL Media',
      eyebrow: 'REMOTE INTELLIGENCE · MEDIA',
      subtitle: 'Video and image references returned by NAI SIGNAL. Links open outside the sandbox.',
    },
  };

  var state = {
    info: null,
    config: {},
    lang: 'en',
    instrument: null,
    organization: null,
    query: '',
    pinned: null,
    status: null,
    loading: false,
    error: null,
    data: null,
    search: null,
    focus: null,
    showOriginal: {},
    requestToken: 0,
    renderer: null,
    lastEndpoint: null,
    lastMeta: null,
  };

  var nai = NaiModule.create({
    onInit: onInit,
    onContext: onContext,
    onIntent: onIntent,
    onConfig: onConfig,
    onDispose: onDispose,
  });

  var head = document.getElementById('signal-head');
  var toolbar = document.getElementById('signal-toolbar');
  var body = document.getElementById('signal-body');
  var foot = document.getElementById('signal-foot');

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function button(label, handler, cls) {
    var node = el('button', cls || 'signal-btn', label);
    node.type = 'button';
    node.addEventListener('click', handler);
    return node;
  }

  function clear(node) {
    if (node) node.replaceChildren();
  }

  function safeObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function trimmed(value, max) {
    return typeof value === 'string' ? value.trim().slice(0, max || 1000) : '';
  }

  function fmtTime(ms) {
    if (typeof ms !== 'number' || !isFinite(ms)) return '—';
    try {
      return new Intl.DateTimeFormat(undefined, {
        month: 'short',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      }).format(new Date(ms));
    } catch {
      return new Date(ms).toISOString();
    }
  }

  function parseDateMs(raw) {
    if (typeof raw !== 'string' || raw.trim().length === 0) return null;
    var ms = Date.parse(raw);
    return isFinite(ms) ? ms : null;
  }

  function readInstrument(context) {
    if (!safeObject(context)) return null;
    var ticker = '';
    if (safeObject(context.id) && typeof context.id.ticker === 'string') ticker = context.id.ticker;
    if (!ticker && typeof context.ticker === 'string') ticker = context.ticker;
    ticker = trimmed(ticker, 40).toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9._-]{0,31}$/.test(ticker)) return null;
    return { ticker: ticker, name: trimmed(context.name, 200) || null };
  }

  function instrumentQuery() {
    if (state.instrument === null) return state.query;
    return [state.instrument.ticker, state.instrument.name || ''].filter(function (part) {
      return part && part.trim().length > 0;
    }).join(' ');
  }

  function setQueryFromInstrument() {
    if (state.query.length === 0) {
      state.query = state.instrument === null ? '' : instrumentQuery();
      renderToolbar();
    }
  }

  function statusTone() {
    if (state.status === null) return 'offline';
    if (state.status.available === false) return 'offline';
    if (state.lastMeta && state.lastMeta.stale) return 'stale';
    return 'live';
  }

  function statusLabel() {
    var tone = statusTone();
    if (tone === 'live') return 'NAI SIGNAL · LIVE';
    if (tone === 'stale') return 'NAI SIGNAL · STALE';
    return 'NAI SIGNAL · OFFLINE';
  }

  function renderHead() {
    if (!head) return;
    clear(head);
    var meta = VIEW_META[VIEW] || VIEW_META.newswire;
    var title = el('div', 'signal-head__title');
    title.appendChild(el('span', 'signal-eyebrow', meta.eyebrow));
    var h = el('h1', '', meta.title + (state.instrument ? ' · ' + state.instrument.ticker : ''));
    title.appendChild(h);
    title.appendChild(el('p', 'signal-subtle', meta.subtitle));
    head.appendChild(title);

    var aside = el('div', 'signal-head__meta');
    aside.appendChild(el('span', 'signal-chip signal-chip--' + statusTone(), statusLabel()));
    if (state.organization !== null) {
      aside.appendChild(el('span', 'signal-chip', trimmed(state.organization, 40)));
    }
    if (state.pinned !== null) {
      aside.appendChild(el('span', 'signal-chip signal-chip--stale', 'PINNED'));
    }
    head.appendChild(aside);
  }

  function renderToolbar() {
    if (!toolbar) return;
    clear(toolbar);
    var input = el('input', 'signal-search');
    input.type = 'text';
    input.placeholder = state.instrument ? 'Search within ' + state.instrument.ticker : 'Search NAI SIGNAL';
    input.value = state.query;
    input.setAttribute('aria-label', 'SIGNAL query');
    input.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') {
        state.query = trimmed(input.value, 600);
        void load();
      }
    });
    toolbar.appendChild(input);
    toolbar.appendChild(
      button('RUN', function () {
        state.query = trimmed(input.value, 600);
        void load();
      }, 'signal-btn signal-btn--primary'),
    );
    var lang = el('div', 'signal-lang');
    ['cs', 'en'].forEach(function (code) {
      var b = el('button', state.lang === code ? 'active' : '', code.toUpperCase());
      b.type = 'button';
      b.setAttribute('aria-pressed', state.lang === code ? 'true' : 'false');
      b.addEventListener('click', function () {
        if (state.lang === code) return;
        state.lang = code;
        saveConfig();
        renderToolbar();
        updateStatusChip();
        void load();
      });
      lang.appendChild(b);
    });
    toolbar.appendChild(lang);
    if (VIEW === 'peer-mesh' || VIEW === 'research' || VIEW === 'dossier') {
      toolbar.appendChild(
        button('PIN INVESTIGATION', function () {
          pinRendererInvestigation();
        }, 'signal-btn signal-btn--primary'),
      );
    }
    if (state.pinned !== null) {
      toolbar.appendChild(
        button('RETURN TO LIVE', function () {
          state.pinned = null;
          saveConfig();
          renderHead();
          renderToolbar();
          renderPinnedOrLive();
        }, 'signal-btn signal-btn--danger'),
      );
    }
  }

  function updateStatusChip() {
    renderHead();
  }

  function renderFoot() {
    if (!foot) return;
    clear(foot);
    var left = 'Remote service: NAI SIGNAL. Lattice records host evidence only; the sandbox has no network.';
    if (state.pinned !== null) left = 'Pinned investigation is retained independently of the live instrument selection.';
    foot.appendChild(el('span', '', left));
    foot.appendChild(
      el(
        'span',
        'signal-foot__mono',
        (VIEW + ' · ' + state.lang.toUpperCase() + ' · ' + (state.lastEndpoint || 'idle')).toUpperCase(),
      ),
    );
  }

  function setLoading(message) {
    state.loading = true;
    state.error = null;
    clear(body);
    var wrap = el('div', 'signal-empty');
    wrap.appendChild(el('div', 'signal-spinner'));
    wrap.appendChild(el('span', '', message || 'requesting NAI SIGNAL…'));
    body.appendChild(wrap);
  }

  function setError(message) {
    state.loading = false;
    state.error = message;
    body.classList.remove('signal-body--flush');
    clear(body);
    var wrap = el('div', 'signal-error');
    wrap.appendChild(el('strong', '', 'NAI SIGNAL unavailable'));
    wrap.appendChild(el('span', '', message));
    body.appendChild(wrap);
  }

  function staleBanner() {
    if (!state.lastMeta || !state.lastMeta.stale) return null;
    var banner = el('div', 'signal-banner');
    banner.appendChild(
      el('span', '', 'The remote service is unavailable. Showing the last verified host cache — stale, not fresh.'),
    );
    banner.appendChild(el('span', 'signal-foot__mono', 'STALE'));
    return banner;
  }

  function pinnedBanner() {
    if (state.pinned === null) return null;
    var banner = el('div', 'signal-banner signal-banner--info');
    banner.appendChild(
      el('span', '', 'Pinned investigation retained. The live instrument selection can change without overwriting it.'),
    );
    banner.appendChild(button('RETURN TO LIVE', function () {
      state.pinned = null;
      saveConfig();
      renderHead();
      renderToolbar();
      renderPinnedOrLive();
    }, 'signal-btn'));
    return banner;
  }

  function applyMeta(meta, endpoint) {
    state.lastMeta = meta || null;
    state.lastEndpoint = endpoint || null;
    renderHead();
    renderFoot();
  }

  function parsePinned(raw) {
    if (typeof raw !== 'string' || raw.length === 0) return null;
    try {
      var parsed = JSON.parse(raw);
      if (!safeObject(parsed) || typeof parsed.kind !== 'string') return null;
      return parsed;
    } catch {
      return null;
    }
  }

  function serializePinned(pinned) {
    var compact = {
      kind: pinned.kind,
      title: trimmed(pinned.title, 300),
      query: trimmed(pinned.query, 600),
      snapshotId: trimmed(pinned.snapshotId, 64) || null,
      relationId: trimmed(pinned.relationId, 200) || null,
      documentId: trimmed(pinned.documentId, 200) || null,
      labels: Array.isArray(pinned.labels) ? pinned.labels.slice(0, 8).map(function (label) { return trimmed(label, 120); }) : [],
      text: trimmed(pinned.text, 1200),
      url: trimmed(pinned.url, 2048) || null,
      at: new Date().toISOString(),
    };
    var encoded = JSON.stringify(compact);
    return encoded.length <= 11000 ? encoded : JSON.stringify({ kind: compact.kind, title: compact.title, query: compact.query, at: compact.at });
  }

  function saveConfig() {
    if (!state.info || !state.info.capabilities || state.info.capabilities.indexOf('workspace.config') < 0) return;
    nai.saveConfig({
      language: state.lang,
      query: state.query,
      pinned: state.pinned === null ? '' : serializePinned(state.pinned),
    }).catch(function () {
      // A config write failure must not break the module.
    });
  }

  function onInit(info) {
    state.info = info;
    state.config = safeObject(info.config) ? info.config : {};
    state.lang = state.config.language === 'cs' ? 'cs' : 'en';
    state.query = trimmed(state.config.query, 600);
    state.pinned = parsePinned(state.config.pinned);
    var contexts = safeObject(info.fdc3) && safeObject(info.fdc3.currentContexts) ? info.fdc3.currentContexts : {};
    if (contexts['fdc3.instrument']) {
      var instrument = readInstrument(contexts['fdc3.instrument']);
      if (instrument) state.instrument = instrument;
    }
    if (contexts['fdc3.organization'] && typeof contexts['fdc3.organization'].name === 'string') {
      state.organization = trimmed(contexts['fdc3.organization'].name, 200);
    }
    if (contexts['nai.signal.dossier']) state.focus = contexts['nai.signal.dossier'];
    if (contexts['nai.signal.relationship']) state.focus = contexts['nai.signal.relationship'];
    if (contexts['nai.signal.document']) state.focus = contexts['nai.signal.document'];
    setQueryFromInstrument();
    renderHead();
    renderToolbar();
    renderFoot();
    void refreshStatus();
    renderPinnedOrLive();
    if (typeof nai.reportState === 'function') nai.reportState('ready', 'SIGNAL module initialized');
  }

  function onConfig(config) {
    state.config = safeObject(config) ? config : {};
    var nextLang = state.config.language === 'cs' ? 'cs' : 'en';
    var languageChanged = nextLang !== state.lang;
    state.lang = nextLang;
    state.query = trimmed(state.config.query, 600) || state.query;
    var pinned = parsePinned(state.config.pinned);
    if (pinned !== null) state.pinned = pinned;
    renderHead();
    renderToolbar();
    renderFoot();
    if (languageChanged) void load();
  }

  function onContext(context) {
    if (!safeObject(context)) return;
    if (context.type === 'fdc3.instrument') {
      var instrument = readInstrument(context);
      if (instrument !== null) {
        state.instrument = instrument;
        // A standard instrument selection is the live query for linked SIGNAL
        // modules. Pinned investigations remain pinned and are not reloaded.
        state.query = instrumentQuery();
        renderHead();
        renderToolbar();
        if (state.pinned === null) void load();
      }
      return;
    }
    if (context.type === 'fdc3.organization' && typeof context.name === 'string') {
      state.organization = trimmed(context.name, 200);
      renderHead();
      return;
    }
    if (
      context.type === 'nai.signal.dossier' ||
      context.type === 'nai.signal.relationship' ||
      context.type === 'nai.signal.document' ||
      context.type === 'nai.signal.research'
    ) {
      state.focus = context;
      if (VIEW === 'dossier' || VIEW === 'research' || VIEW === 'peer-mesh') {
        renderPinnedOrLive();
      }
    }
  }

  function onIntent(intent, context) {
    if (intent === 'ViewNews') {
      if (safeObject(context) && context.type === 'fdc3.instrument') {
        onContext(context);
        return;
      }
      if (safeObject(context) && typeof context.name === 'string' && context.name.trim().length > 0) {
        state.organization = trimmed(context.name, 200);
        state.query = state.organization;
        renderToolbar();
        renderPinnedOrLive();
        return;
      }
    }
    if (
      intent === 'ViewSignalDossier' ||
      intent === 'ViewSignalRelationship' ||
      intent === 'ViewSignalResearch' ||
      intent === 'ViewSignalMedia'
    ) {
      if (safeObject(context)) state.focus = context;
      if (safeObject(context) && typeof context.query === 'string' && context.query.trim().length > 0) {
        state.query = trimmed(context.query, 600);
        renderToolbar();
      }
      renderPinnedOrLive();
    }
  }

  async function refreshStatus() {
    try {
      state.status = await nai.signal.status();
    } catch (error) {
      state.status = { available: false, error: error && error.message ? error.message : 'status failed' };
    }
    renderHead();
    renderFoot();
  }

  function renderPinnedOrLive() {
    if (state.pinned !== null) {
      if (VIEW === 'peer-mesh' || VIEW === 'research' || VIEW === 'dossier') {
        void mountRenderer();
      } else {
        renderPinned();
      }
      return;
    }
    void load();
  }

  function renderPinned() {
    state.loading = false;
    clear(body);
    var banner = pinnedBanner();
    if (banner) body.appendChild(banner);
    var card = el('section', 'signal-card');
    card.appendChild(el('span', 'signal-eyebrow', 'PINNED ' + String(state.pinned.kind || '').toUpperCase()));
    card.appendChild(el('h2', 'signal-finding__labels', state.pinned.title || state.pinned.query || 'Pinned investigation'));
    if (state.pinned.query) card.appendChild(el('p', 'signal-card__meta', 'QUERY · ' + state.pinned.query));
    if (state.pinned.labels && state.pinned.labels.length) {
      var labels = el('p', 'signal-card__meta', state.pinned.labels.join(' × '));
      card.appendChild(labels);
    }
    if (state.pinned.text) card.appendChild(el('p', 'signal-card__text', state.pinned.text));
    var meta = el('div', 'signal-card__meta');
    if (state.pinned.snapshotId) meta.appendChild(el('span', 'signal-tag', 'SNAPSHOT ' + state.pinned.snapshotId.slice(0, 12)));
    if (state.pinned.relationId) meta.appendChild(el('span', 'signal-tag', 'RELATION ' + state.pinned.relationId));
    if (state.pinned.documentId) meta.appendChild(el('span', 'signal-tag', 'DOCUMENT ' + state.pinned.documentId.slice(0, 12)));
    if (state.pinned.at) meta.appendChild(el('span', 'signal-tag', 'PINNED ' + state.pinned.at));
    card.appendChild(meta);
    body.appendChild(card);
    body.appendChild(
      el(
        'p',
        'signal-empty',
        'This is a user-pinned snapshot. Use RETURN TO LIVE to resume the current instrument investigation.',
      ),
    );
    renderFoot();
  }

  async function load() {
    if (VIEW === 'peer-mesh' || VIEW === 'research' || VIEW === 'dossier') {
      await mountRenderer();
      return;
    }
    state.requestToken += 1;
    var token = state.requestToken;
    var query = trimmed(state.query, 600);
    if (query.length === 0 && state.instrument !== null) query = instrumentQuery();
    if (query.length === 0) {
      setError('Select an instrument or enter a SIGNAL query.');
      return;
    }
    setLoading();
    var investigationId = state.instrument ? 'markets:' + state.instrument.ticker : 'signal:workspace';
    try {
      if (VIEW === 'newswire') {
        var summary = await nai.signal.search(query, {
          language: state.lang,
          key: 'live-search',
          maxEvents: 360,
          investigationId: investigationId,
        });
        if (token !== state.requestToken || summary.cancelled) return;
        state.search = summary;
        state.data = null;
        applyMeta(summary.meta, 'search/stream');
        if (!summary.ok) {
          setError(summary.error || 'NAI SIGNAL Newswire is unavailable.');
          return;
        }
        renderNewswire(summary);
        return;
      }
      if (VIEW === 'connections') {
        var connections = await nai.signal.request('mesh/connections', {
          q: query,
          lang: state.lang,
          presentation: 'connections-default/1',
        }, {
          key: 'live-connections',
          investigationId: investigationId,
          timeoutMs: 60000,
        });
        if (token !== state.requestToken) return;
        state.data = connections.data;
        applyMeta(connections.meta, 'mesh/connections');
        renderConnections(connections.data);
        return;
      }
      if (VIEW === 'momentum') {
        var trendsResult = await nai.signal.request('trends', {}, {
          key: 'live-trends',
          investigationId: investigationId,
        });
        if (token !== state.requestToken) return;
        state.data = trendsResult.data;
        applyMeta(trendsResult.meta, 'trends');
        var analytics = null;
        try {
          var connectionsResult = await nai.signal.request('mesh/connections', {
            q: query,
            lang: state.lang,
            presentation: 'connections-default/1',
          }, {
            key: 'live-momentum-mesh',
            investigationId: investigationId,
            timeoutMs: 60000,
          });
          if (safeObject(connectionsResult.data) && connectionsResult.data.snapshotId) {
            analytics = await nai.signal.request('mesh/analytics', {
              q: query,
              lang: state.lang,
              snapshot: connectionsResult.data.snapshotId,
            }, {
              key: 'live-momentum-analytics',
              investigationId: investigationId,
            });
          }
        } catch {
          analytics = null;
        }
        if (token !== state.requestToken) return;
        renderMomentum(trendsResult.data, analytics ? analytics.data : null);
        return;
      }
      if (VIEW === 'media') {
        var mediaSummary = await nai.signal.search(query, {
          language: state.lang,
          key: 'live-media',
          maxEvents: 360,
          investigationId: investigationId,
        });
        if (token !== state.requestToken || mediaSummary.cancelled) return;
        state.search = mediaSummary;
        applyMeta(mediaSummary.meta, 'search/stream');
        if (!mediaSummary.ok) {
          setError(mediaSummary.error || 'NAI SIGNAL Media is unavailable.');
          return;
        }
        renderMedia(mediaSummary);
        return;
      }
      setError('Unsupported SIGNAL module view.');
    } catch (error) {
      if (token !== state.requestToken) return;
      setError(error && error.message ? error.message : 'NAI SIGNAL request failed.');
    }
  }

  function newsItems(summary) {
    var module = summary.modules && summary.modules.news;
    var raw = Array.isArray(module) ? module : safeObject(module) && Array.isArray(module.items) ? module.items : [];
    return raw;
  }

  function renderNewswire(summary) {
    state.loading = false;
    clear(body);
    var stale = staleBanner();
    if (stale) body.appendChild(stale);
    var rows = newsItems(summary);
    if (rows.length === 0) {
      body.appendChild(el('div', 'signal-empty', 'NAI SIGNAL returned no news items for this query.'));
      renderFoot();
      return;
    }
    var translations = summary.translations && summary.translations.news ? summary.translations.news : {};
    var list = el('ul', 'signal-list');
    rows.slice(0, 40).forEach(function (item, index) {
      if (!safeObject(item)) return;
      var url = trimmed(item.url, 2048);
      var originalTitle = trimmed(item.title, 500);
      if (originalTitle.length === 0) return;
      var translation = url.length > 0 ? translations[url] : null;
      var translatedTitle = translation && typeof translation.title === 'string' ? translation.title : '';
      var translatedSummary = translation && typeof translation.content === 'string' ? translation.content : '';
      var originalSummary = trimmed(item.summary, 2000);
      var translated = translatedTitle.length > 0 || translatedSummary.length > 0;
      var key = url || originalTitle;
      var card = el('li', 'signal-card');
      var headRow = el('div', 'signal-card__head');
      if (url.length > 0) {
        var link = el('a', 'signal-card__title', translatedTitle || originalTitle);
        link.href = url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.title = (translatedTitle || originalTitle) + ' (opens externally)';
        headRow.appendChild(link);
      } else {
        headRow.appendChild(el('span', 'signal-card__title', translatedTitle || originalTitle));
      }
      headRow.appendChild(el('span', 'signal-card__meta', fmtTime(parseDateMs(item.published))));
      card.appendChild(headRow);
      var meta = el('div', 'signal-card__meta');
      meta.appendChild(el('span', 'signal-card__source', trimmed(item.source, 200) || 'NAI SIGNAL'));
      if (translated) meta.appendChild(el('span', 'signal-tag signal-tag--accent', 'TRANSLATED · ' + state.lang.toUpperCase()));
      if (trimmed(item.published, 80)) meta.appendChild(el('span', '', trimmed(item.published, 80)));
      card.appendChild(meta);
      var showOriginal = state.showOriginal[key] === true;
      var text = showOriginal ? originalSummary : translatedSummary || originalSummary;
      if (text) {
        card.appendChild(
          el('p', 'signal-card__text' + (showOriginal ? ' signal-card__text--original' : ''), text),
        );
      }
      var actions = el('div', 'signal-card__actions');
      if (translated) {
        actions.appendChild(
          button(showOriginal ? 'SHOW TRANSLATION' : 'SHOW ORIGINAL', function () {
            state.showOriginal[key] = !showOriginal;
            renderNewswire(summary);
          }, 'signal-btn'),
        );
      }
      actions.appendChild(
        button('PIN EVIDENCE', function () {
          void pinEvidence({
            kind: 'article',
            title: translatedTitle || originalTitle,
            query: state.query,
            url: url || null,
            labels: [trimmed(item.source, 120) || 'NAI SIGNAL'],
            text: translatedSummary || originalSummary,
            payload: {
              title: originalTitle,
              translatedTitle: translatedTitle || null,
              source: trimmed(item.source, 200),
              published: trimmed(item.published, 80),
              language: state.lang,
              translated: translated,
            },
          });
        }, 'signal-btn signal-btn--primary'),
      );
      card.appendChild(actions);
      list.appendChild(card);
    });
    body.appendChild(list);
    renderFoot();
  }

  function connectionsFindings(data) {
    if (!safeObject(data)) return [];
    return Array.isArray(data.findings) ? data.findings : [];
  }

  function renderConnections(data) {
    state.loading = false;
    clear(body);
    var stale = staleBanner();
    if (stale) body.appendChild(stale);
    var findings = connectionsFindings(data);
    if (findings.length === 0) {
      body.appendChild(el('div', 'signal-empty', 'No relationship findings were returned for this query.'));
      renderFoot();
      return;
    }
    var list = el('ul', 'signal-list');
    findings.forEach(function (finding) {
      if (!safeObject(finding)) return;
      var labels = Array.isArray(finding.labels) ? finding.labels.map(function (label) { return trimmed(label, 120); }) : [];
      var card = el('li', 'signal-card');
      card.appendChild(el('p', 'signal-finding__labels', labels.length > 0 ? labels.join(' × ') : trimmed(finding.heading, 200)));
      var meta = el('div', 'signal-card__meta');
      meta.appendChild(el('span', 'signal-tag', trimmed(finding.kind, 40) || 'relation'));
      meta.appendChild(el('span', 'signal-tag', trimmed(finding.strength, 80) || 'strength unknown'));
      meta.appendChild(el('span', 'signal-tag', trimmed(finding.scope, 80) || 'scope unknown'));
      if (safeObject(finding.technical) && typeof finding.technical.n === 'number') {
        meta.appendChild(el('span', 'signal-tag', 'n=' + finding.technical.n));
      }
      card.appendChild(meta);
      if (typeof finding.text === 'string' && finding.text.length > 0) {
        card.appendChild(el('p', 'signal-finding__text', trimmed(finding.text, 1200)));
      }
      if (typeof finding.caution === 'string' && finding.caution.length > 0) {
        card.appendChild(el('p', 'signal-finding__caution', trimmed(finding.caution, 800)));
      }
      var reference = safeObject(finding.reference) ? finding.reference : {};
      var actions = el('div', 'signal-card__actions');
      actions.appendChild(
        button('OPEN DOSSIER', function () {
          var context = {
            type: 'nai.signal.relationship',
            schemaVersion: SIGNAL_SCHEMA_VERSION,
            query: state.query,
            snapshotId: trimmed(reference.snapshotId || (safeObject(data) ? data.snapshotId : ''), 64) || null,
            relationId: trimmed(reference.relationId, 200) || null,
            labels: labels,
            findingId: trimmed(finding.id, 200) || null,
            text: trimmed(finding.text, 1200) || null,
            sourceApp: 'nai.signal.connections',
          };
          nai.broadcast(context).catch(function () {});
          nai.raiseIntent('ViewSignalDossier', context).catch(function (error) {
            state.error = error && error.message ? error.message : 'dossier intent is unavailable';
            renderFoot();
          });
        }, 'signal-btn signal-btn--primary'),
      );
      actions.appendChild(
        button('PIN RELATION', function () {
          void pinEvidence({
            kind: 'relation',
            title: labels.join(' × ') || trimmed(finding.heading, 200) || 'SIGNAL relationship',
            query: state.query,
            snapshotId: trimmed(reference.snapshotId || (safeObject(data) ? data.snapshotId : ''), 64) || null,
            relationId: trimmed(reference.relationId, 200) || null,
            labels: labels,
            text: trimmed(finding.text, 1200) || null,
          });
        }, 'signal-btn'),
      );
      card.appendChild(actions);
      list.appendChild(card);
    });
    body.appendChild(list);
    renderFoot();
  }

  function trendRows(data) {
    if (!safeObject(data)) return [];
    var rows = [];
    ['ai', 'cz'].forEach(function (key) {
      if (!Array.isArray(data[key])) return;
      data[key].forEach(function (item) {
        if (safeObject(item)) rows.push(item);
      });
    });
    return rows.slice(0, 30);
  }

  function renderMomentum(data, analytics) {
    state.loading = false;
    clear(body);
    var stale = staleBanner();
    if (stale) body.appendChild(stale);
    var rows = trendRows(data);
    if (rows.length === 0) {
      body.appendChild(el('div', 'signal-empty', 'No trend rows were returned by NAI SIGNAL.'));
    } else {
      var list = el('ul', 'signal-list');
      rows.forEach(function (row) {
        var item = el('li', 'signal-trend');
        item.appendChild(el('span', 'signal-trend__title', trimmed(row.t, 300) || 'untitled trend'));
        var score = safeObject(row.viral) && typeof row.viral.score === 'number' ? row.viral.score : null;
        item.appendChild(el('span', 'signal-trend__score', score === null ? '—' : String(score)));
        var meta = el('div', 'signal-trend__meta');
        if (row.traffic) meta.appendChild(el('span', '', trimmed(row.traffic, 120)));
        if (typeof row.ageH === 'number') meta.appendChild(el('span', '', row.ageH.toFixed(1) + 'h'));
        if (safeObject(row.mom) && typeof row.mom.rel === 'number') {
          meta.appendChild(el('span', '', (row.mom.rel > 0 ? '+' : '') + row.mom.rel.toFixed(1) + '%'));
        }
        item.appendChild(meta);
        if (score !== null) {
          var bar = el('div', 'signal-bar');
          var fill = el('span');
          fill.style.width = Math.max(0, Math.min(100, score)) + '%';
          bar.appendChild(fill);
          item.appendChild(bar);
        }
        list.appendChild(item);
      });
      body.appendChild(list);
    }
    body.appendChild(renderAnalytics(analytics));
    renderFoot();
  }

  function renderAnalytics(analytics) {
    var section = el('section', 'signal-card');
    section.appendChild(el('span', 'signal-eyebrow', 'SIGNED ANALYTICS · OPTIONAL SIDECAR'));
    if (!safeObject(analytics)) {
      section.appendChild(el('p', 'signal-finding__caution', 'No analytics snapshot was available for this query. No causal claim is made.'));
      return section;
    }
    if (analytics.available === false) {
      section.appendChild(el('p', 'signal-finding__caution', trimmed(analytics.reason, 300) || 'analytics sidecar is not configured'));
      return section;
    }
    ['pcmi', 'leiden', 'ruptures'].forEach(function (key) {
      var block = analytics[key];
      var row = el('div', 'signal-card__meta');
      row.appendChild(el('span', 'signal-tag' + (block && block.available === true ? ' signal-tag--accent' : ' signal-tag--warn'), key.toUpperCase()));
      if (!safeObject(block)) {
        row.appendChild(el('span', '', 'not reported'));
      } else if (block.available === false) {
        row.appendChild(el('span', '', trimmed(block.reason, 200) || 'not available'));
      } else if (key === 'leiden' && safeObject(block.communities)) {
        var groups = {};
        Object.keys(block.communities).forEach(function (node) {
          var group = block.communities[node];
          groups[group] = (groups[group] || 0) + 1;
        });
        row.appendChild(el('span', '', Object.keys(groups).length + ' communities'));
      } else {
        row.appendChild(el('span', '', 'available'));
      }
      section.appendChild(row);
    });
    if (typeof analytics.interpretation === 'string') {
      section.appendChild(el('p', 'signal-finding__caution', trimmed(analytics.interpretation, 800)));
    }
    return section;
  }

  function renderMedia(summary) {
    state.loading = false;
    clear(body);
    var stale = staleBanner();
    if (stale) body.appendChild(stale);
    var groups = [];
    var videos = summary.modules && summary.modules.videos;
    if (Array.isArray(videos)) groups = groups.concat(videos.map(function (item) { return { kind: 'VIDEO', item: item }; }));
    else if (safeObject(videos) && Array.isArray(videos.items)) groups = groups.concat(videos.items.map(function (item) { return { kind: 'VIDEO', item: item }; }));
    var images = summary.modules && summary.modules.images;
    if (Array.isArray(images)) groups = groups.concat(images.map(function (item) { return { kind: 'IMAGE', item: item }; }));
    else if (safeObject(images) && Array.isArray(images.items)) groups = groups.concat(images.items.map(function (item) { return { kind: 'IMAGE', item: item }; }));
    if (groups.length === 0) {
      body.appendChild(el('div', 'signal-empty', 'NAI SIGNAL returned no media references for this query.'));
      renderFoot();
      return;
    }
    var list = el('ul', 'signal-list');
    groups.slice(0, 40).forEach(function (entry) {
      var item = safeObject(entry.item) ? entry.item : null;
      if (item === null) return;
      var url = trimmed(item.url, 2048);
      var title = trimmed(item.title, 400) || url;
      if (title.length === 0) return;
      var row = el('li', 'signal-media');
      row.appendChild(el('span', 'signal-media__kind', entry.kind));
      var main = el('div');
      if (url.length > 0) {
        var link = el('a', 'signal-media__title', title);
        link.href = url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.title = title + ' (opens externally)';
        main.appendChild(link);
      } else {
        main.appendChild(el('span', 'signal-media__title', title));
      }
      var meta = el('div', 'signal-media__meta');
      if (item.channel) meta.appendChild(el('span', '', trimmed(item.channel, 120) + ' · '));
      if (item.source) meta.appendChild(el('span', '', trimmed(item.source, 120) + ' · '));
      if (item.published) meta.appendChild(el('span', '', trimmed(item.published, 80)));
      main.appendChild(meta);
      row.appendChild(main);
      row.appendChild(
        button('PIN', function () {
          void pinEvidence({
            kind: 'media',
            title: title,
            query: state.query,
            url: url || null,
            labels: [entry.kind, trimmed(item.channel || item.source, 120)].filter(Boolean),
            payload: {
              kind: entry.kind,
              title: trimmed(item.title, 400),
              channel: trimmed(item.channel, 200) || null,
              source: trimmed(item.source, 200) || null,
              published: trimmed(item.published, 80) || null,
              language: state.lang,
            },
          });
        }, 'signal-btn'),
      );
      list.appendChild(row);
    });
    body.appendChild(list);
    renderFoot();
  }

  function rendererSnapshot() {
    if (state.renderer !== null && typeof state.renderer.snapshot === 'function') {
      try {
        var snapshot = state.renderer.snapshot();
        if (typeof snapshot === 'string') return snapshot;
      } catch {
        // The renderer may be mid-destroy; fall through to the focus context.
      }
    }
    return state.focus && typeof state.focus.snapshotId === 'string' ? state.focus.snapshotId : null;
  }

  function pinRendererInvestigation() {
    var focus = safeObject(state.focus) ? state.focus : {};
    var titlePrefix = VIEW === 'dossier' ? 'Dossier · ' : 'Research · ';
    var titleSubject = state.query || (state.instrument ? state.instrument.ticker : 'SIGNAL');
    void pinEvidence({
      kind: VIEW === 'dossier' ? 'dossier' : 'research',
      title: titlePrefix + titleSubject,
      query: state.query || instrumentQuery(),
      snapshotId: rendererSnapshot(),
      relationId: typeof focus.relationId === 'string' ? focus.relationId : null,
      documentId: typeof focus.documentId === 'string' ? focus.documentId : null,
      labels: Array.isArray(focus.labels) ? focus.labels : [],
      text: typeof focus.text === 'string' ? focus.text : '',
    });
  }

  async function pinEvidence(pin) {
    try {
      var result = await nai.signal.pin({
        kind: pin.kind,
        title: pin.title,
        query: pin.query || state.query,
        snapshotId: pin.snapshotId || undefined,
        relationId: pin.relationId || undefined,
        documentId: pin.documentId || undefined,
        url: pin.url || undefined,
        payload: pin.payload || undefined,
      });
      state.pinned = {
        kind: pin.kind,
        title: pin.title,
        query: pin.query || state.query,
        snapshotId: pin.snapshotId || null,
        relationId: pin.relationId || null,
        documentId: pin.documentId || null,
        labels: pin.labels || [],
        text: pin.text || '',
        url: pin.url || null,
        pinId: safeObject(result) ? result.id : null,
        at: new Date().toISOString(),
      };
      var fdc3Type =
        pin.kind === 'article'
          ? 'nai.signal.document'
          : pin.kind === 'relation'
            ? 'nai.signal.relationship'
            : pin.kind === 'dossier'
              ? 'nai.signal.dossier'
              : pin.kind === 'media'
                ? 'nai.signal.media'
                : 'nai.signal.research';
      try {
        nai.broadcast({
          type: fdc3Type,
          schemaVersion: SIGNAL_SCHEMA_VERSION,
          title: trimmed(pin.title, 500) || null,
          query: trimmed(pin.query || state.query, 600) || null,
          snapshotId: trimmed(pin.snapshotId, 64) || null,
          relationId: trimmed(pin.relationId, 200) || null,
          documentId: trimmed(pin.documentId, 200) || null,
          url: trimmed(pin.url, 2048) || null,
          labels: Array.isArray(pin.labels) ? pin.labels.slice(0, 8) : [],
          sourceApp: 'nai.signal.' + VIEW,
        }).catch(function () {
          // FDC3 is advisory; the pin itself is already durable.
        });
      } catch {
        // The pin is already recorded; a bad context must not undo it.
      }
      saveConfig();
      renderHead();
      renderToolbar();
      renderFoot();
      if (VIEW === 'peer-mesh' || VIEW === 'research' || VIEW === 'dossier') {
        void mountRenderer();
      } else {
        renderPinned();
      }
    } catch (error) {
      state.error = error && error.message ? error.message : 'pin failed';
      renderFoot();
      var banner = el('div', 'signal-banner');
      banner.appendChild(el('span', '', 'Could not pin evidence: ' + state.error));
      body.insertBefore(banner, body.firstChild);
    }
  }

  async function mountRenderer() {
    if (!window.NaiSignalRenderer || typeof window.NaiSignalRenderer.mount !== 'function') {
      setError('The pinned SIGNAL renderer is not available in this package.');
      return;
    }
    state.requestToken += 1;
    if (state.renderer !== null && typeof state.renderer.destroy === 'function') {
      try { state.renderer.destroy(); } catch {}
      state.renderer = null;
    }
    clear(body);
    body.classList.add('signal-body--flush');
    var banner = pinnedBanner();
    if (banner) {
      body.classList.remove('signal-body--flush');
      body.appendChild(banner);
      body.classList.add('signal-body--flush');
    }
    var host = el('div', 'signal-renderer');
    host.id = 'signal-renderer-host';
    body.appendChild(host);
    var query = trimmed(state.query, 600);
    if (query.length === 0 && state.instrument !== null) query = instrumentQuery();
    if (query.length === 0) {
      setError('Select an instrument or enter a SIGNAL query.');
      return;
    }
    state.loading = true;
    try {
      state.renderer = await window.NaiSignalRenderer.mount(VIEW, {
        host: host,
        query: query,
        language: state.lang,
        snapshot: state.pinned && state.pinned.snapshotId ? state.pinned.snapshotId : state.focus && state.focus.snapshotId ? state.focus.snapshotId : null,
        focus: state.focus,
        pinned: state.pinned,
        requestJson: function (endpoint, params, options) {
          return nai.signal.request(endpoint, params, options);
        },
        cancel: function (key) {
          return nai.signal.cancel(key);
        },
        onMeta: function (meta, endpoint) {
          applyMeta(meta, endpoint);
        },
        onError: function (message) {
          state.error = message;
          renderFoot();
        },
        onSearch: function (nextQuery) {
          state.query = trimmed(nextQuery, 600);
          renderToolbar();
          void mountRenderer();
        },
        onPin: function (pin) {
          void pinEvidence(pin);
        },
      });
      state.loading = false;
      renderFoot();
    } catch (error) {
      if (state.pinned !== null) {
        renderPinned();
        var pinnedError = el('div', 'signal-banner');
        pinnedError.appendChild(
          el('span', '', 'Renderer unavailable; the pinned reference is retained. ' + (error && error.message ? error.message : '')),
        );
        body.insertBefore(pinnedError, body.firstChild);
        renderFoot();
      } else {
        setError(error && error.message ? error.message : 'The pinned SIGNAL renderer failed to mount.');
      }
    }
  }

  function onDispose() {
    state.requestToken += 1;
    if (state.renderer !== null && typeof state.renderer.destroy === 'function') {
      try { state.renderer.destroy(); } catch {}
      state.renderer = null;
    }
    if (nai.signal && typeof nai.signal.cancel === 'function') {
      nai.signal.cancel('live-search').catch(function () {});
      nai.signal.cancel('live-connections').catch(function () {});
      nai.signal.cancel('live-trends').catch(function () {});
      nai.signal.cancel('live-momentum-mesh').catch(function () {});
      nai.signal.cancel('live-momentum-analytics').catch(function () {});
      nai.signal.cancel('live-media').catch(function () {});
    }
  }

  // The frame sandbox has no allow-popups. Source and media links are opened
  // through the signed `external.open` capability after the parent validates
  // the URL (https, no credentials, no loopback/private host). This preserves
  // original-source inspection without granting the iframe network access.
  document.addEventListener('click', function (event) {
    var node = event.target;
    while (node && node !== document && node.tagName !== 'A') node = node.parentElement;
    if (!node || node === document) return;
    var href = node.getAttribute('href');
    if (typeof href !== 'string' || !/^(https?:)?\/\//i.test(href)) return;
    event.preventDefault();
    event.stopPropagation();
    if (!/^https:\/\//i.test(href)) {
      state.error = 'only https sources can be opened from the sandbox';
      renderFoot();
      return;
    }
    if (!nai.openExternal) return;
    nai.openExternal(href).then(function (result) {
      if (safeObject(result) && result.opened === false) {
        state.error = 'the source link was blocked by the shell';
        renderFoot();
      }
    }).catch(function (error) {
      state.error = error && error.message ? error.message : 'source link could not be opened';
      renderFoot();
    });
  }, true);

  // The SDK calls onInit only after the host handshake; keep a visible state
  // until then so an unloadable package is not a blank frame.
  if (body) {
    body.appendChild(el('div', 'signal-empty', 'Connecting to the NAI Lattice module host…'));
  }
})();

#!/usr/bin/env node
/**
 * Build the seven signed NAI SIGNAL module packages from one audited template.
 *
 * Source of truth:
 *   scripts/signal/templates/{index.html,app.css,signal.js,renderer.js}
 *   scripts/signal/branding/nai-signal-tab.png
 *   packages/lattice-extension-sdk/nai-module-sdk.v1.js
 *   apps/nai-fabric-host/signal-renderer-pin.json
 *
 * The packages are independent and committed: each gets its own manifest,
 * files, integrity map and signature. Renderer-backed modules carry a
 * provenance file naming the exact Linux NAI SIGNAL release and the SHA-256 of
 * every asset; the host serves those bytes from its pin instead of granting the
 * iframe network access.
 *
 * This script only writes source packages. It never installs, restarts or
 * deploys. Run the existing seal/sign scripts afterwards:
 *   node scripts/extensions/seal-extension.mjs <package-dir> [...]
 *   node scripts/extensions/sign-extension.mjs <package-dir> [...]
 */

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
// 1.0.0 is frozen. 1.0.1 is the tab-wordmark release; rebuilds must target it.
const VERSION = '1.0.1';
const TEMPLATES = join(ROOT, 'scripts', 'signal', 'templates');
const SDK = join(ROOT, 'packages', 'lattice-extension-sdk', 'nai-module-sdk.v1.js');
const PIN = join(ROOT, 'apps', 'nai-fabric-host', 'signal-renderer-pin.json');
const TAB_ARTWORK = join(ROOT, 'scripts', 'signal', 'branding', 'nai-signal-tab.png');
const EXTENSIONS = join(ROOT, 'extensions');

const BASE_CAPABILITIES = [
  'signal.read',
  'workspace.config',
  'fdc3.broadcast',
  'fdc3.intent',
  'catalog.open',
  'external.open',
];

const COMMON_SUBSCRIBES = ['fdc3.instrument', 'fdc3.organization'];

const VIEWS = [
  {
    id: 'nai.signal.newswire',
    product: 'signal-newswire',
    name: 'SIGNAL Newswire',
    description:
      'Instrument-linked financial news from the remote NAI SIGNAL service, with NAI SIGNAL translation, original-language disclosure and explicit evidence pins.',
    view: 'newswire',
    renderer: false,
    size: { width: 420, height: 460 },
    capabilities: [...BASE_CAPABILITIES, 'signal.stream', 'signal.pin'],
    contexts: { publishes: ['nai.signal.document'], subscribes: [...COMMON_SUBSCRIBES] },
    intents: { raises: ['ViewSignalResearch'], handles: ['ViewNews'] },
  },
  {
    id: 'nai.signal.research',
    product: 'signal-research',
    name: 'SIGNAL Research',
    description:
      'Peer-mesh research surface loaded from the released NAI SIGNAL renderer: relationship modes, evidence dialogs and source inspection, with no rewritten graph.',
    view: 'research',
    renderer: true,
    size: { width: 560, height: 560 },
    capabilities: [...BASE_CAPABILITIES, 'signal.pin', 'signal.render'],
    contexts: {
      publishes: ['nai.signal.research'],
      subscribes: [...COMMON_SUBSCRIBES, 'nai.signal.dossier', 'nai.signal.relationship'],
    },
    intents: { raises: ['ViewSignalDossier'], handles: ['ViewSignalResearch'] },
  },
  {
    id: 'nai.signal.peer-mesh',
    product: 'signal-peer-mesh',
    name: 'SIGNAL Peer Mesh',
    description:
      'The released Three.js Mahjong field: peer topology, spring hover reveal, camera interaction and dossier pane preserved from the Linux SIGNAL renderer.',
    view: 'peer-mesh',
    renderer: true,
    size: { width: 640, height: 540 },
    capabilities: [...BASE_CAPABILITIES, 'signal.pin', 'signal.render'],
    contexts: {
      publishes: ['nai.signal.relationship', 'nai.signal.dossier', 'nai.signal.research'],
      subscribes: [...COMMON_SUBSCRIBES],
    },
    intents: { raises: ['ViewSignalDossier'], handles: [] },
  },
  {
    id: 'nai.signal.connections',
    product: 'signal-connections',
    name: 'SIGNAL Connections',
    description:
      'Named relationship findings and cautions from the SIGNAL peer-mesh service, linked to the standard instrument/organization contexts and to the dossier surface.',
    view: 'connections',
    renderer: false,
    size: { width: 440, height: 500 },
    capabilities: [...BASE_CAPABILITIES, 'signal.pin'],
    contexts: {
      publishes: ['nai.signal.relationship'],
      subscribes: [...COMMON_SUBSCRIBES],
    },
    intents: { raises: ['ViewSignalDossier'], handles: ['ViewSignalRelationship'] },
  },
  {
    id: 'nai.signal.momentum',
    product: 'signal-momentum',
    name: 'SIGNAL Momentum',
    description:
      'NAI SIGNAL trend momentum plus optional signed analytics. Unavailable sidecars are reported honestly; no causal or price claim is fabricated.',
    view: 'momentum',
    renderer: false,
    size: { width: 420, height: 480 },
    capabilities: [...BASE_CAPABILITIES],
    contexts: { publishes: [], subscribes: [...COMMON_SUBSCRIBES] },
    intents: { raises: [], handles: [] },
  },
  {
    id: 'nai.signal.dossier',
    product: 'signal-dossier',
    name: 'SIGNAL Dossier',
    description:
      'Relationship and document dossier from the released SIGNAL renderer, with explicit pinned evidence retained independently of the live instrument selection.',
    view: 'dossier',
    renderer: true,
    size: { width: 560, height: 540 },
    capabilities: [...BASE_CAPABILITIES, 'signal.pin', 'signal.render'],
    contexts: {
      publishes: ['nai.signal.dossier'],
      subscribes: [
        ...COMMON_SUBSCRIBES,
        'nai.signal.relationship',
        'nai.signal.document',
        'nai.signal.dossier',
      ],
    },
    intents: { raises: ['ViewSignalResearch'], handles: ['ViewSignalDossier', 'ViewSignalRelationship'] },
  },
  {
    id: 'nai.signal.media',
    product: 'signal-media',
    name: 'SIGNAL Media',
    description:
      'Video and image references returned by NAI SIGNAL, linked to the selected instrument. Media is never embedded or fetched by the sandbox.',
    view: 'media',
    renderer: false,
    size: { width: 420, height: 460 },
    capabilities: [...BASE_CAPABILITIES, 'signal.stream', 'signal.pin'],
    contexts: { publishes: ['nai.signal.media'], subscribes: [...COMMON_SUBSCRIBES] },
    intents: { raises: [], handles: ['ViewSignalMedia'] },
  },
];

function configSchema() {
  return {
    schema: {
      type: 'object',
      properties: {
        language: {
          type: 'enum',
          title: 'Language',
          description:
            'News/research language. Translation is performed by the remote NAI SIGNAL service; Lattice does not run a second translation cascade.',
          values: ['cs', 'en'],
          default: 'en',
        },
        query: {
          type: 'string',
          title: 'Initial query',
          description: 'Optional query. Empty means the current FDC3 instrument is used.',
          default: '',
          maxLength: 600,
        },
        pinned: {
          type: 'string',
          title: 'Pinned investigation',
          description:
            'Internal compact reference for a user-pinned SIGNAL investigation. The canonical pin lives in the Lattice host evidence store.',
          default: '',
          maxLength: 12000,
        },
      },
      additionalProperties: false,
    },
  };
}

async function main() {
  const [indexHtml, appCss, signalJs, rendererJs, sdk, pinRaw, tabArtwork] = await Promise.all([
    readFile(join(TEMPLATES, 'index.html'), 'utf8'),
    readFile(join(TEMPLATES, 'app.css'), 'utf8'),
    readFile(join(TEMPLATES, 'signal.js'), 'utf8'),
    readFile(join(TEMPLATES, 'renderer.js'), 'utf8'),
    readFile(SDK, 'utf8'),
    readFile(PIN, 'utf8'),
    readFile(TAB_ARTWORK),
  ]);
  const pin = JSON.parse(pinRaw);
  if (pin.schema !== 'nai.signal.renderer-pin.v1') {
    throw new Error('renderer pin schema is not nai.signal.renderer-pin.v1');
  }
  if (pin.renderer?.version !== 'peer-field/9') {
    throw new Error(`unexpected renderer pin ${pin.renderer?.version}`);
  }

  const written = [];
  for (const view of VIEWS) {
    const dir = join(EXTENSIONS, view.id, VERSION);
    await mkdir(dir, { recursive: true });
    await mkdir(join(dir, 'branding'), { recursive: true });
    await writeFile(join(dir, 'branding', 'tab-artwork.png'), tabArtwork);

    const html = indexHtml
      .replaceAll('__TITLE__', view.name)
      .replace('__RENDERER_SCRIPT__', view.renderer ? '<script src="renderer.js"></script>' : '');
    await writeFile(join(dir, 'index.html'), html, 'utf8');
    await writeFile(join(dir, 'app.css'), appCss, 'utf8');
    await writeFile(join(dir, 'signal.js'), signalJs, 'utf8');
    await writeFile(join(dir, 'sdk.js'), sdk, 'utf8');
    await writeFile(
      join(dir, 'view.js'),
      `window.NAI_SIGNAL_VIEW = ${JSON.stringify(view.view)};\n`,
      'utf8',
    );
    if (view.renderer) {
      await writeFile(join(dir, 'renderer.js'), rendererJs, 'utf8');
      await writeFile(
        join(dir, 'provenance.json'),
        `${JSON.stringify(
          {
            schema: 'nai.signal.renderer-provenance.v1',
            source: 'Linux NAI SIGNAL released peer-mesh renderer',
            service: pin.service,
            releaseId: pin.releaseId,
            semanticHash: pin.semanticHash,
            renderer: `${pin.renderer.id}@${pin.renderer.version}`,
            contract: pin.renderer.contract,
            assets: Object.entries(pin.files).map(([name, file]) => ({
              name,
              bytes: file.bytes,
              sha256: file.sha256,
              role: file.role,
            })),
            note: 'Loaded byte-for-byte through the Lattice host renderer namespace. The host verifies every asset against this release pin; the sandbox has connect-src none.',
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
    } else {
      // Stale renderer files must not linger if a view is downgraded.
      await rm(join(dir, 'renderer.js'), { force: true });
      await rm(join(dir, 'provenance.json'), { force: true });
    }

    const manifest = {
      schema: 'nai.module.v1',
      id: view.id,
      name: view.name,
      description: view.description,
      version: VERSION,
      vendor: { id: 'nanotrik', name: 'NANOTRIK.AI' },
      publisher: {
        vendorId: 'nanotrik',
        keyId: 'nai-lattice-release-2026-11',
        algorithm: 'ed25519',
      },
      product: view.product,
      minLatticeVersion: '0.1.0',
      sdk: { protocol: 'nai.module.sdk.v1', minVersion: 1 },
      requiresHostCapabilities: [
        'signal_api',
        ...(view.capabilities.includes('signal.pin') ? ['signal_pins'] : []),
        ...(view.renderer ? ['signal_renderer'] : []),
      ],
      entry: 'index.html',
      // The seal script replaces this map with the actual hashes.
      integrity: { algorithm: 'sha256', files: {} },
      themeContract: 'nai.theme.v1',
      // One product wordmark shared by all SIGNAL modules. The tab keeps the
      // compact module identifier beside it because this product ships seven.
      branding: { tabArtwork: { default: 'branding/tab-artwork.png' } },
      minSize: view.size,
      capabilities: view.capabilities,
      signal: {
        service: 'nai.signal',
        ...(view.renderer ? { renderer: 'peer-field/9' } : {}),
      },
      fdc3: view.intents
        ? {
            contexts: view.contexts,
            intents: view.intents,
          }
        : { contexts: view.contexts, intents: { raises: [], handles: [] } },
      dataSources: [
        {
          id: 'signal.remote',
          required: true,
          detail: 'NAI SIGNAL HTTPS API through the native Lattice host adapter; no sandbox network.',
        },
      ],
      lifecycle: { activation: 'lazy' },
      config: configSchema(),
    };
    await writeFile(join(dir, 'module.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    written.push(`${view.id}@${VERSION}`);
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        version: VERSION,
        packages: written,
        rendererRelease: pin.releaseId,
        next: [
          'node scripts/extensions/seal-extension.mjs <package-dir> [...]',
          'node scripts/extensions/sign-extension.mjs <package-dir> [...]',
        ],
      },
      null,
      2,
    ),
  );
}

main().catch((error) => {
  console.error(`build-signal-extensions: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});

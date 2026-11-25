(async () => {
  const q = (selector) => Array.from(document.querySelectorAll(selector));
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const textOf = (button) => (button && button.textContent ? button.textContent.trim() : '');
  const workspaceButton = (label) =>
    q('.workspace-actions button').find((button) => textOf(button).includes(label));
  const openCatalog = () => document.querySelector('button[aria-label="Open the module catalog"]')?.click();
  const rowFor = (name) =>
    q('.catalog-row').find((row) => {
      const strong = row.querySelector('.catalog-row-title strong');
      return strong && strong.textContent.includes(name);
    });
  const actionIn = (row, label) =>
    row
      ? Array.from(row.querySelectorAll('.catalog-row-actions button')).find((button) =>
          textOf(button).includes(label),
        )
      : null;
  const frames = () => q('iframe.extension-frame');
  const statuses = () => q('.extension-status').map((node) => node.innerText.replace(/\s+/g, ' ').trim());
  const tabs = () => q('.dv-tab').map((node) => node.textContent.replace(/\s+/g, ' ').trim());

  const report = { steps: [] };
  for (let i = 0; i < 40 && q('.dv-tab').length === 0; i += 1) await wait(100);
  report.initial = {
    tabs: tabs().length,
    groups: q('.dv-groupview').length,
    frames: frames().length,
    fdc3: q('.status-chip').map((node) => node.textContent.replace(/\s+/g, ' ').trim()).filter((text) => text.startsWith('FDC3')),
    moduleCatalogOpen: !!document.querySelector('.catalog-overlay'),
  };

  openCatalog();
  await wait(900);
  report.catalog = {
    rows: q('.catalog-row').length,
    loadableExtensions: q('.catalog-status--ok').length,
    lusiPresent: !!rowFor('LUSI Engine'),
    beehivePresent: !!rowFor('Beehive Runtime'),
    samplePresent: !!rowFor('Runtime Pulse'),
    lusiStatus: rowFor('LUSI Engine')?.querySelector('.catalog-status')?.textContent.trim() ?? null,
  };

  actionIn(rowFor('LUSI Engine'), 'ADD TO WORKSPACE')?.click();
  await wait(2200);
  report.afterLusi = {
    frames: frames().length,
    statuses: statuses(),
    tabs: tabs().filter((text) => /LUSI|Beehive/i.test(text)),
    srcs: frames().map((frame) => frame.getAttribute('src')),
  };

  openCatalog();
  await wait(700);
  actionIn(rowFor('Beehive Runtime'), 'ADD TO WORKSPACE')?.click();
  await wait(2200);
  report.afterBeehive = {
    frames: frames().length,
    statuses: statuses(),
    tabs: tabs().filter((text) => /LUSI|Beehive/i.test(text)),
  };

  const lusiTab = q('.dv-tab').find((tab) => tab.textContent.includes('LUSI Engine'));
  lusiTab?.click();
  await wait(200);
  workspaceButton('DUP')?.click();
  await wait(1200);
  report.afterDuplicate = {
    frames: frames().length,
    tabs: tabs().filter((text) => /LUSI|Beehive/i.test(text)),
  };

  await wait(1200);
  const raw = localStorage.getItem('nai.lattice.workspace.v1');
  let persisted = null;
  try {
    const parsed = JSON.parse(raw);
    const panels = parsed && parsed.layout && parsed.layout.panels ? Object.values(parsed.layout.panels) : [];
    persisted = {
      version: parsed?.version ?? null,
      extensionPanels: panels.filter((panel) => panel.params && panel.params.moduleType === 'extension').length,
      moduleIds: panels
        .filter((panel) => panel.params && panel.params.moduleType === 'extension')
        .map((panel) => panel.params.extensionId),
    };
  } catch (error) {
    persisted = { error: String(error) };
  }
  report.persisted = persisted;

  openCatalog();
  await wait(700);
  actionIn(rowFor('LUSI Engine'), 'DISABLE')?.click();
  await wait(1200);
  report.afterDisable = {
    frames: frames().length,
    statuses: statuses(),
    overlays: q('.extension-overlay').map((node) => node.innerText.replace(/\s+/g, ' ').trim().slice(0, 120)),
  };
  actionIn(rowFor('LUSI Engine'), 'ENABLE')?.click();
  await wait(1800);
  report.afterEnable = {
    frames: frames().length,
    statuses: statuses(),
  };
  document.querySelector('button[aria-label="Close module catalog"]')?.click();
  await wait(300);
  report.final = {
    frames: frames().length,
    tabs: tabs().filter((text) => /LUSI|Beehive/i.test(text)),
    catalogOpen: !!document.querySelector('.catalog-overlay'),
    theme: {
      background: getComputedStyle(document.documentElement).getPropertyValue('--nai-bg').trim(),
      accent: getComputedStyle(document.documentElement).getPropertyValue('--nai-accent').trim(),
    },
  };
  return report;
})();

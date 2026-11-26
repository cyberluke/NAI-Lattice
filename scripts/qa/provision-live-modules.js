(async () => {
  const q = (selector) => Array.from(document.querySelectorAll(selector));
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const textOf = (button) => (button && button.textContent ? button.textContent.trim() : '');
  const openCatalog = () =>
    document.querySelector('button[aria-label="Open the module catalog"]')?.click();
  const closeCatalog = () =>
    document.querySelector('button[aria-label="Close module catalog"]')?.click();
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
  const tabs = () => q('.dv-tab').map((node) => node.textContent.replace(/\s+/g, ' ').trim());
  const statuses = () =>
    q('.extension-status').map((node) => node.innerText.replace(/\s+/g, ' ').trim());

  for (let i = 0; i < 60 && q('.dv-tab').length === 0; i += 1) await wait(100);
  const initial = {
    tabs: tabs().length,
    frames: frames().length,
    fdc3: q('.status-chip')
      .map((node) => node.textContent.replace(/\s+/g, ' ').trim())
      .filter((text) => text.startsWith('FDC3')),
  };

  openCatalog();
  await wait(1200);
  const catalog = {
    rows: q('.catalog-row').length,
    loadable: q('.catalog-status--ok').length,
    lusi: rowFor('LUSI Engine')?.querySelector('.catalog-status')?.textContent.trim() ?? null,
    beehive: rowFor('Beehive Runtime')?.querySelector('.catalog-status')?.textContent.trim() ?? null,
  };

  const lusiAdded = !!actionIn(rowFor('LUSI Engine'), 'ADD TO WORKSPACE');
  actionIn(rowFor('LUSI Engine'), 'ADD TO WORKSPACE')?.click();
  await wait(2600);
  const afterLusi = { frames: frames().length, tabs: tabs().filter((t) => /LUSI/i.test(t)) };

  openCatalog();
  await wait(900);
  const beehiveAdded = !!actionIn(rowFor('Beehive Runtime'), 'ADD TO WORKSPACE');
  actionIn(rowFor('Beehive Runtime'), 'ADD TO WORKSPACE')?.click();
  await wait(2600);
  const afterBeehive = {
    frames: frames().length,
    tabs: tabs().filter((t) => /LUSI|Beehive/i.test(t)),
    statuses: statuses(),
  };

  closeCatalog();
  await wait(600);

  let persisted = null;
  try {
    const parsed = JSON.parse(localStorage.getItem('nai.lattice.workspace.v1') ?? 'null');
    const panels = parsed && parsed.layout && parsed.layout.panels ? Object.values(parsed.layout.panels) : [];
    persisted = {
      version: parsed?.version ?? null,
      extensionPanels: panels.filter((p) => p.params && p.params.moduleType === 'extension').length,
      moduleIds: panels
        .filter((p) => p.params && p.params.moduleType === 'extension')
        .map((p) => p.params.extensionId),
    };
  } catch (error) {
    persisted = { error: String(error) };
  }

  return {
    initial,
    catalog,
    lusiAdded,
    afterLusi,
    beehiveAdded,
    afterBeehive,
    persisted,
    final: {
      frames: frames().length,
      tabs: tabs().filter((t) => /LUSI|Beehive/i.test(t)),
      fdc3: q('.status-chip')
        .map((node) => node.textContent.replace(/\s+/g, ' ').trim())
        .filter((text) => text.startsWith('FDC3')),
      catalogOpen: !!document.querySelector('.catalog-overlay'),
    },
  };
})();

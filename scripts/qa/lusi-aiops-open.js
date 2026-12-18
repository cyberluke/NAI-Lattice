(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const catalogButton = document.querySelector('button[aria-label="Open the module catalog"]');
  if (!catalogButton) return { ok: false, error: 'catalog button missing' };
  catalogButton.click();
  for (let i = 0; i < 50; i += 1) {
    if (document.querySelector('.catalog-overlay')) break;
    await sleep(100);
  }
  await sleep(400);
  const rows = [...document.querySelectorAll('.catalog-row')].map((row) => ({
    title: row.querySelector('.catalog-row-title strong')?.textContent ?? null,
    kind: row.querySelector('.catalog-kind')?.textContent ?? null,
    version: row.querySelector('.catalog-version')?.textContent ?? null,
    status: row.querySelector('.catalog-status')?.textContent ?? null,
    family: row.querySelector('.catalog-family')?.textContent ?? null,
    buttons: [...row.querySelectorAll('.catalog-row-actions button')].map((button) =>
      button.textContent.trim(),
    ),
  }));
  const row = [...document.querySelectorAll('.catalog-row')].find((candidate) => {
    const title = candidate.querySelector('.catalog-row-title strong')?.textContent ?? '';
    const kind = candidate.querySelector('.catalog-kind')?.textContent ?? '';
    return title.includes('LUSI AIOps') && kind.includes('EXTENSION');
  });
  if (!row) return { ok: false, error: 'LUSI AIOps extension row missing', rows };
  const add = [...row.querySelectorAll('.catalog-row-actions button')].find(
    (button) => button.textContent.trim() === 'ADD TO WORKSPACE',
  );
  if (!add) return { ok: false, error: 'ADD TO WORKSPACE missing', rows };
  add.click();
  await sleep(1800);
  document.querySelector('[aria-label="Close module catalog"]')?.click();
  await sleep(400);
  const tabs = [...document.querySelectorAll('.lattice-tab')].map((tab) => {
    const img = tab.querySelector('.lattice-tab__art img');
    const rect = img?.getBoundingClientRect();
    return {
      title: tab.textContent?.trim() ?? null,
      family: tab.getAttribute('data-module-family'),
      panel: tab.getAttribute('data-panel-instance'),
      layout: tab.getAttribute('data-artwork-layout'),
      artSrc: img?.getAttribute('src') ?? null,
      artNatural: img ? [img.naturalWidth, img.naturalHeight] : null,
      artRect: rect ? [Math.round(rect.width), Math.round(rect.height)] : null,
      classes: tab.className,
    };
  });
  const frames = [...document.querySelectorAll('iframe.extension-frame')].map((frame) => ({
    src: frame.getAttribute('src'),
    title: frame.getAttribute('title'),
  }));
  return {
    ok: true,
    rows,
    tabs,
    frames,
    aiopsRequests: window.__qaAiopsRequests ?? null,
  };
})()

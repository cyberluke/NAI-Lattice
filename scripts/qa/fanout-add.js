(async () => {
  const target = Number(window.__fanoutTarget || 12);
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const q = (selector) => Array.from(document.querySelectorAll(selector));
  const text = (node) => (node && node.textContent ? node.textContent.trim() : '');
  const openCatalog = () => document.querySelector('button[aria-label="Open the module catalog"]')?.click();
  const rowFor = (name) =>
    q('.catalog-row').find((row) => text(row.querySelector('.catalog-row-title strong')).includes(name));
  for (let guard = 0; guard < target + 4; guard += 1) {
    if (q('iframe.extension-frame').length >= target) break;
    openCatalog();
    await wait(450);
    const row = rowFor('Runtime Pulse');
    const add = row
      ? Array.from(row.querySelectorAll('.catalog-row-actions button')).find((button) =>
          text(button).includes('ADD TO WORKSPACE'),
        )
      : null;
    if (!add) {
      await wait(300);
      continue;
    }
    add.click();
    await wait(750);
  }
  return {
    target,
    frames: q('iframe.extension-frame').length,
    sampleTabs: q('.dv-tab').map((tab) => text(tab)).filter((value) => /Runtime Pulse/i.test(value)).length,
    statuses: q('.extension-status').map((node) => node.innerText.replace(/\s+/g, ' ').trim()),
    catalogOpen: !!document.querySelector('.catalog-overlay'),
  };
})();

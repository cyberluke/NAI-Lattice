(async () => {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const q = (selector) => Array.from(document.querySelectorAll(selector));
  const text = (node) => (node && node.textContent ? node.textContent.trim() : '');
  const openCatalog = () => document.querySelector('button[aria-label="Open the module catalog"]')?.click();
  const rowFor = (name) =>
    q('.catalog-row').find((row) => text(row.querySelector('.catalog-row-title strong')).includes(name));
  const add = (name) => {
    const row = rowFor(name);
    const button = row
      ? Array.from(row.querySelectorAll('.catalog-row-actions button')).find((candidate) =>
          text(candidate).includes('ADD TO WORKSPACE'),
        )
      : null;
    button?.click();
  };
  for (let i = 0; i < 40 && q('.dv-tab').length === 0; i += 1) await wait(100);
  openCatalog();
  await wait(700);
  add('LUSI Engine');
  await wait(1800);
  openCatalog();
  await wait(700);
  add('Beehive Runtime');
  await wait(1800);
  document.querySelector('button[aria-label="Close module catalog"]')?.click();
  await wait(400);

  const tabs = q('.dv-tab')
    .map((tab) => {
      const rect = tab.getBoundingClientRect();
      const center = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      const hit = document.elementFromPoint(center.x, center.y);
      return {
        text: text(tab),
        rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
        center,
        hit: hit ? { tag: hit.tagName, className: String(hit.className).slice(0, 80), text: text(hit).slice(0, 40) } : null,
      };
    })
    .filter((tab) => /LUSI|Beehive/i.test(tab.text));

  const groups = q('.dv-groupview').map((group) => ({
    rect: (() => {
      const rect = group.getBoundingClientRect();
      return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
    })(),
    tabs: Array.from(group.querySelectorAll('.dv-tab')).map((tab) => text(tab)),
  }));
  const resizers = q('.dv-resize-container, .dv-sash, [class*="resize"]').map((node) => {
    const rect = node.getBoundingClientRect();
    return {
      className: String(node.className).slice(0, 100),
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
    };
  });
  return {
    frames: q('iframe.extension-frame').length,
    tabs,
    groups,
    resizers,
    viewport: { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio },
  };
})();

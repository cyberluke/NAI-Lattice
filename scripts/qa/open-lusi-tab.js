/* eslint-disable */
// QA: open the installed LUSI Engine module and report its tab artwork layout.
(async () => {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  for (let i = 0; i < 40 && document.querySelectorAll('.dv-tab').length === 0; i += 1) {
    await wait(100);
  }
  document.querySelector('button[aria-label="Open the module catalog"]')?.click();
  await wait(1200);
  const rows = Array.from(document.querySelectorAll('.catalog-row'));
  const lusiRows = rows.filter((row) =>
    (row.querySelector('.catalog-row-title strong')?.textContent ?? '').includes('LUSI Engine'),
  );
  const usable = lusiRows
    .map((row) => ({
      row,
      open: Array.from(row.querySelectorAll('button')).find(
        (button) => button.textContent.trim() === 'ADD TO WORKSPACE',
      ),
    }))
    .find((candidate) => candidate.open !== undefined && !candidate.open.disabled);
  if (!usable) return { error: 'no loadable LUSI Engine row', rows: lusiRows.length };
  usable.open.click();
  await wait(2200);
  const tab = Array.from(document.querySelectorAll('.dv-tab')).find((node) =>
    (node.textContent ?? '').includes('LUSI'),
  );
  if (!tab) return { error: 'LUSI tab not found' };
  const art = tab.querySelector('.lattice-tab__art img');
  const rect = tab.getBoundingClientRect();
  const artRect = art ? art.getBoundingClientRect() : null;
  return {
    tab: {
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      classes: tab.querySelector('.lattice-tab')?.className ?? null,
      layout: tab.querySelector('.lattice-tab')?.getAttribute('data-artwork-layout') ?? null,
    },
    art: artRect
      ? {
          width: Math.round(artRect.width),
          height: Math.round(artRect.height),
          naturalWidth: art.naturalWidth,
          naturalHeight: art.naturalHeight,
          objectFit: getComputedStyle(art).objectFit,
          objectPosition: getComputedStyle(art).objectPosition,
        }
      : null,
  };
})();

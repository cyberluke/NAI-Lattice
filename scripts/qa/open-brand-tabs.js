/* eslint-disable */
// QA: add the first-party Beehive and LUSI tabs and report the full-art layout.
(async () => {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  for (let i = 0; i < 50 && document.querySelectorAll('.dv-tab').length === 0; i += 1) {
    await wait(100);
  }
  document.querySelector('button[aria-label="Open the module catalog"]')?.click();
  await wait(1500);
  const rows = Array.from(document.querySelectorAll('.catalog-row')).map((row) => ({
    row,
    title: row.querySelector('.catalog-row-title strong')?.textContent?.trim() ?? '',
  }));
  const targets = rows.filter(
    (entry) => entry.title === "CyberLuke's BEEHIVE" || entry.title === 'LUSI Engine',
  );
  const added = [];
  for (const target of targets) {
    const button = Array.from(target.row.querySelectorAll('button')).find(
      (candidate) => candidate.textContent.trim() === 'ADD TO WORKSPACE',
    );
    if (button === undefined || button.disabled) {
      added.push({ title: target.title, skipped: true });
      continue;
    }
    button.click();
    added.push({ title: target.title, skipped: false });
    await wait(1200);
  }
  await wait(2500);
  const tabs = Array.from(document.querySelectorAll('.dv-tab'))
    .filter((tab) => /BEEHIVE|LUSI/.test(tab.textContent ?? ''))
    .map((tab) => {
      const inner = tab.querySelector('.lattice-tab');
      const image = tab.querySelector('.lattice-tab__art img');
      const rect = tab.getBoundingClientRect();
      const artRect = image ? image.getBoundingClientRect() : null;
      return {
        text: tab.textContent.trim().replace(/\s+/g, ' ').slice(0, 80),
        width: Math.round(rect.width),
        layout: inner?.getAttribute('data-artwork-layout') ?? null,
        art: artRect
          ? {
              width: Math.round(artRect.width),
              height: Math.round(artRect.height),
              naturalWidth: image.naturalWidth,
              naturalHeight: image.naturalHeight,
              objectFit: getComputedStyle(image).objectFit,
            }
          : null,
      };
    });
  return { rows: rows.map((entry) => entry.title).filter((title) => /BEEHIVE|LUSI/i.test(title)), added, tabs };
})();

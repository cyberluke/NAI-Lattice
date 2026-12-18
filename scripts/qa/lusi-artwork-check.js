(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const button = document.querySelector('button[aria-label="Open the module catalog"]');
  if (!button) return { ok: false, error: 'catalog button missing' };
  button.click();
  for (let i = 0; i < 50; i += 1) {
    if (document.querySelector('.catalog-overlay')) break;
    await sleep(100);
  }
  await sleep(300);
  const row = [...document.querySelectorAll('.catalog-row')].find((candidate) => {
    const title = candidate.querySelector('.catalog-row-title strong')?.textContent ?? '';
    const kind = candidate.querySelector('.catalog-kind')?.textContent ?? '';
    return title.includes('LUSI Engine') && kind.includes('EXTENSION');
  });
  if (!row) return { ok: false, error: 'LUSI Engine row missing' };
  const add = [...row.querySelectorAll('.catalog-row-actions button')].find(
    (candidate) => candidate.textContent.trim() === 'ADD TO WORKSPACE',
  );
  if (!add) return { ok: false, error: 'LUSI Engine ADD missing' };
  add.click();
  await sleep(1800);
  document.querySelector('[aria-label="Close module catalog"]')?.click();
  await sleep(500);
  const tabs = [...document.querySelectorAll('.lattice-tab')]
    .filter((tab) => (tab.textContent ?? '').includes('LUSI'))
    .map((tab) => {
      const image = tab.querySelector('.lattice-tab__art img');
      return {
        title: tab.textContent?.trim() ?? null,
        family: tab.getAttribute('data-module-family'),
        layout: tab.getAttribute('data-artwork-layout'),
        art: image?.getAttribute('src') ?? null,
        natural: image ? [image.naturalWidth, image.naturalHeight] : null,
        complete: image ? image.complete : null,
      };
    });
  return { ok: true, tabs };
})()

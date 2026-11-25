(async () => {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const q = (selector) => Array.from(document.querySelectorAll(selector));
  const text = (node) => (node && node.textContent ? node.textContent.trim() : '');
  for (let i = 0; i < 40 && q('.dv-tab').length === 0; i += 1) await wait(100);
  document.querySelector('button[aria-label="Open the module catalog"]')?.click();
  await wait(900);
  const row = q('.catalog-row').find((candidate) =>
    text(candidate.querySelector('.catalog-row-title strong')).includes('Runtime Pulse'),
  );
  const add = row
    ? Array.from(row.querySelectorAll('.catalog-row-actions button')).find((button) =>
        text(button).includes('ADD TO WORKSPACE'),
      )
    : null;
  add?.click();
  await wait(3000);
  return {
    frames: q('iframe.extension-frame').length,
    statuses: q('.extension-status').map((node) => node.innerText.replace(/\s+/g, ' ').trim()),
    tabs: q('.dv-tab').map((node) => text(node)).filter((value) => /Runtime Pulse/i.test(value)),
    catalogOpen: !!document.querySelector('.catalog-overlay'),
  };
})();

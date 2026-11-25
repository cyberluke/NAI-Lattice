(async () => {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const byText = (nodes, text) => Array.from(nodes).find((node) => node.textContent.trim().includes(text));
  document.querySelector('button[aria-label="Open the module catalog"]')?.click();
  await wait(800);
  const row = Array.from(document.querySelectorAll('.catalog-row')).find((candidate) =>
    candidate.querySelector('strong')?.textContent.includes('LUSI Engine'),
  );
  const configure = row ? byText(row.querySelectorAll('button'), 'CONFIGURE') : null;
  configure?.click();
  await wait(300);
  const select = row?.querySelector('.catalog-config select');
  const before = select ? select.value : null;
  if (select) {
    select.value = '5m';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }
  const save = row
    ? byText(row.querySelectorAll('.catalog-config button'), 'SAVE DEFAULT')
    : null;
  save?.click();
  await wait(500);
  const profile = JSON.parse(localStorage.getItem('nai.lattice.extensions.profile.v1') || '{}');
  return {
    before,
    after: select ? select.value : null,
    saved: profile.configs ? profile.configs['nai.lusi.engine@1.0.0'] : null,
    reason: row?.querySelector('.catalog-reason')?.textContent ?? null,
  };
})();

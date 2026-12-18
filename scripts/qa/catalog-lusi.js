/* eslint-disable */
// QA: open the module catalog and report every LUSI row with its family label.
(async () => {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  for (let i = 0; i < 40 && document.querySelectorAll('.dv-tab').length === 0; i += 1) {
    await wait(100);
  }
  document.querySelector('button[aria-label="Open the module catalog"]')?.click();
  await wait(1200);
  return Array.from(document.querySelectorAll('.catalog-row')).map((row) => ({
    title: row.querySelector('.catalog-row-title strong')?.textContent?.trim() ?? '',
    family: row.querySelector('.catalog-family')?.textContent?.trim() ?? '',
    description: row.querySelector('p')?.textContent?.trim().slice(0, 120) ?? '',
  })).filter((row) => /lusi/i.test(row.title) || /lusi/i.test(row.family));
})();

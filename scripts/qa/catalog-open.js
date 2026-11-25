(async () => {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  for (let i = 0; i < 40 && document.querySelectorAll('.dv-tab').length === 0; i += 1) {
    await wait(100);
  }
  document.querySelector('button[aria-label="Open the module catalog"]')?.click();
  await wait(900);
  return {
    rows: document.querySelectorAll('.catalog-row').length,
    loadable: document.querySelectorAll('.catalog-status--ok').length,
    extensions: Array.from(document.querySelectorAll('.catalog-row--blocked, .catalog-row'))
      .filter((row) => row.querySelector('.catalog-kind--extension'))
      .map((row) => row.querySelector('.catalog-row-title strong')?.textContent ?? null),
  };
})();

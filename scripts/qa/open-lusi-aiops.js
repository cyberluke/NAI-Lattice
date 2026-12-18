/* eslint-disable */
// QA: open the built-in LUSI AIOps module from the catalog.
(async () => {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  for (let i = 0; i < 40 && document.querySelectorAll('.dv-tab').length === 0; i += 1) {
    await wait(100);
  }
  document.querySelector('button[aria-label="Open the module catalog"]')?.click();
  await wait(1200);
  const row = Array.from(document.querySelectorAll('.catalog-row')).find((candidate) =>
    (candidate.querySelector('.catalog-row-title strong')?.textContent ?? '').includes(
      'LUSI AIOps',
    ),
  );
  if (!row) return { error: 'LUSI AIOps row not found' };
  const open = Array.from(row.querySelectorAll('button')).find(
    (button) => button.textContent.trim() === 'OPEN',
  );
  if (!open || open.disabled) return { error: 'LUSI AIOps OPEN unavailable' };
  open.click();
  await wait(2500);
  const tab = Array.from(document.querySelectorAll('.dv-tab')).find((node) =>
    (node.textContent ?? '').includes('LUSI AIOps'),
  );
  return {
    tab: tab ? tab.textContent.trim() : null,
    panel: document.body.innerText.includes('LUSI ENGINE'),
    lusiText: Array.from(document.querySelectorAll('*'))
      .filter((node) => node.children.length === 0)
      .map((node) => node.textContent?.trim() ?? '')
      .filter((text) => /127\.0\.0\.1:27130|models\/v1|LUSI ENGINE|gateway/i.test(text))
      .slice(0, 12),
  };
})();

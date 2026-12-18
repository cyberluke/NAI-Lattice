/* eslint-disable */
// QA: add the installed LUSI Engine module and verify the telemetry view reads
// the LUSI fabric records now flowing through the Lattice log query.
(async () => {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  for (let i = 0; i < 60 && document.querySelectorAll('.dv-tab').length === 0; i += 1) {
    await wait(100);
  }
  document.querySelector('button[aria-label="Open the module catalog"]')?.click();
  await wait(1500);
  const row = Array.from(document.querySelectorAll('.catalog-row')).find((candidate) =>
    (candidate.querySelector('.catalog-row-title strong')?.textContent ?? '').includes('LUSI Engine'),
  );
  if (!row) return { error: 'LUSI Engine row not found' };
  const add = Array.from(row.querySelectorAll('button')).find(
    (button) => button.textContent.trim() === 'ADD TO WORKSPACE',
  );
  if (!add || add.disabled) return { error: 'LUSI Engine ADD TO WORKSPACE unavailable' };
  add.click();
  await wait(6000);
  const frame = Array.from(document.querySelectorAll('iframe')).find((node) =>
    (node.getAttribute('src') ?? '').includes('nai.lusi.engine'),
  );
  if (!frame) return { error: 'LUSI iframe not found' };
  const doc = frame.contentDocument;
  if (!doc) return { error: 'LUSI iframe document inaccessible' };
  const text = (selector) => doc.querySelector(selector)?.textContent?.trim() ?? null;
  return {
    banner: text('#banner'),
    requests: text('#requests-value') ?? text('#requests'),
    completed: text('#completed-value') ?? text('#completed'),
    rateNote: text('#rate-note'),
    latencyNote: text('#latency-note'),
    evidence: text('#evidence'),
    bodySnippet: (doc.body?.innerText ?? '').replace(/\s+/g, ' ').slice(0, 500),
  };
})();

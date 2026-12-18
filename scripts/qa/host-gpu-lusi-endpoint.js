(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const tab = [...document.querySelectorAll('.dv-tab')].find((candidate) =>
    (candidate.textContent || '').includes('Host & GPU'),
  );
  if (!tab) return { ok: false, error: 'Host & GPU dv-tab missing' };
  tab.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
  tab.click();
  await sleep(1200);
  const block = document.querySelector('.block--lusi');
  return {
    ok: block !== null,
    tabClass: tab.className,
    text: block?.innerText ?? null,
    apis: document.querySelector('.lusi-apis')?.innerText ?? null,
  };
})()

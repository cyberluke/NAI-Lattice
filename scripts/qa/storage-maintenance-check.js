(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const tab = [...document.querySelectorAll('.dv-tab')].find((candidate) =>
    (candidate.textContent || '').includes('Storage'),
  );
  if (!tab) return { ok: false, error: 'Storage tab missing' };
  tab.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
  tab.click();
  await sleep(900);
  const section = [...document.querySelectorAll('.block')].find(
    (candidate) => (candidate.querySelector('h2')?.textContent || '').trim() === 'maintenance',
  );
  if (!section) return { ok: false, error: 'maintenance block missing' };
  const buttons = [...section.querySelectorAll('button')].map((button) =>
    button.textContent.trim(),
  );
  const preview = [...section.querySelectorAll('button')].find((button) =>
    button.textContent.includes('PREVIEW SAFE PRUNE'),
  );
  if (!preview) return { ok: false, error: 'preview button missing', buttons };
  preview.click();
  await sleep(900);
  const afterPreview = section.innerText;

  const run = [...section.querySelectorAll('button')].find((button) =>
    button.textContent.includes('RUN SAFE PRUNE'),
  );
  if (run) {
    run.click();
    await sleep(200);
    const confirm = [...section.querySelectorAll('button')].find((button) =>
      button.textContent.includes('CONFIRM SAFE PRUNE'),
    );
    if (confirm) {
      confirm.click();
      await sleep(1400);
    }
  }
  return {
    ok: true,
    buttons,
    afterPreview,
    afterRun: section.innerText,
  };
})()

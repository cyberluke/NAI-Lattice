(async () => {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const byText = (nodes, text) => Array.from(nodes).find((node) => node.textContent.trim().includes(text));
  document.querySelector('button[aria-label="Close module catalog"]')?.click();
  await wait(300);
  const status = document.querySelector('.extension-status');
  const cfg = status ? byText(status.querySelectorAll('button'), 'CFG') : null;
  cfg?.click();
  await wait(300);
  const form = document.querySelector('.extension-config');
  const select = form ? form.querySelector('select') : null;
  const before = select ? select.value : null;
  if (select) {
    select.value = '1h';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }
  const save = form ? byText(form.querySelectorAll('button'), 'SAVE INSTANCE') : null;
  save?.click();
  await wait(800);
  const raw = localStorage.getItem('nai.lattice.workspace.v1');
  let config = null;
  try {
    const parsed = JSON.parse(raw);
    const panels = parsed?.layout?.panels ?? {};
    const lusi = Object.values(panels).find(
      (panel) => panel.params && panel.params.extensionId === 'nai.lusi.engine',
    );
    config = lusi ? lusi.params.config ?? null : null;
  } catch (error) {
    config = { error: String(error) };
  }
  return { before, after: select ? select.value : null, config, formOpen: !!form };
})();

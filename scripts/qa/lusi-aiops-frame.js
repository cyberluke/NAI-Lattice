(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const get = (id) => document.getElementById(id);
  const waitFor = async (check) => {
    for (let i = 0; i < 80; i += 1) {
      const value = check();
      if (value) return value;
      await sleep(100);
    }
    return null;
  };
  const state = await waitFor(() => get('state-chip')?.textContent || null);
  const before = {
    state,
    bridge: get('bridge-chip')?.textContent || null,
    fetch: get('fetch-note')?.textContent || null,
    contentHidden: get('content')?.hidden ?? null,
    unsupportedHidden: get('state-unsupported')?.hidden ?? null,
    errorHidden: get('state-error')?.hidden ?? null,
    loadingHidden: get('state-loading')?.hidden ?? null,
    diagnoseDisabled: get('action-diagnose')?.disabled ?? null,
    laneRows: document.querySelectorAll('#lane-body tr').length,
    diagnosis: [...document.querySelectorAll('#diagnosis-list li')].map((li) => li.textContent),
  };
  if (before.contentHidden !== false) return { ok: false, before };
  get('action-diagnose')?.click();
  const status = await waitFor(() => {
    const alert = get('status-alert');
    if (!alert || alert.hidden) return null;
    return { className: alert.className, text: alert.textContent };
  });
  return {
    ok: true,
    before,
    after: {
      status,
      preparedHidden: get('prepared')?.hidden ?? null,
      preparedEyebrow: get('prepared-eyebrow')?.textContent || null,
      promptLength: get('prompt-text')?.value?.length ?? null,
      contextLength: get('context-json')?.textContent?.length ?? null,
    },
  };
})()

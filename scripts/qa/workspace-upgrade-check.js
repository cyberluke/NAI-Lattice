(() => {
  const key = 'nai.lattice.workspace.v2';
  const raw = localStorage.getItem(key);
  const data = raw ? JSON.parse(raw) : null;
  const saved = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const params = node.params;
    if (
      params &&
      params.moduleType === 'extension' &&
      (params.extensionId === 'nai.lusi.aiops' || params.extensionId === 'nai.lusi.engine')
    ) {
      saved.push({
        id: node.id ?? null,
        extensionId: params.extensionId,
        version: params.extensionVersion,
      });
    }
    for (const value of Object.values(node)) walk(value);
  };
  if (data) walk(data);
  return {
    saved,
    frames: [...document.querySelectorAll('iframe.extension-frame')]
      .map((frame) => frame.getAttribute('src'))
      .filter((src) => src && src.includes('nai.lusi.')),
    tabs: [...document.querySelectorAll('.lattice-tab')]
      .filter((tab) => (tab.textContent || '').includes('LUSI'))
      .map((tab) => ({
        title: tab.textContent?.trim() ?? null,
        panel: tab.getAttribute('data-panel-instance'),
        layout: tab.getAttribute('data-artwork-layout'),
      })),
  };
})()

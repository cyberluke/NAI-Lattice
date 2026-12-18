(() => {
  const key = 'nai.lattice.workspace.v2';
  const raw = localStorage.getItem(key);
  const data = raw ? JSON.parse(raw) : null;
  const extensionPanels = [];
  const legacyPanels = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const params = node.params;
    if (params && params.moduleType === 'extension' && params.extensionId === 'nai.lusi.aiops') {
      extensionPanels.push(node.id ?? null);
    }
    if (params && params.moduleType === 'lusi-aiops') {
      legacyPanels.push(node.id ?? null);
    }
    for (const value of Object.values(node)) walk(value);
  };
  if (data) walk(data);
  const tabs = [...document.querySelectorAll('.lattice-tab')].map((tab) => {
    const img = tab.querySelector('.lattice-tab__art img');
    return {
      title: tab.textContent?.trim() ?? null,
      family: tab.getAttribute('data-module-family'),
      panel: tab.getAttribute('data-panel-instance'),
      layout: tab.getAttribute('data-artwork-layout'),
      art: img?.getAttribute('src') ?? null,
      natural: img ? [img.naturalWidth, img.naturalHeight] : null,
    };
  });
  const frames = [...document.querySelectorAll('iframe.extension-frame')].map((frame) => ({
    src: frame.getAttribute('src'),
  }));
  return {
    ok: extensionPanels.length > 0 && legacyPanels.length === 0,
    tabs,
    frames,
    savedExtensionPanels: extensionPanels,
    savedLegacyPanels: legacyPanels,
  };
})()

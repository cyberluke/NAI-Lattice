(() => {
  const key = 'nai.lattice.workspace.v2';
  const raw = localStorage.getItem(key);
  if (!raw) return { ok: false, error: 'no saved workspace' };
  const data = JSON.parse(raw);
  const changed = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const params = node.params;
    if (params && params.moduleType === 'extension') {
      if (params.extensionId === 'nai.lusi.aiops' && params.extensionVersion !== '1.0.0') {
        params.extensionVersion = '1.0.0';
        params.extensionName = 'LUSI AIOps';
        changed.push(`${node.id}:aiops-1.0.0`);
      }
      if (params.extensionId === 'nai.lusi.engine' && params.extensionVersion !== '1.1.4') {
        params.extensionVersion = '1.1.4';
        params.extensionName = 'LUSI Engine';
        changed.push(`${node.id}:engine-1.1.4`);
      }
    }
    for (const value of Object.values(node)) walk(value);
  };
  walk(data);
  localStorage.setItem(key, JSON.stringify(data));
  return { ok: true, changed };
})()

(() => {
  const key = 'nai.lattice.workspace.v2';
  const raw = localStorage.getItem(key);
  if (!raw) return { ok: false, error: 'no saved workspace' };
  const data = JSON.parse(raw);
  const replaced = [];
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
      params.extensionId === 'nai.lusi.aiops'
    ) {
      replaced.push(node.id ?? null);
      node.params = { moduleType: 'lusi-aiops', instanceId: node.id ?? params.instanceId };
    }
    for (const value of Object.values(node)) walk(value);
  };
  walk(data);
  localStorage.setItem(key, JSON.stringify(data));
  return { ok: true, replaced, rawLength: raw.length };
})()

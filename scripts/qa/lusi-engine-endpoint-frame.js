(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const get = (id) => document.getElementById(id);
  for (let i = 0; i < 120; i += 1) {
    const facts = get('endpoint-facts');
    if (facts && facts.children.length > 0 && (facts.innerText || '').indexOf('loading') < 0) break;
    await sleep(100);
  }
  return {
    facts: get('endpoint-facts')?.innerText ?? null,
    apis: get('endpoint-apis')?.innerText ?? null,
    note: get('endpoint-note')?.textContent ?? null,
    endpointSource: get('endpoint-source')?.textContent ?? null,
  };
})()

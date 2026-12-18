(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const get = (id) => document.getElementById(id);
  for (let i = 0; i < 80; i += 1) {
    if (get('content')?.hidden === false) break;
    await sleep(100);
  }
  return {
    state: get('state-chip')?.textContent ?? null,
    bridge: get('bridge-chip')?.textContent ?? null,
    endpoint: get('fact-endpoint')?.textContent ?? null,
    port: get('fact-port')?.textContent ?? null,
    apiVersion: get('fact-api-version')?.textContent ?? null,
    instance: get('fact-instance')?.textContent ?? null,
    pid: get('fact-pid')?.textContent ?? null,
    apis: get('fact-apis')?.innerText ?? null,
    ollama: get('fact-ollama')?.textContent ?? null,
    diagnosis: [...document.querySelectorAll('#diagnosis-list li')].map((li) => li.textContent),
  };
})()

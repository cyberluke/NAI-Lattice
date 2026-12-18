// QA-only N-Pilot bridge stub. It records the bounded request and returns a
// synthetic acceptance. It is not a real N-Pilot execution and is never used in
// production; the installed NAI OS injects the real bridge.
(() => {
  window.naiNpilot = {
    version: 1,
    aiops: async (request) => {
      window.__qaAiopsRequests = Array.isArray(window.__qaAiopsRequests)
        ? window.__qaAiopsRequests
        : [];
      window.__qaAiopsRequests.push(request);
      return { status: 'accepted', executionId: 'qa-lusi-aiops-1' };
    },
  };
})();

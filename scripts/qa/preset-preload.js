/* eslint-disable */
// QA preload: select a workspace preset before the dashboard boots.
// Usage: node scripts/qa/cdp.mjs --url http://127.0.0.1:5173/lattice/?preset=markets \
//   --preload scripts/qa/preset-preload.js ...
(() => {
  try {
    const preset = new URLSearchParams(location.search).get('preset');
    if (preset === 'markets' || preset === 'saigon') {
      localStorage.setItem('nai.lattice.workspace.preset.v2', preset);
    }
    if (preset === 'default') {
      localStorage.removeItem('nai.lattice.workspace.preset.v2');
    }
    if (preset === 'markets') {
      // v3 is the current canonical dense terminal seed; clear it so QA always
      // renders the seed. Older keys are left alone unless explicitly testing.
      localStorage.removeItem('nai.lattice.workspace.markets.v3');
      localStorage.removeItem('nai.lattice.workspace.markets.v3.corrupt');
    }
  } catch {
    // A storage failure must not block the page.
  }
})();

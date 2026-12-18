/* eslint-disable */
// QA preload for the LUSI artwork check: make the installed LUSI Engine module
// offer OPEN instead of the persisted ACTIVE badge.
(() => {
  try {
    localStorage.setItem('nai.lattice.workspace.preset.v2', 'saigon');
    const raw = localStorage.getItem('nai.lattice.extensions.profile.v1');
    if (raw === null) return;
    const profile = JSON.parse(raw);
    if (profile !== null && typeof profile === 'object' && profile.active !== undefined) {
      delete profile.active['nai.lusi.engine'];
      localStorage.setItem('nai.lattice.extensions.profile.v1', JSON.stringify(profile));
    }
  } catch {
    // A malformed profile must not block the page.
  }
})();

window.__naiClicks = [];
document.addEventListener(
  'click',
  (event) => {
    const target = event.target;
    window.__naiClicks.push({
      text: String(target && target.textContent ? target.textContent.trim().slice(0, 50) : ''),
      tag: target && target.tagName ? target.tagName : '',
      label: target && target.getAttribute ? target.getAttribute('aria-label') : '',
      trusted: event.isTrusted,
      x: event.clientX,
      y: event.clientY,
    });
  },
  true,
);

document.addEventListener('DOMContentLoaded', () => {
  window.__naiDomReady = true;
});

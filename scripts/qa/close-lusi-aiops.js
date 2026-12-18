(() => {
  const button = document.querySelector('[aria-label="Close LUSI AIOps"]');
  if (!button) return 'no close button';
  button.click();
  return 'closed';
})()

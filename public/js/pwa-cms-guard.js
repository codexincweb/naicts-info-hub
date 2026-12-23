(() => {
  const isInstalledApp = () =>
    window.matchMedia('(display-mode: standalone)').matches ||
    window.navigator.standalone === true;

  document.addEventListener('click', event => {
    const link = event.target.closest?.('a[href]');
    if (!link) return;

    const destination = new URL(link.href, window.location.origin);

    if (
      isInstalledApp() &&
      destination.origin === window.location.origin &&
      destination.pathname === '/admin'
    ) {
      event.preventDefault();
      alert('Permission Denied.\nGo Back!!');
    }
  });
})();

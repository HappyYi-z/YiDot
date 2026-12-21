export function registerServiceWorker(): void {
  if (typeof globalThis.window === 'undefined') return;
  if (!('serviceWorker' in navigator)) return;
  globalThis.window.addEventListener('load', () => {
    void navigator.serviceWorker.register('/sw.js').catch(() => {
      // Service worker registration is progressive enhancement.
    });
  });
}

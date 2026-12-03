/// <reference types="vite/client" />

export function registerOfflinePage(path: string) {
  if ("serviceWorker" in navigator && import.meta.env.PROD) {
    void navigator.serviceWorker.register("/driver-offline-sw.js", { scope: path }).catch(() => {});
  }
}

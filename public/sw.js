self.addEventListener('install', event => { self.skipWaiting(); });
self.addEventListener('activate', event => { event.waitUntil(self.clients.claim()); });
self.addEventListener('push', event => {
  let payload = {};
  try { payload = event.data ? event.data.json() : {}; } catch { payload = { title: 'Meu Controle & Finanças', body: event.data?.text() || 'Você tem um novo aviso.' }; }
  const title = payload.title || 'Meu Controle & Finanças';
  const options = {
    body: payload.body || 'Você tem um novo aviso financeiro.',
    icon: '/icon.svg',
    badge: '/icon.svg',
    tag: payload.tag || 'mcf-finance-alert',
    renotify: true,
    data: { url: payload.url || '/#notifications' }
  };
  event.waitUntil(self.registration.showNotification(title, options));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || '/', self.location.origin).href;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      if (client.url.startsWith(self.location.origin) && 'focus' in client) {
        await client.focus();
        client.postMessage({ type: 'OPEN_NOTIFICATIONS' });
        return;
      }
    }
    if (self.clients.openWindow) await self.clients.openWindow(target);
  })());
});
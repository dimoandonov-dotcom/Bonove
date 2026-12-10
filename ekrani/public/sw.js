// Известия от „Екрани“ — показва ги на телефона, дори когато админът е затворен
self.addEventListener('push', e => {
  let d = {}; try { d = e.data.json(); } catch (er) { d = { title: 'Екрани', body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Екрани', { body: d.body || '', icon: '/static/icon.png', badge: '/static/icon.png', tag: d.tag || undefined, renotify: !!d.tag }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(clients.matchAll({ type: 'window' }).then(ws => ws.length ? ws[0].focus() : clients.openWindow('/')));
});

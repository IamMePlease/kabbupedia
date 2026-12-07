// Kabbupedia Service Worker
const CACHE_NAME = 'kabbupedia-cache-v1';

self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  // Let network handle Firestore and external API requests directly
  if (
    event.request.url.includes('firestore.googleapis.com') ||
    event.request.url.includes('firebaseapp.com') ||
    event.request.url.includes('identitytoolkit.googleapis.com') ||
    event.request.url.includes('firebasestorage.googleapis.com') ||
    event.request.method !== 'GET'
  ) {
    return;
  }
  
  // Stale-while-revalidate or network-first for local assets
  event.respondWith(
    fetch(event.request).catch(() => caches.match(event.request))
  );
});

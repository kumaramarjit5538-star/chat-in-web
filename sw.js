/**
 * @fileoverview ZeroChat Service Worker (PWA Offline Shell & Cache Manager)
 * @module sw
 * @description Provides offline app shell availability on GitHub Pages (HTTPS),
 * cache-first static asset serving with background network refresh, safe fallback
 * to index.html for navigation requests, and full cache purge support on Nuke/Reset.
 */

'use strict';

const CACHE_VERSION = 'zerochat-pwa-v4.2.0';
const RUNTIME_CACHE = 'zerochat-runtime-v4.2.0';

const CORE_ASSETS = [
  './',
  './index.html',
  './style.css',
  './config.js',
  './manifest.json',
  './db.js',
  './crypto.js',
  './transfer.js',
  './app.js'
];

/**
 * Install Event: Pre-cache core app shell assets using relative paths (./)
 * so deployment works cleanly on any GitHub Pages subpath or custom domain.
 */
self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_VERSION);
      await Promise.all(
        CORE_ASSETS.map(async (asset) => {
          try {
            const response = await fetch(asset, { cache: 'no-cache' });
            if (response && response.ok) {
              await cache.put(asset, response);
            }
          } catch (err) {
            // Ignore individual missing files during early phased development
            console.warn('[SW] Optional pre-cache skip:', asset, err?.message || err);
          }
        })
      );
      await self.skipWaiting();
    })()
  );
});

/**
 * Activate Event: Clean up stale caches from older versions and claim clients immediately.
 */
self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key !== CACHE_VERSION && key !== RUNTIME_CACHE)
          .map((staleKey) => caches.delete(staleKey))
      );
      await self.clients.claim();
    })()
  );
});

/**
 * Fetch Event:
 * - Navigation requests: Network-first with offline fallback to cached ./index.html
 * - Same-origin static assets: Cache-first with background revalidation
 * - Cross-origin requests (e.g., PeerJS / STUN / CDN): Pass through directly without caching
 */
self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  const isSameOrigin = url.origin === self.location.origin;

  if (!isSameOrigin) {
    return;
  }

  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const networkResponse = await fetch(request);
          if (networkResponse && networkResponse.ok) {
            const cache = await caches.open(CACHE_VERSION);
            cache.put('./index.html', networkResponse.clone());
          }
          return networkResponse;
        } catch (_err) {
          const cache = await caches.open(CACHE_VERSION);
          return (
            (await cache.match('./index.html')) ||
            (await cache.match('./')) ||
            new Response('ZeroChat Offline — App shell unavailable.', {
              status: 503,
              statusText: 'Service Unavailable',
              headers: { 'Content-Type': 'text/plain; charset=utf-8' }
            })
          );
        }
      })()
    );
    return;
  }

  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_VERSION);
      const cached = await cache.match(request);
      if (cached) {
        // Revalidate in background when online
        fetch(request)
          .then((fresh) => {
            if (fresh && fresh.ok) {
              cache.put(request, fresh.clone());
            }
          })
          .catch(() => {});
        return cached;
      }

      try {
        const freshResponse = await fetch(request);
        if (freshResponse && freshResponse.ok && freshResponse.type === 'basic') {
          const runtime = await caches.open(RUNTIME_CACHE);
          runtime.put(request, freshResponse.clone());
        }
        return freshResponse;
      } catch (_err) {
        return new Response('', { status: 504, statusText: 'Gateway Timeout' });
      }
    })()
  );
});

/**
 * Message Event: Allows app.js to trigger skipWaiting, force refresh, or wipe all caches.
 */
self.addEventListener('message', (event) => {
  const action = event.data?.type;
  if (action === 'SKIP_WAITING') {
    self.skipWaiting();
  } else if (action === 'CLEAR_ALL_CACHES') {
    event.waitUntil(
      (async () => {
        const keys = await caches.keys();
        await Promise.all(keys.map((k) => caches.delete(k)));
        if (event.ports && event.ports[0]) {
          event.ports[0].postMessage({ cleared: true });
        }
      })()
    );
  }
});

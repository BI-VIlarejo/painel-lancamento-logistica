/**
 * Service Worker dedicado ao Terminal PWA do Ônibus (escopo `/onibus/`).
 *
 * - Garante que o app do motorista reabra mesmo sem sinal de internet (especialmente no
 *   Motorola E20 de 2 GB RAM, onde o Android pode encerrar a aba em segundo plano);
 * - Faz precache do shell `/onibus-terminal.html`, manifest, ícones e modelos MediaPipe WASM;
 * - Usa Cache-First para assets estáticos `/assets/*` e `/models/mediapipe/*`;
 * - NUNCA intercepta ou cacheia rotas `/api/*` (respeitando `no-store` e o fallback `IndexedDB`).
 */

const CACHE_NAME = "vilarejo-onibus-terminal-v1";

const PRECACHE_URLS = [
  "/onibus-terminal.html",
  "/onibus-terminal.webmanifest",
  "/favicon-32x32.png",
  "/icon-192.png",
  "/icon-512.png",
  "/models/mediapipe/face_landmarker.task",
  "/models/mediapipe/wasm/vision_wasm_internal.js",
  "/models/mediapipe/wasm/vision_wasm_internal.wasm",
  "/models/mediapipe/wasm/vision_wasm_module_internal.js",
  "/models/mediapipe/wasm/vision_wasm_module_internal.wasm",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        Promise.all(
          PRECACHE_URLS.map((url) =>
            cache.add(new Request(url, { cache: "reload" })).catch(() => undefined),
          ),
        ),
      )
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith("vilarejo-onibus-terminal-") && key !== CACHE_NAME)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Nunca cacheia APIs ou rotas autenticadas do portal
  if (url.pathname.startsWith("/api/")) return;

  // Navegação do terminal PWA: Network-First para pegar deploys novos, fallback offline ao shell
  if (request.mode === "navigate" && url.pathname.startsWith("/onibus/terminal")) {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            void caches.open(CACHE_NAME).then((cache) => cache.put("/onibus-terminal.html", copy));
          }
          return response;
        })
        .catch(async () => {
          const cached = await caches.match("/onibus-terminal.html");
          return cached || Response.error();
        }),
    );
    return;
  }

  // Assets buildados do Vite (hash imutável), modelos MediaPipe e ícones: Cache-First
  const isCacheableStatic =
    url.pathname.startsWith("/assets/") ||
    url.pathname.startsWith("/models/mediapipe/") ||
    url.pathname === "/onibus-terminal.webmanifest" ||
    url.pathname.endsWith(".png") ||
    url.pathname.endsWith(".ico");

  if (!isCacheableStatic) return;

  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached;
      return fetch(request).then((response) => {
        if (response.ok) {
          const copy = response.clone();
          void caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        }
        return response;
      });
    }),
  );
});

/* 天気ボード Service Worker
   - ページ本体（index.html・アイコン等）：ネット優先。圏外ではキャッシュから表示（更新は通信できた時点で自動反映）
   - 外部ライブラリ・フォント（Chart.js / Leaflet / Sortable / Google Fonts）：キャッシュを即返しつつ裏で更新（stale-while-revalidate）
   - 気象データ・地図タイルなど：このファイルでは扱わない（ページ側が保存済みの予報データを使う）

   キャッシュの世代管理:
   - キャッシュ名は SW_VERSION から一元的に決まる。ライブラリやアイコンを差し替えたら
     SW_VERSION を上げる（例: 'v2' -> 'v3'）こと。activate 時に旧世代の wb-* キャッシュは
     すべて削除されるので、古いファイルが端末に残り続けることはない。 */
const SW_VERSION = 'v2';
const SHELL_CACHE = `wb-shell-${SW_VERSION}`;
const LIB_CACHE = `wb-libs-${SW_VERSION}`;
const SHELL_FILES = ['./', './index.html', './manifest.webmanifest', './icon-192.png', './icon-512.png', './apple-touch-icon.png'];
const LIB_HOSTS = ['cdn.jsdelivr.net', 'unpkg.com', 'fonts.googleapis.com', 'fonts.gstatic.com'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(SHELL_CACHE).then((c) => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('wb-') && k !== SHELL_CACHE && k !== LIB_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (url.origin === self.location.origin) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(SHELL_CACHE).then((c) => c.put(req, copy));
          }
          return res;
        })
        .catch(() => caches.match(req, { ignoreSearch: true }).then((hit) => hit || caches.match('./index.html')))
    );
    return;
  }

  if (LIB_HOSTS.includes(url.hostname)) {
    event.respondWith(
      caches.open(LIB_CACHE).then((c) =>
        c.match(req).then((hit) => {
          const refresh = fetch(req)
            .then((res) => {
              if (res && (res.ok || res.type === 'opaque')) c.put(req, res.clone());
              return res;
            })
            .catch(() => hit);
          return hit || refresh;
        })
      )
    );
  }
});

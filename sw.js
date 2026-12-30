/* 天気ボード Service Worker
   - ページ本体（index.html・アイコン等）：ネット優先。圏外ではキャッシュから表示（更新は通信できた時点で自動反映）
     保存版があるときは、4秒待っても応答がなければ保存版を先に出す（電波の弱い現場で白い画面のまま待たないように。v4）
   - 外部ライブラリ・フォント（Chart.js / Leaflet / Sortable / Google Fonts）：キャッシュを即返しつつ裏で更新（stale-while-revalidate）
   - 気象データ・地図タイルなど：このファイルでは扱わない（ページ側が保存済みの予報データを使う）

   キャッシュの世代管理:
   - キャッシュ名は SW_VERSION から一元的に決まる。ライブラリやアイコンを差し替えたら
     SW_VERSION を上げる（例: 'v2' -> 'v3'）こと。activate 時に旧世代の wb-* キャッシュは
     すべて削除されるので、古いファイルが端末に残り続けることはない。 */
const SW_VERSION = 'v6';
const NET_TIMEOUT_MS = 4000;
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
    // 版の確認（?v=時刻）は保存しない。保存すると、圏外で古い版のほうが開くことがある（v5）
    if (url.searchParams.has('v')) return;
    // ページは ? 以降を除いた1つだけを保存する
    const key = req.mode === 'navigate' ? url.origin + url.pathname : req;
    const network = fetch(req).then((res) => {
      if (res && res.ok) {
        const copy = res.clone();
        return caches.open(SHELL_CACHE).then((c) => c.put(key, copy)).then(() => res, () => res);
      }
      return res;
    });
    // 保存版への切り替えで先に返しても、通信は最後まで続けて保存を更新する
    event.waitUntil(network.catch(() => {}));
    event.respondWith((async () => {
      const cached = (await caches.match(req, { ignoreSearch: true })) || (req.mode === 'navigate' ? await caches.match('./index.html') : undefined);
      if (!cached) {
        try { return await network; } catch (e) { return (await caches.match('./index.html')) || Response.error(); }
      }
      let timer;
      const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), NET_TIMEOUT_MS); });
      try {
        const res = await Promise.race([network, late]);
        return res || cached;
      } catch (e) {
        return cached;
      } finally {
        clearTimeout(timer);
      }
    })());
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

/* ===== 通知（v22.34）=====
   裏方 weather-board-api から中身のない Push が届いたら、/api/push/pending で知らせる内容を受け取って表示する。
   すでに表示したものは時刻で覚えておき、二重に出さない（記録は wb- で始まらない名前のキャッシュに置く）。 */
const WB_API = 'https://weather-board-api.montajun.workers.dev';
const NOTIFY_STATE = 'notify-state';
async function lastShown() {
  try { const r = await (await caches.open(NOTIFY_STATE)).match('/last'); return r ? Number(await r.text()) || 0 : 0; } catch (e) { return 0; }
}
async function setLastShown(ts) {
  try { await (await caches.open(NOTIFY_STATE)).put('/last', new Response(String(ts))); } catch (e) {}
}
self.addEventListener('push', (event) => {
  event.waitUntil((async () => {
    let msgs = [];
    try {
      const sub = await self.registration.pushManager.getSubscription();
      const r = await fetch(WB_API + '/api/push/pending', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint: sub && sub.endpoint }) });
      msgs = ((await r.json()).msgs || []).filter((m) => m && m.title);
    } catch (e) {}
    const since = await lastShown();
    let fresh = msgs.filter((m) => (m.ts || 0) > since);
    if (!fresh.length) fresh = msgs.slice(0, 1);
    if (!fresh.length) fresh = [{ title: '天気ボード', body: '新しいお知らせがあります。ボードを開いて確認してください', tag: 'wb' }];
    for (const m of fresh.slice(0, 4).reverse()) {
      await self.registration.showNotification(m.title, {
        body: m.body || '', tag: m.tag || 'wb', renotify: true, requireInteraction: !!m.urgent,
        icon: 'icon-192.png', badge: 'icon-192.png', data: { url: m.url || self.registration.scope },
      });
    }
    await setLastShown(Math.max(since, ...msgs.map((m) => m.ts || 0)));
  })());
});
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || self.registration.scope;
  let targetTab = '';
  try { targetTab = new URL(url, self.registration.scope).searchParams.get('tab') || ''; } catch (e) {}
  event.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const hit = list.find((c) => c.url.startsWith(self.registration.scope));
    if (hit) {
      await hit.focus();
      if (targetTab) {
        try { hit.postMessage({ type: 'wb-open-tab', tab: targetTab, url }); } catch (e) {}
      }
      return;
    }
    await self.clients.openWindow(url);
  })());
});

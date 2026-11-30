/**
 * DME push service worker fragment（standalone web / PWA）。
 *
 * 由 workbox generateSW 经 importScripts('/dme-push-sw.js?v=<ver>') 合入 sw.js。
 * 版本常量必须手动 bump：仅改被 importScripts 的文件不会触发 SW 更新，
 * sw.js 内容须变化（ver 进入 importScripts URL）。
 *
 * ⚠️ iOS 规则：每个 push 事件必须 showNotification——静默推送会被 Safari
 * 吊销订阅。payload 不含任何消息内容，通知文案是本地通用文本。
 */

const DME_PUSH_SW_VERSION = 3;

// r8.9：wake payload 携带匹配到的 wake token（{"t":"w","k":<token>}），据此
// 查本地 token→会话标题 映射（IndexedDB dme-push-titles/titles，页面侧
// savePushTitles 全量重写）显示会话名；匹配不到兜底「隐世」（zh）/「DME」
// （en）。映射只在本机，从不上传服务端（隐私不变量）。localStorage 在 SW
// 上下文不可用，必须 IndexedDB；全程 try/catch 兜底（IDB 不可用 → null）。
function dmeIdbGetTitle(token) {
  return new Promise((resolve) => {
    if (!token) {
      resolve(null);
      return;
    }
    try {
      const req = indexedDB.open('dme-push-titles', 1);
      req.onsuccess = () => {
        const db = req.result;
        try {
          const tx = db.transaction('titles', 'readonly');
          const get = tx.objectStore('titles').get(token);
          get.onsuccess = () => {
            db.close();
            const v = get.result;
            resolve(typeof v === 'string' && v ? v : null);
          };
          get.onerror = () => { db.close(); resolve(null); };
        } catch (err) {
          try { db.close(); } catch (e) {}
          resolve(null);
        }
      };
      req.onerror = () => resolve(null);
    } catch (err) {
      resolve(null);
    }
  });
}

// r8.5：verify nonce 落 IndexedDB（SW 与页面同源共享）——iOS PWA 冷启动慢，
// verify push 可能先于页面就绪到达，postMessage 发给未挂监听器的 client 会
// 静默丢失，nonce 无人处理 → 注册永远 pending → 每次打开都重发 verify（弹
// 「推送已开启」）。SW 先落 IDB，页面装配后主动取出 verify，nonce 不再丢。
// localStorage 在 SW 上下文不可用，必须 IndexedDB；全程 try/catch 兜底。
function dmeIdbStoreNonce(nonce) {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open('dme-push-verify', 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('nonces')) {
          db.createObjectStore('nonces');
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        try {
          const tx = db.transaction('nonces', 'readwrite');
          tx.objectStore('nonces').put(nonce, 'latest');
          tx.oncomplete = () => { db.close(); resolve(); };
          tx.onerror = () => { db.close(); resolve(); };
          tx.onabort = () => { db.close(); resolve(); };
        } catch (err) {
          try { db.close(); } catch (e) {}
          resolve();
        }
      };
      req.onerror = () => resolve();
    } catch (err) {
      resolve(); // IDB 不可用：退化回仅靠 postMessage 的旧行为
    }
  });
}

self.addEventListener('push', (event) => {
  // ⚠️ iOS 规则：无论 payload 是否可解析，都必须 showNotification——
  // 静默 push（含空 payload / 畸形 payload）会被 Safari 吊销订阅。
  let data = null;
  try {
    data = event.data ? event.data.json() : null;
  } catch (err) {
    data = null;
  }

  const lang = (self.navigator && self.navigator.language) || 'en';
  const zh = /^zh/i.test(lang);
  const isVerify = !!(data && data.t === 'v');
  const body = isVerify
    ? (zh ? '推送已开启' : 'Push enabled')
    : (zh ? '你有新消息' : 'You have a new message');

  event.waitUntil(
    (async () => {
      // r8.9：标题优先取会话名（wake payload 的 k = 匹配到的 wake token，
      // 查本地 token→标题 映射）；匹配不到（映射未就绪 / token 已轮换 /
      // IDB 不可用 / verify）兜底「隐世」（zh）/「DME」（en）。
      const matchedTitle = !isVerify && data && typeof data.k === 'string'
        ? await dmeIdbGetTitle(data.k)
        : null;
      const title = matchedTitle || (zh ? '隐世' : 'DME');
      // 无条件显示通知（即使有打开的页面）。
      // r8.6：wake 通知 renotify: true——固定 tag 'dme-wake' + renotify:false
      // 时，第一条通知留在通知中心后，后续同 tag 通知会静默替换（不发声
      // 不弹横幅），体感是「别人的消息没有 push」。renotify 让同 tag 替换
      // 时重新提醒（每条新消息都该提醒）；同 tag 仍保留合并语义。
      // verify 保持 renotify:false——重复验证通知静默替换即可，不必打扰。
      await self.registration.showNotification(title, {
        body,
        tag: isVerify ? 'dme-verify' : 'dme-wake',
        renotify: !isVerify,
      });
      // verify：先落 IDB 再转发页面（r8.5 nonce 不丢）
      if (isVerify && data && typeof data.n === 'string' && data.n) {
        await dmeIdbStoreNonce(data.n);
      }
      // 同时转发给所有页面客户端，让 DME 立即 pollOnce / 处理 verify nonce。
      // 畸形 payload 也原样转发（页面侧按 t 分发，无 t 则只 poll）。
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of clients) {
        client.postMessage({ type: 'DME_PUSH_WAKE', payload: data });
      }
    })(),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    (async () => {
      const clientList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of clientList) {
        if ('focus' in client) {
          await client.focus();
          return;
        }
      }
      await self.clients.openWindow('/');
    })(),
  );
});

// 浏览器重签订阅（pushsubscriptionchange）：SW 不持有 applicationServerKey，
// 只做旧订阅清理并广播新订阅给页面，由页面侧 transport/registration 重新注册。
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    (async () => {
      if (event.oldSubscription) {
        try {
          await event.oldSubscription.unsubscribe();
        } catch (err) {
          // 尽力而为
        }
      }
      const newSubscription = event.newSubscription ? event.newSubscription.toJSON() : null;
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of clients) {
        client.postMessage({ type: 'DME_PUSH_SUBSCRIPTION_CHANGED', payload: newSubscription });
      }
    })(),
  );
});

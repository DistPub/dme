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

const DME_PUSH_SW_VERSION = 1;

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
  const title = 'DME';
  const isVerify = !!(data && data.t === 'v');
  const body = isVerify
    ? (zh ? '推送已开启' : 'Push enabled')
    : (zh ? '你有新消息' : 'You have a new message');

  event.waitUntil(
    (async () => {
      // 无条件显示通知（即使有打开的页面）。
      await self.registration.showNotification(title, {
        body,
        tag: isVerify ? 'dme-verify' : 'dme-wake',
        renotify: false,
      });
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

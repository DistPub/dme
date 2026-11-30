/**
 * push/standalone.ts - 独立 web / PWA 的 push transport。
 *
 * 使用 DME 自己的 Service Worker（public/dme-push-sw.js，经 workbox
 * importScripts 合入 sw.js）。订阅在第一方 origin 上完成，通知权限归 DME。
 *
 * iOS 规则由 SW 保证：每个 push 都 showNotification（见 dme-push-sw.js）。
 */

import type { PushTransport, PushSubscriptionPayload } from './transport';
import type { EmbedPushSubscription } from './types';

function base64UrlToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64Url.length % 4)) % 4);
  const base64 = (base64Url + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const buffer = new ArrayBuffer(raw.length);
  const output = new Uint8Array(buffer);
  for (let i = 0; i < raw.length; i++) {
    output[i] = raw.charCodeAt(i);
  }
  return output;
}

function toPayload(sub: PushSubscriptionJSON): PushSubscriptionPayload | null {
  if (!sub.endpoint || !sub.keys?.p256dh || !sub.keys?.auth) return null;
  return { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } };
}

export class StandalonePushTransport implements PushTransport {
  readonly mode = 'standalone' as const;

  // 单一 message listener + 当前 handler 引用：避免 session 切换重挂 effect
  // 时监听器累积（review medium6/W4），handler 置 null 即解除分发。
  private wakeHandler: ((payload: Record<string, unknown> | null) => void) | null = null;
  private subChangedHandler: ((sub: EmbedPushSubscription | null) => void) | null = null;
  private listenerBound = false;

  private ensureListener(): void {
    if (this.listenerBound || !('serviceWorker' in navigator)) return;
    this.listenerBound = true;
    navigator.serviceWorker.addEventListener('message', (event: MessageEvent) => {
      const data = event.data as { type?: string; payload?: unknown } | null;
      if (!data) return;
      if (data.type === 'DME_PUSH_WAKE') {
        this.wakeHandler?.((data.payload as Record<string, unknown>) ?? null);
      } else if (data.type === 'DME_PUSH_SUBSCRIPTION_CHANGED') {
        const payload = (data.payload as PushSubscriptionJSON | null) ?? null;
        this.subChangedHandler?.(payload ? toPayload(payload) : null);
      }
    });
  }

  async subscribe(vapidPublicKey: string, _did: string): Promise<PushSubscriptionPayload | null> {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
      return null;
    }
    const registration = await navigator.serviceWorker.ready;
    const existing = await registration.pushManager.getSubscription();
    const subscription =
      existing ??
      (await registration.pushManager.subscribe({
        userVisibleOnly: true, // iOS 规则：每条 push 必须有可见通知
        applicationServerKey: base64UrlToUint8Array(vapidPublicKey),
      }));
    return toPayload(subscription.toJSON());
  }

  /**
   * r8.3：当前活订阅对账。iOS Safari 不触发 pushsubscriptionchange 且会
   * 静默作废/更换订阅，sync 每次都必须拿它与本地缓存比对（调用方负责
   * 以活订阅为准、旧 endpoint 作 previousEndpoint）。
   */
  async getLiveSubscription(): Promise<PushSubscriptionPayload | null> {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
      return null;
    }
    try {
      const registration = await navigator.serviceWorker.ready;
      const sub = await registration.pushManager.getSubscription();
      return sub ? toPayload(sub.toJSON()) : null;
    } catch {
      return null;
    }
  }

  async unsubscribe(endpoint: string, _did: string): Promise<void> {
    if (!('serviceWorker' in navigator)) return;
    const registration = await navigator.serviceWorker.ready;
    const sub = await registration.pushManager.getSubscription();
    if (sub && sub.endpoint === endpoint) {
      await sub.unsubscribe();
    }
  }

  onWake(handler: ((payload: Record<string, unknown> | null) => void) | null): void {
    this.ensureListener();
    this.wakeHandler = handler;
  }

  onSubscriptionChanged(cb: ((subscription: EmbedPushSubscription | null) => void) | null): void {
    this.ensureListener();
    this.subChangedHandler = cb;
  }
}

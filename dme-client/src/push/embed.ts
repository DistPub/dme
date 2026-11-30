/**
 * push/embed.ts - fatesky iframe 内的 push transport（订阅委托）。
 *
 * 跨源 iframe 拿不到通知权限（浏览器权限模型），订阅/退订必须委托给
 * fatesky 顶层：DME → DME_PUSH_SUBSCRIBE{did, requestId, vapidPublicKey}
 * → fatesky 自己订阅 → DME_PUSH_SUBSCRIPTION 回传。
 *
 * wake：fatesky SW push → 页面 → iframe（DME_PUSH_WAKE）。
 * 浏览器重签订阅：fatesky SW → 页面 → 所有 iframe（DME_PUSH_SUBSCRIPTION_CHANGED）。
 * 协议契约见 src/embed/protocol.ts（与 fatesky constants.ts byte-for-byte 同步）。
 */

import { requestPushSubscription, sendPushUnsubscribe, onPushWake, onPushSubscriptionChanged } from '../embed/bridge';
import type { PushTransport, PushSubscriptionPayload } from './transport';
import type { EmbedPushSubscription } from './types';

export class EmbedPushTransport implements PushTransport {
  readonly mode = 'embed' as const;

  async subscribe(vapidPublicKey: string, did: string): Promise<PushSubscriptionPayload | null> {
    const sub = await requestPushSubscription(did, vapidPublicKey);
    if (!sub) return null;
    return { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } };
  }

  async unsubscribe(endpoint: string, did: string): Promise<void> {
    await sendPushUnsubscribe(did, endpoint);
  }

  onWake(handler: ((payload: Record<string, unknown> | null) => void) | null): void {
    onPushWake(handler);
  }

  onSubscriptionChanged(cb: ((subscription: EmbedPushSubscription | null) => void) | null): void {
    onPushSubscriptionChanged(cb);
  }
}

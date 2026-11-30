/**
 * push/none.ts - 原生端 / 禁用态 transport：全部 no-op。
 * 原生端不走 web push（未来接 APNs/FCM 属独立课题，见计划「非目标」）。
 */

import type { PushTransport, PushSubscriptionPayload } from './transport';
import type { EmbedPushSubscription } from './types';

export class NonePushTransport implements PushTransport {
  readonly mode = 'none' as const;

  async subscribe(_vapidPublicKey: string, _did: string): Promise<PushSubscriptionPayload | null> {
    return null;
  }

  async unsubscribe(_endpoint: string, _did: string): Promise<void> {
    // no-op
  }

  onWake(_handler: (payload: Record<string, unknown> | null) => void): void {
    // no-op
  }

  onSubscriptionChanged(_cb: (subscription: EmbedPushSubscription | null) => void): void {
    // no-op
  }
}

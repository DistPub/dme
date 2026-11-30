/**
 * push/transport.ts - Web Push 传输抽象。
 *
 * 三种实现（selectPushTransport() 按运行环境选择）：
 *   - standalone：独立 web / PWA，DME 自己的 Service Worker 订阅（第一方 origin，可拿通知权限）。
 *   - embed：fatesky iframe 内——跨源 iframe 拿不到通知权限，订阅/退订经 postMessage
 *     委托给 fatesky 顶层（DME_PUSH_SUBSCRIBE / DME_PUSH_UNSUBSCRIBE），wake 由
 *     fatesky SW → 页面 → iframe 转发（DME_PUSH_WAKE）。
 *   - none：原生端 / 禁用状态，全部 no-op。
 *
 * 关键约束（iOS 规则）：每个 push 必须 showNotification——这在 SW 内完成，
 * transport 只负责把 payload 转交给页面（分发 verify/wake）。
 */

import { Platform } from 'react-native';
import { isEmbedContext } from '../embed/protocol';
import type { EmbedPushSubscription } from './types';

export type PushTransportMode = 'standalone' | 'embed' | 'none';

/** 订阅载荷（PushSubscriptionJSON 的关键字段子集）。 */
export type PushSubscriptionPayload = {
  endpoint: string;
  keys: { p256dh: string; auth: string };
};

export interface PushTransport {
  readonly mode: PushTransportMode;
  /**
   * 订阅并返回 endpoint/keys。embed 模式委托 fatesky；
   * 返回 null = 不可用（权限拒绝 / 宿主未实现 / iOS 非 PWA）。
   * 抛错 = 订阅失败（由调用方提示）。
   */
  subscribe(vapidPublicKey: string, did: string): Promise<PushSubscriptionPayload | null>;
  /** 退订。embed 模式带 did（fatesky 侧引用计数，空集才真正 unsubscribe）。 */
  unsubscribe(endpoint: string, did: string): Promise<void>;
  /** wake/verify payload 分发入口（payload 为 SW push event 的原始 JSON）。置 null 解除监听。 */
  onWake(handler: ((payload: Record<string, unknown> | null) => void) | null): void;
  /** 浏览器重新签发订阅（pushsubscriptionchange）广播。置 null 解除监听。 */
  onSubscriptionChanged(cb: ((subscription: EmbedPushSubscription | null) => void) | null): void;
  /**
   * r8.3：读取浏览器当前活订阅（pushManager.getSubscription()），无则 null。
   * 仅 standalone 实现——iOS Safari 不触发 pushsubscriptionchange 且会静默
   * 作废/更换订阅，sync 必须拿它与本地缓存对账。embed（fatesky 托管订阅）
   * 与 none 不实现：调用方必须判「方法是否存在」，绝不能把未实现当成
   * 「订阅已死」去强制重订阅。
   */
  getLiveSubscription?(): Promise<PushSubscriptionPayload | null>;
}

export function selectPushTransport(): PushTransport {
  if (Platform.OS !== 'web') {
    // 动态 import 避免 native bundle 拉入 web 代码。
    const { NonePushTransport } = require('./none') as typeof import('./none');
    return new NonePushTransport();
  }
  if (isEmbedContext()) {
    const { EmbedPushTransport } = require('./embed') as typeof import('./embed');
    return new EmbedPushTransport();
  }
  const { StandalonePushTransport } = require('./standalone') as typeof import('./standalone');
  return new StandalonePushTransport();
}

export type { EmbedPushSubscription };

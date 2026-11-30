/**
 * push/types.ts - push 模块内部类型（与 fatesky SW/页面约定的 payload 形状）。
 */

/** fatesky SW / 页面转发的 push payload（server 只发 {"t":"w"} / {"t":"v","n":...}）。 */
export type PushWakePayload = {
  /** "w" = wake（有新信封，来拉取）；"v" = verify（带 nonce 的测试 push）。 */
  t: 'w' | 'v';
  /** verify push 的 nonce（t === 'v' 时存在）。 */
  n?: string;
};

/**
 * DME_PUSH_SUBSCRIPTION_CHANGED / DME_PUSH_SUBSCRIPTION 携带的订阅形状
 * （PushSubscriptionJSON 的关键子集；null = 浏览器已无有效订阅）。
 */
export type EmbedPushSubscription = {
  endpoint: string;
  keys: { p256dh: string; auth: string };
} | null;

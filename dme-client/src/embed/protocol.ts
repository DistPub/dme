/**
 * DME embed protocol — single source of truth for the postMessage constants and
 * parent-origin whitelist shared with fatesky's `src/lib/dme-embed/constants.ts`.
 *
 * Message names and the protocol version string MUST stay byte-for-byte in sync
 * across both repos. When fatesky's constants.ts changes, mirror it here.
 */

import { Platform } from 'react-native';

/** Version of the postMessage protocol spoken between the app and the embed. */
export const DME_EMBED_PROTOCOL = 'dme-embed/v1';

/** Message type names exchanged over the embed bridge. */
export const DME_MSG = {
  READY: 'DME_READY',
  TOKEN: 'DME_TOKEN',
  SESSION_INVALID: 'DME_SESSION_INVALID',
  UNREAD: 'DME_UNREAD',
  // DME → fatesky: 用户需要在 DME 内做恢复动作（会话异常：sibling-rotated /
  // forked / desynced 横幅）。payload {needed: boolean, count: number}，
  // count = 需要处理的会话数。仅 embed 模式发送。
  ACTION_NEEDED: 'DME_ACTION_NEEDED',
  CHAT_ACTIVE: 'DME_CHAT_ACTIVE',
  PING: 'DME_PING',
  PONG: 'DME_PONG',
  STORAGE_LOAD: 'DME_STORAGE_LOAD',
  STORAGE_SET: 'DME_STORAGE_SET',
  STORAGE_REMOVE: 'DME_STORAGE_REMOVE',
  STORAGE_CLEAR: 'DME_STORAGE_CLEAR',
  STORAGE_DATA: 'DME_STORAGE_DATA',
  NAVIGATE: 'DME_NAVIGATE',
  OPEN_URL: 'DME_OPEN_URL',
  SHARE: 'DME_SHARE',
  START_CHAT: 'DME_START_CHAT',
  // Binary file-byte delegation (embed storage for the actual media, which the
  // KV STORAGE_* channel cannot hold — localStorage is ~5MB and base64 would
  // evict the messages themselves). fatesky persists these in its own
  // first-party IndexedDB, scoped per-DID.
  BLOB_SET: 'DME_BLOB_SET', // DME → fatesky: persist a file's bytes {fileId, value(base64), mimeType}
  BLOB_GET: 'DME_BLOB_GET', // DME → fatesky: request bytes {requestId, fileId}
  BLOB_DATA: 'DME_BLOB_DATA', // fatesky → DME: response {requestId, value(base64)|null, mimeType}
  BLOB_REMOVE: 'DME_BLOB_REMOVE', // DME → fatesky: delete a file's bytes {fileId}
  // Web Push 订阅委托（跨源 iframe 拿不到通知权限，订阅/退订由 fatesky 顶层代持）。
  // 协议契约与 fatesky src/lib/dme-embed/constants.ts byte-for-byte 同步。
  // fatesky SW 侧规则：每个 push 必须 showNotification（iOS 规则），payload 零消息内容。
  PUSH_SUBSCRIBE: 'DME_PUSH_SUBSCRIBE', // DME → fatesky: {did, requestId, vapidPublicKey}
  PUSH_SUBSCRIPTION: 'DME_PUSH_SUBSCRIPTION', // fatesky → DME: {did, requestId, subscription: PushSubscriptionJSON|null, error?: 'denied'|'unsupported'}
  PUSH_UNSUBSCRIBE: 'DME_PUSH_UNSUBSCRIBE', // DME → fatesky: {did, requestId, endpoint}
  PUSH_UNSUBSCRIBED: 'DME_PUSH_UNSUBSCRIBED', // fatesky → DME: {did, requestId}
  PUSH_WAKE: 'DME_PUSH_WAKE', // fatesky → DME: {...原始 push payload...}（{"t":"w"} 或 {"t":"v","n":<nonce>}）
  PUSH_SUBSCRIPTION_CHANGED: 'DME_PUSH_SUBSCRIPTION_CHANGED', // fatesky → DME: {subscription: PushSubscriptionJSON|null}（广播，无 requestId）
  // r9 增量（需求 B/D/E）：推送设置单向同步 + 标题映射委托 + verify nonce 桥接取回。
  // 协议契约仍与 fatesky src/lib/dme-embed/constants.ts byte-for-byte 同步。
  PUSH_SETTINGS: 'DME_PUSH_SETTINGS', // fatesky → DME: {enabled: boolean}（fatesky 主开关，单向同步；装配前多条只留最新值）
  PUSH_TITLES: 'DME_PUSH_TITLES', // DME → fatesky: {titles: Record<token, 标题>}（全量重写，fatesky origin IDB，SW 渲染会话名）
  PUSH_VERIFY_LOAD: 'DME_PUSH_VERIFY_LOAD', // DME → fatesky: {requestId}（装配后拉取 SW 落盘的 verify nonce）
  PUSH_VERIFY_DATA: 'DME_PUSH_VERIFY_DATA', // fatesky → DME: {requestId, nonce: string|null}（fatesky 不清 nonce，回包丢失下次再拉）
} as const;

/** Payload of the inbound `DME_SHARE` message (fatesky → DME). */
export type EmbedSharePayload = {
  /** Post AT URI (`at://did:plc:xxx/app.bsky.feed.post/yyy`). */
  uri: string;
  /** Shareable web link (`https://app.hukoubook.com/...`). */
  url: string;
  /** Optional HTML embed snippet — currently unused by DME. */
  html?: string;
};

/**
 * Payload of the inbound `DME_START_CHAT` message (fatesky → DME): request to
 * open (or create) a 1v1 conversation with the target user. `handle` is
 * display-only — DME must not depend on its presence.
 */
export type EmbedStartChatPayload = {
  /** Target user DID (`did:plc:xxxxxxxx`). */
  did: string;
  /** Target user's current handle, display-only. */
  handle?: string;
};

/** Credentials handed to the embed via the `DME_TOKEN` message. */
export type EmbedTokenPayload = {
  did: string;
  handle: string;
  accessJwt: string;
  refreshJwt: string;
  service?: string;
};

/** Origin of the fatesky parent app, used when `document.referrer` is unusable. */
export const FALLBACK_PARENT_ORIGIN = 'https://app.hukoubook.com';

const LOCALHOST_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

/**
 * Whether the given origin is an allowed parent frame origin: the production
 * fatesky origin or a localhost/127.0.0.1 dev host.
 */
export function isAllowedParentOrigin(origin: string): boolean {
  return origin === FALLBACK_PARENT_ORIGIN || LOCALHOST_ORIGIN_RE.test(origin);
}

/** Whether DME is running inside a parent iframe on the web. */
export function isEmbedContext(): boolean {
  return (
    Platform.OS === 'web' &&
    typeof window !== 'undefined' &&
    window.parent !== window
  );
}

/**
 * Resolve the target origin for parent-bound postMessage calls from
 * `document.referrer`, falling back to `FALLBACK_PARENT_ORIGIN` when it is
 * missing, unparsable, or not whitelisted.
 */
export function resolveParentTargetOrigin(): string {
  if (!isEmbedContext()) {
    return FALLBACK_PARENT_ORIGIN;
  }
  const referrer = document.referrer;
  if (!referrer) {
    return FALLBACK_PARENT_ORIGIN;
  }
  try {
    const origin = new URL(referrer).origin;
    return isAllowedParentOrigin(origin) ? origin : FALLBACK_PARENT_ORIGIN;
  } catch {
    return FALLBACK_PARENT_ORIGIN;
  }
}

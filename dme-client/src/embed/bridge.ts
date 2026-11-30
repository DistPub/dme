/**
 * DME embed postMessage bridge — module singleton (NOT a React hook).
 *
 * Handles the DME⇄fatesky handshake with strict origin/source/protocol
 * validation. All entry points are guarded by `isEmbedContext()` so calling
 * code can use them unconditionally — standalone runs are no-ops.
 */

import {
  DME_EMBED_PROTOCOL,
  DME_MSG,
  isEmbedContext,
  isAllowedParentOrigin,
  resolveParentTargetOrigin,
} from './protocol';
import type { EmbedTokenPayload, EmbedSharePayload, EmbedStartChatPayload } from './protocol';
import { embedStorageBackend } from './embed-storage';

/** Callback signature for chat-active state changes. */
export type ChatActiveChangeHandler = (active: boolean) => void;

/** Callback signature for inbound share intents (fatesky → DME). */
export type ShareHandler = (share: EmbedSharePayload) => void;

/** Callback signature for inbound start-chat intents (fatesky → DME). */
export type StartChatHandler = (payload: EmbedStartChatPayload) => void;

// ---------------------------------------------------------------------------
// Module-level singleton state
// ---------------------------------------------------------------------------

let onTokenHandler: ((p: EmbedTokenPayload) => void) | null = null;
let started = false;
let parentOrigin: string | null = null;
let readyRetryTimer: ReturnType<typeof setTimeout> | null = null;
let readyRetryCount = 0;
let lastUnread: { count: number; hasNew: boolean } | null = null;
let lastActionNeeded: { needed: boolean; count: number } | null = null;
let lastInvalidJwt: string | null = null;
let isChatActive = false;
let storageDataReceived = false;
let pendingToken: EmbedTokenPayload | null = null;
let pendingTokenTimer: ReturnType<typeof setTimeout> | null = null;
let onShareHandler: ShareHandler | null = null;
let onStartChatHandler: StartChatHandler | null = null;
const chatActiveHandlers = new Set<ChatActiveChangeHandler>();

// Pending BLOB_GET requests awaiting a BLOB_DATA response from fatesky.
let blobRequestId = 0;
const pendingBlobRequests = new Map<number, (value: { value: string; mimeType: string } | null) => void>();

// Pending DME_PUSH_SUBSCRIBE requests awaiting a DME_PUSH_SUBSCRIPTION response.
let pushRequestId = 0;
const pendingPushRequests = new Map<number, (sub: { endpoint: string; keys: { p256dh: string; auth: string } } | null) => void>();
// fatesky → all iframes broadcast（浏览器重签订阅）；DME 每实例一个回调。
let pushSubscriptionChangedHandler: ((sub: { endpoint: string; keys: { p256dh: string; auth: string } } | null) => void) | null = null;
// DME_PUSH_WAKE 转发回调（verify/wake 统一入口）。
let pushWakeHandler: ((payload: Record<string, unknown> | null) => void) | null = null;

const READY_RETRY_MS = 2500;
const READY_RETRY_MAX = 3;

const PENDING_TOKEN_TIMEOUT_MS = 10_000;

function flushPendingToken(): void {
  if (pendingTokenTimer !== null) {
    clearTimeout(pendingTokenTimer);
    pendingTokenTimer = null;
  }
  if (pendingToken) {
    const pt = pendingToken;
    pendingToken = null;
    storageDataReceived = true;
    onTokenHandler?.(pt);
  }
}

// ---------------------------------------------------------------------------
// Inbound message handler (registered once)
// ---------------------------------------------------------------------------

function handleMessage(event: MessageEvent): void {
  if (!isAllowedParentOrigin(event.origin)) return;
  const isFromParent = event.source === window.parent;
  if (!isFromParent) return;

  const data = event.data;
  if (!data || data.protocol !== DME_EMBED_PROTOCOL) return;

  // Record validated origin for outbound messages.
  parentOrigin = event.origin;

  if (data.type === DME_MSG.TOKEN) {
    const payload = data.payload;
    if (
      payload &&
      typeof payload.did === 'string' && payload.did.length > 0 &&
      typeof payload.handle === 'string' && payload.handle.length > 0 &&
      typeof payload.accessJwt === 'string' && payload.accessJwt.length > 0 &&
      typeof payload.refreshJwt === 'string' && payload.refreshJwt.length > 0
    ) {
      clearReadyRetry();
      if (!storageDataReceived) {
        // 首个 TOKEN：缓存直到 STORAGE_DATA 到达（保证 hydrate 时镜像已有数据）。
        // 10s 超时强制转发（空镜像降级），防 fatesky 异常/部署顺序导致 token 永久挂起。
        pendingToken = payload as EmbedTokenPayload;
        pendingTokenTimer = setTimeout(flushPendingToken, PENDING_TOKEN_TIMEOUT_MS);
      } else {
        onTokenHandler?.(payload as EmbedTokenPayload);
      }
    }
    // Invalid payload — silently ignore.
    return;
  }

  if (data.type === DME_MSG.PING) {
    window.parent.postMessage(
      { protocol: DME_EMBED_PROTOCOL, type: DME_MSG.PONG },
      event.origin,
    );
    return;
  }

  if (data.type === DME_MSG.CHAT_ACTIVE) {
    const payload = data.payload;
    console.log('[DME embed] received CHAT_ACTIVE', payload);
    if (payload && typeof payload.active === 'boolean') {
      const next = payload.active;
      if (next !== isChatActive) {
        isChatActive = next;
        for (const handler of chatActiveHandlers) {
          try {
            handler(next);
          } catch (err) {
            console.error('embed chat-active handler failed:', err);
          }
        }
      }
    }
    return;
  }

  if (data.type === DME_MSG.SHARE) {
    const payload = data.payload;
    if (
      payload &&
      typeof payload.uri === 'string' && payload.uri.length > 0 &&
      typeof payload.url === 'string' && payload.url.length > 0
    ) {
      const share: EmbedSharePayload = {
        uri: payload.uri,
        url: payload.url,
        html: typeof payload.html === 'string' ? payload.html : undefined,
      };
      try {
        onShareHandler?.(share);
      } catch (err) {
        console.error('embed share handler failed:', err);
      }
    }
    // Invalid payload — silently ignore.
    return;
  }

  if (data.type === DME_MSG.START_CHAT) {
    const payload = data.payload;
    // 合法 DID：`did:` 前缀 + 非空。非法则静默丢弃（需求文档 §2）。
    if (
      payload &&
      typeof payload.did === 'string' &&
      payload.did.startsWith('did:') &&
      payload.did.length > 'did:'.length
    ) {
      const intent: EmbedStartChatPayload = {
        did: payload.did,
        handle: typeof payload.handle === 'string' && payload.handle.length > 0
          ? payload.handle
          : undefined,
      };
      try {
        onStartChatHandler?.(intent);
      } catch (err) {
        console.error('embed start-chat handler failed:', err);
      }
    }
    // Invalid payload — silently ignore.
    return;
  }

  if (data.type === DME_MSG.STORAGE_DATA) {
    const payload = data.payload;
    const entries = payload?.entries;
    if (entries && typeof entries === 'object' && entries !== null) {
      embedStorageBackend.loadEntries(
        entries as Record<string, string>,
        event.origin,
      );
      storageDataReceived = true;
      flushPendingToken();
    }
    return;
  }

  if (data.type === DME_MSG.BLOB_DATA) {
    const payload = data.payload;
    const reqId = payload?.requestId;
    if (typeof reqId === 'number') {
      const resolver = pendingBlobRequests.get(reqId);
      if (resolver) {
        pendingBlobRequests.delete(reqId);
        const value = typeof payload?.value === 'string' ? payload.value : null;
        const mimeType = typeof payload?.mimeType === 'string' ? payload.mimeType : '';
        resolver(value ? { value, mimeType } : null);
      }
    }
    return;
  }

  if (data.type === DME_MSG.PUSH_SUBSCRIPTION) {
    const payload = data.payload;
    const reqId = payload?.requestId;
    if (typeof reqId === 'number') {
      const resolver = pendingPushRequests.get(reqId);
      if (resolver) {
        pendingPushRequests.delete(reqId);
        const sub = payload?.subscription;
        resolver(
          sub && typeof sub.endpoint === 'string' && sub.keys?.p256dh && sub.keys?.auth
            ? { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } }
            : null,
        );
      }
    }
    return;
  }

  if (data.type === DME_MSG.PUSH_UNSUBSCRIBED) {
    // fire-and-forget，无 pending 请求可清理。
    return;
  }

  if (data.type === DME_MSG.PUSH_WAKE) {
    try {
      pushWakeHandler?.((data.payload as Record<string, unknown>) ?? null);
    } catch (err) {
      console.error('embed push-wake handler failed:', err);
    }
    return;
  }

  if (data.type === DME_MSG.PUSH_SUBSCRIPTION_CHANGED) {
    const payload = data.payload;
    const sub =
      payload && typeof payload.endpoint === 'string' && payload.keys?.p256dh && payload.keys?.auth
        ? { endpoint: payload.endpoint, keys: { p256dh: payload.keys.p256dh, auth: payload.keys.auth } }
        : null;
    try {
      pushSubscriptionChangedHandler?.(sub);
    } catch (err) {
      console.error('embed push-subscription-changed handler failed:', err);
    }
    return;
  }

  // Unknown type — ignore.
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function clearReadyRetry(): void {
  if (readyRetryTimer !== null) {
    clearTimeout(readyRetryTimer);
    readyRetryTimer = null;
  }
  readyRetryCount = 0;
}

// ---------------------------------------------------------------------------
// Exported API — all named exports, no namespace object
// ---------------------------------------------------------------------------

/**
 * Start listening for parent-posted messages. Idempotent — calling again
 * replaces the token handler without adding a second listener.
 */
export function start(onToken: (p: EmbedTokenPayload) => void): void {
  if (!isEmbedContext()) return;

  if (started) {
    onTokenHandler = onToken;
    sendReady();
    return;
  }

  onTokenHandler = onToken;
  started = true;
  window.addEventListener('message', handleMessage);
  sendReady();
}

/**
 * Notify the parent that DME is ready. If no TOKEN has arrived yet,
 * re-sends every 2 500 ms up to 3 times total.
 */
export function sendReady(): void {
  if (!isEmbedContext()) return;

  const target = parentOrigin ?? resolveParentTargetOrigin();

  window.parent.postMessage(
    { protocol: DME_EMBED_PROTOCOL, type: DME_MSG.READY },
    target,
  );

  if (readyRetryCount < READY_RETRY_MAX) {
    readyRetryCount++;
    readyRetryTimer = setTimeout(() => {
      readyRetryTimer = null;
      sendReady();
    }, READY_RETRY_MS);
  }
}

/**
 * Push unread-count info to the parent. Value-deduplicated — same
 * (count, hasNew) pair is sent at most once.
 */
export function sendUnread(count: number, hasNew: boolean): void {
  if (!isEmbedContext()) return;

  if (lastUnread?.count === count && lastUnread?.hasNew === hasNew) return;
  lastUnread = { count, hasNew };

  const target = parentOrigin ?? resolveParentTargetOrigin();

  window.parent.postMessage(
    {
      protocol: DME_EMBED_PROTOCOL,
      type: DME_MSG.UNREAD,
      payload: { count, hasNew },
    },
    target,
  );
}

/**
 * Push "user action needed" info to the parent. Fired when one or more
 * conversations carry a session issue (sibling-rotated / forked / desynced)
 * and again when all issues are resolved. Value-deduplicated — same
 * (needed, count) pair is sent at most once.
 */
export function sendActionNeeded(needed: boolean, count: number): void {
  if (!isEmbedContext()) return;

  if (
    lastActionNeeded?.needed === needed &&
    lastActionNeeded?.count === count
  ) {
    return;
  }
  lastActionNeeded = { needed, count };

  const target = parentOrigin ?? resolveParentTargetOrigin();

  window.parent.postMessage(
    {
      protocol: DME_EMBED_PROTOCOL,
      type: DME_MSG.ACTION_NEEDED,
      payload: { needed, count },
    },
    target,
  );
}

/**
 * Inform the parent that the current session JWT is invalid. Deduplicated
 * per-JWT — the same string is notified at most once.
 */
export function notifySessionInvalid(jwt: string): void {
  if (!isEmbedContext()) return;

  if (lastInvalidJwt === jwt) return;
  lastInvalidJwt = jwt;

  const target = parentOrigin ?? resolveParentTargetOrigin();

  window.parent.postMessage(
    {
      protocol: DME_EMBED_PROTOCOL,
      type: DME_MSG.SESSION_INVALID,
      payload: { reason: 'expired' },
    },
    target,
  );
}

/**
 * Ask the parent to navigate its SPA to an internal path. Used when the user
 * taps a fatesky link (host=app.hukoubook.com) inside a message while embedded
 * — the parent updates its own route instead of DME opening a new window.
 */
export function sendNavigate(path: string): void {
  if (!isEmbedContext()) return;

  const target = parentOrigin ?? resolveParentTargetOrigin();

  window.parent.postMessage(
    {
      protocol: DME_EMBED_PROTOCOL,
      type: DME_MSG.NAVIGATE,
      payload: { path },
    },
    target,
  );
}

/**
 * Ask the parent to open an external URL in a web view. Used on iOS web, where
 * `window.open` from inside the embed cannot launch a new browsing context —
 * the parent presents the page instead (e.g. SFSafariViewController).
 */
export function sendOpenUrl(url: string): void {
  if (!isEmbedContext()) return;

  const target = parentOrigin ?? resolveParentTargetOrigin();

  window.parent.postMessage(
    {
      protocol: DME_EMBED_PROTOCOL,
      type: DME_MSG.OPEN_URL,
      payload: { url },
    },
    target,
  );
}

/**
 * Persist a file's bytes to fatesky's first-party storage (embed file cache).
 * Fire-and-forget — mirrors the KV STORAGE_SET semantics. `value` is the file
 * bytes as a base64 string; `mimeType` is carried along so the blob URL can be
 * typed correctly on retrieval.
 */
export function sendBlobSet(fileId: string, value: string, mimeType: string): void {
  if (!isEmbedContext()) return;

  const target = parentOrigin ?? resolveParentTargetOrigin();

  window.parent.postMessage(
    {
      protocol: DME_EMBED_PROTOCOL,
      type: DME_MSG.BLOB_SET,
      payload: { fileId, value, mimeType },
    },
    target,
  );
}

/**
 * Request a file's bytes from fatesky's first-party storage. Resolves with
 * `{ value, mimeType }` (base64 + mime) or null if not found. The `requestId`
 * correlates the async response delivered via the inbound BLOB_DATA message.
 */
export function requestBlob(fileId: string): Promise<{ value: string; mimeType: string } | null> {
  if (!isEmbedContext()) return Promise.resolve(null);

  const requestId = ++blobRequestId;
  const target = parentOrigin ?? resolveParentTargetOrigin();

  return new Promise<{ value: string; mimeType: string } | null>((resolve) => {
    pendingBlobRequests.set(requestId, resolve);
    window.parent.postMessage(
      {
        protocol: DME_EMBED_PROTOCOL,
        type: DME_MSG.BLOB_GET,
        payload: { requestId, fileId },
      },
      target,
    );
  });
}

/**
 * Ask fatesky to delete a file's bytes from its first-party storage.
 */
export function sendBlobRemove(fileId: string): void {
  if (!isEmbedContext()) return;

  const target = parentOrigin ?? resolveParentTargetOrigin();

  window.parent.postMessage(
    {
      protocol: DME_EMBED_PROTOCOL,
      type: DME_MSG.BLOB_REMOVE,
      payload: { fileId },
    },
    target,
  );
}

// ---------------------------------------------------------------------------
// Web Push 订阅委托（协议见 protocol.ts PUSH_* 注释）
// ---------------------------------------------------------------------------

const PUSH_REQUEST_TIMEOUT_MS = 15_000;

/**
 * 委托 fatesky 订阅 web push。15s 超时返回 null（宿主未实现/无响应）；
 * 权限被拒/不支持也返回 null（fatesky 在 subscription 字段给 null）。
 */
export function requestPushSubscription(
  did: string,
  vapidPublicKey: string,
): Promise<{ endpoint: string; keys: { p256dh: string; auth: string } } | null> {
  if (!isEmbedContext()) return Promise.resolve(null);

  const requestId = ++pushRequestId;
  const target = parentOrigin ?? resolveParentTargetOrigin();

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingPushRequests.delete(requestId);
      resolve(null);
    }, PUSH_REQUEST_TIMEOUT_MS);
    pendingPushRequests.set(requestId, (sub) => {
      clearTimeout(timer);
      resolve(sub);
    });
    window.parent.postMessage(
      {
        protocol: DME_EMBED_PROTOCOL,
        type: DME_MSG.PUSH_SUBSCRIBE,
        payload: { did, requestId, vapidPublicKey },
      },
      target,
    );
  });
}

/** 委托 fatesky 退订（fatesky 侧按 did 引用计数，空集才真正 unsubscribe）。 */
export function sendPushUnsubscribe(did: string, endpoint: string): void {
  if (!isEmbedContext()) return;

  const requestId = ++pushRequestId;
  const target = parentOrigin ?? resolveParentTargetOrigin();

  window.parent.postMessage(
    {
      protocol: DME_EMBED_PROTOCOL,
      type: DME_MSG.PUSH_UNSUBSCRIBE,
      payload: { did, requestId, endpoint },
    },
    target,
  );
}

/** 注册 DME_PUSH_WAKE 转发回调（verify/wake 统一入口）。替换式。 */
export function onPushWake(handler: ((payload: Record<string, unknown> | null) => void) | null): void {
  pushWakeHandler = handler;
}

/** 注册 DME_PUSH_SUBSCRIPTION_CHANGED 广播回调。替换式。 */
export function onPushSubscriptionChanged(
  handler: ((sub: { endpoint: string; keys: { p256dh: string; auth: string } } | null) => void) | null,
): void {
  pushSubscriptionChangedHandler = handler;
}

/**
 * Tear down the bridge: remove the message listener and reset all state.
 */
export function stop(): void {
  if (!started) return;

  window.removeEventListener('message', handleMessage);
  started = false;

  clearReadyRetry();
  parentOrigin = null;
  onTokenHandler = null;
  onShareHandler = null;
  onStartChatHandler = null;
  lastUnread = null;
  lastInvalidJwt = null;
  readyRetryCount = 0;
  isChatActive = false;
  chatActiveHandlers.clear();
  storageDataReceived = false;
  // Reject any in-flight blob requests so callers do not hang on teardown.
  for (const resolver of pendingBlobRequests.values()) resolver(null);
  pendingBlobRequests.clear();
  // Reject any in-flight push subscription requests as well.
  for (const resolver of pendingPushRequests.values()) resolver(null);
  pendingPushRequests.clear();
  pushWakeHandler = null;
  pushSubscriptionChangedHandler = null;
  if (pendingTokenTimer !== null) {
    clearTimeout(pendingTokenTimer);
    pendingTokenTimer = null;
  }
  pendingToken = null;
  embedStorageBackend.reset();
}

/**
 * Register a callback invoked whenever the parent reports a chat-active
 * state change. Idempotent for the same handler reference.
 */
export function onChatActiveChange(handler: ChatActiveChangeHandler): void {
  chatActiveHandlers.add(handler);
}

/**
 * Remove a previously registered chat-active change callback.
 */
export function offChatActiveChange(handler: ChatActiveChangeHandler): void {
  chatActiveHandlers.delete(handler);
}

/**
 * Register a callback invoked when the parent (fatesky) hands over a share
 * intent (`DME_SHARE`). Replaces any previously registered handler.
 */
export function onShare(handler: ShareHandler | null): void {
  onShareHandler = handler;
}

/**
 * Register a callback invoked when the parent (fatesky) hands over a
 * start-chat intent (`DME_START_CHAT`). Replaces any previously registered
 * handler.
 */
export function onStartChat(handler: StartChatHandler | null): void {
  onStartChatHandler = handler;
}

/**
 * Return the last known chat-active state reported by the parent.
 * Defaults to false until a DME_CHAT_ACTIVE message is received.
 */
export function getIsChatActive(): boolean {
  return isChatActive;
}

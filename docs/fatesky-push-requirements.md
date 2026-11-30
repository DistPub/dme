# fatesky × DME Web Push 对接需求（DME_PUSH_* 协议）

> 版本：r8（2026-11-30）。协议常量以 `dme-client/src/embed/protocol.ts` 的 `DME_MSG.PUSH_*` 注释为**单一契约来源**；fatesky 侧 `src/lib/dme-embed/constants.ts` 必须与其 **byte-for-byte 同步**（6 个新常量）。

## 1. 背景与约束

- DME 以 iframe 嵌入 fatesky `/messages` 路由。**跨源 iframe 拿不到通知权限**（浏览器权限模型），因此 web push 的**订阅与退订必须委托 fatesky 顶层**代持；DME 只经 postMessage 收发订阅结果与 wake 事件。
- **iOS 规则（硬性）**：每个 `push` 事件**必须** `showNotification`——静默推送会被 Safari 吊销订阅（Chrome 同向收紧）。订阅必须 `userVisibleOnly: true`。
- **payload 零消息内容**：DME server 只发 `{"t":"w"}`（wake）或 `{"t":"v","n":"<nonce>"}`（订阅验证）。通知文案是本地通用文本（「你有新消息」），**不含发送者与内容**——不要把任何业务信息写进通知。

## 2. 常量（byte-for-byte）

| 消息 | 方向 | payload |
|---|---|---|
| `DME_PUSH_SUBSCRIBE` | DME → fatesky | `{did, requestId, vapidPublicKey}` |
| `DME_PUSH_SUBSCRIPTION` | fatesky → DME | `{did, requestId, subscription: PushSubscriptionJSON\|null, error?: 'denied'\|'unsupported'}` |
| `DME_PUSH_UNSUBSCRIBE` | DME → fatesky | `{did, requestId, endpoint}` |
| `DME_PUSH_UNSUBSCRIBED` | fatesky → DME | `{did, requestId}` |
| `DME_PUSH_WAKE` | fatesky → DME | `{...原始 push payload...}`（`{"t":"w"}` 或 `{"t":"v","n":...}`） |
| `DME_PUSH_SUBSCRIPTION_CHANGED` | fatesky → DME | `{subscription: PushSubscriptionJSON\|null}`（广播，无 requestId、无 did） |

外层信封照旧 `{protocol: 'dme-embed/v1', type: <常量>, payload: {...}}`，origin 校验沿用现有白名单。

## 3. fatesky 页面职责

1. **订阅**：收到 `DME_PUSH_SUBSCRIBE` →（`Notification.permission` 非 `granted` 时先请求）→ `registration.pushManager.subscribe({userVisibleOnly: true, applicationServerKey})` → 回 `DME_PUSH_SUBSCRIPTION {did, requestId, subscription.toJSON()}`；权限被拒 → `subscription: null, error: 'denied'`；浏览器不支持 → `error: 'unsupported'`。
2. **退订（引用计数）**：fatesky 维护 `didSet: Map<endpointHash, Set<did>>`。`DME_PUSH_UNSUBSCRIBE {did, endpoint}` 只从集合移除该 did，**集合为空才真正 `subscription.unsubscribe()`**——多 DID 共用同一浏览器订阅，误删会让其他账号收不到推送。
3. **wake 转发**：SW push → 页面（SW postMessage）→ 页面 `iframe.contentWindow.postMessage({protocol:'dme-embed/v1', type:'DME_PUSH_WAKE', payload: <原始 payload>}, dmeOrigin)`。转发给**所有** DME iframe（verify nonce 需要到达发起订阅的那个 iframe；DME 侧对串扰 nonce 幂等忽略）。
4. **重签订阅广播**：`pushsubscriptionchange`（SW 内转发给页面）→ 页面向**所有** DME iframe 广播 `DME_PUSH_SUBSCRIPTION_CHANGED {subscription: 新订阅.toJSON() | null}`；各 iframe 自行重新注册，旧 endpoint 由 DME server 按 410 摘除（per regId，无误删）。
5. **DID 来源**：显式用消息里的 `did`，**不要**从 `DME_TOKEN` 隐式推断。

## 4. fatesky Service Worker 职责

```js
// push：**无条件** showNotification（iOS 规则——空/畸形 payload 也必须弹通知，
// 静默 push 会被吊销订阅），并转发给页面
self.addEventListener('push', (event) => {
  let data = null;
  try { data = event.data ? event.data.json() : null; } catch (e) { data = null; }
  const isVerify = !!(data && data.t === 'v');
  const body = isVerify ? '推送已开启' : '你有新消息';
  event.waitUntil((async () => {
    await self.registration.showNotification('fatesky', { body, tag: isVerify ? 'dme-verify' : 'dme-wake' });
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of clients) c.postMessage({ type: 'DME_PUSH_WAKE', payload: data });
  })());
});
```

- `notificationclick`：聚焦/打开 fatesky `/messages`（iframe 随路由挂载，DME 恢复后自动轮询）。
- `pushsubscriptionchange`：把 `newSubscription.toJSON() | null` 转发给页面（由页面广播），SW 自身不做订阅（applicationServerKey 在页面/宿主侧持有）。
- 通知文案可由 fatesky 自定，但**不得**包含消息内容（server payload 本来就没有）。

## 5. 交付验收

1. embed 模式下开启推送 → 弹窗来自 fatesky（权限主体是 fatesky origin）→ DME 状态变「已开启」。
2. 另一账号发消息 → 「你有新消息」通知出现（页面关闭时同样）→ 点击打开 /messages → DME 拉取消息。
3. 两个 DID 先后登录同一浏览器：第二个 DID 退订后，第一个 DID 仍能收推送（引用计数生效）。
4. DevTools → Application → Service Workers → Push，发送 `{"t":"v","n":"x"}` → DME 收到 nonce（日志 `[dme:push] verify`）。
5. iOS Safari：主屏 PWA 可收；非主屏提示「需添加到主屏幕」。

## 6. 服务端配合（已实现）

- DME server（AppView）持有 VAPID 密钥，直接向 fatesky 的 subscription endpoint 发 wake/验证 push；注册表匿名（token 仅哈希、无 did/IP）。
- 推送仅是唤醒信号：DME 客户端醒来后走自身盲查拉取，不依赖通知内容。

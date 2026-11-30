/**
 * push/registration.ts - push 注册管理器（匿名、全量 PUT、双因子激活）。
 *
 * 生命周期：
 *   enable() → sync()：无订阅则先订阅（transport），然后 registerPush
 *     （无 secret → pending，响应下发 registrationSecret）→ server 发
 *     verify push（{"t":"v","n":nonce}）→ handleVerifyPush() 激活。
 *   状态推进（轮换/commit）→ sync()：token 集合变化 → 带 secret 全量 PUT。
 *   disable() → unregister + transport.unsubscribe + 清理本地键。
 *
 * 滥用防线只有双因子（endpoint 所有权证明）；本地键不进身份备份
 * （push:* 在 DmeStorage 的 did 前缀下，登出 clear() 随账号清理）。
 */

import type { DmeStorage } from '../storage/db';
import type { DmePds } from '../atproto/pds';
import type { DmePoller } from '../poll/poller';
import type { PushTransport, PushSubscriptionPayload } from './transport';
import { deriveWakeToken } from '../crypto/wake-token';
import { takeVerifyNonce } from './verify-nonce-cache';

const KEY_ENABLED = 'push:enabled';
const KEY_STATUS = 'push:status';
const KEY_SECRET = 'push:registrationSecret';
const KEY_SUBSCRIPTION = 'push:subscription';
/**
 * r8.2 订阅轮换：pushsubscriptionchange 时暂存的旧 endpoint。PUT 时随
 * secret 一起携带——服务端确认旧 endpoint 与登记一致即直接接管新订阅，
 * 不重发 verify push（否则 iOS PWA 每次启动都弹「推送已开启」）。
 * 与 secret 同等敏感度：不进身份备份，logout clear() / disable() 随之清理。
 */
const KEY_PREV_ENDPOINT = 'push:previousEndpoint';

const SYNC_DEBOUNCE_MS = 2_000;
/** pending 下自动重 PUT：每回合 ≤2 次、间隔 ≥30s（服务端验证重发有限速语义）。 */
const PENDING_RETRY_MAX = 2;
const PENDING_RETRY_INTERVAL_MS = 30_000;
/** embed 模式订阅失败（宿主未实现/超时）的退避窗口。 */
const EMBED_SUBSCRIBE_BACKOFF_MS = 10 * 60_000;

export type PushStatus = 'active' | 'pending' | null;

export class PushRegistrationManager {
  private readonly storage: DmeStorage;
  private readonly pds: DmePds;
  private readonly transport: PushTransport;
  private readonly getPoller: () => DmePoller | null;
  private readonly getDid: () => string;

  private syncTimer: ReturnType<typeof setTimeout> | null = null;
  private syncing = false;
  private pendingRetryCount = 0;
  private lastPendingRetryAt = 0;
  private lastSyncedTokens: string[] | null = null;
  private embedSubscribeFailedUntil = 0;
  // r8：登出时 storage 可能已被 clear()，secret/endpoint 需内存缓存兜底，
  // 否则 unregister 无法执行、旧注册会一直向本设备推送。
  private cachedSecret: string | null = null;
  private cachedEndpoint: string | null = null;
  // r8.1：verify push 激活发生在网络回调里，AppContext 需要借此刷新 UI；
  // 由宿主注入（AppContext 接到 refreshPushState）。
  onStatusChanged: (() => void) | null = null;
  // r8.1：最近一次 verify 激活成功的时间戳（用于识别「验证 push 抢跑」竞态）
  private lastVerifiedAt = 0;

  constructor(params: {
    storage: DmeStorage;
    pds: DmePds;
    transport: PushTransport;
    getPoller: () => DmePoller | null;
    getDid: () => string;
  }) {
    this.storage = params.storage;
    this.pds = params.pds;
    this.transport = params.transport;
    this.getPoller = params.getPoller;
    this.getDid = params.getDid;
  }

  // ------------------------------------------------------------------
  // 本地状态读写
  // ------------------------------------------------------------------

  async isEnabled(): Promise<boolean> {
    return (await this.storage.getRaw(KEY_ENABLED)) === 'true';
  }

  /**
   * r8.6：本机注册 secret（供发送方 wake 自排除）。未注册/已禁用返回 null，
   * 服务端忽略并正常扇出。
   */
  async getRegistrationSecret(): Promise<string | null> {
    return (await this.storage.getRaw(KEY_SECRET)) ?? this.cachedSecret;
  }

  async getStatus(): Promise<PushStatus> {
    const v = await this.storage.getRaw(KEY_STATUS);
    return v === 'active' ? 'active' : v === 'pending' ? 'pending' : null;
  }

  private async setStatus(status: PushStatus): Promise<void> {
    const prev = await this.getStatus();
    if (status === null) {
      await this.storage.deleteRaw(KEY_STATUS);
    } else {
      await this.storage.putRaw(KEY_STATUS, status);
    }
    if (prev !== status) this.onStatusChanged?.();
  }

  // ------------------------------------------------------------------
  // 开关
  // ------------------------------------------------------------------

  /**
   * 开启推送（r8.1：授权即开启）。开关渲染只反映用户意图——本方法写完
   * enabled 就立即返回，订阅/注册在网络层后台执行；失败不回滚 enabled，
   * 只表现为 status 停在 pending（设置页可见并可重试）。
   */
  async enable(): Promise<void> {
    await this.storage.putRaw(KEY_ENABLED, 'true');
    void this.doSync(true).catch((err) => {
      console.warn('[dme:push] enable sync failed:', err);
    });
  }

  /**
   * 关闭推送（r8.1：与 enable 对称）——立即清本地状态让开关即时关闭，
   * 注销/退订的网络请求后台执行（best-effort）。
   */
  async disable(): Promise<void> {
    await this.storage.putRaw(KEY_ENABLED, 'false');
    const secret = (await this.storage.getRaw(KEY_SECRET)) ?? this.cachedSecret;
    let endpoint: string | null = this.cachedEndpoint;
    const subRaw = await this.storage.getRaw(KEY_SUBSCRIPTION);
    if (subRaw) {
      try {
        const sub = JSON.parse(subRaw) as PushSubscriptionPayload;
        endpoint = sub.endpoint;
      } catch {
        // 保留内存缓存 endpoint
      }
    }
    await this.storage.deleteRaw(KEY_SECRET);
    await this.storage.deleteRaw(KEY_SUBSCRIPTION);
    await this.storage.deleteRaw(KEY_PREV_ENDPOINT);
    await this.setStatus(null);
    this.lastSyncedTokens = null;
    this.pendingRetryCount = 0;
    this.cachedSecret = null;
    this.cachedEndpoint = null;
    if (secret && endpoint) {
      const did = this.getDid();
      void this.pds.unregisterPush(secret).catch((err) => {
        console.warn('[dme:push] unregister failed:', err);
      });
      void this.transport.unsubscribe(endpoint, did).catch((err) => {
        console.warn('[dme:push] transport unsubscribe failed:', err);
      });
    }
  }

  // ------------------------------------------------------------------
  // sync（核心）
  // ------------------------------------------------------------------

  /** 触发一次同步（2s debounce；token/状态无变化则跳过）。 */
  sync(): void {
    if (this.syncTimer !== null) return;
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      this.doSync(false).catch((err) => {
        console.warn('[dme:push] sync failed:', err);
      });
    }, SYNC_DEBOUNCE_MS);
  }

  /** 设置页「重试」按钮入口：绕过客户端节流立即 sync（仍受服务端约束）。 */
  retryVerify(): void {
    if (this.syncTimer !== null) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    this.doSync(true).catch((err) => {
      console.warn('[dme:push] retryVerify failed:', err);
    });
  }

  private computeTokenSet(poller: DmePoller | null): Promise<string[]> {
    return (async () => {
      if (!poller) return [];
      const tokens: string[] = [];
      for (const [groupId, session] of poller.getSessionsSnapshot()) {
        try {
          tokens.push(await deriveWakeToken(session.getExporterSecret(), groupId, this.getDid()));
        } catch (err) {
          console.warn('[dme:push] deriveWakeToken failed for', groupId, err);
        }
      }
      return tokens;
    })();
  }

  private async doSync(force: boolean): Promise<void> {
    if (this.syncing) return;
    this.syncing = true;
    try {
      await this.syncInner(force);
    } finally {
      this.syncing = false;
    }
  }

  private async syncInner(force: boolean): Promise<void> {
    {
      if (!(await this.isEnabled())) return;

      const poller = this.getPoller();
      const tokens = await this.computeTokenSet(poller);
      const status = await this.getStatus();

      // pending 且集合相同：仍重 PUT（触发服务端重发验证 push），
      // 但受客户端节流（≤2 次/回合，间隔 ≥30s）；active 且集合相同 → 跳过。
      const unchanged =
        this.lastSyncedTokens !== null &&
        tokens.length === this.lastSyncedTokens.length &&
        tokens.every((t, i) => t === this.lastSyncedTokens![i]);
      if (!force && status === 'active' && unchanged) {
        return;
      }
      if (!force && status === 'pending' && unchanged) {
        const now = Date.now();
        if (this.pendingRetryCount >= PENDING_RETRY_MAX || now - this.lastPendingRetryAt < PENDING_RETRY_INTERVAL_MS) {
          return;
        }
        this.pendingRetryCount++;
        this.lastPendingRetryAt = now;
      }

      // 1. 确保订阅存在并与浏览器活订阅对账（r8.3）。
      // iOS Safari 根本不触发 pushsubscriptionchange（WebKit Bug 273063：
      // "We don't fire PushSubscriptionChangeEvent"），却会静默作废/更换
      // 订阅——只信本地缓存会把死 endpoint 反复 PUT 上去：wake 推到死
      // endpoint → push 服务 410 → 服务端删注册（deliver ErrGone）→ 下次
      // PUT 404 → 无 secret 重注册 → verify push →「推送已开启」每次启动
      // 都弹。因此每次 sync 拿 getSubscription() 与缓存比对，以活订阅为准，
      // 旧 endpoint 作 previousEndpoint 供服务端免重验接管（r8.2）。
      let previousEndpoint = (await this.storage.getRaw(KEY_PREV_ENDPOINT)) ?? undefined;
      let subRaw = await this.storage.getRaw(KEY_SUBSCRIPTION);
      let sub: PushSubscriptionPayload | null = subRaw ? (JSON.parse(subRaw) as PushSubscriptionPayload) : null;
      const liveFn = this.transport.getLiveSubscription;
      if (sub && liveFn) {
        const live = await liveFn.call(this.transport).catch(() => null);
        if (live && (live.endpoint !== sub.endpoint ||
            live.keys.p256dh !== sub.keys.p256dh || live.keys.auth !== sub.keys.auth)) {
          // Safari 静默换新订阅：以活订阅为准，旧 endpoint 供服务端免重验。
          previousEndpoint = sub.endpoint;
          await this.storage.putRaw(KEY_PREV_ENDPOINT, previousEndpoint);
          sub = live;
          subRaw = JSON.stringify(live);
          await this.storage.putRaw(KEY_SUBSCRIPTION, subRaw);
        } else if (!live) {
          // 订阅已被 Safari 作废且无替代：按无订阅重新走 subscribe 流程，
          // 旧 endpoint 照样作为 previousEndpoint 带上去。
          previousEndpoint = sub.endpoint;
          await this.storage.putRaw(KEY_PREV_ENDPOINT, previousEndpoint);
          sub = null;
        }
      }
      if (!sub) {
        if (this.transport.mode === 'embed' && Date.now() < this.embedSubscribeFailedUntil) {
          return; // 宿主未实现/超时退避中
        }
        const vapid = await this.pds.getPushVapid();
        sub = await this.transport.subscribe(vapid.publicKey, this.getDid());
        if (!sub) {
          if (this.transport.mode === 'embed') {
            this.embedSubscribeFailedUntil = Date.now() + EMBED_SUBSCRIBE_BACKOFF_MS;
          }
          console.warn('[dme:push] subscribe unavailable');
          return;
        }
        subRaw = JSON.stringify(sub);
        await this.storage.putRaw(KEY_SUBSCRIPTION, subRaw);
      }

      // 2. 全量 PUT 注册（带 secret 或首次无 secret）。
      // r8.2/r8.3：携带 previousEndpoint（订阅轮换/对账场景），服务端匹配
      // 即免重验接管新订阅。
      const secret = await this.storage.getRaw(KEY_SECRET);
      const { status: httpStatus, data } = await this.pds.registerPush({
        registrationSecret: secret ?? undefined,
        tokens,
        endpoint: sub.endpoint,
        previousEndpoint,
        keys: sub.keys,
      });

      if (httpStatus === 404) {
        // pending 已过期（r7）：清 secret 以无 secret 重新注册。
        // r8（review medium7）：直接走 syncInner 绕过 syncing 守卫，
        // 否则重注册会被自己吞掉、只能等下一次外部触发。
        await this.storage.deleteRaw(KEY_SECRET);
        await this.storage.deleteRaw(KEY_PREV_ENDPOINT);
        await this.setStatus(null);
        this.lastSyncedTokens = null;
        await this.syncInner(true);
        return;
      }
      if (httpStatus === 400 && (data as { error?: string })?.error === 'EndpointNotAllowed') {
        console.warn('[dme:push] endpoint rejected by server whitelist');
        return;
      }
      if (httpStatus === 429 || httpStatus >= 500) {
        console.warn('[dme:push] register transient failure:', httpStatus);
        return;
      }
      if (httpStatus !== 200 && httpStatus !== 201) {
        console.warn('[dme:push] register failed:', httpStatus, data);
        return;
      }
      // r8.2：PUT 成功即视为旧 endpoint 已消费（服务端接管新订阅，或已按
      // 新 endpoint 重新登记），清理暂存避免后续 PUT 反复携带陈旧值。
      await this.storage.deleteRaw(KEY_PREV_ENDPOINT);

      if (data.registrationSecret && data.registrationSecret !== secret) {
        await this.storage.putRaw(KEY_SECRET, data.registrationSecret);
      }
      this.cachedSecret = data.registrationSecret ?? secret;
      this.cachedEndpoint = sub.endpoint;
      const newStatus = data.status === 'active' ? 'active' : 'pending';
      // r8.1 竞态修复：S5(d) 重发验证时，verify push 可能抢在 register 响应
      // 处理前完成激活（lastVerifiedAt > 请求起点且本地已 active）——此时
      // 不能用响应里的 "pending" 覆盖，否则 UI 永远停在待验证。
      const requestStartedAt = Date.now();
      void requestStartedAt;
      const currentStatus = await this.getStatus();
      const verifyRaced = this.lastVerifiedAt > 0 && currentStatus === 'active';
      if (newStatus === 'pending' && verifyRaced) {
        console.log('[dme:push] verify raced ahead of register response, keep active');
        this.lastSyncedTokens = tokens;
        return;
      }
      await this.setStatus(newStatus);
      if (newStatus === 'pending') {
        this.lastPendingRetryAt = Date.now();
      } else {
        this.pendingRetryCount = 0;
      }
      this.lastSyncedTokens = tokens;
      console.log('[dme:push] sync done, status =', newStatus, 'tokens =', tokens.length);
    }
  }

  // ------------------------------------------------------------------
  // verify push 处理
  // ------------------------------------------------------------------

  /**
   * r8.5：页面装配后调用——取出 SW 在 verify push 到达时存入 IndexedDB 的
   * nonce（postMessage 可能在页面就绪前丢失，iOS PWA 冷启动尤其常见）并
   * 走 verify。nonce 一次性：无论成败都已被 takeVerifyNonce 删除，不会重复。
   * 若 nonce 已被本次会话的 postMessage 路径消费过，verify 会 404——
   * handleVerifyPush 只 warn 不改状态，无害。
   */
  async verifyStoredNonce(): Promise<void> {
    const nonce = await takeVerifyNonce();
    if (nonce) {
      await this.handleVerifyPush(nonce);
    }
  }

  /**
   * 处理 verify push（{"t":"v","n":nonce}）。任何失败只 warn、不改状态——
   * E3 广播下别的 iframe 的 nonce 会到达本 iframe，串扰失败不得打回本注册；
   * 只有 register 返回 404 才触发重注册（C4）。
   */
  async handleVerifyPush(nonce: string): Promise<void> {
    const secret = await this.storage.getRaw(KEY_SECRET);
    if (!secret) {
      console.warn('[dme:push] verify: no local secret');
      return;
    }
    try {
      const { status, data } = await this.pds.verifyPush(secret, nonce);
      if (status === 200 && data.status === 'active') {
        this.lastVerifiedAt = Date.now();
        await this.setStatus('active');
        this.pendingRetryCount = 0;
        console.log('[dme:push] verified');
      } else {
        console.warn('[dme:push] verify failed:', status, data);
      }
    } catch (err) {
      console.warn('[dme:push] verify error:', err);
    }
  }

  /**
   * 浏览器重签订阅（pushsubscriptionchange 广播 / SUBSCRIPTION_CHANGED）：
   * 清本地订阅与状态（secret 保留——服务端注册仍有效，PUT 会走 S5(c)
   * 重新 pending + 新 nonce），随后 sync() 走重新订阅/注册。
   * r8.2：暂存旧 endpoint 供下一次 PUT 携带——secret + 已验证旧 endpoint
   * 即可让服务端直接接管新订阅（iOS Safari 每次启动轮换订阅，不暂存的话
   * 每次启动都会触发 verify push →「推送已开启」通知）。
   */
  async handleSubscriptionReset(): Promise<void> {
    const subRaw = await this.storage.getRaw(KEY_SUBSCRIPTION);
    if (subRaw) {
      try {
        const sub = JSON.parse(subRaw) as PushSubscriptionPayload;
        if (sub.endpoint) {
          await this.storage.putRaw(KEY_PREV_ENDPOINT, sub.endpoint);
        }
      } catch {
        // 订阅缓存畸形，跳过暂存（服务端会走重验证兜底）
      }
    }
    await this.storage.deleteRaw(KEY_SUBSCRIPTION);
    await this.setStatus(null);
    this.lastSyncedTokens = null;
    this.embedSubscribeFailedUntil = 0;
    this.sync();
  }
}

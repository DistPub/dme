/**
 * push/sender.ts - 发送方唤醒。
 *
 * sendEnvelopeWithWake 包装 pds.createEnvelope：写完信封后延迟 2s（D1，
 * 用户拍板——信封入库有 0.5–3s 滞后，延迟覆盖抢跑）再 fire-and-forget
 * wake(tokens)。tokens = live 现场派生 ∪ K=2 历史 ∪ extra，去重。
 *
 * K=2 历史为什么必须存在：本机发出的 commit 用 pre-commit 状态加密，
 * 本机 poller 解不出自己的 commit（queueId 空间已变），setOnSessionAdvanced
 * 不会触发 —— 所以 rotation / addMember 的历史滚动必须在发送侧成功点做
 * （AppContext 传入 extra[0] 后滚动，见 AppContext 接线）。
 * 减员 commit → 全员 K=1（resetAfterShrink），避免向被踢者泄露本群活动时序。
 */

import type { DmePds } from '../atproto/pds';
import type { DmeEnvelope } from '../protocol/index';
import type { DmePoller } from '../poll/poller';
import { deriveWakeToken } from '../crypto/wake-token';

const WAKE_DELAY_MS = 2_000;
const WAKE_TIMEOUT_MS = 3_000;
const WAKE_HISTORY_KEY = 'push:wakeHistory';
const WAKE_HISTORY_MAX = 2;

type WakeStorage = { getRaw(key: string): Promise<string | null>; putRaw(key: string, value: string): Promise<void> };
/** r8.6：发送方自排除——wake 时带上本机注册 secret，服务端跳过本机注册。 */
type SecretGetter = () => Promise<string | null>;

export class WakeSender {
  private history: Map<string, string[]> = new Map();
  private storage: WakeStorage | null = null;
  private getRegistrationSecret: SecretGetter | null = null;
  private getOwnDid: (() => string) | null = null;
  private pendingTimers: Set<ReturnType<typeof setTimeout>> = new Set();

  /** 从本地存储恢复历史（AppContext 初始化时调用一次）。 */
  async init(storage: WakeStorage | null, getRegistrationSecret?: SecretGetter, getOwnDid?: () => string): Promise<void> {
    this.storage = storage;
    this.getRegistrationSecret = getRegistrationSecret ?? null;
    this.getOwnDid = getOwnDid ?? null;
    if (!storage) return;
    try {
      const raw = await storage.getRaw(WAKE_HISTORY_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, string[]>;
        this.history = new Map(Object.entries(parsed));
      }
    } catch (err) {
      console.warn('[dme:push] wake history restore failed:', err);
    }
  }

  private async persist(): Promise<void> {
    if (!this.storage) return;
    try {
      const obj: Record<string, string[]> = {};
      for (const [k, v] of this.history) obj[k] = v;
      await this.storage.putRaw(WAKE_HISTORY_KEY, JSON.stringify(obj));
    } catch (err) {
      console.warn('[dme:push] wake history persist failed:', err);
    }
  }

  /**
   * 会话推进（epoch 变化）：把「推进前的 token」头插历史，保留最近 2 个。
   * prevToken 由调用方在推进前快照点派生（prevExporterSecret，r8.8 起经
   * wakeTokenContext 规范化——1v1 两端对称）。
   */
  onSessionAdvanced(groupId: string, prevToken: string): void {
    const prev = this.history.get(groupId) ?? [];
    this.history.set(groupId, [prevToken, ...prev].slice(0, WAKE_HISTORY_MAX));
    this.persist();
  }

  /** 减员 commit（踢人 / 成员退群）：全员 K=1 → 清空历史，停止唤醒已离开者。 */
  resetAfterShrink(groupId: string): void {
    this.history.set(groupId, []);
    this.persist();
  }

  /** 清除某个会话的历史（会话删除/退群清理）。 */
  clearGroup(groupId: string): void {
    this.history.delete(groupId);
    this.persist();
  }

  /** 取消所有未触发的延迟 wake（登出 / 禁用推送）。 */
  cancelPending(): void {
    for (const timer of this.pendingTimers) clearTimeout(timer);
    this.pendingTimers.clear();
  }

  private wakeTokens(groupId: string, extraTokens?: string[]): string[] {
    const tokens: string[] = [];
    const push = (t?: string) => {
      if (t && !tokens.includes(t)) tokens.push(t);
    };
    for (const t of this.history.get(groupId) ?? []) push(t);
    for (const t of extraTokens ?? []) push(t);
    return tokens;
  }

  /**
   * 写信封 + 延迟 wake。调用方把原来 `pds.createEnvelope(envelope)` 的调用
   * 原地替换为本函数；groupId 为空（无 session 的 KeyPackage welcome /
   * rescue 路径）→ 只写信封不 wake。
   *
   * rotation/addMember 的旧 token 经 extraTokens 传入（pre-commit 快照点派生）。
   */
  async sendEnvelopeWithWake(
    pds: DmePds,
    poller: DmePoller | null,
    envelope: DmeEnvelope,
    groupId?: string,
    extraTokens?: string[],
    rkey?: string,
  ): Promise<{ uri: string; cid: string }> {
    const result = await pds.createEnvelope(envelope, rkey);
    if (!groupId) return result;

    const tokens = this.wakeTokens(groupId, extraTokens);
    const timer = setTimeout(() => {
      this.pendingTimers.delete(timer);
      this.doWake(pds, poller, groupId, tokens);
    }, WAKE_DELAY_MS);
    this.pendingTimers.add(timer);
    return result;
  }

  private async doWake(pds: DmePds, poller: DmePoller | null, groupId: string, baseTokens: string[]): Promise<void> {
    try {
      const tokens = [...baseTokens];
      // live token 补在发送时刻派生（此时 session 可能又推进了——正是最新 epoch）。
      // r8.8：deriveWakeToken 内部对 1v1 规范化 context（两端 DID 排序拼接），
      // 两端 token 对称——直接匹配接收方注册。
      const session = poller?.getSession(groupId);
      if (session) {
        const ownDid = this.getOwnDid?.() ?? '';
        const live = await deriveWakeToken(session.getExporterSecret(), groupId, ownDid);
        if (!tokens.includes(live)) tokens.unshift(live);
      }
      if (tokens.length === 0) return;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), WAKE_TIMEOUT_MS);
      try {
        // r8.6：带上本机注册 secret，服务端跳过本机注册（自己发消息不该
        // 自己弹「你有新消息」；同账号其他设备不受影响，照常唤醒）。
        const registrationSecret = (await this.getRegistrationSecret?.()) ?? undefined;
        await pds.wake(tokens, registrationSecret, controller.signal);
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      console.warn('[dme:push] wake failed (best-effort):', err);
    }
  }
}

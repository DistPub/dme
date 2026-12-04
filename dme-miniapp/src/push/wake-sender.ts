/**
 * push/wake-sender.ts - 发送方唤醒（r8 自 dme-client 同步；仅发送侧）。
 *
 * 小程序无 web push 订阅能力，不能接收唤醒；但小程序发出的消息需要能
 * 唤醒 web 端 —— 写完信封后延迟 2s（覆盖 PDS→Jetstream→server 入库
 * 0.5-3s 滞后）按目标会话的 wakeToken 调 AppView。
 *
 * K=2 历史：live token 现场派生 ∪ 最近 2 个历史 token —— 本机发出的
 * commit 不会被本机 poller 解出，rotation 的历史滚动必须在发送侧成功点做
 * （AppContext 传入 extra[0] 后滚动）。减员 commit → 全员 K=1。
 *
 * ⚠️ ES5 约束（dme-miniapp/AGENTS.md）：禁止 ?. / ??。
 */

import type { DmePds } from '../atproto/pds';
import type { DmeEnvelope } from '../protocol/types';
import type { DmePoller } from '../poll/poller';
import { deriveWakeToken } from '../crypto/wake-token';

var WAKE_DELAY_MS = 2000;
var WAKE_TIMEOUT_MS = 3000;
var WAKE_HISTORY_KEY = 'push:wakeHistory';
var WAKE_HISTORY_MAX = 2;

export class WakeSender {
  private history: Record<string, string[]> = {};
  private storage: { getRaw(key: string): Promise<string | null>; putRaw(key: string, value: string): Promise<void> } | null = null;
  /** r8.7：本机 did——1v1 的 groupId 两端不对称（= 对方 did），wake 需补接收方视角 token。 */
  private getOwnDid: (() => string) | null = null;
  private pendingTimers: { [key: string]: ReturnType<typeof setTimeout> } = {};
  private timerSeq = 0;

  init(
    storage: { getRaw(key: string): Promise<string | null>; putRaw(key: string, value: string): Promise<void> } | null,
    getOwnDid?: () => string,
  ): void {
    var self = this;
    self.storage = storage;
    self.getOwnDid = getOwnDid || null;
    if (!storage) return;
    storage.getRaw(WAKE_HISTORY_KEY)
      .then(function (raw) {
        if (raw) {
          try {
            self.history = JSON.parse(raw) as Record<string, string[]>;
          } catch (err) {
            console.warn('[dme:push] wake history restore failed:', err);
          }
        }
      })
      .catch(function (err) {
        console.warn('[dme:push] wake history restore failed:', err);
      });
  }

  persist(): void {
    var self = this;
    if (!self.storage) return;
    self.storage.putRaw(WAKE_HISTORY_KEY, JSON.stringify(self.history)).catch(function (err) {
      console.warn('[dme:push] wake history persist failed:', err);
    });
  }

  /** prevToken 由调用方在推进前快照点派生（r8.8 起 context 已规范化对称）。 */
  onSessionAdvanced(groupId: string, prevToken: string): void {
    var prev = this.history[groupId] || [];
    var next = [prevToken].concat(prev).slice(0, WAKE_HISTORY_MAX);
    this.history[groupId] = next;
    this.persist();
  }

  resetAfterShrink(groupId: string): void {
    this.history[groupId] = [];
    this.persist();
  }

  clearGroup(groupId: string): void {
    delete this.history[groupId];
    this.persist();
  }

  cancelPending(): void {
    var timers = this.pendingTimers;
    for (var key in timers) {
      if (Object.prototype.hasOwnProperty.call(timers, key)) {
        clearTimeout(timers[key]);
      }
    }
    this.pendingTimers = {};
  }

  /** 写信封 + 延迟 wake。groupId 为空（welcome/HPKE/rescue 路径）→ 不唤醒。 */
  sendEnvelopeWithWake(
    pds: DmePds,
    poller: DmePoller | null,
    envelope: DmeEnvelope,
    groupId?: string,
    extraTokens?: string[],
    rkey?: string,
  ): Promise<{ uri: string; cid: string }> {
    var self = this;
    // 透传 createEnvelope 结果与可选 rkey（与 dme-client 同步 2026-12-04：
    // rotation 索引验证需要 rkey 做删记录同 rkey 重写）。
    return pds.createEnvelope(envelope, rkey).then(function (result) {
      if (!groupId) return result;
      var tokens: string[] = [];
      var pushToken = function (t?: string) {
        if (t && tokens.indexOf(t) < 0) tokens.push(t);
      };
      var hist = self.history[groupId] || [];
      for (var i = 0; i < hist.length; i++) pushToken(hist[i]);
      if (extraTokens) {
        for (var j = 0; j < extraTokens.length; j++) pushToken(extraTokens[j]);
      }
      var seq = ++self.timerSeq;
      var seqKey = String(seq);
      var timer = setTimeout(function () {
        delete self.pendingTimers[seqKey];
        self.doWake(pds, poller, groupId, tokens);
      }, WAKE_DELAY_MS);
      self.pendingTimers[seqKey] = timer;
      return result;
    });
  }

  private doWake(pds: DmePds, poller: DmePoller | null, groupId: string, baseTokens: string[]): void {
    var self = this;
    var session = poller ? poller.getSession(groupId) : null;
    var exporterSecret: Uint8Array | null = session ? session.getExporterSecret() : null;
    let livePromise: Promise<string[]>;
    if (exporterSecret) {
      // const 收窄：闭包内 TS 保持非空类型
      const secret = exporterSecret;
      // r8.8：deriveWakeToken 内部对 1v1 规范化 context（两端 DID 排序拼接），
      // 两端 token 对称——直接匹配接收方注册。
      var ownDid = self.getOwnDid ? self.getOwnDid() : '';
      livePromise = deriveWakeToken(secret, groupId, ownDid).then(function (live) {
        var out = [live];
        for (var i = 0; i < baseTokens.length; i++) {
          if (baseTokens[i] !== live) out.push(baseTokens[i]);
        }
        return out;
      });
    } else {
      livePromise = Promise.resolve(baseTokens);
    }
    livePromise
      .then(function (tokens) {
        if (tokens.length === 0) return;
        // AbortController 在 ES5 环境不可用 —— 用 Promise.race 超时。
        var timeout = new Promise(function (_resolve, reject) {
          setTimeout(function () {
            reject(new Error('wake timeout ' + WAKE_TIMEOUT_MS + 'ms'));
          }, WAKE_TIMEOUT_MS);
        });
        return Promise.race([pds.wake(tokens), timeout]);
      })
      .catch(function (err) {
        console.warn('[dme:push] wake failed (best-effort):', err);
      });
  }
}

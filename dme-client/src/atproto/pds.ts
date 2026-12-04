/**
 * atproto/pds.ts - PDS 记录操作 + server 批量查询。
 *
 * 写入：通过 Agent 调用 Bluesky PDS createRecord，记录进入用户仓库后
 *       经 Jetstream 被 dme-server 消费。
 * 查询：通过配置的 server 地址批量查询 envelopes。
 *
 * 数据流：
 *   Alice 写入 -> PDS createRecord -> Jetstream -> dme-server 存储
 *   Bob 查询 -> server batchGet -> envelopes
 */

import { DME_SERVER_URL } from '../config';
import type { Agent } from '@atproto/api';
import type { DmeEnvelope } from '../protocol/index';
import { DME_ENVELOPE_NSID } from '../protocol/index';
import { DME_BACKUP_NSID } from '../protocol/types';
import type { IdentityBackupRecord, RotationClaimRecord, BackupMeta } from '../protocol/types';
import { DME_ROTATION_CLAIM_NSID } from '../protocol/types';
import { isClaimCasConflict, type ClaimSlotRecord } from '../crypto/rotation-claim';

interface CreateRecordResult {
  uri: string;
  cid: string;
}

interface BatchGetResponse {
  envelopes: DmeEnvelope[];
}

export class DmePds {
  private readonly agent: Agent;
  private serverUrl: string;
  private gatewayUrl: string;
  private appViewProxy: string;

  /**
   * @param agent         - @atproto/api Agent（来自 DmeSession）
   * @param serverUrl     - DME server 地址（如 https://dme.example.com）
   * @param gatewayUrl    - DME gateway（Cloudflare Worker）地址；空字符串表示直连 server
   * @param appViewProxy  - atproto-proxy header 值，用于 PDS AppView 路由
   */
  constructor(agent: Agent, serverUrl: string, gatewayUrl: string, appViewProxy: string) {
    this.agent = agent;
    this.serverUrl = serverUrl;
    this.gatewayUrl = gatewayUrl;
    this.appViewProxy = appViewProxy;
    agent.configureProxy(appViewProxy as `did:${string}#${string}`);
  }

  setAppViewProxy(proxy: string): void {
    this.appViewProxy = proxy;
    this.agent.configureProxy(proxy as `did:${string}#${string}`);
  }

  setServerUrl(url: string): void {
    this.serverUrl = url.trim() || DME_SERVER_URL;
  }

  setGatewayUrl(url: string): void {
    this.gatewayUrl = url.trim();
  }

  getServerUrl(): string {
    return this.serverUrl;
  }

  /**
   * 客户端实际使用的 base URL（配置了网关时走网关，否则走 server）。
   */
  getBaseUrl(): string {
    return this.gatewayUrl || this.serverUrl;
  }

  /**
   * 构造 blob 拉取 URL。
   * - 网关配置时：走网关 `/xrpc/dme.file.blob` 端点（CDN 缓存 + IP 隐藏）。
   * - 网关未配置（直连 server）：发送者 PDS 没有 file.blob 端点，改走
   *   PDS 原生的 `com.atproto.sync.getBlob` 拉取已加密的 blob。
   */
  getBlobUrl(senderPdsUrl: string, did: string, cid: string): string {
    if (this.gatewayUrl) {
      return `${this.gatewayUrl}/xrpc/dme.file.blob?pds=${encodeURIComponent(senderPdsUrl)}&did=${encodeURIComponent(did)}&cid=${encodeURIComponent(cid)}`;
    }
    return `${senderPdsUrl}/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(did)}&cid=${encodeURIComponent(cid)}`;
  }

  /**
   * 写入 dme.queue.envelope 记录到 Alice 的 Bluesky PDS。
   * rkey 可选：commit 索引验证失败后的「删记录同 rkey 重写」路径使用，
   * 保证重写后 queueId → rkey 映射不变（内容也不变，只为重新产生
   * Jetstream create 事件供 dme-server 消费——consumer 只认 create）。
   */
  async createEnvelope(env: DmeEnvelope, rkey?: string): Promise<CreateRecordResult> {
    const result = await this.agent.com.atproto.repo.createRecord({
      repo: this.agent.assertDid,
      collection: DME_ENVELOPE_NSID,
      ...(rkey ? { rkey } : {}),
      record: {
        $type: DME_ENVELOPE_NSID,
        queueId: env.queueId,
        payload: env.payload,
        createdAt: env.createdAt,
        ...(env.messageType ? { messageType: env.messageType } : {}),
        ...(env.blobCids ? { blobCids: env.blobCids } : {}),
        ...(env.groupSeq !== undefined ? { groupSeq: env.groupSeq } : {}),
        ...(env.parentQueueId ? { parentQueueId: env.parentQueueId } : {}),
      },
    });

    return {
      uri: result.data.uri,
      cid: result.data.cid,
    };
  }

  /**
   * 批量查询 envelopes。
   */
  async batchGetEnvelopes(queueIds: string[]): Promise<DmeEnvelope[]> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    // 当通过网关访问时，通过 dme-server header 指定目标 server 地址
    if (this.gatewayUrl) {
      headers['dme-server'] = this.serverUrl;
    }
    const response = await fetch(`${this.getBaseUrl()}/xrpc/dme.batch.get`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ queueIds }),
    });

    if (!response.ok) {
      throw new Error(`batchGetEnvelopes: ${response.status} ${response.statusText}`);
    }

    const data = (await response.json()) as BatchGetResponse;
    return data.envelopes;
  }

  /**
   * 删除本账号 PDS 上的信封记录（按 rkey）。
   * 用于 commit 索引验证失败后的删记录重写（重新产生 create 事件）。
   * 记录不存在（404/400）视为已删除，静默返回；其余错误抛出。
   */
  async deleteEnvelope(rkey: string): Promise<void> {
    try {
      await this.agent.com.atproto.repo.deleteRecord({
        repo: this.agent.assertDid,
        collection: DME_ENVELOPE_NSID,
        rkey,
      });
    } catch (err) {
      const status = (err as { status?: unknown }).status;
      if (status === 400 || status === 404) return;
      throw err;
    }
  }

  // -----------------------------------------------------------------------
  // Web Push（发送方唤醒模型）
  // -----------------------------------------------------------------------

  /** push 请求公共头：网关模式带 dme-server header。 */
  private pushHeaders(): Record<string, string> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.gatewayUrl) {
      headers['dme-server'] = this.serverUrl;
    }
    return headers;
  }

  private async pushPost(path: string, body: unknown): Promise<{ status: number; data: any }> {
    const response = await fetch(`${this.getBaseUrl()}${path}`, {
      method: 'POST',
      headers: this.pushHeaders(),
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    return { status: response.status, data };
  }

  /** 获取 VAPID 公钥（PushManager.subscribe 的 applicationServerKey）。 */
  async getPushVapid(): Promise<{ publicKey: string }> {
    const headers: Record<string, string> = {};
    if (this.gatewayUrl) {
      headers['dme-server'] = this.serverUrl;
    }
    const response = await fetch(`${this.getBaseUrl()}/xrpc/dme.push.vapid`, { headers });
    if (!response.ok) {
      throw new Error(`getPushVapid: ${response.status} ${response.statusText}`);
    }
    return (await response.json()) as { publicKey: string };
  }

  /**
   * 注册 push（全量 PUT 语义）。
   * 无 registrationSecret → pending（响应含新 secret，状态 "pending"）；
   * 有 secret 且激活 → 200 "active"；endpoint/keys 变化 → 重新 pending，
   * 但带 previousEndpoint（服务端当前登记的旧 endpoint，r8.2 订阅轮换）
   * 且匹配时服务端直接接管新 endpoint/keys 保持 active，不重发验证。
   */
  async registerPush(req: {
    registrationSecret?: string;
    tokens: string[];
    endpoint: string;
    previousEndpoint?: string;
    keys: { p256dh: string; auth: string };
  }): Promise<{ status: number; data: { registrationSecret?: string; status: string } }> {
    return this.pushPost('/xrpc/dme.push.register', req);
  }

  /** 双因子激活：pending 的 secret + verify push 里的 nonce → active。 */
  async verifyPush(registrationSecret: string, nonce: string): Promise<{ status: number; data: { status: string } }> {
    return this.pushPost('/xrpc/dme.push.verify', { registrationSecret, nonce });
  }

  /** 删除本设备的 push 注册（owner 换新/登出）。 */
  async unregisterPush(registrationSecret: string): Promise<void> {
    const { status } = await this.pushPost('/xrpc/dme.push.unregister', { registrationSecret });
    if (status !== 200 && status !== 404) {
      throw new Error(`unregisterPush: ${status}`);
    }
  }

  /** 发送方唤醒：写完信封后按目标会话的 wakeToken 调用（202 异步扇出）。 */
  /**
   * 发送方唤醒（202 异步扇出）。r8.6：registrationSecret（可选）= 发送方
   * 自排除——wake token 是群级共享值，不排除的话自己发消息自己也会被
   * 唤醒弹「你有新消息」。secret 未注册/已删除时服务端忽略，正常扇出。
   */
  async wake(tokens: string[], registrationSecret?: string, signal?: AbortSignal): Promise<void> {
    if (tokens.length === 0) return;
    const response = await fetch(`${this.getBaseUrl()}/xrpc/dme.push.wake`, {
      method: 'POST',
      headers: this.pushHeaders(),
      body: JSON.stringify({ tokens, registrationSecret }),
      signal,
    });
    if (!response.ok) {
      throw new Error(`wake: ${response.status} ${response.statusText}`);
    }
  }

  /**
   * 将加密的身份私钥备份写入 PDS（upsert，rkey 固定为 "self"）。
   * meta 为外层明文元数据（设备短码 / 平台 / 会话指纹），仅供展示与
   * 覆盖提示，恢复流程不读它；缺省时不写字段（向后兼容旧记录）。
   */
  async putIdentityBackup(encryptedData: string, meta?: BackupMeta): Promise<void> {
    await this.agent.com.atproto.repo.putRecord({
      repo: this.agent.assertDid,
      collection: DME_BACKUP_NSID,
      rkey: 'self',
      record: {
        $type: DME_BACKUP_NSID,
        encryptedData,
        createdAt: new Date().toISOString(),
        ...(meta ? { meta } : {}),
      },
    });
  }

  /**
   * 从 PDS 读取身份私钥备份。不存在时返回 null。
   */
  async getIdentityBackup(): Promise<string | null> {
    try {
      const result = await this.agent.com.atproto.repo.getRecord({
        repo: this.agent.assertDid,
        collection: DME_BACKUP_NSID,
        rkey: 'self',
      });
      const record = result.data.value as IdentityBackupRecord;
      return record.encryptedData;
    } catch {
      return null;
    }
  }

  /**
   * 读取完整备份记录（含外层明文元数据，供覆盖提示比对）。
   * 不存在或读取失败时返回 null——提示是尽力而为，绝不阻断备份。
   */
  async getIdentityBackupRecord(): Promise<IdentityBackupRecord | null> {
    try {
      const result = await this.agent.com.atproto.repo.getRecord({
        repo: this.agent.assertDid,
        collection: DME_BACKUP_NSID,
        rkey: 'self',
      });
      return result.data.value as IdentityBackupRecord;
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------------
  // 密钥轮换宣言（rotation-claim）：commit 前置检查的仲裁记录
  // ---------------------------------------------------------------------

  /**
   * 读取轮换宣言密文 + 记录 CID（供 CAS 写入）。记录不存在返回 null；
   * 网络/鉴权等未知错误抛出（调用方 fail-closed：宣言不可用时不 commit）。
   * 仅「确认记录不存在」的 XRPC 错误（400/404）折叠为 null。
   */
  async getRotationClaim(rkey: string): Promise<ClaimSlotRecord | null> {
    try {
      const result = await this.agent.com.atproto.repo.getRecord({
        repo: this.agent.assertDid,
        collection: DME_ROTATION_CLAIM_NSID,
        rkey,
      });
      const record = result.data.value as RotationClaimRecord;
      if (!record.payload) return null;
      // cid 理论上必在；缺省给空串 → CAS 比对必失败 → taken（fail-closed 安全）
      return { payload: record.payload, cid: result.data.cid ?? '' };
    } catch (err) {
      const status = (err as { status?: unknown }).status;
      if (status === 400 || status === 404) return null;
      throw err;
    }
  }

  /**
   * CAS 写入轮换宣言记录。
   * - expectedCid === null：槽位应为空 → 走 createRecord 显式 rkey（原子
   *   create-if-absent，槽位已被并发写入时服务端报错）；
   * - 否则：putRecord + swapRecord=expectedCid（仅当当前记录 CID 未变才写入）。
   *
   * 返回 false = 并发落败（CAS 失败，他端先写了）——调用方必须按 taken
   * 处理、fail-closed 放弃本周期；网络等未知错误 throw（fail-closed）。
   */
  async putRotationClaim(rkey: string, payload: string, expectedCid: string | null): Promise<boolean> {
    const record = {
      $type: DME_ROTATION_CLAIM_NSID,
      payload,
      createdAt: new Date().toISOString(),
    };
    try {
      if (expectedCid === null) {
        await this.agent.com.atproto.repo.createRecord({
          repo: this.agent.assertDid,
          collection: DME_ROTATION_CLAIM_NSID,
          rkey,
          record,
        });
      } else {
        await this.agent.com.atproto.repo.putRecord({
          repo: this.agent.assertDid,
          collection: DME_ROTATION_CLAIM_NSID,
          rkey,
          record,
          // atproto 原生 CAS：当前记录 CID 与 swapRecord 不一致即拒绝写入
          swapRecord: expectedCid,
        });
      }
      return true;
    } catch (err) {
      if (isClaimCasConflict(err)) return false;
      throw err;
    }
  }

  /**
   * CAS 删除轮换宣言记录：仅当当前记录仍是 expectedCid 对应的那条才删除，
   * 防止误删兄弟端刚落的高水位（并发写入后本端回滚删槽的场景）。
   * 尽力而为，不存在/已易主/网络失败均静默忽略。
   */
  async deleteRotationClaim(rkey: string, expectedCid: string): Promise<void> {
    try {
      await this.agent.com.atproto.repo.deleteRecord({
        repo: this.agent.assertDid,
        collection: DME_ROTATION_CLAIM_NSID,
        rkey,
        swapRecord: expectedCid,
      });
    } catch {
      // 尽力而为：删除失败时残留记录由「同会话 epoch 未超前」判别 + TTL 兜底
    }
  }
}

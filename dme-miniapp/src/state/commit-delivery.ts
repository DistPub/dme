/**
 * commit-delivery.ts - 群 commit 投递（Phase 1.0 移植，key-rotation-plan.md）
 *
 * 与 dme-client 同名实现一致：commit 包装信封用「提交前状态快照」加密，投进
 * 群自己的 queueId 空间，解除对成对 1v1 会话的投递依赖（轮换让每个成员都
 * 成为 committer，非群主成员没有与其他成员的 1v1 会话）。
 *
 * 安全红线：不得把新 state / 密钥材料经旧状态可解的信道分发——本模块只投递
 * MLS commit 公开信封，不含任何额外密钥材料。
 */

import { MlsSession } from '../crypto/mls-session';
import { getNobleMlsImpl } from '../crypto/mls-noble-kdf';
import { bytesToBase64url } from '../crypto/utils';
import type { DmeEnvelope } from '../protocol/types';
import type { DmePoller } from '../poll/poller';
import type { DmeStorage } from '../storage/db';

/**
 * 发送失败后的会话回滚（与 dme-client 同步 2026-12-08 generation 空洞事故修复）。
 *
 * 背景：encrypt() 后立即 putMlsSession 落盘（generation 已推进），随后才写
 * PDS。写 PDS 失败时若只回滚本地消息记录，本叶 generation 已永久 +1 而对应
 * 信封从不存在——此后每次发送都落在接收方轮询窗口之外，单向静默、无任何
 * 报错（2026-12-07 web 端实测事故）。
 *
 * 用法：encrypt 前 serialize 快照；sendEnvelope 失败的 catch 里调用本函数。
 * 与 rotation.ts / removeLeavingMember 的 preCommitState 回滚模式一致。
 */
export async function rollbackSessionToSnapshot(
  groupId: string,
  preEncryptState: string,
  poller: Pick<DmePoller, 'addSession'>,
  storage: Pick<DmeStorage, 'putMlsSession'>,
): Promise<void> {
  const impl = await getNobleMlsImpl();
  const rolledBack = await MlsSession.deserialize(preEncryptState, impl);
  poller.addSession(groupId, rolledBack);
  await storage.putMlsSession(groupId, preEncryptState);
  console.log('[dme:send] session rolled back to pre-encrypt snapshot after delivery failure', groupId);
}

/**
 * 与 dme-client 同名实现一致（group-fork-plan.md 3.1）：groupSeq/parentQueueId
 * 携带在信封明文上，返回投递成功的 queueId 供调用方写回谱系账本。
 *
 * 索引验证（与 dme-client 同步 2026-12-04）：commit 是关键消息，Jetstream
 * 消费者无 cursor（dme-server 重启/掉线期间事件永久丢失），未索引的 wrapper
 * 会让对端永远追不上 → 双向静默分叉（2026-12-04 实测事故）。提供
 * verifyIndexed + deleteEnvelope 时启用：固定 5s 间隔验证，未命中则删记录
 * 同 rkey 重写（内容不变，只为重新产生 create 事件——server 只消费 create），
 * 最终仍失败删除残留记录并抛错，由调用方按投递失败回滚。
 *
 * @param groupSeq 谱系账本预留的 per-group commit 序号（经
 *   storage.reserveGroupCommit 取得）；缺省 = 不携带（旧客户端兼容）。
 * @param parentQueueId 谱系链上一条 commit 的 queueId（P1 仅记录不判定）。
 * @param verifyIndexed 可选：验证信封已被 dme-server 索引（batch.get 命中）。
 * @param deleteEnvelope 可选：按 rkey 删除本账号 PDS 信封记录。
 */
export const COMMIT_INDEX_VERIFY_DELAY_MS = 5000;
export const COMMIT_INDEX_VERIFY_MAX_ATTEMPTS = 3;

function sleepMs(ms: number): Promise<void> {
  return new Promise(function (resolve) {
    setTimeout(resolve, ms);
  });
}

function rkeyFromUri(uri: string | null | undefined): string | null {
  if (!uri) return null;
  var parts = uri.split('/');
  var last = parts[parts.length - 1];
  return last || null;
}

export async function deliverCommitViaGroupSpace(params: {
  preCommitStateSerialized: string;
  groupId: string;
  commitMessage: Uint8Array;
  createEnvelope: (envelope: DmeEnvelope, rkey?: string) => Promise<{ uri?: string } | void>;
  groupSeq?: number;
  parentQueueId?: string | null;
  verifyIndexed?: (queueId: string) => Promise<boolean>;
  deleteEnvelope?: (rkey: string) => Promise<void>;
}): Promise<{ queueId: string }> {
  const impl = await getNobleMlsImpl();
  const snapshot = await MlsSession.deserialize(
    params.preCommitStateSerialized,
    impl,
  );

  const commitMsg = {
    type: 'group_commit' as const,
    groupId: params.groupId,
    commitPayload: bytesToBase64url(params.commitMessage),
  };
  const plaintextBytes = new TextEncoder().encode(JSON.stringify(commitMsg));
  const encResult = await snapshot.encrypt(plaintextBytes);

  const envelope: DmeEnvelope = {
    $type: 'dme.queue.envelope',
    queueId: encResult.queueId,
    payload: bytesToBase64url(encResult.ciphertext),
    createdAt: new Date().toISOString(),
    messageType: 'application',
    ...(params.groupSeq !== undefined ? { groupSeq: params.groupSeq } : {}),
    ...(params.parentQueueId ? { parentQueueId: params.parentQueueId } : {}),
  };
  const written = await params.createEnvelope(envelope);
  const rkey = rkeyFromUri(written ? written.uri : null);

  if (params.verifyIndexed && params.deleteEnvelope && rkey) {
    for (var attempt = 1; attempt <= COMMIT_INDEX_VERIFY_MAX_ATTEMPTS; attempt++) {
      await sleepMs(COMMIT_INDEX_VERIFY_DELAY_MS);
      var indexed = false;
      try {
        indexed = await params.verifyIndexed(envelope.queueId);
      } catch (err) {
        console.warn('[dme:commit-delivery] index verify query failed:', err);
        indexed = false;
      }
      if (indexed) {
        if (attempt > 1) {
          console.log('[dme:commit-delivery] envelope indexed after rewrite', envelope.queueId);
        }
        return { queueId: envelope.queueId };
      }
      console.warn(
        '[dme:commit-delivery] commit envelope not indexed by dme-server (attempt ' +
          attempt + '/' + COMMIT_INDEX_VERIFY_MAX_ATTEMPTS + ')',
        envelope.queueId,
      );
      if (attempt < COMMIT_INDEX_VERIFY_MAX_ATTEMPTS) {
        try {
          await params.deleteEnvelope(rkey);
        } catch (delErr) {
          console.warn('[dme:commit-delivery] delete before rewrite failed (continuing):', delErr);
        }
        await params.createEnvelope(envelope, rkey);
      }
    }
    try {
      await params.deleteEnvelope(rkey);
    } catch (cleanupErr) {
      console.warn('[dme:commit-delivery] cleanup delete failed:', cleanupErr);
    }
    throw new Error(
      'commit envelope not indexed by dme-server after ' +
        COMMIT_INDEX_VERIFY_MAX_ATTEMPTS + ' attempts: ' + envelope.queueId,
    );
  }

  return { queueId: envelope.queueId };
}

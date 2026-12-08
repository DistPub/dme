/**
 * commit-delivery.ts - 群 commit 投递（Phase 1.0，key-rotation-plan.md）
 *
 * 背景：群 commit 原先经「成对 1v1 会话」投递（poller.getSession(memberDid)）。
 * 该依赖对现有群管理操作结构性成立（committer 恒为 creator，creator 经邀请
 * 流程与所有成员都有 1v1），但密钥轮换（rotation）让**每个成员**都成为
 * committer——非 creator 成员没有与其他成员的 1v1 会话，会静默漏投。
 *
 * 机制：commit 包装信封改用「提交前状态快照」加密，投进**群自己的 queueId
 * 空间**。queueId = exporterSecret + senderLeafIndex + generation，收端
 * poller 本来就在逐 sender 扫这些槽位（含自叶扫描），因此：
 *  - 收端零改动（case 'group_commit' 处理路径不变）；
 *  - 同账号兄弟设备也能扫到 wrapper（它持有相同旧状态），但其无法应用
 *    commit（新熵不在任何寄给本叶的密文里）→ 正好作为「兄弟设备已轮换、
 *    请恢复备份」的检测信号（AppContext group_commit catch 分支）；
 *  - 混版本兼容：接收侧代码未变，Phase 0 渗透期的旧客户端仍按 1v1 通道
 *    收 commit，两侧投递机制在过渡期可并存。
 *
 * 安全红线（2026-10-14 翻案结论）：任何情况下不得把新 state / 密钥材料经
 * 旧状态可解的信道分发——本模块只投递 MLS commit 公开信封（path 密文本就
 * 只封给其他成员），不含任何额外的密钥材料。
 */

import { MlsSession } from '../crypto/mls-session';
import { getNobleMlsImpl } from '../crypto/mls-noble-kdf';
import { bytesToBase64url } from '../crypto/utils';
import type { DmeEnvelope } from '../protocol/types';
import type { DmePoller } from '../poll/poller';
import type { DmeStorage } from '../storage/db';

/**
 * 发送失败后的会话回滚（2026-12-08 generation 空洞事故修复）。
 *
 * 背景：各发送路径在 encrypt() 后立即 putMlsSession 落盘（generation 已
 * 推进），随后才写 PDS。写 PDS 失败时若只回滚本地消息记录，本叶 generation
 * 已永久 +1 而对应信封从不存在——此后每次发送都落在接收方轮询窗口
 * （[baseGen, baseGen+batchSize)）之外，单向静默、无任何报错（2026-12-07
 * 实测事故：累积数次发送失败即与对端完全失联，直到一端以对齐的旧 generation
 * 补发消息滑动窗口后，积压信封才逐格排空）。
 *
 * 用法：encrypt 前 serialize 快照；sendEnvelope 失败的 catch 里调用本函数。
 * 与 rotation.ts / removeLeavingMember 的 preCommitState 回滚模式一致。
 *
 * 已知权衡（与既有 commit 回滚模式相同）：回滚窗口内若 poller 恰好 decrypt
 * 推进了其他 leaf 并落盘，本次回滚会覆盖该推进，且该 queueId 已被 LRU 标记、
 * 下一轮会被跳过。窗口为毫秒级（encrypt→sendEnvelope 抛错），概率极低，
 * 与 rotation 既有回滚路径的风险同级。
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

/** 索引验证间隔（固定 5s，2026-12-04 用户拍板）。 */
export const COMMIT_INDEX_VERIFY_DELAY_MS = 5_000;
/** 验证重写最大尝试次数（首次写入 + 重写次数 = MAX_ATTEMPTS）。 */
export const COMMIT_INDEX_VERIFY_MAX_ATTEMPTS = 3;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 从 at://did/collection/rkey 提取 rkey。 */
function rkeyFromUri(uri: string | undefined | null): string | null {
  if (!uri) return null;
  const parts = uri.split('/');
  const last = parts[parts.length - 1];
  return last || null;
}

/**
 * 把一条已产生的 commit（调用方在产生 commit 前必须先 serialize 会话快照）
 * 包装成 group_commit 信封，用提交前状态加密后投进群的 queueId 空间。
 *
 * @param preCommitStateSerialized 产生 commit **之前**的 session.serialize()
 *   ——快照的应用链 generation 游标恰好等于各收端期望的下一个槽位。
 * @param commitMessage MLS commit 密文（收端用各自旧状态应用）。
 * @param createEnvelope 写入 PDS 的回调（通常即 pds.createEnvelope）。
 * @param groupSeq 谱系账本预留的 per-group commit 序号（group-fork-plan.md 3.1，
 *   调用方经 storage.reserveGroupCommit 取得）；缺省 = 不携带（旧客户端兼容）。
 * @param parentQueueId 谱系链上一条 commit 的 queueId（P1 仅记录不判定）。
 * @param verifyIndexed 可选：验证信封已被 dme-server 索引（dme.batch.get 命中）。
 *   提供 verifyIndexed + deleteEnvelope 时启用「索引验证 + 删记录同 rkey 重写」：
 *   commit 是关键消息，Jetstream 消费者无 cursor（重启/掉线期间事件永久丢失），
 *   未索引的 wrapper 会让对端永远追不上 → 双向静默分叉（2026-12-04 实测事故）。
 *   重写内容与 rkey 完全不变，只为重新产生 Jetstream create 事件
 *   （dme-server consumer 只消费 create，update/delete 不入库）。
 * @param deleteEnvelope 可选：按 rkey 删除本账号 PDS 信封记录（重写前置步骤）。
 * @returns 投递成功的信封 queueId（调用方写回谱系账本）。
 */
export async function deliverCommitViaGroupSpace(params: {
  preCommitStateSerialized: string;
  groupId: string;
  commitMessage: Uint8Array;
  createEnvelope: (
    envelope: DmeEnvelope,
    rkey?: string,
  ) => Promise<{ uri?: string } | void>;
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
  const rkey = rkeyFromUri(written?.uri);

  // 索引验证：固定 5s 间隔，未命中则删记录同 rkey 重写（重新产生 create 事件）。
  // 最终仍失败 → 删除残留记录并抛错：调用方（rotation）按投递失败回滚内存态、
  // 释放宣言，绝不允许「本地已换代而 commit 未投出」的状态落盘。
  if (params.verifyIndexed && params.deleteEnvelope && rkey) {
    for (let attempt = 1; attempt <= COMMIT_INDEX_VERIFY_MAX_ATTEMPTS; attempt++) {
      await sleep(COMMIT_INDEX_VERIFY_DELAY_MS);
      let indexed = false;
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
        `[dme:commit-delivery] commit envelope not indexed by dme-server (attempt ${attempt}/${COMMIT_INDEX_VERIFY_MAX_ATTEMPTS})`,
        envelope.queueId,
      );
      if (attempt < COMMIT_INDEX_VERIFY_MAX_ATTEMPTS) {
        try {
          await params.deleteEnvelope(rkey);
        } catch (err) {
          console.warn('[dme:commit-delivery] delete before rewrite failed (continuing):', err);
        }
        await params.createEnvelope(envelope, rkey);
      }
    }
    // 残留记录尽力删除：验证彻底失败时本机将回滚，残留 wrapper 若日后被
    // 索引，对端会应用一个本机已回滚的 commit，造成新一轮分叉。
    try {
      await params.deleteEnvelope(rkey);
    } catch (err) {
      console.warn('[dme:commit-delivery] cleanup delete failed:', err);
    }
    throw new Error(
      `commit envelope not indexed by dme-server after ${COMMIT_INDEX_VERIFY_MAX_ATTEMPTS} attempts: ${envelope.queueId}`,
    );
  }

  return { queueId: envelope.queueId };
}

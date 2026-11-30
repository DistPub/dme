/**
 * crypto/wake-token.ts - Web Push wake token derivation.
 *
 * wakeToken = MLS exporter(exporterSecret, canonicalContext, 32B)
 *
 * 与 deriveMessageQueueId 同构（见 mls-queue-id.ts），但 context 是会话级
 * 而非消息级——token 随 epoch 轮换，唤醒凭证与取信能力对齐：
 *   - 只有状态在当前 epoch 的设备会注册当前 token、被 wake、并能成功取信；
 *   - 落后/分叉设备自然静默；被踢成员拿不到新 epoch secret，自动失权。
 *
 * r8.8 会话 context 规范化：**1v1 的会话 id 两端不对称**（handshake.ts：
 * groupId = 好友的 did，Bob 侧 = aliceDid、Alice 侧 = bobDid，仅作存储键）。
 * 直接拿 groupId 当 context 会让同一私聊两端派生出不同 token，wake 永远
 * 打不中对方（群聊 groupId 共享无此问题）。修复：私聊场景（groupId 为
 * did）统一用「两端 DID 排序拼接」的规范 context——两端输入对称，token
 * 必然一致。群聊 context = groupId 不变。
 */

import { mlsExporter, type CiphersuiteImpl } from 'ts-mls';
import { getNobleMlsImpl } from './mls-noble-kdf';
import { bytesToBase64url } from './utils';
import { WAKE_TOKEN_LABEL, WAKE_TOKEN_LENGTH } from './mls-config';

/**
 * 会话的 wake token context：1v1（groupId = 对方 did）→ 两端 DID 排序拼接
 * 的规范 id；群聊 → groupId 原样。纯函数，两端对同一会话结果必然一致。
 */
export function wakeTokenContext(groupId: string, ownDid: string): string {
  if (groupId.startsWith('did:') && ownDid && groupId !== ownDid) {
    const pair = [groupId, ownDid].sort();
    return pair.join('|');
  }
  return groupId;
}

/**
 * Derive the web push wake token for a conversation at the current epoch.
 *
 * @param exporterSecret - MLS key schedule exporter secret (session.getExporterSecret()).
 * @param groupId        - Conversation id（1v1 = 对方 did，群聊 = MLS group id）.
 * @param ownDid         - 本机 did（1v1 规范化 context 需要；群聊忽略）。
 * @returns base64url-encoded 32-byte token (opaque to the server).
 */
export async function deriveWakeToken(
  exporterSecret: Uint8Array,
  groupId: string,
  ownDid: string,
): Promise<string> {
  const context = new TextEncoder().encode(wakeTokenContext(groupId, ownDid));
  const impl = await getNobleMlsImpl();
  const derived = await mlsExporter(
    exporterSecret,
    WAKE_TOKEN_LABEL,
    context,
    WAKE_TOKEN_LENGTH,
    impl,
  );
  return bytesToBase64url(derived);
}

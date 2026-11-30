/**
 * crypto/wake-token.ts - Web Push wake token 派生（r8 自 dme-client 同步）。
 *
 * wakeToken = MLS exporter(exporterSecret, canonicalContext, 32B)
 *
 * 与 deriveMessageQueueId 同构，但 context 是会话级——token 随 epoch 轮换，
 * 唤醒凭证与取信能力对齐。小程序仅发送侧使用（无 web push 订阅能力，
 * 见 dme-miniapp/AGENTS.md「Web Push 同步记录」）。
 *
 * r8.8 会话 context 规范化（与 dme-client 同步）：1v1 的会话 id 两端不对称
 * （groupId = 好友的 did），直接当 context 会让同一私聊两端派生出不同
 * token。私聊统一用「两端 DID 排序拼接」的规范 context——两端对称。
 */

import { mlsExporter, type CiphersuiteImpl } from 'ts-mls';
import { getNobleMlsImpl } from '../crypto/mls-noble-kdf';
import { bytesToBase64url } from '../crypto/utils';
import { WAKE_TOKEN_LABEL, WAKE_TOKEN_LENGTH } from '../crypto/mls-config';

/**
 * 会话的 wake token context：1v1（groupId = 对方 did）→ 两端 DID 排序拼接
 * 的规范 id；群聊 → groupId 原样。纯函数，两端对同一会话结果必然一致。
 */
export function wakeTokenContext(groupId: string, ownDid: string): string {
  if (groupId.indexOf('did:') === 0 && ownDid && groupId !== ownDid) {
    const pair = [groupId, ownDid].sort();
    return pair.join('|');
  }
  return groupId;
}

/**
 * @param exporterSecret - MLS key schedule exporter secret (session.getExporterSecret()).
 * @param groupId        - Conversation id（1v1 = 对方 did，群聊 = MLS group id）.
 * @param ownDid         - 本机 did（1v1 规范化 context 需要；群聊忽略）。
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

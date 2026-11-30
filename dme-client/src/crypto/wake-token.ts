/**
 * crypto/wake-token.ts - Web Push wake token derivation.
 *
 * wakeToken = MLS exporter(exporterSecret, "DME-wake", groupId, 32B)
 *
 * 与 deriveMessageQueueId 同构（见 mls-queue-id.ts），但 context 是
 * groupId（会话级）而非 (senderLeafIndex, generation)（消息级）——
 * token 随 epoch 轮换，唤醒凭证与取信能力对齐：
 *   - 只有状态在当前 epoch 的设备会注册当前 token、被 wake、并能成功取信；
 *   - 落后/分叉设备自然静默；被踢成员拿不到新 epoch secret，自动失权。
 */

import { mlsExporter, type CiphersuiteImpl } from 'ts-mls';
import { getNobleMlsImpl } from './mls-noble-kdf';
import { bytesToBase64url } from './utils';
import { WAKE_TOKEN_LABEL, WAKE_TOKEN_LENGTH } from './mls-config';

/**
 * Derive the web push wake token for a conversation at the current epoch.
 *
 * @param exporterSecret - MLS key schedule exporter secret (session.getExporterSecret()).
 * @param groupId        - Conversation id (determines the per-conversation token).
 * @returns base64url-encoded 32-byte token (opaque to the server).
 */
export async function deriveWakeToken(
  exporterSecret: Uint8Array,
  groupId: string,
): Promise<string> {
  const context = new TextEncoder().encode(groupId);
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

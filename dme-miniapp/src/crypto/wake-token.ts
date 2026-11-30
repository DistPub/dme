/**
 * crypto/wake-token.ts - Web Push wake token 派生（r8 自 dme-client 同步）。
 *
 * wakeToken = MLS exporter(exporterSecret, "DME-wake", groupId, 32B)
 *
 * 与 deriveMessageQueueId 同构，但 context 是 groupId（会话级）——
 * token 随 epoch 轮换，唤醒凭证与取信能力对齐。小程序仅发送侧使用
 * （无 web push 订阅能力，见 dme-miniapp/AGENTS.md「Web Push 同步记录」）。
 */

import { mlsExporter } from 'ts-mls';
import { getNobleMlsImpl } from './mls-noble-kdf';
import { bytesToBase64url } from './utils';
import { WAKE_TOKEN_LABEL, WAKE_TOKEN_LENGTH } from './mls-config';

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

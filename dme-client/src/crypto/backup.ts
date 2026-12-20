/**
 * crypto/backup.ts - 身份私钥 + MLS 会话状态的密码加密备份。
 *
 * 备份范围：
 *   - 身份密钥（Ed25519 signing + X25519 encryption 双密钥对）
 *   - 所有 MLS 会话序列化状态（每个 groupId -> base64url）
 *   - KeyPackage 池（本地未使用的 KeyPackage 列表）
 *   - 群聊元数据（GroupInfo：名称、成员、状态）
 *
 * 加密方案：
 *   - PBKDF2-SHA256, 100000 iterations, 16B 随机 salt, 派生 32B AES 密钥
 *   - AES-256-GCM, 12B 随机 nonce
 *   - 明文 = JSON 序列化的 FullBackupData（UTF-8 编码）
 *   - 输出格式：base64url( salt(16) + nonce(12) + ciphertext )
 *
 * 密码错误时 gcm.decrypt 会 throw，调用方应捕获并提示用户。
 */

import { gcm } from '@noble/ciphers/aes';
import { pbkdf2 } from '@noble/hashes/pbkdf2';
import { sha256 } from '@noble/hashes/sha256';
import { hmac } from '@noble/hashes/hmac';
import { utf8ToBytes } from '@noble/hashes/utils';
import { bytesToBase64url, base64urlToBytes } from './utils';
import type { IdentityKeys } from './identity';
import type { KeyPackagePoolEntry, GroupCommitLedgerEntry } from '../storage/db';
import type { GroupInfo } from '../protocol/group-message';
import type { BackupMeta } from '../protocol/types';

/** PBKDF2 迭代次数。 */
const PBKDF2_ITERATIONS = 100000;
/** 随机 salt 长度（字节）。 */
const SALT_LENGTH = 16;
/** AES-GCM nonce 长度（字节）。 */
const NONCE_LENGTH = 12;

/** 完整备份数据：身份密钥 + MLS 会话 + KeyPackage 池 + 群聊元数据 + 屏蔽列表。 */
export interface FullBackupData {
  /** Ed25519 + X25519 双密钥对。 */
  identity: IdentityKeys;
  /** MLS 会话序列化状态：groupId -> base64url 编码的 group state。 */
  mlsSessions: Record<string, string>;
  /** 本地 KeyPackage 池（未使用的 KeyPackage 列表）。 */
  keyPackagePool: KeyPackagePoolEntry[];
  /** 群聊元数据列表。 */
  groupInfos: GroupInfo[];
  /** 屏蔽的 DID 列表。 */
  blockList: string[];
  /**
   * 每会话最近一次密钥轮换时间戳（groupId -> epoch ms）。恢复时写回本地，
   * 避免多端同时恢复后 lastRotationAt 全部归零、又同时到期撞槽。
   * 旧备份无此字段 → 视为 0（从未轮换，恢复后立即到期，向后兼容）。
   */
  rotationAt?: Record<string, number>;
  /**
   * 账号级 commit 高水位（宣言 v2）：本端已完成的 commit 计数。恢复时写回，
   * commit 前与 PDS 宣言比对检测备份分叉。旧备份无此字段 → 视为 0。
   */
  commitSeq?: number;
  /**
   * 群 commit 谱系账本（P1，group-fork-plan.md 3.1）：per-group lastSeq +
   * 每 seq 已见 queueId 集合。**必须随备份走**——恢复端若 lastSeq 归零，
   * 下一次 commit 会从 1 重新编号，对端账本里 seq 1 已有他值 → 全员假分叉。
   * 旧备份无此字段 → 恢复端账本为空，收到带 seq 的信封按首见记录（检测
   * 能力降级但无假阳性），下一次 commit 前会重新对齐。
   */
  groupCommitLedger?: {
    lastSeq: Record<string, number>;
    entries: Record<string, GroupCommitLedgerEntry>;
  };
  /**
   * 1v1 会话的 welcomeDate（groupId -> YYYY-MM-DD）。**必须随备份走**
   * （2026-12-20 实测缺口）：它是救援 queueId/message key 派生的关键输入，
   * 备份不含它时恢复端走「昨天」兜底——若对端持有持久化值，两端派生输入
   * 分叉 → 救援通道双向失明（信封落盘但对方永远盲查不到，零日志零报错）。
   * 新格式备份 → 恢复时全量收敛（有则写、无则删）；旧备份无此字段 →
   * 不动本地值（无法区分「备份时刻不存在」与「旧客户端没打包」）。
   */
  welcomeDates?: Record<string, string>;
}

/** JSON 序列化时的中间结构（Uint8Array 转 base64url）。 */
interface SerializedBackup {
  identity: {
    signing: { privateKey: string; publicKey: string };
    encryption: { privateKey: string; publicKey: string };
  };
  mlsSessions: Record<string, string>;
  keyPackagePool: KeyPackagePoolEntry[];
  groupInfos: GroupInfo[];
  blockList: string[];
  rotationAt?: Record<string, number>;
  commitSeq?: number;
  groupCommitLedger?: {
    lastSeq: Record<string, number>;
    entries: Record<string, GroupCommitLedgerEntry>;
  };
  welcomeDates?: Record<string, string>;
}

/**
 * 将 FullBackupData 序列化为 JSON 字符串。
 * Uint8Array 私钥/公钥转为 base64url 字符串。
 */
function serializeFullBackupData(data: FullBackupData): string {
  const serialized: SerializedBackup = {
    identity: {
      signing: {
        privateKey: bytesToBase64url(data.identity.signing.privateKey),
        publicKey: bytesToBase64url(data.identity.signing.publicKey),
      },
      encryption: {
        privateKey: bytesToBase64url(data.identity.encryption.privateKey),
        publicKey: bytesToBase64url(data.identity.encryption.publicKey),
      },
    },
    mlsSessions: data.mlsSessions,
    keyPackagePool: data.keyPackagePool,
    groupInfos: data.groupInfos,
    blockList: data.blockList,
    rotationAt: data.rotationAt,
    commitSeq: data.commitSeq,
    groupCommitLedger: data.groupCommitLedger,
    welcomeDates: data.welcomeDates,
  };
  return JSON.stringify(serialized);
}

/**
 * 从 JSON 字符串反序列化 FullBackupData。
 * base64url 私钥/公钥转回 Uint8Array。
 */
function deserializeFullBackupData(json: string): FullBackupData {
  const obj = JSON.parse(json) as SerializedBackup;
  return {
    identity: {
      signing: {
        privateKey: base64urlToBytes(obj.identity.signing.privateKey),
        publicKey: base64urlToBytes(obj.identity.signing.publicKey),
      },
      encryption: {
        privateKey: base64urlToBytes(obj.identity.encryption.privateKey),
        publicKey: base64urlToBytes(obj.identity.encryption.publicKey),
      },
    },
    mlsSessions: obj.mlsSessions,
    keyPackagePool: obj.keyPackagePool,
    groupInfos: obj.groupInfos,
    blockList: obj.blockList ?? [],
    rotationAt: obj.rotationAt,
    commitSeq: obj.commitSeq,
    groupCommitLedger: obj.groupCommitLedger,
    welcomeDates: obj.welcomeDates,
  };
}

/**
 * 使用密码加密完整备份数据。
 *
 * @param data     - 要备份的完整数据（身份密钥 + MLS 会话 + KeyPackage 池 + 群聊元数据）。
 * @param password - 用户密码。
 * @returns base64url 编码的密文（salt || nonce || ciphertext）。
 */
export function encryptBackup(data: FullBackupData, password: string): string {
  const json = serializeFullBackupData(data);
  const plaintext = utf8ToBytes(json);

  // 生成随机 salt 和 nonce
  const salt = crypto.getRandomValues(new Uint8Array(SALT_LENGTH));
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_LENGTH));

  // PBKDF2-SHA256 派生 AES 密钥
  const key = pbkdf2(sha256, password, salt, { c: PBKDF2_ITERATIONS, dkLen: 32 });

  // AES-256-GCM 加密（gcm.encrypt 自动附加 16B tag）
  const ciphertext = gcm(key, nonce).encrypt(plaintext);

  // 拼接 salt || nonce || ciphertext
  const output = new Uint8Array(SALT_LENGTH + NONCE_LENGTH + ciphertext.length);
  output.set(salt, 0);
  output.set(nonce, SALT_LENGTH);
  output.set(ciphertext, SALT_LENGTH + NONCE_LENGTH);

  return bytesToBase64url(output);
}

/**
 * 使用密码解密完整备份数据。
 *
 * @param encryptedData - base64url 编码的密文（salt || nonce || ciphertext）。
 * @param password      - 用户密码。
 * @returns 解密后的 FullBackupData。
 * @throws 密码错误时 gcm.decrypt 会抛出错误。
 */
export function decryptBackup(encryptedData: string, password: string): FullBackupData {
  const data = base64urlToBytes(encryptedData);

  if (data.length < SALT_LENGTH + NONCE_LENGTH + 1) {
    throw new Error(
      `decryptBackup: data too short (${data.length} bytes)`,
    );
  }

  const salt = data.slice(0, SALT_LENGTH);
  const nonce = data.slice(SALT_LENGTH, SALT_LENGTH + NONCE_LENGTH);
  const ciphertext = data.slice(SALT_LENGTH + NONCE_LENGTH);

  // PBKDF2-SHA256 派生 AES 密钥
  const key = pbkdf2(sha256, password, salt, { c: PBKDF2_ITERATIONS, dkLen: 32 });

  // AES-256-GCM 解密（gcm.decrypt 验证 tag，失败时 throw）
  const plaintext = gcm(key, nonce).decrypt(ciphertext);

  const json = new TextDecoder().decode(plaintext);
  return deserializeFullBackupData(json);
}

/**
 * 会话指纹（外层元数据用）：groupId 经 HMAC-SHA256 后截短编码。
 * key 用身份签名私钥（Ed25519 seed）——账号级稳定、不依赖备份密码，
 * 云端只能比对「是否包含某会话」，无法从指纹还原 groupId 列表。
 */
export function computeSessionFingerprints(groupIds: string[], signingPrivateKey: Uint8Array): string[] {
  return groupIds.map((gid) =>
    bytesToBase64url(hmac(sha256, signingPrivateKey, utf8ToBytes(gid)).slice(0, 10)),
  );
}

/**
 * 云端备份元数据是否包含本机没有的会话（覆盖提示依据）。
 * 只看「云端有、本机无」一个方向：本机比云端多的会话是本机新进的，
 * 覆盖正是传播它，无需提示。纯外层比对，不解密、不依赖备份密码。
 */
export function cloudHasUnknownSessions(meta: BackupMeta, localGroupIds: string[], signingPrivateKey: Uint8Array): boolean {
  const localFps = new Set(computeSessionFingerprints(localGroupIds, signingPrivateKey));
  return (meta.sessionFps ?? []).some((fp) => !localFps.has(fp));
}

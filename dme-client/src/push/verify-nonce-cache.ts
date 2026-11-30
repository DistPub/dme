/**
 * push/verify-nonce-cache.ts - verify nonce 的 SW↔页面共享缓存（IndexedDB）。
 *
 * 竞态背景（r8.5）：iOS PWA 冷启动慢——sync 在 mount 后 2s 触发，verify push
 * 可能在页面 JS 完全就绪前到达。SW 的 postMessage 发给一个尚未挂监听器的
 * client 会静默丢失 → nonce 无人处理 → 注册永远停在 pending → 服务端每次
 * 都重发 verify push → 每次打开 PWA 都弹「推送已开启」。
 *
 * 修复：SW 收到 verify push 时先把 nonce 写进 IndexedDB（SW 与页面同源共享
 * 同一个 IDB），页面装配完成后主动取出来走 verify；无论 postMessage 是否
 * 丢失，nonce 都不丢。nonce 一次性：验证成功/失败都删除，避免重复处理。
 *
 * 注意：不能使用 localStorage（SW 上下文无此 API），必须 IndexedDB。
 * 全部调用 try/catch 兜底——IDB 不可用时退化回仅靠 postMessage 的旧行为。
 */

const DB_NAME = 'dme-push-verify';
const DB_VERSION = 1;
const STORE = 'nonces';
const KEY = 'latest';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function runTx<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest): Promise<T | undefined> {
  return openDb().then(
    (db) =>
      new Promise<T | undefined>((resolve, reject) => {
        try {
          const tx = db.transaction(STORE, mode);
          const req = fn(tx.objectStore(STORE));
          req.onsuccess = () => resolve(req.result as T | undefined);
          req.onerror = () => reject(req.error);
          tx.oncomplete = () => db.close();
        } catch (err) {
          db.close();
          reject(err);
        }
      }),
  );
}

/** SW 侧写入（页面与 SW 共用本模块亦可，各自实例化无冲突）。 */
export async function storeVerifyNonce(nonce: string): Promise<void> {
  try {
    await runTx('readwrite', (store) => store.put(nonce, KEY));
  } catch {
    // IDB 不可用：退化回仅靠 SW postMessage 的旧行为
  }
}

/** 页面侧取出并删除（一次性）。无缓存返回 null。 */
export async function takeVerifyNonce(): Promise<string | null> {
  try {
    const nonce = (await runTx<string>('readonly', (store) => store.get(KEY))) ?? null;
    if (nonce !== null) {
      await runTx('readwrite', (store) => store.delete(KEY));
    }
    return nonce;
  } catch {
    return null;
  }
}

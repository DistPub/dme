/**
 * push/notification-titles.ts - push 通知标题的本地映射（r8.9）。
 *
 * wake push payload 携带匹配到的 wake token（{"t":"w","k":<token>}），SW 用
 * 本地 token→会话标题 映射显示会话名；匹配不到兜底「隐世」（zh）/「DME」
 * （en，SW 按 navigator.language 判断）。
 *
 * 隐私不变量：映射只存在于本机 IndexedDB（SW 与页面同源共享），从不上传
 * 服务端——服务端只在 wake 请求里见过明文 token，回显进 payload（对订阅
 * 密钥端到端加密）不产生任何新信息。localStorage 在 SW 上下文不可用，
 * 必须 IndexedDB；与 verify nonce 的 dme-push-verify 同一姿势，全程
 * try/catch 兜底（IDB 不可用 → 标题查询返回 null → 通知退回通用标题）。
 */

const DB_NAME = 'dme-push-titles';
const STORE = 'titles';

/** 全量重写 token→标题 映射（调用方每次传入当前全部会话的映射）。 */
export function savePushTitles(map: Record<string, string>): Promise<void> {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) {
          db.createObjectStore(STORE);
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        try {
          const tx = db.transaction(STORE, 'readwrite');
          tx.objectStore(STORE).clear();
          for (const [token, title] of Object.entries(map)) {
            if (token && title) tx.objectStore(STORE).put(title, token);
          }
          tx.oncomplete = () => { db.close(); resolve(); };
          tx.onerror = () => { db.close(); resolve(); };
          tx.onabort = () => { db.close(); resolve(); };
        } catch (err) {
          try { db.close(); } catch (e) {}
          resolve();
        }
      };
      req.onerror = () => resolve();
    } catch (err) {
      resolve();
    }
  });
}

/** SW 侧查询：token 匹配不到（映射未就绪/已轮换）返回 null，调用方兜底。 */
export function getPushTitle(token: string): Promise<string | null> {
  return new Promise((resolve) => {
    if (!token) {
      resolve(null);
      return;
    }
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onsuccess = () => {
        const db = req.result;
        try {
          const tx = db.transaction(STORE, 'readonly');
          const get = tx.objectStore(STORE).get(token);
          get.onsuccess = () => {
            db.close();
            const v = get.result;
            resolve(typeof v === 'string' && v ? v : null);
          };
          get.onerror = () => { db.close(); resolve(null); };
        } catch (err) {
          try { db.close(); } catch (e) {}
          resolve(null);
        }
      };
      req.onerror = () => resolve(null);
    } catch (err) {
      resolve(null);
    }
  });
}

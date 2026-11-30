/**
 * DME Gateway — Cloudflare Snippets 版（请求阶段极简版）
 *
 * 核心原则：snippet 只做「请求前的改写与转发」，改完立刻 return。
 * 响应侧的 CORS 头、blob 缓存、OPTIONS 预检全部交给 Cloudflare 原生规则
 * （Response Header Transform Rules / Cache Rules / Return Fixed Response），
 * 不在 snippet 里做任何响应包装 —— 这样 CPU 占用只有 URL 字符串拼接，
 * 远低于 Snippets 5ms/请求 的限制，大 blob 转发也是零拷贝流式透传。
 *
 * 平台限制与规避：
 *   - 无 env 绑定      → DME_SERVER_URL 硬编码为常量
 *   - 无 caches API    → 缓存交给 Cache Rules（Edge TTL）
 *   - 无 ctx.waitUntil → 已不需要（无异步缓存写入）
 *   - 不继承客户端 header → 只显式带 Content-Type（保持原 Worker 版「剥离客户端标识」语义）
 *
 * 依赖的 CF 规则（在 Dashboard 配置，见 README）：
 *   1. Response Header Transform Rules → 统一加 CORS 响应头（作用于 snippet 返回的
 *      所有响应，包括 OPTIONS 的 204 和 /_health 的 200）
 *   2. Cache Rules → /xrpc/dme.file.blob 设 Edge TTL
 * （OPTIONS 预检不依赖外部规则，snippet 内直接返回 204 空响应）
 */

const DME_SERVER_URL = "https://dme-server.example.com"; // TODO: 改为实际 dme-server 地址

// push register/verify/unregister/wake body 上限（G1：超限 413 不回源）。
// 与 Worker 版 MAX_PROXY_BODY_BYTES 对齐。
const MAX_PROXY_BODY_BYTES = 64 * 1024;

// 允许代理的 POST 端点（dme-server push + 批量盲查）。
// v1.1.0 起 push 发送方唤醒模型走网关（与 Worker 版 PROXY_POST_PATHS 对齐）。
const PROXY_POST_PATHS = new Set([
  "/xrpc/dme.batch.get",
  "/xrpc/dme.push.register",
  "/xrpc/dme.push.verify",
  "/xrpc/dme.push.unregister",
  "/xrpc/dme.push.wake",
]);

export default {
  async fetch(request) {
    const url = new URL(request.url);

    // 预检：构造空响应直接返回（常数时间，几乎零 CPU）；CORS 头由 CF
    // Response Header Transform Rules 统一补到这个 204 上。
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204 });
    }

    // 健康检查：一行返回，不触碰代理链路
    if (url.pathname === "/_health") {
      return new Response("ok");
    }

    // VAPID 公钥（GET，push 订阅前置）
    if (url.pathname === "/xrpc/dme.push.vapid" && request.method === "GET") {
      return proxy(request, url.pathname);
    }

    // push + 盲查转发：64KB 上限内改写目标 URL 转发，响应直接 return
    if (PROXY_POST_PATHS.has(url.pathname) && request.method === "POST") {
      return proxy(request, url.pathname);
    }

    // blob 代理：参数拼装后转发到 PDS，响应直接 return（缓存交给 Cache Rules）
    if (url.pathname === "/xrpc/dme.file.blob" && request.method === "GET") {
      const pds = url.searchParams.get("pds");
      const did = url.searchParams.get("did");
      const cid = url.searchParams.get("cid");
      if (!pds || !did || !cid) {
        return new Response("Missing required params: pds, did, cid", { status: 400 });
      }
      return fetch(
        pds + "/xrpc/com.atproto.sync.getBlob?did=" +
          encodeURIComponent(did) + "&cid=" +
          encodeURIComponent(cid),
      );
    }

    // 兜底：透传到 origin（正常由 snippet 匹配规则限定路径，不会走到这）
    return fetch(request);
  },
};

/**
 * 反向代理到 dme-server 的指定端点（与 Worker 版 proxy 语义对齐）。
 *
 * GET（vapid）无 body 直接转发；POST 先经 content-length 快速检查再读
 * body 复查（64KB 上限，超限 413 不回源）。batch.get 的 body 是小 JSON，
 * 读成字符串无流式损耗；blob 是 GET 不走这里。方法透传（GET vapid 不得
 * 转 POST，review W6）。响应直接 return 不包装，CORS 头由 CF Transform
 * Rules 统一补。不做任何限速（r7 用户裁定）。
 */
async function proxy(request, targetPath) {
  const proxyMethod = request.method;
  let body;
  if (proxyMethod === "POST") {
    const contentLength = Number(request.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_PROXY_BODY_BYTES) {
      return new Response("Payload Too Large", { status: 413 });
    }
    body = await request.text();
    if (body.length > MAX_PROXY_BODY_BYTES) {
      return new Response("Payload Too Large", { status: 413 });
    }
  }

  const target = resolveServer(request) + targetPath;
  return fetch(
    new Request(target, {
      method: proxyMethod,
      headers: { "Content-Type": "application/json" },
      body: body,
    }),
  );
}

// 允许请求头 dme-server 动态覆盖目标 server（便于多 server 部署 / 测试）
function resolveServer(request) {
  const headerUrl = request.headers.get("dme-server");
  if (headerUrl) {
    try {
      new URL(headerUrl);
      return headerUrl.replace(/\/$/, "");
    } catch (e) {
      // 非法 header，忽略并回落到默认地址
    }
  }
  return DME_SERVER_URL;
}

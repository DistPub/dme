# dme-gateway

DME 网关，部署在 Cloudflare 边缘节点。

客户端的消息查询请求先到达网关，网关转发请求到服务端，服务端只能看到 Cloudflare 的边缘 IP 而非客户端真实地址，从而保护用户隐私。

## 路由表

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/_health` | 网关健康检查 |
| GET | `/xrpc/dme.file.blob` | blob CDN 代理 + 缓存 |
| GET | `/xrpc/dme.push.vapid` | 转发：VAPID 公钥 |
| POST | `/xrpc/dme.batch.get` | 转发：批量盲查 |
| POST | `/xrpc/dme.push.register` | 转发：匿名注册（全量 PUT / pending） |
| POST | `/xrpc/dme.push.verify` | 转发：双因子激活 |
| POST | `/xrpc/dme.push.unregister` | 转发：删除注册 |
| POST | `/xrpc/dme.push.wake` | 转发：发送方唤醒 |

约定：body 上限 64 KiB（超限 413 不回源）；`dme-server` header 可指定自托管 server；不做限速（r7 裁定）；不透传客户端 IP。

# AGENTS.md

- 输出或提示优先用中文。
- 开始回答前先说"帅哥是这样的"

---

# dme-server

Go AppView 服务。消费 Jetstream 事件存入 BadgerDB（7 天 TTL），暴露批量盲查 HTTP 端点。6 个 Go 文件，2 个直接依赖。

## 结构

```
dme-server/
├── main.go                          # 入口：flag 解析 + goroutine 编排 + 优雅关闭 + push worker 启动
├── go.mod                           # module dme/dme-server, go 1.22
└── internal/
    ├── config/config.go             # --addr --db --jetstream --vapid-* flag/env 解析
    ├── server/server.go             # HTTP ServeMux + CORS（7 端点）+ push handler
    ├── push/                        # Web Push（发送方唤醒模型）
    │   ├── registry.go              # BadgerDB 注册表（五类键、单事务+冲突重试、pending TTL）
    │   ├── sender.go                # webpush-go 发送器（白名单 SSRF 守卫、410→ErrGone）
    │   └── push.go                  # Service 编排（202 异步扇出、worker 池、双因子 verify）
    ├── store/
    │   ├── store.go                 # BadgerDB CRUD + TTL + GC 循环 + DB() 访问器
    │   └── errors.go                # ErrNotFound 哨兵
    └── jetstream/consumer.go        # WebSocket JSON 消费 + 指数退避重连（**不引用 push 包，零改动**）
```

## 快速定位

| 任务 | 位置 |
|---|---|
| 加 HTTP 端点 | `internal/server/server.go` `Handler()` |
| 改存储 TTL | `internal/store/store.go` `EnvelopeTTL` 常量 |
| 改 Envelope struct | `internal/store/store.go` `Envelope` + `internal/jetstream/consumer.go` `envelopeRecord`（含 `BlobCids []BlobRef`（BlobRef struct: `$type, ref{$link}, mimeType, size`）） |
| 改 GC 策略 | `internal/store/store.go` `gcThreshold` / `gcInterval` |
| 改 Jetstream 过滤 | `internal/jetstream/consumer.go` `processEvent()` |
| 改重连退避 | `internal/jetstream/consumer.go` `Start()` backoff 数组 |
| 加命令行 flag | `internal/config/config.go` `FromFlags()` |
| 改 push 注册表键/状态机 | `internal/push/registry.go` / `push.go` `Register` |
| 改 push 白名单/发送参数 | `internal/push/sender.go` `DefaultAllowedHosts` / `Send` |
| 改 push 异步扇出 | `internal/push/push.go` `Wake` / `worker` / `deliver` |

## HTTP 端点

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/_health` | `{"status":"ok","metrics":{push_sent_total,...}}` |
| POST | `/xrpc/dme.batch.get` | 批量盲查 |
| GET | `/xrpc/dme.push.vapid` | VAPID 公钥（未配置 VAPID → 503 `PushDisabled`） |
| POST | `/xrpc/dme.push.register` | 匿名注册（全量 PUT / pending + 验证 push） |
| POST | `/xrpc/dme.push.verify` | 双因子激活 `{registrationSecret, nonce}` |
| POST | `/xrpc/dme.push.unregister` | 按 secret 删除注册 |
| POST | `/xrpc/dme.push.wake` | 发送方唤醒 `{tokens[]}` → 202 异步扇出 |
| OPTIONS | * | CORS preflight -> 204 |

**POST /xrpc/dme.batch.get**:
- 请求: `{"queueIds": ["hex...", ...]}`
- 响应: `{"envelopes": [{queueId, payload, createdAt, ratchetEpoch?, blobCids?}]}`
- 过期/不存在 queueId 静默跳过，空结果返回 `[]` 非 `null`
- `blobCids` 字段可选，仅文件 envelope record 携带（Go JSON 自动 marshal/unmarshal，零业务逻辑）
- CORS 全开（`Access-Control-Allow-Origin: *`）

## Web Push 约定（r7 执行稿）

- **Jetstream 消费路径零改动**：`consumer.go` → `store.Put` 不引用 push 包；wake 扇出走 `internal/push` 独立 worker 池（`Service.Start(ctx)` / `Stop()`）。
- **匿名**：注册表不落 did / groupId / IP；token/secret 仅存 SHA-256 哈希（键 `push:tok:{sha256}` 等）。
- **无滥用防护**（用户裁定）：无限速/配额/冷却/上限；唯一防线是双因子（pending nonce 验证 = endpoint 所有权证明）。保留 endpoint host 白名单（SSRF）+ 请求体大小上限。
- **无 TTL**：active 注册不过期（owner 换新即删旧、410 验尸）；仅 pending 10m TTL（`PushPendingTTL` 可调）。
- **异步**：`Wake` 查表入队后立即 202；worker 用 `context.WithoutCancel` 脱离请求 ctx（20s 截止）；channel 满丢弃。
- **payload 零消息内容**：仅 `{"t":"w"}` / `{"t":"v","n":<nonce>}`。
- 依赖：`webpush-go v1.4.0`（RFC 8291 加密 + VAPID；无 410 哨兵/白名单，均在 sender.go 自实现）。

## 关键参数

| 参数 | 值 | 位置 |
|---|---|---|
| EnvelopeTTL | 7 天 (168h) | store.go |
| valueLogFileSize | 64 MiB | store.go |
| gcThreshold | 0.5 (50% 脏数据触发) | store.go |
| gcInterval | 10 分钟 | store.go |
| 重连退避 | 5s -> 10s -> 20s -> 40s -> 60s（封顶） | consumer.go |
| WebSocket 读限制 | 4 MiB | consumer.go |
| HTTP 超时 | Read 10s / Write 10s / Idle 60s | main.go |
| PushPendingTTL | 10 分钟（env `DME_SERVER_PUSH_PENDING_TTL`） | config.go |
| PushWorkers | 32（env `DME_SERVER_PUSH_WORKERS`） | config.go |
| push 注册表冲突重试 | ≤3 次，5ms 指数退避 | registry.go |
| push 发送超时 | client 5s / 整批 detached 20s | sender.go / push.go |
| push 白名单 | fcm.googleapis.com / web.push.apple.com / updates.push.services.mozilla.com 精确 + .notify.windows.com 后缀，port 443 | sender.go |

默认值: `--addr :8080`, `--db ./dme.db`, `--jetstream wss://jetstream1.us-east.bsky.network`, VAPID 未配置（push 禁用）

## 约定

- **错误处理**: `fmt.Errorf("context: %w", err)` 包装链；哨兵 `ErrNotFound`
- **日志**: `log/slog` JSON 到 stdout，三级（Info/Warn/Debug），`log.With("component", "...")` 上下文
- **接口最小化**: `jetstream.Storer` 只声明 `Put()` 方法
- **配置模式**: `Default()` 返回默认 -> `FromFlags()` 覆盖 -> `String()` 日志
- **优雅关闭**: `signal.NotifyContext(SIGINT, SIGTERM)` -> `httpServer.Shutdown(10s)` -> `defer srv.Close()`
- **无 cursor**: Jetstream 消费者启动从最新事件开始消费，不回溯历史（刻意设计，消息有 7 天 TTL 兜底）

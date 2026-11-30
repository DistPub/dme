package push

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	webpush "github.com/SherClockHolmes/webpush-go"
	"github.com/dgraph-io/badger/v4"
)

// Service orchestrates registration lifecycle and async wake fan-out.
//
// r7 invariants:
//   - The Jetstream consumer path (jetstream/consumer.go -> store.Put) never
//     touches this package; only the HTTP wake/register endpoints do.
//   - Wake returns 202 immediately; fan-out happens on an internal worker
//     pool with a context detached from the request (WithoutCancel).
//   - The only abuse defense is the two-factor endpoint-ownership proof
//     (pending nonce verification); no rate limits / quotas / cooldowns.
type Service struct {
	registry       *Registry
	sender         Sender
	log            *slog.Logger
	pendingTTL     time.Duration
	workers        int
	vapidPublicKey string
	allowedHosts   []string
	queue          chan job
	startOnce      sync.Once
	stopped        bool
	stopMu         sync.Mutex
	wg             sync.WaitGroup
	enabled        bool
	metricsMu      sync.Mutex
	metrics        Metrics
}

// job is one outbound push. All jobs are detached from their originating
// HTTP request (wake/verify handlers return 202/201 immediately), so each
// job carries its own deadline and runs on context.Background().
type job struct {
	reg      *Registration
	payload  []byte
	deadline time.Time
	op       string // 日志标签："wake" / "verify"
}

// Metrics are lightweight in-memory counters exposed via /_health.
type Metrics struct {
	SentTotal    uint64 `json:"push_sent_total"`
	GoneTotal    uint64 `json:"push_gone_total"`
	ErrorTotal   uint64 `json:"push_error_total"`
	DroppedTotal uint64 `json:"push_dropped_total"`
}

// Config carries what Service needs from internal/config.
type Config struct {
	VAPIDPublicKey  string
	VAPIDPrivateKey string
	VAPIDSubject    string
	AllowedHosts    []string
	PendingTTL      time.Duration
	Workers         int
	QueueSize       int
	SendTimeout     time.Duration
}

// NewService builds the service. enabled=false (VAPID unconfigured) makes all
// HTTP endpoints return 503 PushDisabled (plan S3).
func NewService(db *badger.DB, cfg Config, log *slog.Logger) *Service {
	if log == nil {
		log = slog.Default()
	}
	if cfg.Workers <= 0 {
		cfg.Workers = 32
	}
	if cfg.QueueSize <= 0 {
		cfg.QueueSize = 4096
	}
	if cfg.SendTimeout <= 0 {
		cfg.SendTimeout = 20 * time.Second
	}
	enabled := cfg.VAPIDPublicKey != "" && cfg.VAPIDPrivateKey != ""
	if !enabled {
		log.Warn("web push disabled: VAPID not configured")
	}
	return &Service{
		registry:       NewRegistry(db, log),
		sender:         NewWebpushSender(cfg.VAPIDPublicKey, cfg.VAPIDPrivateKey, cfg.VAPIDSubject, cfg.AllowedHosts, log),
		log:            log.With("component", "push"),
		pendingTTL:     cfg.PendingTTL,
		workers:        cfg.Workers,
		vapidPublicKey: cfg.VAPIDPublicKey,
		allowedHosts:   cfg.AllowedHosts,
		queue:          make(chan job, cfg.QueueSize),
		enabled:        enabled,
	}
}

// Enabled reports whether VAPID is configured.
func (s *Service) Enabled() bool { return s.enabled }

// VAPIDPublicKey returns the configured application server key for
// PushManager.subscribe({applicationServerKey}) (plan S4).
func (s *Service) VAPIDPublicKey() string {
	return s.vapidPublicKey
}

// Registry exposes the registry for handlers.
func (s *Service) Registry() *Registry { return s.registry }

// PendingTTL returns the configured pending-verification TTL.
func (s *Service) PendingTTL() time.Duration { return s.pendingTTL }

// Start launches the worker pool. Call once at server startup.
func (s *Service) Start(ctx context.Context) {
	s.startOnce.Do(func() {
		if !s.enabled {
			return
		}
		for i := 0; i < s.workers; i++ {
			s.wg.Add(1)
			go s.worker(ctx, i)
		}
		s.log.Info("push service started", "workers", s.workers)
	})
}

// Stop marks the service stopped so Wake stops enqueuing; workers exit via
// their context (Start 的 ctx 在优雅关闭时被取消)。不 close(queue)——
// 避免 close 与并发 Wake 入队的 send-on-closed-channel 竞争（review #4）。
func (s *Service) Stop() {
	s.stopMu.Lock()
	s.stopped = true
	s.stopMu.Unlock()
}

func (s *Service) worker(ctx context.Context, id int) {
	defer s.wg.Done()
	for {
		select {
		case <-ctx.Done():
			return
		case j, ok := <-s.queue:
			if !ok {
				return
			}
			s.deliver(j)
		}
	}
}

// deliver sends one job on a background deadline so the HTTP handler
// returning does not cancel the send (plan S8/L1-4).
func (s *Service) deliver(j job) {
	op := j.op
	if op == "" {
		op = "wake"
	}
	runCtx, cancel := context.WithDeadline(context.Background(), j.deadline)
	defer cancel()

	err := s.sender.Send(runCtx, j.reg, j.payload)
	s.metricsMu.Lock()
	switch {
	case err == nil:
		s.metrics.SentTotal++
	case errors.Is(err, ErrGone):
		s.metrics.GoneTotal++
	default:
		s.metrics.ErrorTotal++
	}
	s.metricsMu.Unlock()

	if err == nil {
		return
	}
	if errors.Is(err, ErrGone) {
		// r8.4：活跃注册被 push 服务判死 → 标记 Gone（保留行与 sec 索引），
		// 客户端下次带 secret + previousEndpoint 回来免重验复活；pending 注册
		// 尚未验证过，照旧删除（其 TTL 也会兜底）。
		if j.reg.Status == StatusActive {
			if gErr := s.registry.MarkGone(j.reg); gErr != nil {
				s.log.Warn("wake: failed to mark gone registration", "regId", shortID(j.reg.RegID), "err", gErr)
			}
			s.log.Info("push gone (marked)", "op", op, "regId", shortID(j.reg.RegID))
			return
		}
		if dErr := s.registry.DeleteByRegID(j.reg.RegID); dErr != nil {
			s.log.Warn("wake: failed to delete gone registration", "regId", shortID(j.reg.RegID), "err", dErr)
		}
		s.log.Info("push gone", "op", op, "regId", shortID(j.reg.RegID))
		return
	}
	s.log.Warn("push send failed", "op", op, "regId", shortID(j.reg.RegID), "err", err)
}

func shortID(id string) string {
	if len(id) > 8 {
		return id[:8]
	}
	return id
}

// RegisterRequest is the parsed body of POST /xrpc/dme.push.register.
type RegisterRequest struct {
	RegistrationSecret string   `json:"registrationSecret,omitempty"`
	Tokens             []string `json:"tokens"`
	Endpoint           string   `json:"endpoint"`
	// PreviousEndpoint（r8.2，可选）：iOS Safari 每次启动都会轮换 push 订阅
	// （endpoint/keys 变化并触发 pushsubscriptionchange）。客户端携带服务端
	// 当前登记的旧 endpoint + secret 即可证明「同一注册所有权」——secret 是
	// 所有权凭证，旧 endpoint 是已验证事实，新 endpoint 直接接管（keys 只是
	// 订阅加密公钥，错误只会导致推送解不开，无安全影响）。不传或不匹配仍走
	// DemoteToPending 双因子验证（向后兼容旧客户端）。
	PreviousEndpoint string `json:"previousEndpoint,omitempty"`
	Keys             struct {
		P256dh string `json:"p256dh"`
		Auth   string `json:"auth"`
	} `json:"keys"`
}

// VerifyRequest is the parsed body of POST /xrpc/dme.push.verify.
type VerifyRequest struct {
	RegistrationSecret string `json:"registrationSecret"`
	Nonce              string `json:"nonce"`
}

// UnregisterRequest is the parsed body of POST /xrpc/dme.push.unregister.
type UnregisterRequest struct {
	RegistrationSecret string `json:"registrationSecret"`
}

// WakeRequest is the parsed body of POST /xrpc/dme.push.wake.
type WakeRequest struct {
	Tokens []string `json:"tokens"`
	// RegistrationSecret（r8.6，可选）：发送方自排除。wake token 是群级共享值，
	// 扇出会命中发送方自己的注册 → 自己发消息自己弹「你有新消息」。发送方带
	// 上自己的 secret，服务端跳过该注册（其余设备照常唤醒）。secret 已有
	// registry 映射，不新增任何关联面；无 secret 时行为不变（向后兼容）。
	RegistrationSecret string `json:"registrationSecret,omitempty"`
}

// ErrNotFound is returned when a secret/nonce does not resolve.
var ErrNotFound = errors.New("push registration not found")

// Register implements the S5 state machine. It returns (response, error);
// the async verification push is queued here via enqueueVerify.
func (s *Service) Register(req *RegisterRequest) (map[string]any, error) {
	if !s.enabled {
		return nil, ErrDisabled
	}
	if err := ValidateEndpoint(req.Endpoint, s.allHosts()); err != nil {
		return nil, err
	}
	keys := webpush.Keys{P256dh: req.Keys.P256dh, Auth: req.Keys.Auth}
	if req.RegistrationSecret == "" {
		reg, secretRaw, nonceRaw, err := s.registry.CreatePending(req.Tokens, req.Endpoint, keys, s.pendingTTL)
		if err != nil {
			return nil, fmt.Errorf("create pending: %w", err)
		}
		// raw secret/nonce 只在此处出现一次：secret 给客户端、nonce 进验证 push；
		// 落盘的只有它们的 SHA-256（registry.go at-rest invariant）。
		s.enqueueVerify(reg, nonceRaw)
		// r8.5：register 此前全分支零日志——线上排障时无从判断客户端每次
		// 打开走的是哪个分支（review r8.4 实测教训）。只记分支与 regId，
		// 不记任何明文 secret/nonce/token/完整 endpoint。
		s.log.Info("push register", "op", "register", "outcome", "created_pending", "regId", shortID(reg.RegID), "tokens", len(req.Tokens), "toks", tokenPrefixes(req.Tokens))
		return map[string]any{"registrationSecret": secretRaw, "status": string(StatusPending)}, nil
	}
	reg, err := s.registry.FindBySecret(req.RegistrationSecret)
	if errors.Is(err, badger.ErrKeyNotFound) {
		s.log.Info("push register", "op", "register", "outcome", "secret_not_found")
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("find by secret: %w", err)
	}
	switch reg.Status {
	case StatusActive:
		if reg.Endpoint == req.Endpoint && reg.Keys == keys {
			updated, uErr := s.registry.ReplaceTokens(req.RegistrationSecret, req.Tokens)
			if uErr != nil {
				return nil, fmt.Errorf("replace tokens: %w", uErr)
			}
			s.log.Info("push register", "op", "register", "outcome", "replace_tokens", "regId", shortID(updated.RegID), "tokens", len(req.Tokens), "toks", tokenPrefixes(req.Tokens))
			return map[string]any{"status": string(StatusActive), "regId": shortID(updated.RegID)}, nil
		}
		// r8.2 订阅轮换：secret 匹配 + 旧 endpoint 与服务端登记一致 → 直接
		// 接管新 endpoint/keys，保持 active、不重发验证 push（否则 iOS PWA
		// 每次启动都会弹「推送已开启」验证通知）。
		if req.PreviousEndpoint != "" && req.PreviousEndpoint == reg.Endpoint {
			updated, uErr := s.registry.RotateSubscription(req.RegistrationSecret, req.Tokens, req.Endpoint, keys)
			if uErr != nil {
				return nil, fmt.Errorf("rotate subscription: %w", uErr)
			}
			s.log.Info("push register", "op", "register", "outcome", "rotated_active", "regId", shortID(updated.RegID), "tokens", len(req.Tokens), "toks", tokenPrefixes(req.Tokens))
			return map[string]any{"status": string(StatusActive), "regId": shortID(updated.RegID)}, nil
		}
		// endpoint/keys 变化且未携带有效的旧 endpoint → 重新走所有权证明（新 nonce + 验证 push）
		oldTokenHashes := append([]string(nil), reg.TokenHashes...)
		reg.Endpoint = req.Endpoint
		reg.Keys = keys
		reg.TokenHashes = hashTokens(req.Tokens)
		nonceRaw, dErr := s.registry.DemoteToPending(reg, oldTokenHashes, s.pendingTTL)
		if dErr != nil {
			return nil, fmt.Errorf("demote to pending: %w", dErr)
		}
		s.enqueueVerify(reg, nonceRaw)
		s.log.Info("push register", "op", "register", "outcome", "demoted_pending", "regId", shortID(reg.RegID), "tokens", len(req.Tokens), "toks", tokenPrefixes(req.Tokens))
		return map[string]any{"status": string(StatusPending)}, nil
	case StatusGone:
		// r8.4：410 标记死亡的注册。secret 持有者带 previousEndpoint（即本
		// 注册已验证过的 endpoint）回来 → 免重验接管新订阅，直接复活为
		// active。断掉「Safari 终止 PWA 时作废订阅 → wake 410 删注册 →
		// 客户端 PUT 404 → 无 secret 重注册 → 必发 verify → 每次打开 PWA
		// 弹『推送已开启』」死循环（r8.2 的免重验在删除后无从匹配）。
		if req.PreviousEndpoint != "" && req.PreviousEndpoint == reg.Endpoint && req.Endpoint != reg.Endpoint {
			updated, uErr := s.registry.RotateSubscription(req.RegistrationSecret, req.Tokens, req.Endpoint, keys)
			if uErr != nil {
				return nil, fmt.Errorf("rotate gone subscription: %w", uErr)
			}
			s.log.Info("push register", "op", "register", "outcome", "revived_active", "regId", shortID(updated.RegID), "tokens", len(req.Tokens), "toks", tokenPrefixes(req.Tokens))
			return map[string]any{"status": string(StatusActive), "regId": shortID(updated.RegID)}, nil
		}
		// 未携带/不匹配 previousEndpoint → 重新走所有权证明（含新 endpoint
		// 与旧 endpoint 相同的退化情况：endpoint 刚被 push 服务判死，照常重验）
		oldTokenHashes := append([]string(nil), reg.TokenHashes...)
		reg.Endpoint = req.Endpoint
		reg.Keys = keys
		reg.TokenHashes = hashTokens(req.Tokens)
		nonceRaw, dErr := s.registry.DemoteToPending(reg, oldTokenHashes, s.pendingTTL)
		if dErr != nil {
			return nil, fmt.Errorf("update gone: %w", dErr)
		}
		s.enqueueVerify(reg, nonceRaw)
		s.log.Info("push register", "op", "register", "outcome", "gone_demoted_pending", "regId", shortID(reg.RegID), "tokens", len(req.Tokens), "toks", tokenPrefixes(req.Tokens))
		return map[string]any{"status": string(StatusPending)}, nil
	default: // pending：更新 tokens 并重发验证（nonce 重新生成，旧 nonce 索引随 TTL 失效）
		oldTokenHashes := append([]string(nil), reg.TokenHashes...)
		reg.TokenHashes = hashTokens(req.Tokens)
		nonceRaw, dErr := s.registry.DemoteToPending(reg, oldTokenHashes, s.pendingTTL)
		if dErr != nil {
			return nil, fmt.Errorf("update pending: %w", dErr)
		}
		s.enqueueVerify(reg, nonceRaw)
		s.log.Info("push register", "op", "register", "outcome", "pending_reverify", "regId", shortID(reg.RegID), "tokens", len(req.Tokens), "toks", tokenPrefixes(req.Tokens))
		return map[string]any{"status": string(StatusPending)}, nil
	}
}

func hashTokens(tokens []string) []string {
	hashes := make([]string, 0, len(tokens))
	for _, t := range tokens {
		hashes = append(hashes, sha256Hex(t))
	}
	return hashes
}

// tokenPrefixes returns short sha256 prefixes of the raw tokens for logging
// (r8.6 diagnostics: cross-reference which tokens a device registered vs
// which tokens a wake carried — hashes only, never raw values).
func tokenPrefixes(tokens []string) []string {
	hashes := hashTokens(tokens)
	prefixes := make([]string, 0, len(hashes))
	for _, h := range hashes {
		if len(h) > 8 {
			h = h[:8]
		}
		prefixes = append(prefixes, h)
	}
	return prefixes
}

// allHosts returns the configured whitelist (W5：读真实配置而非硬编码默认值)。
func (s *Service) allHosts() []string {
	if len(s.allowedHosts) > 0 {
		return s.allowedHosts
	}
	return DefaultAllowedHosts
}

// Verify implements S6: two-factor activation (secret + nonce).
func (s *Service) Verify(secret, nonce string) (map[string]any, error) {
	if !s.enabled {
		return nil, ErrDisabled
	}
	reg, err := s.registry.FindPendingByNonce(nonce)
	if errors.Is(err, badger.ErrKeyNotFound) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("find pending by nonce: %w", err)
	}
	if reg.Status != StatusPending {
		return nil, ErrNotFound
	}
	// 只比较哈希（at-rest invariant）；secret/nonce 均常量时间比较。
	if subtle.ConstantTimeCompare([]byte(reg.SecretHash), []byte(secretHash(secret))) != 1 {
		return nil, ErrNotFound
	}
	if subtle.ConstantTimeCompare([]byte(reg.PendingNonceHash), []byte(nonceHash(nonce))) != 1 {
		return nil, ErrNotFound
	}
	if err := s.registry.MarkActive(reg); err != nil {
		return nil, fmt.Errorf("mark active: %w", err)
	}
	s.log.Info("push verified", "op", "verify", "regId", shortID(reg.RegID))
	return map[string]any{"status": string(StatusActive)}, nil
}

// Unregister implements S7.
func (s *Service) Unregister(secret string) error {
	if !s.enabled {
		return ErrDisabled
	}
	reg, err := s.registry.FindBySecret(secret)
	if errors.Is(err, badger.ErrKeyNotFound) {
		return ErrNotFound
	}
	if err != nil {
		return fmt.Errorf("find by secret: %w", err)
	}
	return s.registry.DeleteByRegID(reg.RegID)
}

// Wake implements S8: dedupe tokens, resolve registrations, dedupe by
// endpoint, enqueue async fan-out, return immediately. r8.6: senderSecret
// (optional) excludes the sender's own registration from the fan-out.
// r8.9: each wake payload echoes the token that matched the receiving
// registration ({"t":"w","k":<token>}) so the client SW can look up the
// conversation title locally (token→title map in IndexedDB, never uploaded).
// The server already saw the plaintext token in the request, so echoing it
// into the (end-to-end encrypted to the subscription keys) payload leaks
// nothing new to anyone.
func (s *Service) Wake(ctx context.Context, tokens []string, senderSecret string) (int, error) {
	if !s.enabled {
		return 0, ErrDisabled
	}
	seenToken := make(map[string]bool, len(tokens))
	seenEndpoint := make(map[string]bool)
	s.stopMu.Lock()
	if s.stopped {
		s.stopMu.Unlock()
		return 0, nil
	}
	s.stopMu.Unlock()
	accepted := 0
	senderSkipped := 0
	deadline := time.Now().Add(20 * time.Second)
	// r8.6：发送方自排除——secret 解析出 regId，扇出时跳过。secret 未知
	// （未注册/已删除）→ 忽略，正常扇出（不因排障信息失败影响唤醒）。
	senderRegID := ""
	if senderSecret != "" {
		if reg, err := s.registry.FindBySecret(senderSecret); err == nil && reg != nil {
			senderRegID = reg.RegID
		}
	}
	for _, tok := range tokens {
		if seenToken[tok] {
			continue
		}
		seenToken[tok] = true
		regs, err := s.registry.FindByToken(tok)
		if err != nil {
			s.log.Warn("wake: lookup failed", "err", err)
			continue
		}
		for _, reg := range regs {
			if reg.Status != StatusActive || seenEndpoint[reg.Endpoint] {
				continue
			}
			if senderRegID != "" && reg.RegID == senderRegID {
				senderSkipped++
				continue
			}
			seenEndpoint[reg.Endpoint] = true
			payload, pErr := json.Marshal(map[string]string{"t": "w", "k": tok})
			if pErr != nil {
				payload = []byte(`{"t":"w"}`)
			}
			job := job{reg: reg, payload: payload, deadline: deadline, op: "wake"}
			select {
			case s.queue <- job:
				accepted++
			default:
				s.metricsMu.Lock()
				s.metrics.DroppedTotal++
				s.metricsMu.Unlock()
				s.log.Warn("wake: queue full, dropping", "regId", shortID(reg.RegID))
			}
		}
	}
	if senderRegID != "" || accepted > 0 {
		s.log.Info("wake fanned out", "op", "wake", "tokens", len(tokens), "accepted", accepted, "senderSkipped", senderSkipped, "toks", tokenPrefixes(tokens))
	}
	return accepted, nil
}

// enqueueVerify queues the nonce verification push (payload {"t":"v","n":...}).
// The job is detached: the register request returns before the push is
// actually sent (plan L1-4).
func (s *Service) enqueueVerify(reg *Registration, nonceRaw string) {
	payload, err := json.Marshal(map[string]string{"t": "v", "n": nonceRaw})
	if err != nil {
		return
	}
	job := job{reg: reg, payload: payload, deadline: time.Now().Add(5 * time.Second), op: "verify"}
	select {
	case s.queue <- job:
	default:
		s.log.Warn("verify: queue full, dropping", "regId", shortID(reg.RegID))
	}
}

// ErrDisabled is returned by all operations when VAPID is not configured.
var ErrDisabled = errors.New("push disabled: VAPID not configured")

// MetricsSnapshot returns a copy of the counters for /_health.
func (s *Service) MetricsSnapshot() Metrics {
	s.metricsMu.Lock()
	defer s.metricsMu.Unlock()
	return s.metrics
}

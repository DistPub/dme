package push

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	webpush "github.com/SherClockHolmes/webpush-go"
)

// Sentinel errors.
var (
	// ErrGone means the push service answered 410/404 — the endpoint is dead
	// and the registration must be deleted (plan S2).
	ErrGone = errors.New("push endpoint gone")
	// ErrEndpointNotAllowed means the endpoint failed the SSRF host whitelist;
	// no request is sent (plan S2).
	ErrEndpointNotAllowed = errors.New("push endpoint not allowed")
)

// DefaultAllowedHosts is the push-service host whitelist. Exact matches for
// FCM / Apple / Mozilla, suffix match for Edge (WNS shards).
var DefaultAllowedHosts = []string{
	"fcm.googleapis.com",
	"web.push.apple.com",
	"updates.push.services.mozilla.com",
}

// SuffixAllowedHosts matches any host ending with these values.
var SuffixAllowedHosts = []string{
	".notify.windows.com",
}

// ValidateEndpoint enforces https + whitelist host + port 443/default.
// This is SSRF protection (kept in r7), not abuse prevention.
func ValidateEndpoint(rawEndpoint string, allowedHosts []string) error {
	u, err := url.Parse(rawEndpoint)
	if err != nil {
		return fmt.Errorf("%w: parse: %v", ErrEndpointNotAllowed, err)
	}
	if u.Scheme != "https" {
		return fmt.Errorf("%w: scheme %q", ErrEndpointNotAllowed, u.Scheme)
	}
	host := u.Hostname()
	port := u.Port()
	if port != "" && port != "443" {
		return fmt.Errorf("%w: port %q", ErrEndpointNotAllowed, port)
	}
	for _, h := range allowedHosts {
		if host == h {
			return nil
		}
	}
	for _, s := range SuffixAllowedHosts {
		if strings.HasSuffix(host, s) {
			return nil
		}
	}
	return fmt.Errorf("%w: host %q", ErrEndpointNotAllowed, host)
}

// Sender delivers one web push to one registration.
type Sender interface {
	Send(ctx context.Context, reg *Registration, payload []byte) error
}

// WebpushSender implements Sender with webpush-go plus a guarded HTTP client.
type WebpushSender struct {
	vapidPublicKey  string
	vapidPrivateKey string
	vapidSubject    string
	allowedHosts    []string
	client          *http.Client
	log             *slog.Logger
}

// normalizeSubscriber 把配置的 subject 归一成 webpush-go 期望的形态。
// webpush-go 会对所有非 "https:" 前缀的值再补一个 "mailto:"（vapid.go），
// 配置里写 "mailto:foo@bar" 会变成非法的 "mailto:mailto:foo@bar" ——
// Apple（web.push.apple.com）严格校验 JWT sub，直接 403（r8.1 实测）。
// 因此这里统一剥掉 "mailto:" 前缀，由库负责补。
func normalizeSubscriber(subject string) string {
	s := strings.TrimSpace(subject)
	if strings.HasPrefix(s, "https://") || strings.HasPrefix(s, "http://") {
		return s
	}
	return strings.TrimPrefix(s, "mailto:")
}

// NewWebpushSender builds a sender with an SSRF-guarded HTTP client: the
// Transport Dialer re-checks the host at connect time (DNS rebinding guard)
// and redirects are not followed.
func NewWebpushSender(vapidPublicKey, vapidPrivateKey, vapidSubject string, allowedHosts []string, log *slog.Logger) *WebpushSender {
	if log == nil {
		log = slog.Default()
	}
	dialer := &net.Dialer{Timeout: 5 * time.Second}
	transport := &http.Transport{
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, _, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, fmt.Errorf("%w: dial addr %q", ErrEndpointNotAllowed, addr)
			}
			if !hostAllowed(host, allowedHosts) {
				return nil, fmt.Errorf("%w: dial host %q", ErrEndpointNotAllowed, host)
			}
			return dialer.DialContext(ctx, network, addr)
		},
		TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12},
	}
	return &WebpushSender{
		vapidPublicKey:  vapidPublicKey,
		vapidPrivateKey: vapidPrivateKey,
		vapidSubject:    normalizeSubscriber(vapidSubject),
		allowedHosts:    allowedHosts,
		client: &http.Client{
			Timeout:       5 * time.Second,
			Transport:     transport,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
		log: log,
	}
}

func hostAllowed(host string, allowedHosts []string) bool {
	for _, h := range allowedHosts {
		if host == h {
			return true
		}
	}
	for _, s := range SuffixAllowedHosts {
		if strings.HasSuffix(host, s) {
			return true
		}
	}
	return false
}

// Send posts one encrypted push. The URL whitelist is checked before any
// crypto work; 410/404 map to ErrGone; redirects are rejected.
func (s *WebpushSender) Send(ctx context.Context, reg *Registration, payload []byte) error {
	if err := ValidateEndpoint(reg.Endpoint, s.allowedHosts); err != nil {
		return err
	}
	// Topic collapses pending messages per registration at the push service;
	// deliberately NOT derived from the token (the push service can read it).
	minuteBucket := time.Now().UTC().Unix() / 60
	sum := sha256.Sum256([]byte(reg.RegID + ":" + fmt.Sprint(minuteBucket)))
	topic := hex.EncodeToString(sum[:])[:16]

	resp, err := webpush.SendNotificationWithContext(ctx, payload, &webpush.Subscription{
		Endpoint: reg.Endpoint,
		Keys:     reg.Keys,
	}, &webpush.Options{
		HTTPClient:      s.client,
		RecordSize:      4096,
		Subscriber:      s.vapidSubject,
		Topic:           topic,
		TTL:             0,
		Urgency:         webpush.UrgencyNormal,
		VAPIDPublicKey:  s.vapidPublicKey,
		VAPIDPrivateKey: s.vapidPrivateKey,
	})
	if err != nil {
		// Timeouts / dial-guard rejections surface as errors from the client.
		return fmt.Errorf("webpush send: %w", err)
	}
	defer resp.Body.Close()
	switch {
	case resp.StatusCode == http.StatusCreated:
		return nil
	case resp.StatusCode == http.StatusGone || resp.StatusCode == http.StatusNotFound:
		return ErrGone
	default:
		return fmt.Errorf("webpush status %d", resp.StatusCode)
	}
}

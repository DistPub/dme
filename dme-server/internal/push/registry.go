// Package push - registry persists anonymous push registrations in BadgerDB.
//
// Key layout (no TTL except pending rows, which use PushPendingTTL):
//
//	push:reg:{regId}              -> JSON Registration
//	push:tok:{sha256(token)}      -> JSON []regId   (token inverted index)
//	push:ep:{sha256(endpoint)}    -> JSON []regId   (endpoint inverted index)
//	push:sec:{sha256(secret)}     -> regId          (registrationSecret lookup)
//	push:nonce:{sha256(nonce)}    -> regId          (pending verification lookup)
//
// At-rest invariant: raw tokens / secrets / nonces are NEVER persisted — the
// registration row stores only their SHA-256 hashes (index keys are hashed
// too). The raw values exist solely to be returned to the client at creation
// time and to be matched against client-provided values later. The server
// never stores did / groupId / IP.
package push

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log/slog"
	"time"

	webpush "github.com/SherClockHolmes/webpush-go"
	"github.com/dgraph-io/badger/v4"
)

// RegistrationStatus is the lifecycle state of a registration.
type RegistrationStatus string

const (
	StatusPending RegistrationStatus = "pending"
	StatusActive  RegistrationStatus = "active"
	// StatusGone（r8.4）：endpoint 被 push 服务作废（410/404）后不再删除注册，
	// 而是标记死亡——保留 reg 行与 sec 索引（secret 仍可解析），移除
	// token/endpoint 索引（wake 扇出不再命中）。客户端稍后带 secret +
	// previousEndpoint（即本注册已验证的 endpoint）回来时免重验接管新订阅。
	// 若客户端永不回来，该行与被遗弃的活跃行一样长期存在（无清扫器设计，
	// unregister 时彻底删除）。
	StatusGone RegistrationStatus = "gone"
)

// Registration is one (device, push-subscription) row. Multiple rows may
// share an endpoint (fatesky embed: one browser subscription, many DIDs);
// the endpoint is only a delivery address, regID is the primary key.
//
// SecretHash / TokenHashes / PendingNonceHash hold SHA-256 hex digests only.
type Registration struct {
	RegID            string             `json:"regId"`
	SecretHash       string             `json:"secretHash"`
	Status           RegistrationStatus `json:"status"`
	TokenHashes      []string           `json:"tokenHashes"`
	Endpoint         string             `json:"endpoint"`
	Keys             webpush.Keys       `json:"keys"`
	PendingNonceHash string             `json:"pendingNonceHash,omitempty"`
	CreatedAt        time.Time          `json:"createdAt"`
}

// Registry wraps BadgerDB for registration persistence.
type Registry struct {
	db  *badger.DB
	log *slog.Logger
}

// NewRegistry creates a Registry backed by the given BadgerDB.
func NewRegistry(db *badger.DB, log *slog.Logger) *Registry {
	if log == nil {
		log = slog.Default()
	}
	return &Registry{db: db, log: log.With("component", "push-registry")}
}

func sha256Hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func randomHex(nBytes int) string {
	b := make([]byte, nBytes)
	if _, err := rand.Read(b); err != nil {
		panic(fmt.Sprintf("push: crypto/rand failed: %v", err))
	}
	return hex.EncodeToString(b)
}

func regKey(regID string) []byte  { return []byte("push:reg:" + regID) }
func tokKey(hash string) []byte   { return []byte("push:tok:" + hash) }
func epKey(epHash string) []byte  { return []byte("push:ep:" + epHash) }
func secKey(hash string) []byte   { return []byte("push:sec:" + hash) }
func nonceKey(hash string) []byte { return []byte("push:nonce:" + hash) }

func tokenHash(token string) string   { return sha256Hex(token) }
func secretHash(secret string) string { return sha256Hex(secret) }
func nonceHash(nonce string) string   { return sha256Hex(nonce) }

// upsertIndex adds regID to a list index; removeIndex drops it. Both run in
// read-modify-write fashion and rely on the caller's ErrConflict retry loop.
func upsertIndex(txn *badger.Txn, key []byte, regID string, ttl time.Duration) error {
	var ids []string
	item, err := txn.Get(key)
	if err == nil {
		if vErr := item.Value(func(val []byte) error {
			return json.Unmarshal(val, &ids)
		}); vErr != nil {
			return fmt.Errorf("unmarshal index %s: %w", key, vErr)
		}
	} else if err != badger.ErrKeyNotFound {
		return fmt.Errorf("get index %s: %w", key, err)
	}
	// 注意：即使 regID 已在列表中也必须重写 entry——CreatePending 先以
	// pendingTTL 写入索引，MarkActive 再以无 TTL 重写；早退会让 pending TTL
	// 残留，到期后索引被回收 → 该注册的 wake 静默失效（review HIGH·新）。
	// 因此这里做「去重 + 恒重写」：先滤掉所有重复项，再无条件追加一次
	// （消费方只遍历列表，顺序无关）。
	out := ids[:0]
	for _, id := range ids {
		if id != regID {
			out = append(out, id)
		}
	}
	out = append(out, regID)
	ids = out
	data, jErr := json.Marshal(ids)
	if jErr != nil {
		return fmt.Errorf("marshal index %s: %w", key, jErr)
	}
	entry := badger.NewEntry(key, data)
	if ttl > 0 {
		entry = entry.WithTTL(ttl)
	}
	return txn.SetEntry(entry)
}

func removeIndex(txn *badger.Txn, key []byte, regID string) error {
	item, err := txn.Get(key)
	if err == badger.ErrKeyNotFound {
		return nil
	}
	if err != nil {
		return fmt.Errorf("get index %s: %w", key, err)
	}
	var ids []string
	if vErr := item.Value(func(val []byte) error {
		return json.Unmarshal(val, &ids)
	}); vErr != nil {
		return fmt.Errorf("unmarshal index %s: %w", key, vErr)
	}
	out := ids[:0]
	for _, id := range ids {
		if id != regID {
			out = append(out, id)
		}
	}
	if len(out) == 0 {
		return txn.Delete(key)
	}
	data, jErr := json.Marshal(out)
	if jErr != nil {
		return fmt.Errorf("marshal index %s: %w", key, jErr)
	}
	return txn.Set(key, data)
}

// updateWithRetry runs fn in a single badger Update transaction, retrying on
// optimistic-concurrency conflicts (max 3, 5ms exponential backoff).
func (r *Registry) updateWithRetry(fn func(txn *badger.Txn) error) error {
	var lastErr error
	backoff := 5 * time.Millisecond
	for attempt := 0; attempt < 3; attempt++ {
		err := r.db.Update(fn)
		if err == nil {
			return nil
		}
		if err == badger.ErrConflict {
			lastErr = err
			time.Sleep(backoff)
			backoff *= 2
			continue
		}
		return err
	}
	return fmt.Errorf("badger conflict after retries: %w", lastErr)
}

func (r *Registry) getReg(txn *badger.Txn, regID string) (*Registration, error) {
	item, err := txn.Get(regKey(regID))
	if err != nil {
		return nil, err
	}
	var reg Registration
	if err := item.Value(func(val []byte) error {
		return json.Unmarshal(val, &reg)
	}); err != nil {
		return nil, fmt.Errorf("unmarshal registration: %w", err)
	}
	return &reg, nil
}

func (r *Registry) findBySecretHash(hash string) (*Registration, error) {
	var reg *Registration
	err := r.db.View(func(txn *badger.Txn) error {
		item, err := txn.Get(secKey(hash))
		if err != nil {
			return err
		}
		var regID string
		if err := item.Value(func(val []byte) error {
			regID = string(val)
			return nil
		}); err != nil {
			return err
		}
		reg, err = r.getReg(txn, regID)
		return err
	})
	if err == badger.ErrKeyNotFound {
		return nil, badger.ErrKeyNotFound
	}
	return reg, err
}

func ttlFor(reg *Registration, pendingTTL time.Duration) time.Duration {
	if reg.Status == StatusPending {
		return pendingTTL
	}
	return 0
}

// writeRegistration persists the registration row plus all index entries in
// one transaction. Pending rows (and their indexes) carry the pending TTL so
// unverified registrations expire without a sweeper; activating rewrites them
// without TTL.
func (r *Registry) writeRegistration(reg *Registration, pendingTTL time.Duration) error {
	data, err := json.Marshal(reg)
	if err != nil {
		return fmt.Errorf("marshal registration: %w", err)
	}
	return r.updateWithRetry(func(txn *badger.Txn) error {
		entry := badger.NewEntry(regKey(reg.RegID), data)
		if reg.Status == StatusPending {
			entry = entry.WithTTL(pendingTTL)
		}
		if err := txn.SetEntry(entry); err != nil {
			return err
		}
		for _, th := range reg.TokenHashes {
			if err := upsertIndex(txn, tokKey(th), reg.RegID, ttlFor(reg, pendingTTL)); err != nil {
				return err
			}
		}
		if err := upsertIndex(txn, epKey(sha256Hex(reg.Endpoint)), reg.RegID, ttlFor(reg, pendingTTL)); err != nil {
			return err
		}
		// sec/nonce 索引在 pending 态同样带 TTL（W3：无清扫器，防废弃 pending 泄漏）；
		// 激活后重写为无 TTL。
		secEntry := badger.NewEntry(secKey(reg.SecretHash), []byte(reg.RegID))
		if reg.Status == StatusPending {
			secEntry = secEntry.WithTTL(pendingTTL)
		}
		if err := txn.SetEntry(secEntry); err != nil {
			return err
		}
		if reg.Status == StatusPending && reg.PendingNonceHash != "" {
			nonceEntry := badger.NewEntry(nonceKey(reg.PendingNonceHash), []byte(reg.RegID)).WithTTL(pendingTTL)
			if err := txn.SetEntry(nonceEntry); err != nil {
				return err
			}
		}
		return nil
	})
}

// deleteRegistration removes the row and every index entry (called on
// unregister and 410; no TTL-based cleanup exists).
func (r *Registry) deleteRegistration(regID string) error {
	return r.updateWithRetry(func(txn *badger.Txn) error {
		reg, err := r.getReg(txn, regID)
		if err == badger.ErrKeyNotFound {
			return nil
		}
		if err != nil {
			return err
		}
		for _, th := range reg.TokenHashes {
			if err := removeIndex(txn, tokKey(th), regID); err != nil {
				return err
			}
		}
		if err := removeIndex(txn, epKey(sha256Hex(reg.Endpoint)), regID); err != nil {
			return err
		}
		if err := txn.Delete(secKey(reg.SecretHash)); err != nil && err != badger.ErrKeyNotFound {
			return err
		}
		if reg.PendingNonceHash != "" {
			if err := txn.Delete(nonceKey(reg.PendingNonceHash)); err != nil && err != badger.ErrKeyNotFound {
				return err
			}
		}
		return txn.Delete(regKey(regID))
	})
}

// CreatePending registers a new pending row. Raw secret and nonce are
// returned to the caller exactly once (secret goes to the client, nonce goes
// into the verification push payload); only their hashes are persisted.
func (r *Registry) CreatePending(tokensRaw []string, endpoint string, keys webpush.Keys, pendingTTL time.Duration) (reg *Registration, secretRaw string, nonceRaw string, err error) {
	secretRaw = randomHex(32)
	nonceRaw = randomHex(16)
	hashes := make([]string, 0, len(tokensRaw))
	for _, t := range tokensRaw {
		hashes = append(hashes, tokenHash(t))
	}
	reg = &Registration{
		RegID:            randomHex(16),
		SecretHash:       secretHash(secretRaw),
		Status:           StatusPending,
		TokenHashes:      hashes,
		Endpoint:         endpoint,
		Keys:             keys,
		PendingNonceHash: nonceHash(nonceRaw),
		CreatedAt:        time.Now().UTC(),
	}
	if err = r.writeRegistration(reg, pendingTTL); err != nil {
		return nil, "", "", err
	}
	return reg, secretRaw, nonceRaw, nil
}

// FindBySecret returns the registration owned by registrationSecret.
func (r *Registry) FindBySecret(secretRaw string) (*Registration, error) {
	return r.findBySecretHash(secretHash(secretRaw))
}

// ReplaceTokens implements S5(b): active registration, same endpoint/keys.
func (r *Registry) ReplaceTokens(secretRaw string, tokensRaw []string) (*Registration, error) {
	var updated *Registration
	err := r.updateWithRetry(func(txn *badger.Txn) error {
		item, err := txn.Get(secKey(secretHash(secretRaw)))
		if err != nil {
			return err
		}
		var regID string
		if err := item.Value(func(val []byte) error {
			regID = string(val)
			return nil
		}); err != nil {
			return err
		}
		reg, err := r.getReg(txn, regID)
		if err != nil {
			return err
		}
		newSet := make(map[string]bool, len(tokensRaw))
		var newHashes []string
		for _, t := range tokensRaw {
			h := tokenHash(t)
			newSet[h] = true
			newHashes = append(newHashes, h)
		}
		for _, old := range reg.TokenHashes {
			if !newSet[old] {
				if err := removeIndex(txn, tokKey(old), reg.RegID); err != nil {
					return err
				}
			}
		}
		reg.TokenHashes = newHashes
		data, jErr := json.Marshal(reg)
		if jErr != nil {
			return jErr
		}
		if err := txn.Set(regKey(reg.RegID), data); err != nil {
			return err
		}
		for _, h := range newHashes {
			if err := upsertIndex(txn, tokKey(h), reg.RegID, 0); err != nil {
				return err
			}
		}
		updated = reg
		return nil
	})
	return updated, err
}

// MarkGone implements r8.4: replace the old "delete on 410/404" post-mortem.
// Deleting the row broke the r8.2 rotation免重验 path — the client's next PUT
// with secret + previousEndpoint found nothing (404 → fresh CreatePending →
// verify push →「推送已开启」on every iOS PWA open, since Safari invalidates
// the subscription whenever the web app is terminated). Instead: flip the row
// to Gone, drop the token/endpoint indexes (wake fanout stops hitting it),
// keep the row and sec index so FindBySecret still resolves.
func (r *Registry) MarkGone(reg *Registration) error {
	reg.Status = StatusGone
	reg.PendingNonceHash = ""
	return r.updateWithRetry(func(txn *badger.Txn) error {
		for _, th := range reg.TokenHashes {
			if err := removeIndex(txn, tokKey(th), reg.RegID); err != nil {
				return err
			}
		}
		if err := removeIndex(txn, epKey(sha256Hex(reg.Endpoint)), reg.RegID); err != nil {
			return err
		}
		data, jErr := json.Marshal(reg)
		if jErr != nil {
			return jErr
		}
		// No TTL: gone rows live as long as abandoned active rows; the
		// client's next register with matching secret re-activates them.
		return txn.Set(regKey(reg.RegID), data)
	})
}

// RotateSubscription implements r8.2 subscription rotation (S5(b) variant):
// secret already matched, PreviousEndpoint equals the registered endpoint —
// the client re-proves registration ownership by replaying a verified state,
// so the new endpoint/keys are adopted without re-verification. r8.4: also
// accepts Gone rows (410-marked) and flips them back to Active. Single
// transaction: swap the endpoint index, replace token indexes, rewrite the
// row (active, no TTL).
func (r *Registry) RotateSubscription(secretRaw string, tokensRaw []string, newEndpoint string, keys webpush.Keys) (*Registration, error) {
	var updated *Registration
	err := r.updateWithRetry(func(txn *badger.Txn) error {
		item, err := txn.Get(secKey(secretHash(secretRaw)))
		if err != nil {
			return err
		}
		var regID string
		if err := item.Value(func(val []byte) error {
			regID = string(val)
			return nil
		}); err != nil {
			return err
		}
		reg, err := r.getReg(txn, regID)
		if err != nil {
			return err
		}
		if reg.Status != StatusActive && reg.Status != StatusGone {
			return fmt.Errorf("rotate: registration %s not active/gone", shortID(reg.RegID))
		}
		oldEndpoint := reg.Endpoint
		// 旧 token 索引清理：与 ReplaceTokens 同样的差集逻辑。
		newSet := make(map[string]bool, len(tokensRaw))
		var newHashes []string
		for _, t := range tokensRaw {
			h := tokenHash(t)
			newSet[h] = true
			newHashes = append(newHashes, h)
		}
		for _, old := range reg.TokenHashes {
			if !newSet[old] {
				if err := removeIndex(txn, tokKey(old), reg.RegID); err != nil {
					return err
				}
			}
		}
		if oldEndpoint != newEndpoint {
			if err := removeIndex(txn, epKey(sha256Hex(oldEndpoint)), reg.RegID); err != nil {
				return err
			}
		}
		reg.Endpoint = newEndpoint
		reg.Keys = keys
		reg.TokenHashes = newHashes
		reg.Status = StatusActive // r8.4：Gone 行经免重验轮换直接复活为 Active
		data, jErr := json.Marshal(reg)
		if jErr != nil {
			return jErr
		}
		if err := txn.Set(regKey(reg.RegID), data); err != nil {
			return err
		}
		for _, h := range newHashes {
			if err := upsertIndex(txn, tokKey(h), reg.RegID, 0); err != nil {
				return err
			}
		}
		if err := upsertIndex(txn, epKey(sha256Hex(newEndpoint)), reg.RegID, 0); err != nil {
			return err
		}
		updated = reg
		return nil
	})
	return updated, err
}

// DemoteToPending implements S5(c)/(d): endpoint/keys changed or a pending
// row was updated. oldTokenHashes 是变更前的 token 哈希（调用方在改
// reg.TokenHashes 之前快照），用于清理被替换的 tok 索引。生成新 nonce
// （返回原值供验证 push），重写为 pending TTL，并删除旧 nonce 索引（W3）。
func (r *Registry) DemoteToPending(reg *Registration, oldTokenHashes []string, pendingTTL time.Duration) (nonceRaw string, err error) {
	oldEndpoint := reg.Endpoint
	oldNonceHash := reg.PendingNonceHash
	reg.Status = StatusPending
	nonceRaw = randomHex(16)
	reg.PendingNonceHash = nonceHash(nonceRaw)
	err = r.updateWithRetry(func(txn *badger.Txn) error {
		if oldEndpoint != reg.Endpoint {
			if err := removeIndex(txn, epKey(sha256Hex(oldEndpoint)), reg.RegID); err != nil {
				return err
			}
		}
		if err := upsertIndex(txn, epKey(sha256Hex(reg.Endpoint)), reg.RegID, pendingTTL); err != nil {
			return err
		}
		newSet := make(map[string]bool, len(reg.TokenHashes))
		for _, h := range reg.TokenHashes {
			newSet[h] = true
		}
		for _, old := range oldTokenHashes {
			if !newSet[old] {
				if err := removeIndex(txn, tokKey(old), reg.RegID); err != nil {
					return err
				}
			}
		}
		for _, h := range reg.TokenHashes {
			if err := upsertIndex(txn, tokKey(h), reg.RegID, pendingTTL); err != nil {
				return err
			}
		}
		if oldNonceHash != "" && oldNonceHash != reg.PendingNonceHash {
			if err := txn.Delete(nonceKey(oldNonceHash)); err != nil && err != badger.ErrKeyNotFound {
				return err
			}
		}
		data, jErr := json.Marshal(reg)
		if jErr != nil {
			return jErr
		}
		entry := badger.NewEntry(regKey(reg.RegID), data).WithTTL(pendingTTL)
		if err := txn.SetEntry(entry); err != nil {
			return err
		}
		// W3 残留修复：降级回 pending 后，nonce 索引带 TTL、sec 索引重写为带
		// TTL——否则 MarkActive 期间的无 TTL 版本会在降级后永久悬挂。
		nonceEntry := badger.NewEntry(nonceKey(reg.PendingNonceHash), []byte(reg.RegID)).WithTTL(pendingTTL)
		if err := txn.SetEntry(nonceEntry); err != nil {
			return err
		}
		secEntry := badger.NewEntry(secKey(reg.SecretHash), []byte(reg.RegID)).WithTTL(pendingTTL)
		return txn.SetEntry(secEntry)
	})
	if err != nil {
		return "", err
	}
	return nonceRaw, nil
}

// FindPendingByNonce resolves a pending registration from the raw verify
// nonce (hash-indexed).
func (r *Registry) FindPendingByNonce(nonceRaw string) (*Registration, error) {
	var reg *Registration
	err := r.db.View(func(txn *badger.Txn) error {
		item, err := txn.Get(nonceKey(nonceHash(nonceRaw)))
		if err != nil {
			return err
		}
		var regID string
		if err := item.Value(func(val []byte) error {
			regID = string(val)
			return nil
		}); err != nil {
			return err
		}
		reg, err = r.getReg(txn, regID)
		return err
	})
	if err == badger.ErrKeyNotFound {
		return nil, badger.ErrKeyNotFound
	}
	return reg, err
}

// MarkActive flips pending -> active: rewrites the row and all indexes
// without TTL and explicitly deletes the old nonce index (W3).
func (r *Registry) MarkActive(reg *Registration) error {
	oldNonceHash := reg.PendingNonceHash
	reg.Status = StatusActive
	reg.PendingNonceHash = ""
	if err := r.writeRegistration(reg, 0); err != nil {
		return err
	}
	if oldNonceHash != "" {
		return r.updateWithRetry(func(txn *badger.Txn) error {
			return txn.Delete(nonceKey(oldNonceHash))
		})
	}
	return nil
}

// FindByToken returns every registration holding token (single-key Get).
func (r *Registry) FindByToken(tokenRaw string) ([]*Registration, error) {
	var regs []*Registration
	err := r.db.View(func(txn *badger.Txn) error {
		item, err := txn.Get(tokKey(tokenHash(tokenRaw)))
		if err != nil {
			if err == badger.ErrKeyNotFound {
				return nil
			}
			return err
		}
		var ids []string
		if err := item.Value(func(val []byte) error {
			return json.Unmarshal(val, &ids)
		}); err != nil {
			return err
		}
		for _, id := range ids {
			reg, err := r.getReg(txn, id)
			if err != nil {
				// Index row outlived its registration (TTL skew) — skip.
				continue
			}
			regs = append(regs, reg)
		}
		return nil
	})
	return regs, err
}

// DeleteByRegID removes a registration entirely (unregister / 410).
func (r *Registry) DeleteByRegID(regID string) error {
	return r.deleteRegistration(regID)
}

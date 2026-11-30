// Package server wires the HTTP handler for the DME AppView.
//
// Endpoints:
//
//	GET  /_health                     - health + push metrics
//	POST /xrpc/dme.batch.get          - batch blind retrieval
//	GET  /xrpc/dme.push.vapid         - VAPID public key for PushManager.subscribe
//	POST /xrpc/dme.push.register      - anonymous registration (full PUT / pending)
//	POST /xrpc/dme.push.verify        - two-factor activation (secret + nonce)
//	POST /xrpc/dme.push.unregister    - delete registration by secret
//	POST /xrpc/dme.push.wake          - sender-driven async fan-out (202)
package server

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"

	"dme/dme-server/internal/config"
	"dme/dme-server/internal/push"
	"dme/dme-server/internal/store"
)

// Server holds the store, push service and HTTP handler.
type Server struct {
	store   *store.Store
	push    *push.Service
	log     *slog.Logger
	version string
}

// New creates a Server with a BadgerDB-backed store and push service.
func New(dbPath string, cfg config.Config, version string) (*Server, error) {
	st, err := store.New(dbPath, nil)
	if err != nil {
		return nil, err
	}
	pushCfg := push.Config{
		VAPIDPublicKey:  cfg.VAPIDPublicKey,
		VAPIDPrivateKey: cfg.VAPIDPrivateKey,
		VAPIDSubject:    cfg.VAPIDSubject,
		AllowedHosts:    cfg.PushAllowedHosts,
		PendingTTL:      cfg.PushPendingTTL,
		Workers:         cfg.PushWorkers,
	}
	return &Server{
		store:   st,
		push:    push.NewService(st.DB(), pushCfg, slog.Default()),
		log:     slog.Default(),
		version: version,
	}, nil
}

// Handler returns the HTTP handler.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/_health", s.handleHealth)
	mux.HandleFunc("/xrpc/dme.batch.get", s.handleBatchGet)
	mux.HandleFunc("/xrpc/dme.push.vapid", s.handlePushVapid)
	mux.HandleFunc("/xrpc/dme.push.register", s.handlePushRegister)
	mux.HandleFunc("/xrpc/dme.push.verify", s.handlePushVerify)
	mux.HandleFunc("/xrpc/dme.push.unregister", s.handlePushUnregister)
	mux.HandleFunc("/xrpc/dme.push.wake", s.handlePushWake)
	return withCORS(mux)
}

// StartPush launches the async fan-out worker pool.
func (s *Server) StartPush(ctx context.Context) { s.push.Start(ctx) }

// StopPush stops accepting new fan-out jobs (in-flight sends finish).
func (s *Server) StopPush() { s.push.Stop() }

func withCORS(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type")
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// Store returns the underlying store, used by the jetstream consumer.
func (s *Server) Store() *store.Store {
	return s.store
}

// Close shuts down the store.
func (s *Server) Close() error {
	return s.store.Close()
}

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	metrics := s.push.MetricsSnapshot()
	if err := json.NewEncoder(w).Encode(map[string]any{
		"status":  "ok",
		"metrics": metrics,
	}); err != nil {
		s.log.Error("health: failed to encode response", "err", err)
	}
}

// pushDisabled replies 503 when VAPID is not configured (plan S3).
func (s *Server) pushDisabled(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusServiceUnavailable)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": "PushDisabled"})
}

func (s *Server) decodeJSON(w http.ResponseWriter, r *http.Request, maxBytes int64, v any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, maxBytes)
	if err := json.NewDecoder(r.Body).Decode(v); err != nil {
		w.Header().Set("Content-Type", "application/json")
		status := http.StatusBadRequest
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			status = http.StatusRequestEntityTooLarge
		}
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": "InvalidRequest", "message": err.Error()})
		return false
	}
	return true
}

func (s *Server) writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(v); err != nil {
		s.log.Error("failed to encode response", "err", err)
	}
}

func (s *Server) writeErr(w http.ResponseWriter, status int, code string, err error) {
	msg := ""
	if err != nil {
		msg = err.Error()
	}
	s.writeJSON(w, status, map[string]string{"error": code, "message": msg})
}

func (s *Server) handlePushVapid(w http.ResponseWriter, _ *http.Request) {
	if !s.push.Enabled() {
		s.pushDisabled(w)
		return
	}
	s.writeJSON(w, http.StatusOK, map[string]string{
		"publicKey":     s.push.VAPIDPublicKey(),
		"serverVersion": s.version,
	})
}

func (s *Server) handlePushRegister(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if !s.push.Enabled() {
		s.pushDisabled(w)
		return
	}
	var req push.RegisterRequest
	if !s.decodeJSON(w, r, 64<<10, &req) {
		return
	}
	if len(req.Tokens) == 0 {
		s.writeErr(w, http.StatusBadRequest, "NoTokens", nil)
		return
	}
	resp, err := s.push.Register(&req)
	switch {
	case err == nil:
		s.writeJSON(w, statusForRegister(resp), resp)
	case errors.Is(err, push.ErrDisabled):
		s.pushDisabled(w)
	case errors.Is(err, push.ErrNotFound):
		s.writeErr(w, http.StatusNotFound, "RegistrationNotFound", nil)
	case errors.Is(err, push.ErrEndpointNotAllowed):
		s.writeErr(w, http.StatusBadRequest, "EndpointNotAllowed", err)
	default:
		s.writeErr(w, http.StatusInternalServerError, "StoreError", err)
	}
}

func statusForRegister(resp map[string]any) int {
	if resp["status"] == string(push.StatusPending) {
		if _, hasSecret := resp["registrationSecret"]; hasSecret {
			return http.StatusCreated
		}
	}
	return http.StatusOK
}

func (s *Server) handlePushVerify(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if !s.push.Enabled() {
		s.pushDisabled(w)
		return
	}
	var req push.VerifyRequest
	if !s.decodeJSON(w, r, 8<<10, &req) {
		return
	}
	resp, err := s.push.Verify(req.RegistrationSecret, req.Nonce)
	switch {
	case err == nil:
		s.writeJSON(w, http.StatusOK, resp)
	case errors.Is(err, push.ErrDisabled):
		s.pushDisabled(w)
	case errors.Is(err, push.ErrNotFound):
		s.writeErr(w, http.StatusNotFound, "VerifyFailed", nil)
	default:
		s.writeErr(w, http.StatusInternalServerError, "StoreError", err)
	}
}

func (s *Server) handlePushUnregister(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if !s.push.Enabled() {
		s.pushDisabled(w)
		return
	}
	var req push.UnregisterRequest
	if !s.decodeJSON(w, r, 8<<10, &req) {
		return
	}
	if err := s.push.Unregister(req.RegistrationSecret); err != nil && !errors.Is(err, push.ErrNotFound) {
		if errors.Is(err, push.ErrDisabled) {
			s.pushDisabled(w)
			return
		}
		s.writeErr(w, http.StatusInternalServerError, "StoreError", err)
		return
	}
	s.writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (s *Server) handlePushWake(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if !s.push.Enabled() {
		s.pushDisabled(w)
		return
	}
	var req push.WakeRequest
	if !s.decodeJSON(w, r, 32<<10, &req) {
		return
	}
	accepted, err := s.push.Wake(r.Context(), req.Tokens, req.RegistrationSecret)
	switch {
	case err == nil:
		s.writeJSON(w, http.StatusAccepted, map[string]int{"accepted": accepted})
	case errors.Is(err, push.ErrDisabled):
		s.pushDisabled(w)
	default:
		s.writeErr(w, http.StatusInternalServerError, "StoreError", err)
	}
}

type batchGetReq struct {
	QueueIDs []string `json:"queueIds"`
}

func (s *Server) handleBatchGet(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	var req batchGetReq
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		if encErr := json.NewEncoder(w).Encode(map[string]string{
			"error":   "InvalidRequest",
			"message": err.Error(),
		}); encErr != nil {
			s.log.Error("batchGet: failed to encode error response", "err", encErr)
		}
		return
	}

	envelopes, err := s.store.GetBatch(r.Context(), req.QueueIDs)
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		if encErr := json.NewEncoder(w).Encode(map[string]string{
			"error":   "StoreError",
			"message": err.Error(),
		}); encErr != nil {
			s.log.Error("batchGet: failed to encode error response", "err", encErr)
		}
		return
	}
	if envelopes == nil {
		envelopes = []store.Envelope{}
	}

	if err := json.NewEncoder(w).Encode(map[string]any{
		"envelopes": envelopes,
	}); err != nil {
		s.log.Error("batchGet: failed to encode response", "err", err)
	}
}

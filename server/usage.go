package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"strings"
	"time"
)

// What the AI used: every answered request's tokens and cost, kept 13 months, no message content.

// llmTokens is the OpenAI-style usage block (OpenRouter adds cost; llama.cpp sends the counts only).
type llmTokens struct {
	Prompt        int     `json:"prompt_tokens"`
	Completion    int     `json:"completion_tokens"`
	Cost          float64 `json:"cost"`
	PromptDetails struct {
		Cached int `json:"cached_tokens"`
	} `json:"prompt_tokens_details"`
	CompletionDetails struct {
		Reasoning int `json:"reasoning_tokens"`
	} `json:"completion_tokens_details"`
}

type UsageRow struct {
	At               int64   `json:"at"`
	Model            string  `json:"model"`
	Purpose          string  `json:"purpose"`
	PromptTokens     int     `json:"prompt_tokens"`
	CompletionTokens int     `json:"completion_tokens"`
	ReasoningTokens  int     `json:"reasoning_tokens"`
	CachedTokens     int     `json:"cached_tokens"`
	Cost             float64 `json:"cost"`
	ContextWindow    int     `json:"context_window"`
}

type UsageTotal struct {
	Model            string  `json:"model,omitempty"`
	Requests         int     `json:"requests"`
	PromptTokens     int     `json:"prompt_tokens"`
	CompletionTokens int     `json:"completion_tokens"`
	CachedTokens     int     `json:"cached_tokens"`
	Cost             float64 `json:"cost"`
}

// isMuseEmber is true for Meta Muse Ember models, which require reasoning to stay on
// (supported efforts: minimal|low|medium|high|xhigh|max) and support strict tool calling.
func isMuseEmber(model string) bool {
	return strings.Contains(strings.ToLower(model), "muse-ember")
}

// smallPaidModel is true for the small paid models the app offers (they share request quirks).
func smallPaidModel(model string) bool {
	return isMuseEmber(model) || strings.Contains(model, "claude-haiku-5") || strings.Contains(model, "gpt-6-luna")
}

// paymentRefused is a refusal because the account or key has no money for this model.
func paymentRefused(status int, body []byte) bool {
	return status == http.StatusPaymentRequired ||
		status == http.StatusForbidden && strings.Contains(string(body), "openrouter_key_limit")
}

func (s *Store) RecordUsage(u UsageRow) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, err := s.db.Exec(`INSERT INTO llm_usage (at, model, purpose, prompt_tokens, completion_tokens, reasoning_tokens, cached_tokens, cost, context_window)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, u.At, u.Model, u.Purpose, u.PromptTokens, u.CompletionTokens, u.ReasoningTokens, u.CachedTokens, u.Cost, u.ContextWindow); err != nil {
		return err
	}
	_, err := s.db.Exec("DELETE FROM llm_usage WHERE at < ?", u.At-400*24*3600)
	return err
}

// UsageByModel totals the requests since a time, one row per model.
func (s *Store) UsageByModel(since int64) ([]UsageTotal, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	rows, err := s.db.Query(`SELECT model, COUNT(*), SUM(prompt_tokens), SUM(completion_tokens), SUM(cached_tokens), SUM(cost)
		FROM llm_usage WHERE at >= ? GROUP BY model ORDER BY SUM(cost) DESC, COUNT(*) DESC`, since)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []UsageTotal{}
	for rows.Next() {
		var t UsageTotal
		if err := rows.Scan(&t.Model, &t.Requests, &t.PromptTokens, &t.CompletionTokens, &t.CachedTokens, &t.Cost); err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

func sumUsage(rows []UsageTotal) UsageTotal {
	var t UsageTotal
	for _, r := range rows {
		t.Requests += r.Requests
		t.PromptTokens += r.PromptTokens
		t.CompletionTokens += r.CompletionTokens
		t.CachedTokens += r.CachedTokens
		t.Cost += r.Cost
	}
	return t
}

// openRouterKeyInfo reports the key's spending limit (never the key), or nil when unavailable.
func (s *Server) openRouterKeyInfo(ctx context.Context) map[string]any {
	key := strings.TrimSpace(os.Getenv("OPENROUTER_API_KEY"))
	if key == "" {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, openRouterKeyURL, nil)
	if err != nil {
		return nil
	}
	req.Header.Set("Authorization", "Bearer "+key)
	resp, err := s.client.Do(req)
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	var body struct {
		Data struct {
			Limit     *float64 `json:"limit"`
			Remaining *float64 `json:"limit_remaining"`
			Monthly   float64  `json:"usage_monthly"`
		} `json:"data"`
	}
	if resp.StatusCode != http.StatusOK || json.NewDecoder(io.LimitReader(resp.Body, 1<<16)).Decode(&body) != nil {
		return nil
	}
	return map[string]any{"limit": body.Data.Limit, "limit_remaining": body.Data.Remaining, "usage_monthly": body.Data.Monthly}
}

var openRouterKeyURL = "https://openrouter.ai/api/v1/key"

func (s *Server) llmUsageHTTP(w http.ResponseWriter, r *http.Request) {
	now := s.now().In(s.loc)
	day := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, s.loc)
	month := time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, s.loc)
	today, err1 := s.store.UsageByModel(day.Unix())
	models, err2 := s.store.UsageByModel(month.Unix())
	if err1 != nil || err2 != nil {
		httpError(w, http.StatusInternalServerError, "could not read AI usage")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"today": sumUsage(today), "month": sumUsage(models), "models": models, "key": s.openRouterKeyInfo(r.Context()),
	})
}

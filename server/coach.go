package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// ------------------------------------------------------------------ native high-context local LLM proxy

// openRouterFallbacks lists the pinned model first, then LOCAL_LLM_FALLBACKS (comma-separated),
// for OpenRouter's "models" fallback field. Only for OpenRouter and a pinned model (not its own router).
func openRouterFallbacks(baseURL, model, extra string) []string {
	if !strings.Contains(baseURL, "openrouter.ai") || strings.HasPrefix(model, "openrouter/") || strings.TrimSpace(extra) == "" {
		return nil
	}
	out := []string{model}
	for _, m := range strings.Split(extra, ",") {
		if m = strings.TrimSpace(m); m != "" && !slices.Contains(out, m) && len(out) < 3 {
			out = append(out, m)
		}
	}
	return out
}

// isFreeModelID reports whether id names a free-tier model: a ":free" suffix
// (e.g. "vendor/model:free"), the "openrouter/free" router, or a "free" path segment.
func isFreeModelID(id string) bool {
	m := strings.ToLower(strings.TrimSpace(id))
	if m == "" {
		return false
	}
	if m == "openrouter/free" || strings.HasSuffix(m, ":free") {
		return true
	}
	for _, seg := range strings.Split(m, "/") {
		if seg == "free" || strings.HasSuffix(seg, ":free") {
			return true
		}
	}
	return false
}

// isAllowedCloudModel reports whether model may be used against a cloud LLM
// endpoint: free models, the configured small paid models, the configured
// default model, or any model listed in LOCAL_LLM_FALLBACKS (server config,
// never a per-request pick).
func isAllowedCloudModel(model, defaultModel, fallbacks string) bool {
	model = strings.TrimSpace(model)
	if model == "" {
		return false
	}
	if isFreeModelID(model) || smallPaidModel(model) || model == strings.TrimSpace(defaultModel) {
		return true
	}
	for _, m := range strings.Split(fallbacks, ",") {
		if strings.TrimSpace(m) == model {
			return true
		}
	}
	return false
}

// filterAllowedCloudPool drops pool entries that may not be billed to a cloud
// endpoint, preserving order. The selected model is kept by the caller.
func filterAllowedCloudPool(pool []string, defaultModel, fallbacks string) []string {
	out := make([]string, 0, len(pool))
	for _, m := range pool {
		if isAllowedCloudModel(m, defaultModel, fallbacks) {
			out = append(out, m)
		}
	}
	return out
}

func isFastModelID(id string) bool {
	m := strings.ToLower(id)
	for _, kw := range []string{"openrouter/free", "flash", "mini", "nano", "lite", "instant", "haiku", "lightning", "small", "-8b", "-3b", "-1.7b"} {
		if strings.Contains(m, kw) {
			return true
		}
	}
	return false
}

// selectAutoRouteModels builds the ordered model pool from primary + comma-separated fallbacks
// using the same API key, and picks the starting model based on routeMode and purpose (quick vs plan).
func selectAutoRouteModels(primary, extra, routeMode, purpose string) (string, []string) {
	primary = strings.TrimSpace(primary)
	if strings.EqualFold(strings.TrimSpace(routeMode), "pinned") || strings.TrimSpace(extra) == "" {
		return primary, []string{primary}
	}
	pool := []string{}
	if primary != "" {
		pool = append(pool, primary)
	}
	for _, m := range strings.Split(extra, ",") {
		if m = strings.TrimSpace(m); m != "" && !slices.Contains(pool, m) && len(pool) < 20 {
			pool = append(pool, m)
		}
	}
	if len(pool) <= 1 {
		return primary, pool
	}
	mode := strings.ToLower(strings.TrimSpace(routeMode))
	if mode == "" || mode == "auto" {
		if purpose == "quick" {
			for i, m := range pool {
				if isFastModelID(m) {
					ordered := make([]string, 0, len(pool))
					ordered = append(ordered, m)
					for j, other := range pool {
						if j != i {
							ordered = append(ordered, other)
						}
					}
					return m, ordered
				}
			}
		} else if purpose == "plan" && (strings.HasPrefix(primary, "openrouter/") || isFastModelID(primary)) {
			// If primary is a generic router or a fast/lightweight model and the pool has a stronger planning model, try it first.
			for i, m := range pool[1:] {
				if !strings.HasPrefix(m, "openrouter/") && !isFastModelID(m) {
					ordered := make([]string, 0, len(pool))
					ordered = append(ordered, m)
					for j, other := range pool {
						if j != i+1 {
							ordered = append(ordered, other)
						}
					}
					return m, ordered
				}
			}
		}
	}
	return pool[0], pool
}

type modelPerf struct {
	Successes     int
	Failures      int
	RateLimits    int
	AvgMs         int64
	CooldownUntil time.Time
}

var (
	modelPerfMu  sync.Mutex
	modelPerfMap = map[string]*modelPerf{}
)

func recordModelOutcome(model string, status int, durMs int64, now time.Time) {
	if model == "" {
		return
	}
	modelPerfMu.Lock()
	defer modelPerfMu.Unlock()
	p := modelPerfMap[model]
	if p == nil {
		p = &modelPerf{}
		modelPerfMap[model] = p
	}
	if status >= 200 && status < 400 {
		p.Successes++
		if p.AvgMs == 0 {
			p.AvgMs = durMs
		} else {
			p.AvgMs = (p.AvgMs*3 + durMs) / 4
		}
		p.CooldownUntil = time.Time{}
		return
	}
	p.Failures++
	if status == http.StatusTooManyRequests {
		p.RateLimits++
	}
	if status == http.StatusTooManyRequests || status >= 500 || status == http.StatusPaymentRequired {
		p.CooldownUntil = now.Add(2 * time.Minute)
	}
}

func rankPoolByPerf(pool []string, now time.Time) []string {
	if len(pool) <= 1 {
		return pool
	}
	modelPerfMu.Lock()
	defer modelPerfMu.Unlock()
	type item struct {
		id       string
		idx      int
		cooled   bool
		failRate float64
		avgMs    int64
	}
	items := make([]item, len(pool))
	for i, id := range pool {
		p := modelPerfMap[id]
		if p == nil {
			items[i] = item{id: id, idx: i}
			continue
		}
		total := p.Successes + p.Failures
		fr := 0.0
		if total > 0 {
			fr = float64(p.Failures) / float64(total)
		}
		items[i] = item{
			id:       id,
			idx:      i,
			cooled:   !p.CooldownUntil.IsZero() && now.Before(p.CooldownUntil),
			failRate: fr,
			avgMs:    p.AvgMs,
		}
	}
	sort.SliceStable(items, func(i, j int) bool {
		if items[i].cooled != items[j].cooled {
			return !items[i].cooled
		}
		// Keep user's preferred order unless a model has meaningfully worse failure rate (>20% gap)
		if items[i].failRate+0.2 < items[j].failRate {
			return true
		}
		if items[j].failRate+0.2 < items[i].failRate {
			return false
		}
		return items[i].idx < items[j].idx
	})
	out := make([]string, len(items))
	for i, it := range items {
		out[i] = it.id
	}
	return out
}

func snapshotModelPerf(now time.Time) map[string]map[string]any {
	modelPerfMu.Lock()
	defer modelPerfMu.Unlock()
	out := map[string]map[string]any{}
	for k, p := range modelPerfMap {
		out[k] = map[string]any{
			"successes":   p.Successes,
			"failures":    p.Failures,
			"rate_limits": p.RateLimits,
			"avg_ms":      p.AvgMs,
			"cooldown":    !p.CooldownUntil.IsZero() && now.Before(p.CooldownUntil),
		}
	}
	return out
}

func localLLMConfig(cfg Config) (baseURL, model string, ctxLen int, apiKey string) {
	baseURL = strings.TrimRight(cfg.LocalLLMURL, "/")
	if baseURL == "" {
		baseURL = strings.TrimRight(os.Getenv("LOCAL_LLM_URL"), "/")
	}
	if baseURL == "" {
		baseURL = "http://127.0.0.1:11434/v1"
	}
	model = cfg.LocalLLMModel
	if model == "" {
		model = strings.TrimSpace(os.Getenv("LOCAL_LLM_MODEL"))
	}
	if model == "" {
		model = "lfm2.5"
	}
	ctxLen = cfg.LocalLLMCtx
	if ctxLen <= 0 {
		if n, err := strconv.Atoi(strings.TrimSpace(os.Getenv("LOCAL_LLM_CTX"))); err == nil && n > 0 {
			ctxLen = n
		}
	}
	if ctxLen <= 0 {
		if isCloudLLM(baseURL) {
			ctxLen = 128000
		} else {
			ctxLen = 32768
		}
	}
	if isCloudLLM(baseURL) && ctxLen < 100000 {
		ctxLen = 100000
	}
	switch {
	case strings.Contains(baseURL, "openrouter.ai"):
		apiKey = strings.TrimSpace(os.Getenv("OPENROUTER_API_KEY"))
	case strings.Contains(baseURL, "azure.com"):
		apiKey = strings.TrimSpace(os.Getenv("AZURE_OPENAI_API_KEY"))
	case strings.Contains(baseURL, "api.openai.com"):
		apiKey = strings.TrimSpace(os.Getenv("OPENAI_API_KEY"))
	}
	if apiKey == "" {
		apiKey = strings.TrimSpace(cfg.LocalLLMAPIKey)
	}
	if apiKey == "" {
		apiKey = strings.TrimSpace(os.Getenv("LOCAL_LLM_API_KEY"))
	}
	if apiKey == "" {
		apiKey = strings.TrimSpace(os.Getenv("OPENAI_API_KEY"))
	}
	return baseURL, model, ctxLen, apiKey
}

// isCloudLLM is true for model servers that aren't on this machine or the local network.
func isCloudLLM(baseURL string) bool {
	u, err := url.Parse(baseURL)
	if err != nil {
		return false
	}
	h := u.Hostname()
	if h == "localhost" || strings.HasSuffix(h, ".local") || strings.HasSuffix(h, ".lan") {
		return false
	}
	if ip := net.ParseIP(h); ip != nil {
		return !(ip.IsLoopback() || ip.IsPrivate())
	}
	return true
}

// pricingTierCtxCap caps cloud context windows below tiered-pricing cliffs (e.g. >128K/200K surcharges)
// while keeping full configured context for free local inference (apiKey == "").
func pricingTierCtxCap(baseURL, model string, configured int, isCloud bool) (int, string) {
	if configured <= 0 {
		if isCloud {
			configured = 128000
		} else {
			configured = 32768
		}
	}
	if !isCloud {
		return configured, "local"
	}
	if configured < 100000 {
		configured = 100000
	}
	m := strings.ToLower(model)
	switch {
	case strings.Contains(m, "haiku-5"):
		return min(configured, 100000), "capped at 100K (Haiku 5.5 costs 5x more above that)"
	case strings.Contains(m, "claude") || strings.Contains(m, "anthropic/"):
		if configured > 190000 {
			return 190000, "capped at 190K (avoids >200K long-context surcharge)"
		}
		return configured, "standard tier"
	case strings.Contains(m, "gemini") || strings.Contains(m, "google/gemini"):
		if configured > 128000 {
			return 128000, "capped at 128K (avoids >128K/200K surcharge)"
		}
		return configured, "standard tier"
	default:
		if configured > 128000 {
			return 128000, "128K cloud window (100K min)"
		}
		return configured, "100K+ cloud window"
	}
}

// trimMessagesToCtx drops middle history if total estimated tokens exceed ~85% of cap (preserving system + latest turn).
func trimMessagesToCtx(msgs []map[string]any, ctxCap int) []map[string]any {
	maxChars := int(float64(ctxCap) * 3.0)
	total := 0
	for _, m := range msgs {
		if s, ok := m["content"].(string); ok {
			total += len(s)
		}
	}
	if total <= maxChars {
		return msgs
	}
	if len(msgs) <= 2 {
		trunc := func(s string, budget int) string {
			if budget <= 0 {
				return ""
			}
			if len(s) <= budget {
				return s
			}
			const suffix = "...[truncated]"
			if budget <= len(suffix) {
				return truncateRunes(s, budget)
			}
			return truncateRunes(s, budget-len(suffix)) + suffix
		}
		cloneMsg := func(m map[string]any, content string) map[string]any {
			cp := make(map[string]any, len(m))
			for k, v := range m {
				cp[k] = v
			}
			cp["content"] = content
			return cp
		}
		result := make([]map[string]any, len(msgs))
		if len(msgs) == 1 {
			s, _ := msgs[0]["content"].(string)
			result[0] = cloneMsg(msgs[0], trunc(s, maxChars))
			return result
		}
		s0, _ := msgs[0]["content"].(string)
		s1, _ := msgs[1]["content"].(string)
		b0 := min(len(s0), max(maxChars/2, maxChars-len(s1)))
		b1 := max(0, maxChars-b0)
		result[0] = cloneMsg(msgs[0], trunc(s0, b0))
		result[1] = cloneMsg(msgs[1], trunc(s1, b1))
		return result
	}
	out := make([]map[string]any, 0, len(msgs))
	// Always keep leading system message if present, and walk backwards from newest messages.
	start := 0
	used := 0
	if role, _ := msgs[0]["role"].(string); role == "system" {
		if s, ok := msgs[0]["content"].(string); ok {
			used += len(s)
		}
		out = append(out, msgs[0])
		start = 1
	}
	tail := []map[string]any{}
	for i := len(msgs) - 1; i >= start; i-- {
		s, _ := msgs[i]["content"].(string)
		if used+len(s) > maxChars && len(tail) > 0 {
			break
		}
		used += len(s)
		tail = append(tail, msgs[i])
	}
	// Avoid starting trimmed history with an orphan assistant turn (some providers reject it).
	for len(tail) > 1 {
		role, _ := tail[len(tail)-1]["role"].(string)
		if role != "assistant" {
			break
		}
		tail = tail[:len(tail)-1]
	}
	for i := len(tail) - 1; i >= 0; i-- {
		out = append(out, tail[i])
	}
	return out
}

// llmTarget is the model server one request goes to.
type llmTarget struct {
	baseURL, model, apiKey string
	ctxLen                 int
	fallback               bool // the cloud stand-in for a home model server that isn't answering
}

// cloudStandIn is the free cloud model to use while a home model server (e.g. the desktop) is off:
// set LOCAL_LLM_CLOUD_MODEL (and OPENROUTER_API_KEY) to enable it.
func cloudStandIn(primaryURL string) (llmTarget, bool) {
	model := strings.TrimSpace(os.Getenv("LOCAL_LLM_CLOUD_MODEL"))
	key := strings.TrimSpace(os.Getenv("OPENROUTER_API_KEY"))
	if model == "" || key == "" || isCloudLLM(primaryURL) {
		return llmTarget{}, false
	}
	base := strings.TrimRight(strings.TrimSpace(os.Getenv("LOCAL_LLM_CLOUD_URL")), "/")
	if base == "" {
		base = "https://openrouter.ai/api/v1"
	}
	return llmTarget{baseURL: base, model: model, apiKey: key, ctxLen: 128000, fallback: true}, true
}

// llmTarget picks the configured model server, or the cloud stand-in when that one doesn't answer quickly.
func (s *Server) llmTarget(ctx context.Context) llmTarget {
	var t llmTarget
	t.baseURL, t.model, t.ctxLen, t.apiKey = localLLMConfig(s.cfg)
	cloud, ok := cloudStandIn(t.baseURL)
	if !ok {
		return t
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, t.baseURL+"/models", nil)
	if err != nil {
		return cloud
	}
	if t.apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+t.apiKey)
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return cloud
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1<<16))
	if resp.StatusCode != http.StatusOK {
		return cloud
	}
	return t
}

func (s *Server) localLLMStatusHTTP(w http.ResponseWriter, r *http.Request) {
	t := s.llmTarget(r.Context())
	baseURL, model, ctxLen, apiKey := t.baseURL, t.model, t.ctxLen, t.apiKey
	if apiKey == "" && isCloudLLM(baseURL) {
		// cloud model lists are public, so "reachable" would be misleading without a key
		writeJSON(w, http.StatusOK, map[string]any{"ok": false, "url": baseURL, "model": model, "context_window": ctxLen, "cloud": true,
			"error": "no API key yet: add it in Settings → Connections"})
		return
	}
	// A local model server (Ollama/llama.cpp on a Pi) can take several seconds to answer /models.
	ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, baseURL+"/models", nil)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"ok": false, "url": baseURL, "model": model, "context_window": ctxLen, "error": err.Error()})
		return
	}
	if apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+apiKey)
		req.Header.Set("api-key", apiKey)
	}
	resp, err := s.client.Do(req)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"ok": false, "url": baseURL, "model": model, "context_window": ctxLen, "error": err.Error()})
		return
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<16))
	var models []string
	var parsed struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if json.Unmarshal(body, &parsed) == nil {
		for _, m := range parsed.Data {
			models = append(models, m.ID)
		}
	}
	effCtx, ctxNote := pricingTierCtxCap(baseURL, model, ctxLen, isCloudLLM(baseURL))
	ok := resp.StatusCode == http.StatusOK || (apiKey != "" && resp.StatusCode == http.StatusNotFound)
	if t.fallback {
		ctxNote = "home model server not answering; using the free cloud model"
	}
	fallbacks := strings.TrimSpace(os.Getenv("LOCAL_LLM_FALLBACKS"))
	routeMode := strings.ToLower(strings.TrimSpace(os.Getenv("LOCAL_LLM_AUTO_ROUTE")))
	if routeMode == "" {
		routeMode = "auto"
	}
	pool := []string{model}
	quickModel, planModel := model, model
	if !t.fallback {
		_, pool = selectAutoRouteModels(model, fallbacks, routeMode, "")
		quickModel, _ = selectAutoRouteModels(model, fallbacks, routeMode, "quick")
		planModel, _ = selectAutoRouteModels(model, fallbacks, routeMode, "plan")
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":             ok,
		"url":            baseURL,
		"model":          model,
		"context_window": effCtx,
		"context_note":   ctxNote,
		"cloud":          isCloudLLM(baseURL) || t.fallback,
		"fallback":       t.fallback,
		"available":      models,
		"auto_route":     routeMode,
		"pool":           pool,
		"quick_model":    quickModel,
		"plan_model":     planModel,
		"model_stats":    snapshotModelPerf(s.now()),
	})
}

type openRouterFreeModel struct {
	ID                  string   `json:"id"`
	Name                string   `json:"name"`
	ContextLength       int      `json:"context_length"`
	SupportedParameters []string `json:"supported_parameters"`
	IntelligenceIndex   *float64 `json:"intelligence_index,omitempty"`
}

func zeroPrice(value string) bool {
	n, err := strconv.ParseFloat(strings.TrimSpace(value), 64)
	return err == nil && n == 0
}

func (s *Server) openRouterModelsHTTP(w http.ResponseWriter, r *http.Request) {
	const pageSize = 1000
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()

	endpoint, err := url.Parse("https://openrouter.ai/api/v1/models")
	if err != nil {
		httpError(w, http.StatusInternalServerError, "could not prepare model catalog request")
		return
	}

	models := make([]openRouterFreeModel, 0)
	seen := make(map[string]bool)
	for offset := 0; ; offset += pageSize {
		query := endpoint.Query()
		query.Set("output_modalities", "text")
		query.Set("max_price", "0")
		query.Set("limit", strconv.Itoa(pageSize))
		query.Set("offset", strconv.Itoa(offset))

		req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint.String()+"?"+query.Encode(), nil)
		if err != nil {
			httpError(w, http.StatusInternalServerError, "could not prepare model catalog request")
			return
		}
		req.Header.Set("Accept", "application/json")
		req.Header.Set("User-Agent", "StudyRelay")

		resp, err := s.client.Do(req)
		if err != nil {
			httpError(w, http.StatusBadGateway, "OpenRouter model catalog is unavailable")
			return
		}
		body, readErr := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
		resp.Body.Close()
		if readErr != nil {
			httpError(w, http.StatusBadGateway, "could not read OpenRouter model catalog")
			return
		}
		if resp.StatusCode != http.StatusOK {
			httpError(w, http.StatusBadGateway, fmt.Sprintf("OpenRouter model catalog returned HTTP %d", resp.StatusCode))
			return
		}

		var page struct {
			Data []struct {
				ID                  string   `json:"id"`
				Name                string   `json:"name"`
				ContextLength       int      `json:"context_length"`
				SupportedParameters []string `json:"supported_parameters"`
				Pricing             struct {
					Prompt     string `json:"prompt"`
					Completion string `json:"completion"`
				} `json:"pricing"`
				Benchmarks struct {
					ArtificialAnalysis struct {
						IntelligenceIndex *float64 `json:"intelligence_index"`
					} `json:"artificial_analysis"`
				} `json:"benchmarks"`
			} `json:"data"`
		}
		if err := json.Unmarshal(body, &page); err != nil {
			httpError(w, http.StatusBadGateway, "OpenRouter returned an invalid model catalog")
			return
		}
		for _, model := range page.Data {
			if model.ID == "" || seen[model.ID] || !zeroPrice(model.Pricing.Prompt) || !zeroPrice(model.Pricing.Completion) {
				continue
			}
			seen[model.ID] = true
			models = append(models, openRouterFreeModel{
				ID: model.ID, Name: model.Name, ContextLength: model.ContextLength,
				SupportedParameters: model.SupportedParameters,
				IntelligenceIndex:   model.Benchmarks.ArtificialAnalysis.IntelligenceIndex,
			})
		}
		if len(page.Data) < pageSize {
			break
		}
		if offset >= 9000 {
			httpError(w, http.StatusBadGateway, "OpenRouter model catalog exceeded the supported page limit")
			return
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"models": models})
}

// retryableLLMStatus is true for transient upstream failures worth retrying: rate limits,
// provider overload, and gateway timeouts. A 400/401/404 is a real problem and is not retried.
func retryableLLMStatus(code int) bool {
	switch code {
	case http.StatusRequestTimeout, http.StatusTooManyRequests, http.StatusInternalServerError,
		http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout, 529:
		return true
	}
	return false
}

// retryAfterDelay honors a Retry-After header (seconds or HTTP date) and otherwise backs off
// exponentially: 1s, 2s, 4s. The result is capped by the caller.
func retryAfterDelay(header string, attempt int) time.Duration {
	if v := strings.TrimSpace(header); v != "" {
		if secs, err := strconv.Atoi(v); err == nil && secs >= 0 {
			return time.Duration(secs) * time.Second
		}
		if when, err := http.ParseTime(v); err == nil {
			if d := time.Until(when); d > 0 {
				return d
			}
			return 0
		}
	}
	return time.Duration(1<<uint(attempt)) * time.Second
}

// openRouterDailyLimit reports whether a 429 is OpenRouter's free-requests-per-day cap (retrying
// cannot help until it resets) and, when the provider says, the reset time.
func openRouterDailyLimit(status int, header http.Header, body []byte) (bool, time.Time) {
	if status != http.StatusTooManyRequests ||
		(!bytes.Contains(body, []byte("free_tier_daily")) && !bytes.Contains(body, []byte("free-models-per-day"))) {
		return false, time.Time{}
	}
	ms := header.Get("X-RateLimit-Reset")
	if ms == "" {
		var e struct {
			Error struct {
				Metadata struct {
					Headers map[string]string `json:"headers"`
				} `json:"metadata"`
			} `json:"error"`
		}
		if json.Unmarshal(body, &e) == nil {
			ms = e.Error.Metadata.Headers["X-RateLimit-Reset"]
		}
	}
	if n, err := strconv.ParseInt(ms, 10, 64); err == nil && n > 0 {
		if n < 1e12 { // seconds since epoch, not milliseconds
			n *= 1000
		}
		return true, time.UnixMilli(n)
	}
	return true, time.Time{}
}

// dailyLimitMessage tells the student when free AI requests come back, in their time zone.
func dailyLimitMessage(reset, now time.Time) string {
	msg := "The free AI model is out of requests for today (OpenRouter's daily limit)."
	if reset.IsZero() {
		return msg
	}
	reset = reset.In(now.Location())
	day := "today"
	if reset.YearDay() != now.YearDay() || reset.Year() != now.Year() {
		day = "tomorrow"
		if reset.Sub(now) > 36*time.Hour {
			day = reset.Format("Mon Jan 2")
		}
	}
	return msg + " It resets " + day + " at " + reset.Format("3:04 PM") + "."
}

var sharedLLMClient = &http.Client{
	Timeout: 120 * time.Second,
	Transport: &http.Transport{
		MaxIdleConns:      2,
		IdleConnTimeout:   30 * time.Second,
		DisableKeepAlives: false,
	},
	CheckRedirect: func(req *http.Request, via []*http.Request) error {
		if len(via) >= 5 {
			return fmt.Errorf("too many redirects")
		}
		if len(via) > 0 && req.URL.Host != via[0].URL.Host {
			return fmt.Errorf("redirect to different host")
		}
		return nil
	},
}

// applyOpenRouterModelParams configures reasoning effort, temperature, and generous output
// token budgets for OpenRouter models. Muse Ember 1.1 requires reasoning to remain enabled
// (supported efforts: minimal|low|medium|high|xhigh|max; never "none") and shares max_tokens
// between reasoning and output.
func applyOpenRouterModelParams(payload map[string]any, baseURL, model, purpose string, thinking bool, explicitThinking *bool, temp float64, effCtx int) {
	if !strings.Contains(baseURL, "openrouter.ai") {
		return
	}
	if isMuseEmber(model) {
		delete(payload, "temperature")
		effort := "high"
		minOut := 4096
		if purpose == "plan" {
			effort = "xhigh"
			minOut = 8192
		}
		if effCtx > 0 && minOut > effCtx {
			minOut = effCtx
		}
		if cur, ok := payload["max_tokens"].(int); !ok || cur < minOut {
			payload["max_tokens"] = minOut
		}
		payload["reasoning"] = map[string]any{"effort": effort}
		return
	}
	if smallPaidModel(model) {
		delete(payload, "temperature")
		effort := "low"
		if !thinking {
			effort = "none"
		} else if purpose == "plan" {
			effort = "medium"
		}
		payload["reasoning"] = map[string]any{"effort": effort}
		return
	}
	payload["temperature"] = temp
	if (explicitThinking != nil && *explicitThinking) || (explicitThinking == nil && purpose == "plan") {
		payload["reasoning"] = map[string]any{"enabled": true}
	} else {
		delete(payload, "reasoning")
	}
}

func (s *Server) localLLMChatHTTP(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Messages       []map[string]any `json:"messages"`
		Temperature    *float64         `json:"temperature"`
		MaxTokens      int              `json:"max_tokens"`
		Model          string           `json:"model"`
		ResponseFormat map[string]any   `json:"response_format"`
		Tools          []map[string]any `json:"tools"`
		ToolChoice     any              `json:"tool_choice"`
		EnableThinking *bool            `json:"enable_thinking"`
		JSONSchema     string           `json:"json_schema"`
		Purpose        string           `json:"purpose"` // quick | plan
	}
	if !decodeJSON(w, r, 2<<20, &in, "messages required") {
		return
	}
	if len(in.Messages) == 0 {
		httpError(w, http.StatusBadRequest, "messages required")
		return
	}
	t := s.llmTarget(r.Context())
	baseURL, model, ctxLen, apiKey := t.baseURL, t.model, t.ctxLen, t.apiKey
	defaultModel := model
	// --- Free-model gate (cloud endpoints only) ---
	// A per-request model pick must not bill a paid cloud model: only :free
	// models, the configured small paid models, the configured default, or
	// server-configured fallbacks may be used. Local endpoints (Ollama etc.)
	// are not billed, so their model names are unrestricted.
	fallbacksEnv := os.Getenv("LOCAL_LLM_FALLBACKS")
	cloudEndpoint := isCloudLLM(baseURL) || t.fallback
	if cloudEndpoint && strings.TrimSpace(in.Model) != "" && in.Model != "native" {
		if reqModel := strings.TrimSpace(in.Model); !isAllowedCloudModel(reqModel, defaultModel, fallbacksEnv) {
			httpError(w, http.StatusBadRequest, "model "+reqModel+" is not allowed: only free (:free) models, the configured default, or configured fallbacks may be used")
			return
		}
	}
	routeMode := strings.ToLower(strings.TrimSpace(os.Getenv("LOCAL_LLM_AUTO_ROUTE")))
	pool := []string{model}
	if strings.TrimSpace(in.Model) != "" && in.Model != "native" && !t.fallback {
		model = strings.TrimSpace(in.Model)
		pool = []string{model}
		if routeMode != "pinned" {
			for _, m := range strings.Split(os.Getenv("LOCAL_LLM_FALLBACKS"), ",") {
				if m = strings.TrimSpace(m); m != "" && !slices.Contains(pool, m) && len(pool) < 6 {
					pool = append(pool, m)
				}
			}
			// the student's own pick stays first; only its backups are ranked
			pool = append(pool[:1:1], rankPoolByPerf(pool[1:], s.now())...)
		}
	} else if !t.fallback {
		model, pool = selectAutoRouteModels(model, os.Getenv("LOCAL_LLM_FALLBACKS"), routeMode, in.Purpose)
		if len(pool) > 1 && routeMode != "pinned" {
			pool = rankPoolByPerf(pool, s.now())
			model = pool[0]
		}
	}
	// Cloud gate for the resolved pool: drop any non-free, non-configured
	// models so fallback never bills an unapproved model. If filtering would
	// empty the pool, fall back to the configured default.
	if cloudEndpoint && len(pool) > 0 {
		filtered := filterAllowedCloudPool(pool, defaultModel, fallbacksEnv)
		// The explicitly requested (already validated) model stays first.
		if strings.TrimSpace(in.Model) != "" && in.Model != "native" && !t.fallback {
			if reqModel := strings.TrimSpace(in.Model); isAllowedCloudModel(reqModel, defaultModel, fallbacksEnv) && !slices.Contains(filtered, reqModel) {
				filtered = append([]string{reqModel}, filtered...)
			}
		}
		if len(filtered) == 0 {
			filtered = []string{defaultModel}
		}
		pool = filtered
		model = pool[0]
	}
	schema := json.RawMessage(strings.TrimSpace(in.JSONSchema))
	if !json.Valid(schema) {
		schema = nil
	}
	if schema != nil && (isCloudLLM(baseURL) || t.fallback) {
		// cloud models don't take the grammar, so they are told the shape instead
		note := "\nReply with only a JSON object matching this JSON schema: " + string(schema)
		if first, ok := in.Messages[0]["content"].(string); ok && in.Messages[0]["role"] == "system" {
			in.Messages[0]["content"] = first + note
		} else {
			in.Messages = append([]map[string]any{{"role": "system", "content": strings.TrimSpace(note)}}, in.Messages...)
		}
	}
	effCtx, _ := pricingTierCtxCap(baseURL, model, ctxLen, isCloudLLM(baseURL))
	msgs := trimMessagesToCtx(in.Messages, effCtx)
	temp := 0.1
	if in.Temperature != nil {
		temp = *in.Temperature
	}
	if temp < 0 {
		temp = 0
	}
	if temp > 2 {
		temp = 2
	}
	maxTok := in.MaxTokens
	if maxTok <= 0 {
		maxTok = 800
	}
	// Clamp output budget: never above 8192, and never above the context
	// window (leave room for the prompt when the window is known).
	if maxTok > 8192 {
		maxTok = 8192
	}
	if effCtx > 0 && maxTok > effCtx {
		maxTok = effCtx
	}
	if maxTok <= 0 {
		maxTok = 800
	}
	payload := map[string]any{
		"model":       model,
		"messages":    msgs,
		"temperature": temp,
		"max_tokens":  maxTok,
		"stream":      false,
	}
	if strings.Contains(baseURL, "openrouter.ai") && !strings.HasPrefix(model, "openrouter/") && len(pool) > 1 {
		payload["models"] = pool // OpenRouter tries these in order when one is rate-limited or gone
	} else if fb := openRouterFallbacks(baseURL, model, os.Getenv("LOCAL_LLM_FALLBACKS")); len(fb) > 1 {
		payload["models"] = fb
	}
	if len(in.ResponseFormat) > 0 {
		payload["response_format"] = in.ResponseFormat
		if strings.Contains(baseURL, "openrouter.ai") && maxTok < 2400 {
			bumped := 2400
			if effCtx > 0 && bumped > effCtx {
				bumped = effCtx
			}
			payload["max_tokens"] = bumped
		}
	}
	if len(in.Tools) > 0 && apiKey != "" {
		payload["tools"] = in.Tools
		if in.ToolChoice != nil {
			payload["tool_choice"] = in.ToolChoice
		} else {
			payload["tool_choice"] = "auto"
		}
	}
	if schema != nil && !isCloudLLM(baseURL) && !t.fallback {
		// llama.cpp constrains the reply to this grammar, which is what makes a small model reliable
		payload["response_format"] = map[string]any{"type": "json_object", "schema": schema}
	}
	thinking := in.EnableThinking == nil || *in.EnableThinking
	if apiKey == "" {
		payload["options"] = map[string]any{"num_ctx": effCtx}
		// local thinking models (Qwen3/Jan) otherwise spend the whole token budget thinking and return no text
		if in.EnableThinking == nil || !*in.EnableThinking {
			payload["reasoning_effort"] = "none"
		}
	} else {
		applyOpenRouterModelParams(payload, baseURL, model, in.Purpose, thinking, in.EnableThinking, temp, effCtx)
	}
	raw, _ := json.Marshal(payload)
	ctx, cancel := context.WithTimeout(r.Context(), 120*time.Second)
	defer cancel()
	sendReq := func(bodyBytes []byte) (*http.Response, []byte, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/chat/completions", bytes.NewReader(bodyBytes))
		if err != nil {
			return nil, nil, err
		}
		req.Header.Set("Content-Type", "application/json")
		if apiKey != "" {
			req.Header.Set("Authorization", "Bearer "+apiKey)
			if strings.Contains(baseURL, "azure.com") {
				req.Header.Set("api-key", apiKey)
			}
		}
		if strings.Contains(baseURL, "openrouter.ai") {
			req.Header.Set("HTTP-Referer", "http://localhost:8000")
			req.Header.Set("X-Title", "Study Flow")
		}
		resp, err := sharedLLMClient.Do(req)
		if err != nil {
			return nil, nil, err
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
		return resp, b, nil
	}

	started := time.Now()
	resp, body, err := sendReq(raw)
	if err != nil {
		recordModelOutcome(model, http.StatusBadGateway, time.Since(started).Milliseconds(), s.now())
		httpError(w, http.StatusBadGateway, "local LLM unreachable: "+err.Error())
		return
	}
	recordModelOutcome(model, resp.StatusCode, time.Since(started).Milliseconds(), s.now())
	// Some OpenRouter / open-weight models reject response_format=json_object with 400/422; retry without it.
	if (resp.StatusCode == http.StatusBadRequest || resp.StatusCode == http.StatusUnprocessableEntity) && payload["response_format"] != nil {
		delete(payload, "response_format")
		raw, _ = json.Marshal(payload)
		resp2, body2, err2 := sendReq(raw)
		if err2 != nil {
			recordModelOutcome(model, http.StatusBadGateway, time.Since(started).Milliseconds(), s.now())
			httpError(w, http.StatusBadGateway, "local LLM unreachable on retry without response_format: "+err2.Error())
			return
		}
		resp, body = resp2, body2
		recordModelOutcome(model, resp.StatusCode, time.Since(started).Milliseconds(), s.now())
	}
	// Free tiers rate-limit hard (429) and providers occasionally return 502/503/504.
	// If we only have 1 model, retry with backoff; if a fallback pool is configured, fail over immediately.
	if len(pool) <= 1 {
		for attempt := 0; attempt < 3 && retryableLLMStatus(resp.StatusCode); attempt++ {
			if daily, _ := openRouterDailyLimit(resp.StatusCode, resp.Header, body); daily {
				break
			}
			wait := retryAfterDelay(resp.Header.Get("Retry-After"), attempt)
			if wait > 8*time.Second {
				// Retrying into a long Retry-After would just time out the client; fail fast.
				httpError(w, http.StatusTooManyRequests, "LLM rate-limited; retry after "+resp.Header.Get("Retry-After"))
				return
			}
			log.Printf("llm: upstream %d (%s), retrying in %s (attempt %d/3)", resp.StatusCode, model, wait, attempt+1)
			select {
			case <-ctx.Done():
				httpError(w, http.StatusGatewayTimeout, "LLM request timed out while retrying")
				return
			case <-time.After(wait):
			}
			resp2, body2, err2 := sendReq(raw)
			if err2 != nil {
				recordModelOutcome(model, http.StatusBadGateway, time.Since(started).Milliseconds(), s.now())
				httpError(w, http.StatusBadGateway, "local LLM unreachable on retry: "+err2.Error())
				return
			}
			resp, body = resp2, body2
			recordModelOutcome(model, resp.StatusCode, time.Since(started).Milliseconds(), s.now())
		}
	}
	// A paid model the account can't pay for is answered by the relay's own default instead.
	notice := ""
	requested := model
	var lastAltErr error
	if resp.StatusCode >= 400 && len(pool) > 1 && !(paymentRefused(resp.StatusCode, body) && defaultModel != model) {
		prevStatus := resp.StatusCode
		for _, alt := range pool[1:] {
			// Never fall back to a model the cloud gate would reject.
			if cloudEndpoint && !isAllowedCloudModel(alt, defaultModel, fallbacksEnv) {
				continue
			}
			log.Printf("llm: %s returned %d, falling back to %s", model, prevStatus, alt)
			payload["model"] = alt
			delete(payload, "models")
			if strings.Contains(baseURL, "openrouter.ai") {
				applyOpenRouterModelParams(payload, baseURL, alt, in.Purpose, thinking, in.EnableThinking, temp, effCtx)
			} else {
				payload["temperature"] = temp
			}
			raw, _ = json.Marshal(payload)
			resp2, body2, err2 := sendReq(raw)
			if err2 != nil {
				lastAltErr = err2
				recordModelOutcome(alt, http.StatusBadGateway, time.Since(started).Milliseconds(), s.now())
				continue
			}
			lastAltErr = nil
			if (resp2.StatusCode == http.StatusBadRequest || resp2.StatusCode == http.StatusUnprocessableEntity) && (payload["response_format"] != nil || payload["tools"] != nil) {
				delete(payload, "response_format")
				delete(payload, "tools")
				delete(payload, "tool_choice")
				raw, _ = json.Marshal(payload)
				resp3, body3, err3 := sendReq(raw)
				if err3 != nil {
					lastAltErr = err3
					recordModelOutcome(alt, http.StatusBadGateway, time.Since(started).Milliseconds(), s.now())
					continue
				}
				resp2, body2 = resp3, body3
			}
			resp, body = resp2, body2
			model = alt
			recordModelOutcome(alt, resp.StatusCode, time.Since(started).Milliseconds(), s.now())
			if resp.StatusCode < 400 {
				notice = fmt.Sprintf("%s returned %d, so %s answered.", requested, prevStatus, alt)
				break
			}
			prevStatus = resp.StatusCode
		}
	}
	if lastAltErr != nil && resp.StatusCode >= 400 {
		httpError(w, http.StatusBadGateway, "local LLM unreachable on all fallback models: "+lastAltErr.Error())
		return
	}
	if paymentRefused(resp.StatusCode, body) {
		log.Printf("llm: payment refused (%s)", model)
		why := model + " needs OpenRouter credit and a key spending limit above $0"
		_, def, _, _ := localLLMConfig(s.cfg)
		if t.fallback {
			def = t.model
		}
		if def == model {
			httpError(w, http.StatusPaymentRequired, why+".")
			return
		}
		model, requested = def, def
		payload["model"] = def
		delete(payload, "models")
		delete(payload, "reasoning")
		if fb := openRouterFallbacks(baseURL, def, os.Getenv("LOCAL_LLM_FALLBACKS")); len(fb) > 1 {
			payload["models"] = fb
		}
		// Apply unified OpenRouter model shaping on this fallback path too.
		if strings.Contains(baseURL, "openrouter.ai") {
			applyOpenRouterModelParams(payload, baseURL, def, in.Purpose, thinking, in.EnableThinking, temp, effCtx)
		} else {
			payload["temperature"] = temp
		}
		raw, _ = json.Marshal(payload)
		resp2, body2, err2 := sendReq(raw)
		if err2 != nil {
			httpError(w, http.StatusBadGateway, why+", and the default model didn't answer.")
			return
		}
		resp, body = resp2, body2
		recordModelOutcome(def, resp.StatusCode, time.Since(started).Milliseconds(), s.now())
		notice = why + ", so " + def + " answered."
		if daily, reset := openRouterDailyLimit(resp.StatusCode, resp.Header, body); daily {
			writeJSON(w, http.StatusTooManyRequests, map[string]any{"daily_limit": true, "reset_ms": reset.UnixMilli(),
				"error": why + ". " + dailyLimitMessage(reset, s.now().In(s.loc))})
			return
		}
		if paymentRefused(resp.StatusCode, body) {
			httpError(w, http.StatusPaymentRequired, why+".")
			return
		}
	}
	if daily, reset := openRouterDailyLimit(resp.StatusCode, resp.Header, body); daily {
		msg := dailyLimitMessage(reset, s.now().In(s.loc))
		log.Printf("llm: daily free limit reached (%s)", model)
		writeJSON(w, http.StatusTooManyRequests, map[string]any{"error": msg, "daily_limit": true, "reset_ms": reset.UnixMilli()})
		return
	}
	if resp.StatusCode == http.StatusTooManyRequests {
		log.Printf("llm: rate limited (%s): %s", model, string(body))
		httpError(w, http.StatusTooManyRequests, "The free model is rate-limited right now. Wait a moment and retry, or switch models in Settings → Connections.")
		return
	}
	if resp.StatusCode >= 400 {
		log.Printf("llm: chat upstream %d (%s): %s", resp.StatusCode, model, string(body))
		httpError(w, http.StatusBadGateway, fmt.Sprintf("LLM error (%d): %s", resp.StatusCode, string(body)))
		return
	}
	var out struct {
		Model string     `json:"model"`
		Usage *llmTokens `json:"usage"`
		Error *struct {
			Message string `json:"message"`
		} `json:"error"`
		Choices []struct {
			Message struct {
				Content   string           `json:"content"`
				Reasoning string           `json:"reasoning"`
				ToolCalls []map[string]any `json:"tool_calls"`
			} `json:"message"`
		} `json:"choices"`
	}
	if err := json.Unmarshal(body, &out); err != nil {
		httpError(w, http.StatusBadGateway, "unexpected LLM response")
		return
	}
	// one line per answered request (no content), so quota use and fallbacks are visible in the journal
	log.Printf("llm: ok model=%s ms=%d", out.Model, time.Since(started).Milliseconds())
	if out.Error != nil && out.Error.Message != "" {
		httpError(w, http.StatusBadGateway, "LLM error: "+out.Error.Message)
		return
	}
	if len(out.Choices) == 0 {
		httpError(w, http.StatusBadGateway, "empty LLM choices")
		return
	}
	reasoning := strings.TrimSpace(out.Choices[0].Message.Reasoning)
	content := out.Choices[0].Message.Content
	toolCalls := out.Choices[0].Message.ToolCalls
	answered := model
	if out.Model != "" {
		answered = out.Model
	}
	if notice == "" && smallPaidModel(requested) && !strings.HasPrefix(answered, requested) {
		notice = requested + " was unavailable, so " + answered + " answered."
	}
	res := map[string]any{
		"content":        content,
		"reasoning":      reasoning,
		"model":          answered,
		"context_window": ctxLen,
	}
	if len(toolCalls) > 0 {
		res["tool_calls"] = toolCalls
	}
	if notice != "" {
		res["notice"] = notice
	}
	if u := out.Usage; u != nil {
		window, _ := pricingTierCtxCap(baseURL, answered, ctxLen, isCloudLLM(baseURL))
		row := UsageRow{At: s.now().Unix(), Model: answered, Purpose: in.Purpose, PromptTokens: u.Prompt,
			CompletionTokens: u.Completion, ReasoningTokens: u.CompletionDetails.Reasoning, CachedTokens: u.PromptDetails.Cached,
			Cost: u.Cost, ContextWindow: window}
		if err := s.store.RecordUsage(row); err != nil {
			log.Printf("llm: could not record usage: %v", err)
		}
		res["usage"] = row
	}
	writeJSON(w, http.StatusOK, res)
}

// ------------------------------------------------------------------ research milestones & competition coach (MCP)

type researchArgs struct {
	Action      string   `json:"action"` // add | list | complete
	TaskID      string   `json:"task_id"`
	Match       string   `json:"match"`
	Title       string   `json:"title"`
	Phase       string   `json:"phase"`
	DueAt       string   `json:"due_at"`
	EstMinutes  *float64 `json:"estimated_minutes"`
	Load        *float64 `json:"cognitive_load"`
	AddDeadline bool     `json:"add_deadline_event"`
}

func (s *Server) toolManageResearchMilestone(a researchArgs) (map[string]any, error) {
	act := strings.ToLower(strings.TrimSpace(a.Action))
	if act == "" {
		act = "list"
	}
	switch act {
	case "list":
		_, st, err := s.store.Get()
		if err != nil {
			return nil, err
		}
		milestones := []Task{}
		for _, t := range st.Tasks {
			if strings.EqualFold(t.Course, "RESEARCH") || strings.Contains(strings.ToLower(t.Title), "research") ||
				strings.Contains(strings.ToLower(t.Title), "isef") || strings.Contains(strings.ToLower(t.Title), "synopsys") {
				milestones = append(milestones, t)
			}
		}
		return map[string]any{"milestones": milestones, "count": len(milestones)}, nil
	case "complete":
		return s.toolMarkTask(a.TaskID, a.Match, "done")
	case "add":
		if strings.TrimSpace(a.Title) == "" {
			return nil, fmt.Errorf("title is required")
		}
		if a.AddDeadline {
			if len(a.DueAt) < 16 {
				return nil, fmt.Errorf("due_at (YYYY-MM-DDTHH:MM) is required when add_deadline_event is true")
			}
			if _, err := parseLocalInLoc(a.DueAt[:16], s.loc); err != nil {
				return nil, fmt.Errorf("due_at must be YYYY-MM-DDTHH:MM, got %q", a.DueAt)
			}
		}
		est := 120
		if a.EstMinutes != nil && *a.EstMinutes >= 5 && *a.EstMinutes <= 1200 {
			est = int(*a.EstMinutes + 0.5)
		}
		load := 4
		if a.Load != nil && *a.Load >= 1 && *a.Load <= 5 {
			load = int(*a.Load + 0.5)
		}
		title := a.Title
		if a.Phase != "" && !strings.Contains(strings.ToLower(title), strings.ToLower(a.Phase)) {
			title = fmt.Sprintf("[%s] %s", strings.ToUpper(a.Phase), title)
		}
		var created Task
		_, _, err := s.store.Update(func(st *State) error {
			created = Task{
				ID:            "res-" + s.newID(),
				Source:        "mcp",
				Course:        "RESEARCH",
				Title:         title,
				Category:      "project",
				TaskType:      "Project",
				DueAt:         a.DueAt,
				CognitiveLoad: load,
				LLMMinutes:    est,
				EstMinutes:    est,
				Confidence:    0.85,
				Blocks:        blocksFor(est, st.Rules.BlockMin, st.Rules.MinBlockMin),
				EstSource:     "mcp",
				Status:        "open",
			}
			st.Tasks = append(st.Tasks, created)
			if a.AddDeadline && len(a.DueAt) >= 16 {
				if dueT, err := parseLocalInLoc(a.DueAt[:16], s.loc); err == nil {
					st.Events = append(st.Events, Event{
						ID:    "ev-" + s.newID(),
						Title: "Deadline: " + title,
						Kind:  "event",
						Start: dueT.Add(-30 * time.Minute).Format(localLayout),
						End:   dueT.Format(localLayout),
					})
				}
			}
			ReplanServer(st, s.now(), s.newID, s.loc)
			return nil
		})
		if err != nil {
			return nil, err
		}
		return map[string]any{"milestone": created, "needs_replan": false, "deadline_event_created": a.AddDeadline}, nil
	default:
		return nil, fmt.Errorf("action must be add, list, or complete")
	}
}

type compWorksheet struct {
	Title   string `json:"title"`
	Minutes int    `json:"minutes"`
	Load    int    `json:"load"`
	Cat     string `json:"category"`
	Type    string `json:"task_type"`
}

type compRoadmap struct {
	Bucket      string          `json:"bucket"`
	TargetHours float64         `json:"recommended_weekly_hours"`
	Strategy    string          `json:"strategy"`
	Topics      []string        `json:"topics"`
	Research    []string        `json:"research_and_references"`
	Worksheets  []compWorksheet `json:"worksheets"`
}

func roadmapFor(goal, target string) (compRoadmap, error) {
	g := strings.ToUpper(strings.TrimSpace(goal))
	switch g {
	case "AIME":
		hrs := 8.0
		strat := "Target 8+/15: achieve near-100% accuracy on #1-#7 (speed + zero silly errors), solve 2-3 of #8-#11 consistently, and run weekly 3-hour timed AIME mocks."
		if target != "" {
			strat = fmt.Sprintf("Target score %s/15 on AIME: %s", target, strat)
		}
		return compRoadmap{
			Bucket:      "AIME",
			TargetHours: hrs,
			Strategy:    strat,
			Topics: []string{
				"Number Theory: modular arithmetic, LTE, orders, CRT, Diophantine equations",
				"Combinatorics: bijections, recursion, PIE, expected value, generating functions",
				"Geometry: cyclic quadrilaterals, power of a point, radical axis, homothety, trig bash",
				"Algebra: Vieta jumping, polynomials/roots of unity, inequalities, telescoping sums",
			},
			Research: []string{
				"AoPS AIME Past Papers (2015-2025 I & II) — #1-#11 error-log review",
				"Evan Chen handouts: Lifting the Exponent (LTE), Power of a Point, Expected Value",
				"AoPS Volume 2 & Intermediate Counting/Probability selected chapters",
				"HMMT / PUMaC Theme/Guts targeted #4-#8 difficulty sets",
			},
			Worksheets: []compWorksheet{
				{Title: "AIME 2021-2025 #1-#8 Speed & Accuracy Drill (25 problems)", Minutes: 90, Load: 4, Cat: "homework", Type: "HW"},
				{Title: "AIME Number Theory Worksheet: LTE, Orders & CRT", Minutes: 75, Load: 5, Cat: "homework", Type: "HW"},
				{Title: "AIME Combinatorics Worksheet: States, Recursion & Expected Value", Minutes: 75, Load: 5, Cat: "homework", Type: "HW"},
				{Title: "AIME Geometry Worksheet: Power of a Point & Trig Bash", Minutes: 75, Load: 5, Cat: "homework", Type: "HW"},
				{Title: "Timed 3-Hour AIME Mock Exam + Error Log", Minutes: 180, Load: 5, Cat: "test", Type: "Exam"},
			},
		}, nil
	case "USAAIO", "USAIO":
		return compRoadmap{
			Bucket:      "USAAIO",
			TargetHours: 6.0,
			Strategy:    "Qualify for USAAIO Round 2: master Round 1 math (linear algebra, matrix calculus, probability) + fast PyTorch/NumPy implementation of core ML/DL architectures under time pressure.",
			Topics: []string{
				"Math for ML: SVD/eigendecomposition, Jacobians, chain rule, Bayes, MLE/MAP, KL divergence",
				"Classical ML: logistic/ridge regression, SVM, k-means, PCA, decision trees, bias-variance",
				"Deep Learning in PyTorch: custom autograd, MLP, CNNs, LayerNorm/BatchNorm, residual blocks",
				"Sequence & Attention: scaled dot-product self-attention, causal masking, positional encodings",
			},
			Research: []string{
				"USAAIO Official Syllabus & Round 1 Past Problems / Editorials",
				"IOAI (International Olympiad in AI) Practice Tasks & Scientific/Practical Tracks",
				"Andrej Karpathy: micrograd & makemore (backprop + Transformer from scratch)",
				"Stanford CS231n / CS229 concise notes on backprop, optimization, and attention",
			},
			Worksheets: []compWorksheet{
				{Title: "USAAIO Round 1 Past Paper Timed Practice + Editorial Review", Minutes: 120, Load: 5, Cat: "test", Type: "Exam"},
				{Title: "ML Math Worksheet: Matrix Calculus, SVD & Cross-Entropy Gradients", Minutes: 60, Load: 4, Cat: "homework", Type: "HW"},
				{Title: "PyTorch Coding Drill: Custom Training Loop, CNN & Residual Block", Minutes: 90, Load: 4, Cat: "lab", Type: "Lab"},
				{Title: "Transformer Self-Attention & Causal Masking From-Scratch Worksheet", Minutes: 90, Load: 5, Cat: "lab", Type: "Lab"},
			},
		}, nil
	case "RESEARCH", "ISEF", "SYNOPSYS":
		return compRoadmap{
			Bucket:      "RESEARCH",
			TargetHours: 6.0,
			Strategy:    "Execute a competition-grade research project (ISEF / Synopsys): lock down a crisp hypothesis, reproducible baseline, rigorous ablations, and clear visual storytelling.",
			Topics: []string{
				"Literature review & gap table (arXiv / PubMed / OpenAlex)",
				"Reproducible baseline + evaluation metrics",
				"Ablation study, statistical significance & error analysis",
				"Abstract, 12-page paper / quad chart & 5-minute judge pitch",
			},
			Research: []string{
				"arXiv / Semantic Scholar / OpenAlex: 10-paper synthesis matrix on core method",
				"ISEF / Synopsys Judging Rubric: novelty, engineering/scientific rigor, validation",
			},
			Worksheets: []compWorksheet{
				{Title: "[LITERATURE] 10-Paper Synthesis Matrix & Research Gap", Minutes: 90, Load: 4, Cat: "project", Type: "Project"},
				{Title: "[EXPERIMENT] Reproducible Baseline & Metric Harness", Minutes: 120, Load: 5, Cat: "project", Type: "Project"},
				{Title: "[ANALYSIS] Ablation Study & Error Analysis Tables", Minutes: 90, Load: 5, Cat: "project", Type: "Project"},
				{Title: "[PAPER] Abstract + Methods & Results Draft", Minutes: 120, Load: 4, Cat: "project", Type: "Project"},
			},
		}, nil
	case "ACT":
		return compRoadmap{
			Bucket:      "ACT",
			TargetHours: 4.0,
			Strategy:    "Maximize ACT composite with timed section pacing (English 45m/75q, Math 60m/60q, Reading 35m/40q, Science 35m/40q) and strict mistake-pattern tagging.",
			Topics:      []string{"English grammar/rhetoric", "Math #45-#60 pacing", "Reading passage mapping", "Science data/conflicting-viewpoints"},
			Research:    []string{"Official ACT Prep Guide (TIR released exams)", "Erica Meltzer English/Reading rules"},
			Worksheets: []compWorksheet{
				{Title: "ACT Timed Math + Science Double Section Drill", Minutes: 95, Load: 4, Cat: "quiz", Type: "Quiz"},
				{Title: "ACT English & Reading Error-Log Review", Minutes: 50, Load: 3, Cat: "homework", Type: "HW"},
			},
		}, nil
	case "PHYSICS":
		return compRoadmap{
			Bucket:      "PHYSICS",
			TargetHours: 4.0,
			Strategy:    "Build F=ma / AP Physics C Mechanics mastery through free-body diagrams, conservation laws, rotational dynamics, and calculus-based derivations.",
			Topics:      []string{"Rotational inertia & angular momentum", "Oscillations & gravitation", "Non-inertial frames & energy methods"},
			Research:    []string{"AAPT F=ma Past Exams (2015-2025)", "Morin 'Introduction to Classical Mechanics' selected problems"},
			Worksheets: []compWorksheet{
				{Title: "F=ma Past Exam 25-Problem Timed Set (75 min) + Solutions", Minutes: 90, Load: 5, Cat: "quiz", Type: "Quiz"},
				{Title: "Rotational Dynamics & Torque Derivation Worksheet", Minutes: 60, Load: 4, Cat: "homework", Type: "HW"},
			},
		}, nil
	default:
		return compRoadmap{}, fmt.Errorf("unknown goal %q (supported: AIME, USAAIO, RESEARCH, ACT, PHYSICS)", goal)
	}
}

func (s *Server) toolPlanCompetitionGoal(goal, target, deadline string, assign bool) (map[string]any, error) {
	rm, err := roadmapFor(goal, target)
	if err != nil {
		return nil, err
	}
	created := []Task{}
	if assign {
		now := s.now()
		_, _, err = s.store.Update(func(st *State) error {
			b := st.bucket(rm.Bucket)
			if b == nil {
				return fmt.Errorf("unknown bucket %q", rm.Bucket)
			}
			if b.TargetHours < rm.TargetHours {
				b.TargetHours = rm.TargetHours
			}
			existing := map[string]bool{}
			for _, t := range st.Tasks {
				if t.Status == "open" {
					existing[strings.ToLower(t.Title)] = true
				}
			}
			deadlineDay := time.Time{}
			if deadline != "" && len(deadline) >= 10 {
				if d, err := parseDateInLoc(deadline[:10], s.loc); err == nil {
					deadlineDay = d
				}
			}
			for i, w := range rm.Worksheets {
				if existing[strings.ToLower(w.Title)] {
					continue
				}
				due := now.AddDate(0, 0, (i+1)*2).Format("2006-01-02") + "T21:00"
				if !deadlineDay.IsZero() {
					// Stagger backwards from the deadline instead of stacking every
					// worksheet on the same day at 21:00.
					due = deadlineDay.AddDate(0, 0, -(len(rm.Worksheets)-i)).Format("2006-01-02") + "T21:00"
				}
				t := Task{
					ID:            "goal-" + s.newID(),
					Source:        "mcp",
					Course:        rm.Bucket,
					Title:         w.Title,
					Category:      w.Cat,
					TaskType:      w.Type,
					DueAt:         due,
					CognitiveLoad: w.Load,
					LLMMinutes:    w.Minutes,
					EstMinutes:    w.Minutes,
					Confidence:    0.85,
					Blocks:        blocksFor(w.Minutes, st.Rules.BlockMin, st.Rules.MinBlockMin),
					EstSource:     "mcp",
					Status:        "open",
				}
				st.Tasks = append(st.Tasks, t)
				created = append(created, t)
			}
			ReplanServer(st, s.now(), s.newID, s.loc)
			return nil
		})
		if err != nil {
			return nil, err
		}
	}
	return map[string]any{
		"roadmap":        rm,
		"assigned_tasks": created,
		"needs_replan":   false,
	}, nil
}

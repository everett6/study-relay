package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	maxBrowserBodyBytes    = 128 << 10
	maxBrowserDeltaSec     = 14400
	maxBrowserDailyDomSec  = 86400
	maxBrowserDomainsDay   = 80
	maxBrowserBypassesDay  = 20
	maxBypassReasonLen     = 120
	maxConfigDomainEntries = 200
	browserUsageRetainDays = 30
)

// BrowserFocusConfig holds the synced focus-guard rules shared across the web app and browser extensions.
type BrowserFocusConfig struct {
	Mode            string   `json:"mode"` // study_blocks | strict_study | always | off
	Blocklist       []string `json:"blocklist"`
	Allowlist       []string `json:"allowlist"`
	BlockYTShorts   bool     `json:"block_yt_shorts"`
	BlockYouTubeAll bool     `json:"block_youtube_all"`
	UpdatedAt       string   `json:"updated_at"`
}

// DomainUsageStat stores aggregated daily time, visits, and block counts for a single domain.
type DomainUsageStat struct {
	Category string `json:"category"` // study | research | reference | distraction | neutral
	Seconds  int    `json:"seconds"`
	Visits   int    `json:"visits"`
	Blocked  int    `json:"blocked"`
}

// BrowserBypassLog records a temporary study-use bypass granted on a blocked domain.
type BrowserBypassLog struct {
	At      string `json:"at"`
	Domain  string `json:"domain"`
	Reason  string `json:"reason"`
	Min     int    `json:"min"`
	Browser string `json:"browser,omitempty"`
}

// BrowserUsageDay stores domain-level and hourly focus telemetry for one YYYY-MM-DD calendar day.
type BrowserUsageDay struct {
	Date            string                     `json:"date"`
	ByDomain        map[string]DomainUsageStat `json:"by_domain"`
	HourlyStudySec  map[string]int             `json:"hourly_study_sec,omitempty"`
	HourlyDistSec   map[string]int             `json:"hourly_dist_sec,omitempty"`
	BlockedAttempts int                        `json:"blocked_attempts"`
	Bypasses        int                        `json:"bypasses"`
	BypassLogs      []BrowserBypassLog         `json:"bypass_logs,omitempty"`
}

// BrowserUsage is persisted in State to sync focus guard config and 30 days of domain-only usage.
type BrowserUsage struct {
	Config BrowserFocusConfig         `json:"config"`
	Days   map[string]BrowserUsageDay `json:"days"`
}

// DomainInsightItem summarizes weekly time (and block count) for a top domain.
type DomainInsightItem struct {
	Domain   string `json:"domain"`
	Minutes  int    `json:"minutes"`
	Category string `json:"category,omitempty"`
	Blocked  int    `json:"blocked,omitempty"`
}

// BrowserInsights holds computed today and trailing-7-day website focus metrics.
type BrowserInsights struct {
	TodayStudyMin         int                 `json:"today_study_min"`
	TodayDistractionMin   int                 `json:"today_distraction_min"`
	TodayNeutralMin       int                 `json:"today_neutral_min"`
	TodayFocusScore       *int                `json:"today_focus_score"`
	WeekStudyMin          int                 `json:"week_study_min"`
	WeekDistractionMin    int                 `json:"week_distraction_min"`
	WeekFocusScore        *int                `json:"week_focus_score"`
	BlockedToday          int                 `json:"blocked_today"`
	BlockedWeek           int                 `json:"blocked_week"`
	BypassesToday         int                 `json:"bypasses_today"`
	BypassesWeek          int                 `json:"bypasses_week"`
	TopStudyDomains       []DomainInsightItem `json:"top_study_domains"`
	TopDistractionDomains []DomainInsightItem `json:"top_distraction_domains"`
	PeakFocusHours        []int               `json:"peak_focus_hours"`
	PeakDistractionHours  []int               `json:"peak_distraction_hours"`
	HourlyStudyMin        []int               `json:"hourly_study_min"`
	HourlyDistractionMin  []int               `json:"hourly_distraction_min"`
	Insights              []string            `json:"insights"`
}

func defaultBrowserFocusConfig() BrowserFocusConfig {
	return BrowserFocusConfig{
		Mode:          "study_blocks",
		Blocklist:     []string{},
		Allowlist:     []string{},
		BlockYTShorts: true,
	}
}

func isValidFocusMode(mode string) bool {
	switch mode {
	case "study_blocks", "strict_study", "always", "off":
		return true
	default:
		return false
	}
}

func sanitizeDomainCategory(cat string) string {
	switch strings.ToLower(strings.TrimSpace(cat)) {
	case "study", "research", "reference", "distraction", "neutral":
		return strings.ToLower(strings.TrimSpace(cat))
	default:
		return "neutral"
	}
}

func isStudyCategory(cat string) bool {
	switch cat {
	case "study", "research", "reference":
		return true
	default:
		return false
	}
}

func normalizeFocusConfig(cfg BrowserFocusConfig) BrowserFocusConfig {
	if !isValidFocusMode(cfg.Mode) {
		cfg.Mode = "study_blocks"
	}
	if cfg.Blocklist == nil {
		cfg.Blocklist = []string{}
	}
	if cfg.Allowlist == nil {
		cfg.Allowlist = []string{}
	}
	return cfg
}

func normalizeBrowserUsageView(u *BrowserUsage) BrowserUsage {
	if u == nil {
		return BrowserUsage{
			Config: defaultBrowserFocusConfig(),
			Days:   map[string]BrowserUsageDay{},
		}
	}
	days := u.Days
	if days == nil {
		days = map[string]BrowserUsageDay{}
	}
	return BrowserUsage{
		Config: normalizeFocusConfig(u.Config),
		Days:   days,
	}
}

func ensureBrowserUsage(st *State) *BrowserUsage {
	if st.BrowserUsage == nil {
		st.BrowserUsage = &BrowserUsage{
			Config: defaultBrowserFocusConfig(),
			Days:   map[string]BrowserUsageDay{},
		}
	} else {
		st.BrowserUsage.Config = normalizeFocusConfig(st.BrowserUsage.Config)
		if st.BrowserUsage.Days == nil {
			st.BrowserUsage.Days = map[string]BrowserUsageDay{}
		}
	}
	return st.BrowserUsage
}

// sanitizeDomain normalizes a URL or host to a bare lowercase domain without scheme,
// credentials, port, path, query, fragment, or leading "www.". Invalid, local, IP, or
// overly long values return "".
func sanitizeDomain(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" || strings.ContainsAny(s, "\r\n\t\\") {
		return ""
	}
	lower := strings.ToLower(s)
	hasScheme := false
	if idx := strings.Index(lower, "://"); idx != -1 {
		scheme := lower[:idx]
		if scheme != "http" && scheme != "https" {
			return ""
		}
		hasScheme = true
		s = s[idx+3:]
	}
	if cut := strings.IndexAny(s, "/?#"); cut != -1 {
		s = s[:cut]
	}
	if s == "" {
		return ""
	}
	if at := strings.LastIndexByte(s, '@'); at != -1 {
		if !hasScheme {
			return ""
		}
		s = s[at+1:]
	}
	if strings.HasPrefix(s, "[") {
		return ""
	}
	if colon := strings.IndexByte(s, ':'); colon != -1 {
		port := s[colon+1:]
		if port == "" {
			return ""
		}
		for i := 0; i < len(port); i++ {
			if port[i] < '0' || port[i] > '9' {
				return ""
			}
		}
		s = s[:colon]
	}
	host := strings.ToLower(s)
	host = strings.TrimPrefix(host, "www.")
	if host == "" || len(host) > 253 {
		return ""
	}
	if host == "localhost" || strings.HasSuffix(host, ".localhost") ||
		host == "local" || strings.HasSuffix(host, ".local") {
		return ""
	}
	if net.ParseIP(host) != nil {
		return ""
	}
	if !strings.Contains(host, ".") || strings.HasPrefix(host, ".") ||
		strings.HasSuffix(host, ".") || strings.Contains(host, "..") {
		return ""
	}
	for i := 0; i < len(host); i++ {
		c := host[i]
		if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '.' || c == '-') {
			return ""
		}
	}
	return host
}

func sanitizeDomainList(items []string) []string {
	out := make([]string, 0, len(items))
	seen := make(map[string]bool, len(items))
	for _, raw := range items {
		d := sanitizeDomain(raw)
		if d == "" || seen[d] {
			continue
		}
		seen[d] = true
		out = append(out, d)
		if len(out) >= maxConfigDomainEntries {
			break
		}
	}
	return out
}

func sanitizeBrowserName(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	if s == "" {
		return ""
	}
	var b strings.Builder
	for i := 0; i < len(s) && b.Len() < 24; i++ {
		c := s[i]
		if (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_' {
			b.WriteByte(c)
		}
	}
	return b.String()
}

func truncateRunes(s string, maxLen int) string {
	s = strings.TrimSpace(s)
	if maxLen <= 0 {
		return ""
	}
	n := 0
	for i := range s {
		if n == maxLen {
			return s[:i]
		}
		n++
	}
	return s
}

func clampInt(v, lo, hi int) int {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func hasCleanOriginHost(u *url.URL) bool {
	return u.Host != "" && u.User == nil && u.Path == "" && u.RawQuery == "" && !u.ForceQuery && u.Fragment == ""
}

func isValidExtHost(host string) bool {
	if host == "" || host == "." || host == ".." || len(host) > 128 {
		return false
	}
	for i := 0; i < len(host); i++ {
		c := host[i]
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
			(c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.') {
			return false
		}
	}
	return true
}

func isExtensionSchemeOrigin(origin string) bool {
	u, err := url.Parse(origin)
	if err != nil || !hasCleanOriginHost(u) {
		return false
	}
	switch u.Scheme {
	case "chrome-extension", "moz-extension", "safari-web-extension":
		return isValidExtHost(u.Host)
	default:
		return false
	}
}

func isAllowedExtensionOrigin(origin, reqHost string, extra []string) bool {
	if origin == "" {
		return false
	}
	if isExtensionSchemeOrigin(origin) {
		return true
	}
	if slices.Contains(extra, origin) {
		return true
	}
	u, err := url.Parse(origin)
	if err != nil || !hasCleanOriginHost(u) {
		return false
	}
	return reqHost != "" && (u.Scheme == "http" || u.Scheme == "https") && u.Host == reqHost
}

func (s *Server) extCORS(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		o := r.Header.Get("Origin")
		if o != "" && isAllowedExtensionOrigin(o, r.Host, s.cfg.AllowedOrigins) {
			w.Header().Set("Access-Control-Allow-Origin", o)
			w.Header().Set("Vary", "Origin")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Relay-Token")
		}
		next(w, r)
	}
}

type extensionStatusBlock struct {
	ID          string `json:"id"`
	Title       string `json:"title"`
	Bucket      string `json:"bucket"`
	Start       string `json:"start"`
	End         string `json:"end"`
	TaskID      string `json:"task_id,omitempty"`
	RemainingMn *int   `json:"remaining_min,omitempty"`
	StartsInMin *int   `json:"starts_in_min,omitempty"`
}

type extensionStatusTask struct {
	ID           string `json:"id"`
	Course       string `json:"course"`
	Title        string `json:"title"`
	DueAt        string `json:"due_at,omitempty"`
	RemainingMin int    `json:"remaining_min"`
}

func (s *Server) extensionStatusHTTP(w http.ResponseWriter, _ *http.Request) {
	_, st, err := s.store.Get()
	if err != nil {
		httpError(w, http.StatusInternalServerError, err.Error())
		return
	}
	now := s.now()
	today := now.Format(dateLayout)

	var activeBlock *extensionStatusBlock
	var activeStart time.Time
	var nextBlock *extensionStatusBlock
	var nextStart time.Time

	doneBlocks := 0
	totalBlocks := 0
	doneBlockMin := 0

	for _, b := range st.Blocks {
		if b.DeletedAt > 0 || b.Date != today {
			continue
		}
		sT, err1 := parseLocal(b.Start, s.loc)
		eT, err2 := parseLocal(b.End, s.loc)
		if b.Status == "planned" || b.Status == "done" {
			totalBlocks++
		}
		if b.Status == "done" {
			doneBlocks++
			if err1 == nil && err2 == nil && eT.After(sT) {
				doneBlockMin += int(math.Round(eT.Sub(sT).Minutes()))
			}
			continue
		}
		if b.Status != "planned" || err1 != nil || err2 != nil || !eT.After(sT) {
			continue
		}
		if !now.Before(sT) && now.Before(eT) {
			if activeBlock == nil || sT.Before(activeStart) {
				rem := max(1, int(math.Ceil(eT.Sub(now).Minutes())))
				activeStart = sT
				activeBlock = &extensionStatusBlock{
					ID: b.ID, Title: b.Title, Bucket: b.Bucket,
					Start: b.Start, End: b.End, TaskID: b.TaskID, RemainingMn: &rem,
				}
			}
		} else if sT.After(now) {
			if nextBlock == nil || sT.Before(nextStart) {
				in := max(1, int(math.Ceil(sT.Sub(now).Minutes())))
				nextStart = sT
				nextBlock = &extensionStatusBlock{
					ID: b.ID, Title: b.Title, Bucket: b.Bucket,
					Start: b.Start, End: b.End, TaskID: b.TaskID, StartsInMin: &in,
				}
			}
		}
	}

	sessionMin := 0.0
	for _, sess := range st.Sessions {
		if strings.HasPrefix(sess.EndedAt, today) && sess.ActualMin > 0 {
			sessionMin += sess.ActualMin
		}
	}
	loggedMin := max(doneBlockMin, int(math.Round(sessionMin)))

	focus := courseGradeFocusMap(st, now)
	type scoredTask struct {
		task  extensionStatusTask
		score float64
	}
	scored := make([]scoredTask, 0, len(st.Tasks))
	for _, t := range st.Tasks {
		if t.Status != "open" || t.DeletedAt > 0 || t.WorkMode == "classwork" {
			continue
		}
		scored = append(scored, scoredTask{
			task: extensionStatusTask{
				ID: t.ID, Course: t.Course, Title: t.Title,
				DueAt: t.DueAt, RemainingMin: taskRemainingMin(t),
			},
			score: taskPriorityScore(t, st, focus, now, s.loc),
		})
	}
	sort.SliceStable(scored, func(i, j int) bool {
		return scored[i].score > scored[j].score
	})
	topTasks := make([]extensionStatusTask, 0, 3)
	for i := 0; i < len(scored) && i < 3; i++ {
		topTasks = append(topTasks, scored[i].task)
	}

	cfg := defaultBrowserFocusConfig()
	if st.BrowserUsage != nil {
		cfg = normalizeFocusConfig(st.BrowserUsage.Config)
	}

	activeSubtimer := ""
	if st.Timer.ActiveSubtimerID != "" {
		for _, sub := range st.Timer.Subtimers {
			if sub.ID == st.Timer.ActiveSubtimerID {
				activeSubtimer = sub.Label
				break
			}
		}
	}
	if activeSubtimer == "" {
		for _, sub := range st.Timer.Subtimers {
			if sub.State == "running" {
				activeSubtimer = sub.Label
				break
			}
		}
	}

	resp := map[string]any{
		"server_time":  now.Format(localLayout),
		"active_block": activeBlock,
		"next_block":   nextBlock,
		"timer":        st.Timer,
		"should_focus": st.Timer.State == "running" || activeBlock != nil,
		"top_tasks":    topTasks,
		"today_progress": map[string]int{
			"done_blocks":  doneBlocks,
			"total_blocks": totalBlocks,
			"logged_min":   loggedMin,
		},
		"focus_config": cfg,
		"insights":     ComputeBrowserInsights(st.BrowserUsage, now),
	}
	if activeSubtimer != "" {
		resp["active_subtimer"] = activeSubtimer
	}
	writeJSON(w, http.StatusOK, resp)
}

func isBrowserConfigOlder(inAt, exAt string) bool {
	exAt = strings.TrimSpace(exAt)
	if exAt == "" {
		return false
	}
	inAt = strings.TrimSpace(inAt)
	if inAt == "" {
		return true
	}
	inT, err1 := time.Parse(time.RFC3339Nano, inAt)
	exT, err2 := time.Parse(time.RFC3339Nano, exAt)
	if err1 == nil && err2 == nil {
		return inT.Before(exT)
	}
	return inAt < exAt
}

func browserDayWeight(d BrowserUsageDay) int {
	total := d.BlockedAttempts + d.Bypasses + len(d.BypassLogs) + len(d.ByDomain)
	for _, stat := range d.ByDomain {
		total += stat.Seconds + stat.Visits + stat.Blocked
	}
	return total
}

// mergeBrowserUsageDayAdditive additively merges two reports of the same day
// (per-domain seconds/visits/blocked, hourly buckets, blocked/bypass counts,
// bypass logs) so two browsers reporting one day both keep their data (#11).
// Category: prefer a non-neutral category from either side.
func mergeBrowserUsageDayAdditive(exDay, inDay BrowserUsageDay) BrowserUsageDay {
	out := exDay
	out.ByDomain = make(map[string]DomainUsageStat, len(exDay.ByDomain)+len(inDay.ByDomain))
	for d, st := range exDay.ByDomain {
		out.ByDomain[d] = st
	}
	for d, st := range inDay.ByDomain {
		cur := out.ByDomain[d]
		if cur.Category == "" || cur.Category == "neutral" {
			cur.Category = st.Category
		}
		cur.Seconds = clampInt(cur.Seconds+st.Seconds, 0, maxBrowserDailyDomSec)
		cur.Visits = clampInt(cur.Visits+st.Visits, 0, maxBrowserDailyDomSec)
		cur.Blocked = clampInt(cur.Blocked+st.Blocked, 0, maxBrowserDailyDomSec)
		out.ByDomain[d] = cur
	}
	out.HourlyStudySec = mergeHourlySec(cloneHourly(exDay.HourlyStudySec), inDay.HourlyStudySec)
	out.HourlyDistSec = mergeHourlySec(cloneHourly(exDay.HourlyDistSec), inDay.HourlyDistSec)
	out.BlockedAttempts = clampInt(exDay.BlockedAttempts+inDay.BlockedAttempts, 0, maxBrowserDailyDomSec)
	out.Bypasses = clampInt(exDay.Bypasses+inDay.Bypasses, 0, maxBrowserDailyDomSec)
	// Bypass logs: union, de-duplicated on (at, domain, reason), newest last, capped.
	seen := map[string]bool{}
	logs := []BrowserBypassLog{}
	for _, lg := range append(append([]BrowserBypassLog{}, exDay.BypassLogs...), inDay.BypassLogs...) {
		k := lg.At + "|" + lg.Domain + "|" + lg.Reason
		if seen[k] {
			continue
		}
		seen[k] = true
		logs = append(logs, lg)
	}
	if len(logs) > maxBrowserBypassesDay {
		logs = logs[len(logs)-maxBrowserBypassesDay:]
	}
	out.BypassLogs = logs
	trimDayDomains(&out, maxBrowserDomainsDay)
	return out
}

func cloneHourly(m map[string]int) map[string]int {
	if m == nil {
		return nil
	}
	out := make(map[string]int, len(m))
	for k, v := range m {
		out[k] = v
	}
	return out
}

func mergeBrowserUsage(incoming, existing *BrowserUsage) *BrowserUsage {
	if existing == nil {
		return incoming
	}
	if incoming == nil {
		return existing
	}
	cfg := incoming.Config
	staleIncoming := isBrowserConfigOlder(incoming.Config.UpdatedAt, existing.Config.UpdatedAt)
	if staleIncoming {
		cfg = existing.Config
	}
	days := make(map[string]BrowserUsageDay, len(existing.Days)+len(incoming.Days))
	for k, exDay := range existing.Days {
		days[k] = exDay
	}
	for k, inDay := range incoming.Days {
		if staleIncoming {
			// A stale-config snapshot is an old copy of the same usage, not a
			// second device's deltas: keep the server day (no additive double-count).
			continue
		}
		if exDay, ok := days[k]; !ok {
			days[k] = inDay
		} else if browserDayWeight(inDay) == 0 || browserDayWeight(exDay) == 0 {
			// One side is empty for this day: take the other side wholesale.
			if browserDayWeight(inDay) > browserDayWeight(exDay) {
				days[k] = inDay
			}
		} else {
			days[k] = mergeBrowserUsageDayAdditive(exDay, inDay)
		}
	}
	return &BrowserUsage{
		Config: cfg,
		Days:   days,
	}
}

func (s *Server) getBrowserUsageHTTP(w http.ResponseWriter, _ *http.Request) {
	_, st, err := s.store.Get()
	if err != nil {
		httpError(w, http.StatusInternalServerError, err.Error())
		return
	}
	now := s.now()
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":       true,
		"usage":    normalizeBrowserUsageView(st.BrowserUsage),
		"insights": ComputeBrowserInsights(st.BrowserUsage, now),
	})
}

type browserUsagePost struct {
	IdempotencyKey  string                     `json:"idempotency_key"`
	Browser         string                     `json:"browser"`
	Date            string                     `json:"date"`
	Deltas          map[string]DomainUsageStat `json:"deltas"`
	HourlyStudySec  map[string]int             `json:"hourly_study_sec"`
	HourlyDistSec   map[string]int             `json:"hourly_dist_sec"`
	BlockedAttempts int                        `json:"blocked_attempts"`
	Bypasses        int                        `json:"bypasses"`
	BypassLogs      []BrowserBypassLog         `json:"bypass_logs"`
	Config          *BrowserFocusConfig        `json:"config"`
}

func mergeHourlySec(dst, src map[string]int) map[string]int {
	if len(src) == 0 {
		return dst
	}
	if dst == nil {
		dst = map[string]int{}
	}
	for k, v := range src {
		h, err := strconv.Atoi(strings.TrimSpace(k))
		if err != nil || h < 0 || h > 23 {
			continue
		}
		delta := clampInt(v, 0, maxBrowserDeltaSec)
		if delta == 0 {
			continue
		}
		hk := strconv.Itoa(h)
		dst[hk] = clampInt(dst[hk]+delta, 0, maxBrowserDailyDomSec)
	}
	return dst
}

func trimDayDomains(day *BrowserUsageDay, limit int) {
	if len(day.ByDomain) <= limit {
		return
	}
	type entry struct {
		domain string
		stat   DomainUsageStat
	}
	list := make([]entry, 0, len(day.ByDomain))
	for d, st := range day.ByDomain {
		list = append(list, entry{d, st})
	}
	sort.Slice(list, func(i, j int) bool {
		if list[i].stat.Seconds != list[j].stat.Seconds {
			return list[i].stat.Seconds > list[j].stat.Seconds
		}
		if list[i].stat.Blocked != list[j].stat.Blocked {
			return list[i].stat.Blocked > list[j].stat.Blocked
		}
		if list[i].stat.Visits != list[j].stat.Visits {
			return list[i].stat.Visits > list[j].stat.Visits
		}
		return list[i].domain < list[j].domain
	})
	trimmed := make(map[string]DomainUsageStat, limit)
	for i := 0; i < limit; i++ {
		trimmed[list[i].domain] = list[i].stat
	}
	day.ByDomain = trimmed
}

func pruneBrowserUsageDays(days map[string]BrowserUsageDay, now time.Time) {
	cutoff := now.AddDate(0, 0, -browserUsageRetainDays).Format(dateLayout)
	future := now.AddDate(0, 0, 2).Format(dateLayout) // tolerate 1-day clock skew, drop far-future
	for k := range days {
		if _, err := time.Parse(dateLayout, k); err != nil || k < cutoff || k > future {
			delete(days, k)
		}
	}
}

func (s *Server) postBrowserUsageHTTP(w http.ResponseWriter, r *http.Request) {
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxBrowserBodyBytes+1))
	if err != nil {
		httpError(w, http.StatusBadRequest, "failed to read body")
		return
	}
	if len(raw) > maxBrowserBodyBytes {
		httpError(w, http.StatusRequestEntityTooLarge, "request body too large")
		return
	}
	var body browserUsagePost
	if err := json.Unmarshal(raw, &body); err != nil {
		httpError(w, http.StatusBadRequest, "invalid json")
		return
	}
	now := s.now()
	dateStr := strings.TrimSpace(body.Date)
	if dateStr == "" {
		dateStr = now.Format(dateLayout)
	} else if _, err := time.ParseInLocation(dateLayout, dateStr, s.loc); err != nil {
		httpError(w, http.StatusBadRequest, "date must be YYYY-MM-DD")
		return
	}
	if dateStr > now.AddDate(0, 0, 2).Format(dateLayout) {
		httpError(w, http.StatusBadRequest, "date is too far in the future")
		return
	}
	// Idempotency (#541): duplicate retries of the same batch must not double-count.
	// The dedupe scope includes a hash of the payload (date + deltas + config):
	// one batch key legitimately spans several per-date POSTs (and a config-only
	// POST), so keying on the bare batch key would silently drop day-2..N.
	// Identical retries hash identically and dedupe; distinct payloads apply.
	idemKey := strings.TrimSpace(body.IdempotencyKey)
	if idemKey == "" {
		idemKey = strings.TrimSpace(r.Header.Get("X-Idempotency-Key"))
	}
	idemScope := ""
	idemCommitted := false
	if idemKey != "" {
		idemScope = idemKey + "|" + browserUsagePayloadHash(dateStr, &body)
		// Atomic claim under the lock: concurrent retries cannot both pass.
		if !s.claimBrowserIdempotency(idemScope) {
			_, cur, gerr := s.store.Get()
			if gerr != nil {
				httpError(w, http.StatusInternalServerError, gerr.Error())
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{
				"ok": true, "duplicate": true,
				"insights": ComputeBrowserInsights(cur.BrowserUsage, now),
				"config":   normalizeBrowserUsageView(cur.BrowserUsage).Config,
			})
			return
		}
		defer func() {
			if !idemCommitted {
				s.unclaimBrowserIdempotency(idemScope)
			}
		}()
	}
	if body.Config != nil && !isValidFocusMode(body.Config.Mode) {
		httpError(w, http.StatusBadRequest, "invalid focus mode")
		return
	}
	browser := sanitizeBrowserName(body.Browser)

	_, updated, err := s.store.Update(func(st *State) error {
		bu := ensureBrowserUsage(st)
		if body.Config != nil && !isBrowserConfigOlder(body.Config.UpdatedAt, bu.Config.UpdatedAt) {
			// LWW on the client's own timestamp (#12): a stale device must not
			// overwrite newer settings, and the winner's stamp is preserved
			// (falling back to server time only when the client sent none).
			stamp := strings.TrimSpace(body.Config.UpdatedAt)
			if stamp == "" {
				stamp = now.Format(time.RFC3339)
			}
			bu.Config = BrowserFocusConfig{
				Mode:            body.Config.Mode,
				Blocklist:       sanitizeDomainList(body.Config.Blocklist),
				Allowlist:       sanitizeDomainList(body.Config.Allowlist),
				BlockYTShorts:   body.Config.BlockYTShorts,
				BlockYouTubeAll: body.Config.BlockYouTubeAll,
				UpdatedAt:       stamp,
			}
		}

		hasDayUpdate := len(body.Deltas) > 0 || len(body.HourlyStudySec) > 0 || len(body.HourlyDistSec) > 0 ||
			body.BlockedAttempts > 0 || body.Bypasses > 0 || len(body.BypassLogs) > 0
		if hasDayUpdate {
			day, ok := bu.Days[dateStr]
			if !ok {
				day = BrowserUsageDay{Date: dateStr, ByDomain: map[string]DomainUsageStat{}}
			}
			day.Date = dateStr
			if day.ByDomain == nil {
				day.ByDomain = map[string]DomainUsageStat{}
			}
			for rawDom, delta := range body.Deltas {
				dom := sanitizeDomain(rawDom)
				if dom == "" {
					continue
				}
				sec := clampInt(delta.Seconds, 0, maxBrowserDeltaSec)
				vis := clampInt(delta.Visits, 0, maxBrowserDeltaSec)
				blk := clampInt(delta.Blocked, 0, maxBrowserDeltaSec)
				if sec == 0 && vis == 0 && blk == 0 {
					continue
				}
				cur := day.ByDomain[dom]
				if strings.TrimSpace(delta.Category) != "" {
					cur.Category = sanitizeDomainCategory(delta.Category)
				} else if cur.Category == "" {
					cur.Category = "neutral"
				}
				cur.Seconds = clampInt(cur.Seconds+sec, 0, maxBrowserDailyDomSec)
				cur.Visits = clampInt(cur.Visits+vis, 0, maxBrowserDailyDomSec)
				cur.Blocked = clampInt(cur.Blocked+blk, 0, maxBrowserDailyDomSec)
				day.ByDomain[dom] = cur
			}
			trimDayDomains(&day, maxBrowserDomainsDay)
			day.HourlyStudySec = mergeHourlySec(day.HourlyStudySec, body.HourlyStudySec)
			day.HourlyDistSec = mergeHourlySec(day.HourlyDistSec, body.HourlyDistSec)
			day.BlockedAttempts = clampInt(day.BlockedAttempts+clampInt(body.BlockedAttempts, 0, maxBrowserDailyDomSec), 0, maxBrowserDailyDomSec)
			day.Bypasses = clampInt(day.Bypasses+clampInt(body.Bypasses, 0, maxBrowserDailyDomSec), 0, maxBrowserDailyDomSec)
			for _, bl := range body.BypassLogs {
				dom := sanitizeDomain(bl.Domain)
				if dom == "" {
					continue
				}
				at := strings.TrimSpace(bl.At)
				if at == "" {
					at = now.Format(localLayout)
				} else if len(at) > 32 {
					at = truncateRunes(at, 32)
				}
				br := sanitizeBrowserName(bl.Browser)
				if br == "" {
					br = browser
				}
				day.BypassLogs = append(day.BypassLogs, BrowserBypassLog{
					At:      at,
					Domain:  dom,
					Reason:  truncateRunes(bl.Reason, maxBypassReasonLen),
					Min:     clampInt(bl.Min, 0, 1440),
					Browser: br,
				})
			}
			if len(day.BypassLogs) > maxBrowserBypassesDay {
				day.BypassLogs = day.BypassLogs[len(day.BypassLogs)-maxBrowserBypassesDay:]
			}
			bu.Days[dateStr] = day
		}

		pruneBrowserUsageDays(bu.Days, now)
		st.Meta.UpdatedBy = "extension"
		st.Meta.UpdatedAt = now.Format(localLayout)
		return nil
	})
	if err != nil {
		httpError(w, http.StatusInternalServerError, err.Error())
		return
	}
	idemCommitted = true

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":       true,
		"insights": ComputeBrowserInsights(updated.BrowserUsage, now),
		"config":   updated.BrowserUsage.Config,
	})
}

func focusScorePtr(studySec, distSec int) *int {
	total := studySec + distSec
	if total <= 0 {
		return nil
	}
	score := int(math.Round(100.0 * float64(studySec) / float64(total)))
	return &score
}

func topPeakHours(hourlySec []int, limit int) []int {
	type hr struct {
		h, sec int
	}
	var nonZero []hr
	for h, sec := range hourlySec {
		if sec > 0 {
			nonZero = append(nonZero, hr{h, sec})
		}
	}
	sort.Slice(nonZero, func(i, j int) bool {
		if nonZero[i].sec != nonZero[j].sec {
			return nonZero[i].sec > nonZero[j].sec
		}
		return nonZero[i].h < nonZero[j].h
	})
	if len(nonZero) > limit {
		nonZero = nonZero[:limit]
	}
	out := make([]int, 0, len(nonZero))
	for _, x := range nonZero {
		out = append(out, x.h)
	}
	return out
}

// ComputeBrowserInsights aggregates today's and trailing-7-day website focus metrics.
func ComputeBrowserInsights(u *BrowserUsage, now time.Time) BrowserInsights {
	out := BrowserInsights{
		TopStudyDomains:       []DomainInsightItem{},
		TopDistractionDomains: []DomainInsightItem{},
		PeakFocusHours:        []int{},
		PeakDistractionHours:  []int{},
		HourlyStudyMin:        make([]int, 24),
		HourlyDistractionMin:  make([]int, 24),
		Insights:              []string{},
	}
	if u == nil || len(u.Days) == 0 {
		return out
	}

	todayStr := now.Format(dateLayout)
	var todayStudySec, todayDistSec, todayNeutralSec int
	var weekStudySec, weekDistSec int

	type domAgg struct {
		sec     int
		blocked int
		cat     string
	}
	studyDoms := map[string]*domAgg{}
	distDoms := map[string]*domAgg{}
	hourlyStudySec := make([]int, 24)
	hourlyDistSec := make([]int, 24)

	for i := 0; i < 7; i++ {
		ds := now.AddDate(0, 0, -i).Format(dateLayout)
		day, ok := u.Days[ds]
		if !ok {
			continue
		}
		isToday := ds == todayStr
		if isToday {
			out.BlockedToday += max(0, day.BlockedAttempts)
			out.BypassesToday += max(0, day.Bypasses)
		}
		out.BlockedWeek += max(0, day.BlockedAttempts)
		out.BypassesWeek += max(0, day.Bypasses)

		for dom, st := range day.ByDomain {
			sec := max(0, st.Seconds)
			blk := max(0, st.Blocked)
			cat := sanitizeDomainCategory(st.Category)
			switch {
			case isStudyCategory(cat):
				weekStudySec += sec
				if isToday {
					todayStudySec += sec
				}
				if agg := studyDoms[dom]; agg != nil {
					agg.sec += sec
					agg.blocked += blk
					agg.cat = cat
				} else {
					studyDoms[dom] = &domAgg{sec: sec, blocked: blk, cat: cat}
				}
			case cat == "distraction":
				weekDistSec += sec
				if isToday {
					todayDistSec += sec
				}
				if agg := distDoms[dom]; agg != nil {
					agg.sec += sec
					agg.blocked += blk
					agg.cat = cat
				} else {
					distDoms[dom] = &domAgg{sec: sec, blocked: blk, cat: cat}
				}
			default:
				if isToday {
					todayNeutralSec += sec
				}
			}
		}

		for k, v := range day.HourlyStudySec {
			if h, err := strconv.Atoi(k); err == nil && h >= 0 && h < 24 && v > 0 {
				hourlyStudySec[h] += v
			}
		}
		for k, v := range day.HourlyDistSec {
			if h, err := strconv.Atoi(k); err == nil && h >= 0 && h < 24 && v > 0 {
				hourlyDistSec[h] += v
			}
		}
	}

	out.TodayStudyMin = int(math.Round(float64(todayStudySec) / 60.0))
	out.TodayDistractionMin = int(math.Round(float64(todayDistSec) / 60.0))
	out.TodayNeutralMin = int(math.Round(float64(todayNeutralSec) / 60.0))
	out.TodayFocusScore = focusScorePtr(todayStudySec, todayDistSec)

	out.WeekStudyMin = int(math.Round(float64(weekStudySec) / 60.0))
	out.WeekDistractionMin = int(math.Round(float64(weekDistSec) / 60.0))
	out.WeekFocusScore = focusScorePtr(weekStudySec, weekDistSec)

	for h := 0; h < 24; h++ {
		out.HourlyStudyMin[h] = int(math.Round(float64(hourlyStudySec[h]) / 60.0))
		out.HourlyDistractionMin[h] = int(math.Round(float64(hourlyDistSec[h]) / 60.0))
	}
	out.PeakFocusHours = topPeakHours(hourlyStudySec, 3)
	out.PeakDistractionHours = topPeakHours(hourlyDistSec, 3)

	buildTop := func(m map[string]*domAgg, includeZeroBlocked bool) []DomainInsightItem {
		type row struct {
			dom string
			agg *domAgg
		}
		rows := make([]row, 0, len(m))
		for d, a := range m {
			if a.sec > 0 || (includeZeroBlocked && a.blocked > 0) {
				rows = append(rows, row{d, a})
			}
		}
		sort.Slice(rows, func(i, j int) bool {
			if rows[i].agg.sec != rows[j].agg.sec {
				return rows[i].agg.sec > rows[j].agg.sec
			}
			if rows[i].agg.blocked != rows[j].agg.blocked {
				return rows[i].agg.blocked > rows[j].agg.blocked
			}
			return rows[i].dom < rows[j].dom
		})
		if len(rows) > 5 {
			rows = rows[:5]
		}
		items := make([]DomainInsightItem, 0, len(rows))
		for _, r := range rows {
			items = append(items, DomainInsightItem{
				Domain:   r.dom,
				Minutes:  int(math.Round(float64(r.agg.sec) / 60.0)),
				Category: r.agg.cat,
				Blocked:  r.agg.blocked,
			})
		}
		return items
	}
	out.TopStudyDomains = buildTop(studyDoms, false)
	out.TopDistractionDomains = buildTop(distDoms, true)

	if out.WeekFocusScore != nil {
		sc := *out.WeekFocusScore
		switch {
		case sc >= 85:
			out.Insights = append(out.Insights, fmt.Sprintf("Strong 7-day focus score (%d%%) with %dm of study & research.", sc, out.WeekStudyMin))
		case sc >= 65:
			out.Insights = append(out.Insights, fmt.Sprintf("7-day focus score is %d%% (%dm study vs %dm distraction).", sc, out.WeekStudyMin, out.WeekDistractionMin))
		default:
			out.Insights = append(out.Insights, fmt.Sprintf("Distractions took %dm vs %dm study this week (%d%% focus) — try Strict Study mode during blocks.", out.WeekDistractionMin, out.WeekStudyMin, sc))
		}
	}
	if len(out.TopDistractionDomains) > 0 && out.TopDistractionDomains[0].Minutes > 0 {
		top := out.TopDistractionDomains[0]
		out.Insights = append(out.Insights, fmt.Sprintf("Top distraction site: %s (%dm this week).", top.Domain, top.Minutes))
	}
	if len(out.PeakDistractionHours) > 0 {
		out.Insights = append(out.Insights, fmt.Sprintf("Peak distraction hour: %02d:00 — guard this window with active blocks.", out.PeakDistractionHours[0]))
	} else if len(out.PeakFocusHours) > 0 {
		out.Insights = append(out.Insights, fmt.Sprintf("Peak deep-focus hour: %02d:00.", out.PeakFocusHours[0]))
	}
	if out.BlockedWeek > 0 {
		if out.BypassesWeek > 0 {
			out.Insights = append(out.Insights, fmt.Sprintf("Focus guard blocked %d visits this week (%d bypassed).", out.BlockedWeek, out.BypassesWeek))
		} else {
			out.Insights = append(out.Insights, fmt.Sprintf("Focus guard blocked %d distraction visits this week with 0 bypasses.", out.BlockedWeek))
		}
	}
	if len(out.Insights) > 4 {
		out.Insights = out.Insights[:4]
	}
	return out
}

// Bounded recent idempotency keys for pushBrowserUsage retries (#541).
// claimBrowserIdempotency atomically marks a scoped key seen; it returns
// false when the key was already claimed (duplicate retry). On failure the
// caller unclaims so a legitimate retry can still apply.
func (s *Server) claimBrowserIdempotency(key string) bool {
	s.browserIdemMu.Lock()
	defer s.browserIdemMu.Unlock()
	if s.browserIdem == nil {
		s.browserIdem = map[string]bool{}
	}
	if s.browserIdem[key] {
		return false
	}
	for len(s.browserIdem) >= 256 {
		for k := range s.browserIdem {
			delete(s.browserIdem, k)
			break
		}
	}
	s.browserIdem[key] = true
	return true
}

func (s *Server) unclaimBrowserIdempotency(key string) {
	s.browserIdemMu.Lock()
	defer s.browserIdemMu.Unlock()
	delete(s.browserIdem, key)
}

// seenBrowserIdempotency retained for tests/diagnostics.
func (s *Server) seenBrowserIdempotency(key string) bool {
	s.browserIdemMu.Lock()
	defer s.browserIdemMu.Unlock()
	_, ok := s.browserIdem[key]
	return ok
}

func (s *Server) recordBrowserIdempotency(key string) {
	s.browserIdemMu.Lock()
	defer s.browserIdemMu.Unlock()
	if s.browserIdem == nil {
		s.browserIdem = map[string]bool{}
	}
	if _, exists := s.browserIdem[key]; exists {
		return
	}
	for len(s.browserIdem) >= 256 {
		for k := range s.browserIdem {
			delete(s.browserIdem, k)
			break
		}
	}
	s.browserIdem[key] = true
}

// browserUsagePayloadHash scopes idempotency dedupe to one concrete payload:
// same batch key + same date/deltas/config = retry (dedupe); same batch key +
// different date or payload = a distinct per-date POST (must apply).
func browserUsagePayloadHash(dateStr string, body *browserUsagePost) string {
	h := sha256.New()
	fmt.Fprintf(h, "%s|%d|%d|%d|%v|%v|%v", dateStr, body.BlockedAttempts, body.Bypasses, len(body.BypassLogs), body.Deltas, body.HourlyStudySec, body.HourlyDistSec)
	for _, lg := range body.BypassLogs {
		fmt.Fprintf(h, "|%s/%s/%s/%d", lg.At, lg.Domain, lg.Reason, lg.Min)
	}
	if body.Config != nil {
		fmt.Fprintf(h, "|cfg:%s:%v:%v:%v:%v:%s", body.Config.Mode, body.Config.Blocklist, body.Config.Allowlist, body.Config.BlockYTShorts, body.Config.BlockYouTubeAll, body.Config.UpdatedAt)
	}
	return hex.EncodeToString(h.Sum(nil))[:16]
}

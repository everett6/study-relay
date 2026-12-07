package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"
)

func TestSanitizeDomain(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"https://www.YouTube.com/watch?v=secret123&token=abc#t=9", "youtube.com"},
		{"http://WWW.Reddit.com:8080/r/learnmath", "reddit.com"},
		{"https://user:pass@docs.google.com:443/document/d/123?edit", "docs.google.com"},
		{"www.github.com/someone/repo", "github.com"},
		{"artofproblemsolving.com", "artofproblemsolving.com"},
		{"m.youtube.com/shorts/xyz", "m.youtube.com"},
		{"", ""},
		{"   \t\n ", ""},
		{"bad domain.com", ""},
		{"localhost", ""},
		{"http://localhost:8000/api", ""},
		{"sub.localhost", ""},
		{"my-pi.local", ""},
		{"127.0.0.1", ""},
		{"http://192.168.1.50:8000/test", ""},
		{"[::1]:8000", ""},
		{"intranet", ""},
		{"www.com", ""},
		{".leading.com", ""},
		{"trailing.com.", ""},
		{"a..b.com", ""},
		{"chrome://extensions", ""},
		{"moz-extension://1234/popup.html", ""},
		{"javascript:alert(1)", ""},
		{"user@example.com", ""},
		{strings.Repeat("a", 250) + ".com", ""},
	}
	for _, tc := range cases {
		if got := sanitizeDomain(tc.in); got != tc.want {
			t.Errorf("sanitizeDomain(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestExtensionOriginAndCORS(t *testing.T) {
	s, _, _ := newTestServer(t, Config{
		Token:          "secret-token",
		AllowedOrigins: []string{"https://study.custom.example"},
	})
	h := s.Routes()

	allowed := []string{
		"chrome-extension://abcdefghijklmnopabcdefghijklmnop",
		"moz-extension://12345678-1234-1234-1234-123456789abc",
		"safari-web-extension://ABCDEF12-3456-7890-ABCD-EF1234567890",
		"https://relay.ts.net",
		"https://study.custom.example",
	}
	for _, origin := range allowed {
		req := httptest.NewRequest("OPTIONS", "/api/extension/status", nil)
		req.Host = "relay.ts.net"
		req.Header.Set("Origin", origin)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusNoContent {
			t.Fatalf("OPTIONS %s: got %d, want 204", origin, rec.Code)
		}
		if got := rec.Header().Get("Access-Control-Allow-Origin"); got != origin {
			t.Fatalf("OPTIONS %s: ACAO = %q, want %q", origin, got, origin)
		}
		if got := rec.Header().Get("Vary"); got != "Origin" {
			t.Fatalf("OPTIONS %s: Vary = %q, want Origin", origin, got)
		}
	}

	rejected := []string{
		"",
		"https://evil.com",
		"null",
		"chrome-extension://",
		"chrome-extension://abc/popup.html",
		"chrome-extension://abc?x=1",
		"chrome-extension://user@abc",
		"moz-extension://abc:123",
	}
	for _, origin := range rejected {
		req := httptest.NewRequest("OPTIONS", "/api/usage/browser", nil)
		req.Host = "relay.ts.net"
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "" {
			t.Fatalf("OPTIONS %q: unexpected ACAO %q", origin, got)
		}
	}
}

func TestExtensionAuthEnforcement(t *testing.T) {
	s, _, _ := newTestServer(t, Config{Token: "tok-123"})
	h := s.Routes()

	for _, ep := range []struct{ method, path string }{
		{"GET", "/api/extension/status"},
		{"GET", "/api/usage/browser"},
		{"POST", "/api/usage/browser"},
	} {
		// Unauthenticated -> 401 (with CORS header for valid extension origin)
		req := httptest.NewRequest(ep.method, ep.path, strings.NewReader(`{}`))
		req.Header.Set("Origin", "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("%s %s without token: got %d, want 401", ep.method, ep.path, rec.Code)
		}
		if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" {
			t.Fatalf("%s %s 401 missing ext ACAO: %q", ep.method, ep.path, got)
		}

		// Bearer token -> 200
		req = httptest.NewRequest(ep.method, ep.path, strings.NewReader(`{}`))
		req.Header.Set("Authorization", "Bearer tok-123")
		rec = httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("%s %s with Bearer: got %d (%s), want 200", ep.method, ep.path, rec.Code, rec.Body.String())
		}

		// X-Relay-Token -> 200
		req = httptest.NewRequest(ep.method, ep.path, strings.NewReader(`{}`))
		req.Header.Set("X-Relay-Token", "tok-123")
		rec = httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("%s %s with X-Relay-Token: got %d (%s), want 200", ep.method, ep.path, rec.Code, rec.Body.String())
		}
	}
}

func TestTokenlessExtensionLocalRequestRules(t *testing.T) {
	for _, loopbackOnly := range []bool{false, true} {
		s, _, _ := newTestServer(t, Config{LoopbackOnly: loopbackOnly})
		h := s.Routes()

		cases := []struct {
			path, host, origin string
			want               int
		}{
			{"/api/extension/status", "127.0.0.1:8000", "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", 200},
			{"/api/extension/status", "localhost:8000", "moz-extension://12345678-1234-1234-1234-123456789abc", 200},
			{"/api/usage/browser", "[::1]:8000", "safari-web-extension://ABCDEF12-3456-7890-ABCD-EF1234567890", 200},
			{"/api/extension/status", "studyflow.ts.net", "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", 403},
			{"/api/usage/browser", "studyflow.ts.net", "moz-extension://12345678-1234-1234-1234-123456789abc", 403},
			{"/api/sync", "127.0.0.1:8000", "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", 403},
			{"/api/sync", "127.0.0.1:8000", "chrome-extension://localhost", 403},
			{"/api/extension/status", "127.0.0.1:8000", "https://evil.com", 403},
		}
		for _, tc := range cases {
			req := httptest.NewRequest("GET", tc.path, nil)
			req.Host = tc.host
			req.Header.Set("Origin", tc.origin)
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != tc.want {
				t.Errorf("loopbackOnly=%v GET %s host=%s origin=%s: got %d, want %d",
					loopbackOnly, tc.path, tc.host, tc.origin, rec.Code, tc.want)
			}
		}
	}
}

func TestBrowserUsageMergeCapPruneAndConfig(t *testing.T) {
	s, clock, _ := newTestServer(t, Config{Token: "tok"})
	h := s.Routes()
	now := clock.Now()
	today := now.Format(dateLayout)
	oldDate := now.AddDate(0, 0, -45).Format(dateLayout)
	recentDate := now.AddDate(0, 0, -5).Format(dateLayout)

	// Seed an expired day (>30 days old) and a recent day in State.
	_, _, err := s.store.Update(func(st *State) error {
		st.BrowserUsage = &BrowserUsage{
			Config: defaultBrowserFocusConfig(),
			Days: map[string]BrowserUsageDay{
				oldDate: {
					Date:     oldDate,
					ByDomain: map[string]DomainUsageStat{"reddit.com": {Category: "distraction", Seconds: 600}},
				},
				recentDate: {
					Date:     recentDate,
					ByDomain: map[string]DomainUsageStat{"github.com": {Category: "research", Seconds: 1800}},
				},
			},
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}

	postUsage := func(payload any) *httptest.ResponseRecorder {
		b, _ := json.Marshal(payload)
		req := httptest.NewRequest("POST", "/api/usage/browser", bytes.NewReader(b))
		req.Header.Set("X-Relay-Token", "tok")
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}

	// 1. Reject invalid config mode
	rec := postUsage(map[string]any{
		"config": map[string]any{"mode": "bogus_mode"},
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid config mode: got %d, want 400", rec.Code)
	}

	// 2. Reject body > 128 KB
	oversized := fmt.Sprintf(`{"browser":"chrome","deltas":{"example.com":{"category":"study","seconds":10}},"pad":%q}`, strings.Repeat("a", 130<<10))
	reqBig := httptest.NewRequest("POST", "/api/usage/browser", strings.NewReader(oversized))
	reqBig.Header.Set("X-Relay-Token", "tok")
	recBig := httptest.NewRecorder()
	h.ServeHTTP(recBig, reqBig)
	if recBig.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized body: got %d, want 413", recBig.Code)
	}

	// 3. Chrome posts usage + config update + invalid URLs + invalid hours + long bypass reason
	longReason := strings.Repeat("r", 150)
	deltasChrome := map[string]DomainUsageStat{
		"https://www.YouTube.com/watch?v=secret": {Category: "distraction", Seconds: 20000, Visits: 3, Blocked: 1}, // clamped to 14400
		"http://localhost:8000":                  {Category: "study", Seconds: 300, Visits: 1},                      // dropped
		"127.0.0.1":                              {Category: "study", Seconds: 300, Visits: 1},                      // dropped
		"khanacademy.org":                        {Category: "study", Seconds: 1800, Visits: 2},
	}
	// Add 85 extra domains so 80-domain cap is tested
	for i := 0; i < 85; i++ {
		deltasChrome[fmt.Sprintf("site%02d.example.com", i)] = DomainUsageStat{
			Category: "reference", Seconds: 10 + i, Visits: 1,
		}
	}
	rec = postUsage(map[string]any{
		"browser": "chrome",
		"date":    today,
		"deltas":  deltasChrome,
		"hourly_study_sec": map[string]int{
			"16":  1800,
			"25":  999, // invalid hour -> ignored
			"-1":  50,  // invalid hour -> ignored
			"abc": 100, // invalid hour -> ignored
		},
		"hourly_dist_sec":  map[string]int{"21": 600},
		"blocked_attempts": 2,
		"bypasses":         1,
		"bypass_logs": []BrowserBypassLog{
			{Domain: "https://www.youtube.com/shorts/abc", Reason: longReason, Min: 5},
		},
		"config": map[string]any{
			"mode":              "strict_study",
			"blocklist":         []string{"https://www.Reddit.com/r/all", "reddit.com", "localhost"},
			"allowlist":         []string{"https://artofproblemsolving.com/wiki", "127.0.0.1"},
			"block_yt_shorts":   true,
			"block_youtube_all": true,
		},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("chrome post failed: %d %s", rec.Code, rec.Body.String())
	}

	// 4. Firefox posts additive usage on the same day + 22 bypass logs (test 20 cap) + massive youtube seconds (test 86400 clamp)
	var extraLogs []BrowserBypassLog
	for i := 0; i < 22; i++ {
		extraLogs = append(extraLogs, BrowserBypassLog{
			Domain: "youtube.com",
			Reason: fmt.Sprintf("bypass %02d", i),
			Min:    5,
		})
	}
	for i := 0; i < 6; i++ {
		// 6 * 14400 + 14400 = 100800 -> must clamp at 86400
		rec = postUsage(map[string]any{
			"browser": "firefox",
			"date":    today,
			"deltas": map[string]DomainUsageStat{
				"youtube.com":     {Category: "distraction", Seconds: 14400, Visits: 1, Blocked: 1},
				"khanacademy.org": {Category: "study", Seconds: 600, Visits: 1},
			},
			"hourly_study_sec": map[string]int{"16": 600},
			"blocked_attempts": 1,
		})
		if rec.Code != http.StatusOK {
			t.Fatalf("firefox post %d failed: %d", i, rec.Code)
		}
	}
	rec = postUsage(map[string]any{
		"browser":     "safari",
		"date":        today,
		"bypasses":    2,
		"bypass_logs": extraLogs,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("safari post failed: %d", rec.Code)
	}

	// Inspect persisted state directly and via GET /api/usage/browser
	_, st, err := s.store.Get()
	if err != nil {
		t.Fatal(err)
	}
	if st.Meta.UpdatedBy != "extension" {
		t.Fatalf("Meta.UpdatedBy = %q, want extension", st.Meta.UpdatedBy)
	}
	bu := st.BrowserUsage
	if bu == nil {
		t.Fatal("expected BrowserUsage to be saved")
	}
	if _, exists := bu.Days[oldDate]; exists {
		t.Fatalf("expected >30d old date %s to be pruned", oldDate)
	}
	if _, exists := bu.Days[recentDate]; !exists {
		t.Fatalf("expected recent date %s to remain", recentDate)
	}
	day := bu.Days[today]
	if len(day.ByDomain) != 80 {
		t.Fatalf("ByDomain len = %d, want 80", len(day.ByDomain))
	}
	if _, hasLow := day.ByDomain["site00.example.com"]; hasLow {
		t.Fatalf("expected lowest-seconds domain site00.example.com to be evicted by top-80 cap")
	}
	if yt := day.ByDomain["youtube.com"]; yt.Seconds != 86400 || yt.Visits != 9 || yt.Blocked != 7 {
		t.Fatalf("youtube.com merged = %+v, want seconds=86400 visits=9 blocked=7", yt)
	}
	if ka := day.ByDomain["khanacademy.org"]; ka.Seconds != 5400 || ka.Visits != 8 {
		t.Fatalf("khanacademy.org merged = %+v, want seconds=5400 visits=8", ka)
	}
	if day.HourlyStudySec["16"] != 5400 {
		t.Fatalf("HourlyStudySec[16] = %d, want 5400", day.HourlyStudySec["16"])
	}
	if len(day.BypassLogs) != 20 {
		t.Fatalf("BypassLogs len = %d, want 20", len(day.BypassLogs))
	}
	if day.BypassLogs[19].Browser != "safari" || day.BypassLogs[19].Reason != "bypass 21" {
		t.Fatalf("unexpected last bypass log: %+v", day.BypassLogs[19])
	}
	if bu.Config.Mode != "strict_study" || !bu.Config.BlockYouTubeAll ||
		len(bu.Config.Blocklist) != 1 || bu.Config.Blocklist[0] != "reddit.com" ||
		len(bu.Config.Allowlist) != 1 || bu.Config.Allowlist[0] != "artofproblemsolving.com" {
		t.Fatalf("unexpected sanitized config: %+v", bu.Config)
	}

	// GET /api/usage/browser
	getReq := httptest.NewRequest("GET", "/api/usage/browser", nil)
	getReq.Header.Set("X-Relay-Token", "tok")
	getRec := httptest.NewRecorder()
	h.ServeHTTP(getRec, getReq)
	if getRec.Code != http.StatusOK {
		t.Fatalf("GET /api/usage/browser: %d %s", getRec.Code, getRec.Body.String())
	}
	var getBody struct {
		OK       bool            `json:"ok"`
		Usage    BrowserUsage    `json:"usage"`
		Insights BrowserInsights `json:"insights"`
	}
	if err := json.Unmarshal(getRec.Body.Bytes(), &getBody); err != nil || !getBody.OK {
		t.Fatalf("bad GET /api/usage/browser response: %v %s", err, getRec.Body.String())
	}
	if getBody.Usage.Config.Mode != "strict_study" || getBody.Insights.TodayStudyMin <= 0 {
		t.Fatalf("unexpected GET insights/config: %+v", getBody)
	}
}

func TestComputeBrowserInsights(t *testing.T) {
	now := time.Date(2026, 11, 19, 16, 30, 0, 0, la)

	// Empty usage returns initialized slices and nil focus scores
	empty := ComputeBrowserInsights(nil, now)
	if empty.TodayFocusScore != nil || empty.WeekFocusScore != nil {
		t.Fatalf("expected nil focus scores on empty insights: %+v", empty)
	}
	if empty.TopStudyDomains == nil || empty.TopDistractionDomains == nil ||
		empty.PeakFocusHours == nil || empty.PeakDistractionHours == nil ||
		empty.Insights == nil || len(empty.HourlyStudyMin) != 24 || len(empty.HourlyDistractionMin) != 24 {
		t.Fatalf("expected non-nil slices and 24h arrays: %+v", empty)
	}

	today := now.Format(dateLayout)
	yesterday := now.AddDate(0, 0, -1).Format(dateLayout)
	stale := now.AddDate(0, 0, -9).Format(dateLayout) // outside 7-day window

	u := &BrowserUsage{
		Config: defaultBrowserFocusConfig(),
		Days: map[string]BrowserUsageDay{
			today: {
				Date: today,
				ByDomain: map[string]DomainUsageStat{
					"artofproblemsolving.com": {Category: "study", Seconds: 3600, Visits: 5},
					"github.com":              {Category: "research", Seconds: 1800, Visits: 3},
					"youtube.com":             {Category: "distraction", Seconds: 1800, Visits: 4, Blocked: 3},
					"weather.com":             {Category: "neutral", Seconds: 600, Visits: 1},
				},
				HourlyStudySec:  map[string]int{"16": 3600, "17": 1800},
				HourlyDistSec:   map[string]int{"21": 1800},
				BlockedAttempts: 3,
				Bypasses:        1,
			},
			yesterday: {
				Date: yesterday,
				ByDomain: map[string]DomainUsageStat{
					"docs.google.com": {Category: "reference", Seconds: 1800, Visits: 2},
					"reddit.com":      {Category: "distraction", Seconds: 600, Visits: 2, Blocked: 2},
				},
				HourlyStudySec:  map[string]int{"16": 1800},
				HourlyDistSec:   map[string]int{"22": 600},
				BlockedAttempts: 2,
			},
			stale: {
				Date: stale,
				ByDomain: map[string]DomainUsageStat{
					"tiktok.com": {Category: "distraction", Seconds: 7200},
				},
				BlockedAttempts: 99,
			},
		},
	}

	got := ComputeBrowserInsights(u, now)
	// Today: 90m study (60+30), 30m dist, 10m neutral -> score 90/(90+30) = 75
	if got.TodayStudyMin != 90 || got.TodayDistractionMin != 30 || got.TodayNeutralMin != 10 {
		t.Fatalf("today mins mismatch: %+v", got)
	}
	if got.TodayFocusScore == nil || *got.TodayFocusScore != 75 {
		t.Fatalf("TodayFocusScore = %v, want 75", got.TodayFocusScore)
	}
	// Week: 120m study, 40m dist (stale ignored!) -> score 120/160 = 75
	if got.WeekStudyMin != 120 || got.WeekDistractionMin != 40 {
		t.Fatalf("week mins mismatch: %+v", got)
	}
	if got.WeekFocusScore == nil || *got.WeekFocusScore != 75 {
		t.Fatalf("WeekFocusScore = %v, want 75", got.WeekFocusScore)
	}
	if got.BlockedToday != 3 || got.BlockedWeek != 5 || got.BypassesToday != 1 || got.BypassesWeek != 1 {
		t.Fatalf("blocked/bypass totals mismatch: %+v", got)
	}
	if len(got.TopStudyDomains) != 3 || got.TopStudyDomains[0].Domain != "artofproblemsolving.com" || got.TopStudyDomains[0].Minutes != 60 {
		t.Fatalf("TopStudyDomains = %+v", got.TopStudyDomains)
	}
	if len(got.TopDistractionDomains) != 2 || got.TopDistractionDomains[0].Domain != "youtube.com" || got.TopDistractionDomains[0].Minutes != 30 {
		t.Fatalf("TopDistractionDomains = %+v", got.TopDistractionDomains)
	}
	if got.HourlyStudyMin[16] != 90 || got.HourlyDistractionMin[21] != 30 {
		t.Fatalf("hourly mins mismatch: h16=%d h21=%d", got.HourlyStudyMin[16], got.HourlyDistractionMin[21])
	}
	if len(got.PeakFocusHours) == 0 || got.PeakFocusHours[0] != 16 {
		t.Fatalf("PeakFocusHours = %v, want [16 ...]", got.PeakFocusHours)
	}
	if len(got.PeakDistractionHours) == 0 || got.PeakDistractionHours[0] != 21 {
		t.Fatalf("PeakDistractionHours = %v, want [21 ...]", got.PeakDistractionHours)
	}
	if len(got.Insights) == 0 {
		t.Fatalf("expected non-empty Insights")
	}
}

func TestExtensionStatusActiveAndNextBlocks(t *testing.T) {
	// newTestServer starts at 2026-11-19 15:00 with blocks at 16:15-17:00, 20:30-21:15, 21:25-22:15
	s, clock, _ := newTestServer(t, Config{Token: "tok"})
	_, _, err := s.store.Update(func(st *State) error {
		st.Tasks = append(st.Tasks,
			Task{ID: "cw", Course: "AP Chem", Title: "In-class lab", WorkMode: "classwork", Status: "open", Priority: "high"},
			Task{ID: "done1", Course: "Math", Title: "Finished", Status: "done"},
		)
		st.Blocks = append(st.Blocks,
			Block{ID: "b0", Date: "2026-11-19", Start: "2026-11-19T14:00", End: "2026-11-19T14:45", Kind: "bucket", Bucket: "RESEARCH", Title: "Done block", Status: "done"},
		)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	h := s.Routes()

	getStatus := func() map[string]any {
		req := httptest.NewRequest("GET", "/api/extension/status", nil)
		req.Header.Set("Authorization", "Bearer tok")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
		}
		var out map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		return out
	}

	// 15:00 -> no active block, next_block is b1 (16:15, starts_in_min=75), should_focus=false
	st1 := getStatus()
	if st1["active_block"] != nil || st1["should_focus"] != false {
		t.Fatalf("at 15:00 expected active_block=nil should_focus=false, got %+v", st1)
	}
	nb := st1["next_block"].(map[string]any)
	if nb["id"] != "b1" || nb["starts_in_min"].(float64) != 75 {
		t.Fatalf("at 15:00 next_block = %+v", nb)
	}
	prog := st1["today_progress"].(map[string]any)
	if prog["done_blocks"].(float64) != 1 || prog["total_blocks"].(float64) != 4 || prog["logged_min"].(float64) != 45 {
		t.Fatalf("today_progress = %+v", prog)
	}
	tasks := st1["top_tasks"].([]any)
	if len(tasks) != 3 {
		t.Fatalf("expected 3 top_tasks (excluding classwork/done), got %d: %+v", len(tasks), tasks)
	}
	for _, rawT := range tasks {
		id := rawT.(map[string]any)["id"].(string)
		if id == "cw" || id == "done1" {
			t.Fatalf("top_tasks included excluded task %q", id)
		}
	}

	// Advance clock to 16:30 -> inside b1 (16:15-17:00) -> active_block=b1, remaining_min=30, next_block=b2, should_focus=true
	clock.Add(90 * time.Minute)
	st2 := getStatus()
	if st2["should_focus"] != true {
		t.Fatalf("at 16:30 expected should_focus=true")
	}
	ab := st2["active_block"].(map[string]any)
	if ab["id"] != "b1" || ab["remaining_min"].(float64) != 30 {
		t.Fatalf("at 16:30 active_block = %+v", ab)
	}
	nb2 := st2["next_block"].(map[string]any)
	if nb2["id"] != "b2" {
		t.Fatalf("at 16:30 next_block = %+v, want b2", nb2)
	}

	// Advance clock to 17:15 (between blocks) and start timer -> should_focus=true via running timer
	clock.Add(45 * time.Minute)
	_, _, _ = s.store.Update(func(st *State) error {
		st.Timer = Timer{State: "running", Bucket: "AIME", PlannedMin: 45, StartedAt: clock.Now().Format(time.RFC3339)}
		return nil
	})
	st3 := getStatus()
	if st3["active_block"] != nil || st3["should_focus"] != true {
		t.Fatalf("at 17:15 with running timer: active_block=%v should_focus=%v", st3["active_block"], st3["should_focus"])
	}
}

func TestMCPToolsIncludeBrowserFocus(t *testing.T) {
	s, clock, _ := newTestServer(t, Config{})
	today := clock.Now().Format(dateLayout)
	_, _, err := s.store.Update(func(st *State) error {
		st.BrowserUsage = &BrowserUsage{
			Config: defaultBrowserFocusConfig(),
			Days: map[string]BrowserUsageDay{
				today: {
					Date: today,
					ByDomain: map[string]DomainUsageStat{
						"github.com":  {Category: "research", Seconds: 2400},
						"youtube.com": {Category: "distraction", Seconds: 600, Blocked: 2},
					},
					BlockedAttempts: 2,
				},
			},
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}

	brief, err := s.toolDailyBriefing("")
	if err != nil {
		t.Fatal(err)
	}
	bf1, ok := brief["browser_focus"].(BrowserInsights)
	if !ok || bf1.TodayStudyMin != 40 || bf1.TodayDistractionMin != 10 || bf1.BlockedToday != 2 {
		t.Fatalf("toolDailyBriefing browser_focus = %+v (ok=%v)", brief["browser_focus"], ok)
	}

	plan, err := s.toolPlanningContext("", 7)
	if err != nil {
		t.Fatal(err)
	}
	bf2, ok := plan["browser_focus"].(BrowserInsights)
	if !ok || bf2.WeekStudyMin != 40 || bf2.WeekDistractionMin != 10 {
		t.Fatalf("toolPlanningContext browser_focus = %+v (ok=%v)", plan["browser_focus"], ok)
	}
}

func TestServeStaticAssetHeaders(t *testing.T) {
	s, _, _ := newTestServer(t, Config{})
	s.static = fstest.MapFS{
		"index.html":                     {Data: []byte("<!doctype html><html></html>")},
		"site.webmanifest":               {Data: []byte(`{"name":"Study Flow"}`)},
		"icon.svg":                       {Data: []byte(`<svg xmlns="http://www.w3.org/2000/svg"></svg>`)},
		"favicon.ico":                    {Data: []byte{0, 0, 1, 0}},
		"icon-192.png":                   {Data: []byte{137, 80, 78, 71}},
		"extensions/study-flow-chrome.zip": {Data: []byte("PK\x03\x04")},
		"assets/app-123.js":              {Data: []byte("console.log(1)")},
	}
	h := s.Routes()

	cases := []struct {
		path      string
		wantCT    string
		wantCache string
	}{
		{"/site.webmanifest", "application/manifest+json; charset=utf-8", "public, max-age=86400"},
		{"/icon.svg", "image/svg+xml", "public, max-age=86400"},
		{"/favicon.ico", "image/x-icon", "public, max-age=86400"},
		{"/icon-192.png", "image/png", "public, max-age=86400"},
		{"/extensions/study-flow-chrome.zip", "application/zip", "public, max-age=86400"},
		{"/assets/app-123.js", "text/javascript; charset=utf-8", "public, max-age=31536000, immutable"},
		{"/", "text/html; charset=utf-8", "no-cache"},
		{"/unknown-route", "text/html; charset=utf-8", "no-cache"},
	}
	for _, tc := range cases {
		req := httptest.NewRequest("GET", tc.path, nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s: code=%d", tc.path, rec.Code)
		}
		if ct := rec.Header().Get("Content-Type"); ct != tc.wantCT {
			t.Errorf("GET %s Content-Type = %q, want %q", tc.path, ct, tc.wantCT)
		}
		if cc := rec.Header().Get("Cache-Control"); cc != tc.wantCache {
			t.Errorf("GET %s Cache-Control = %q, want %q", tc.path, cc, tc.wantCache)
		}
	}
}

func TestBrowserUsageConcurrentAccess(t *testing.T) {
	s, _, _ := newTestServer(t, Config{Token: "tok"})
	h := s.Routes()

	var wg sync.WaitGroup
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			payload := mustJSON(t, map[string]any{
				"browser": "chrome",
				"deltas": map[string]DomainUsageStat{
					"github.com": {Category: "research", Seconds: 60, Visits: 1},
				},
			})
			req := httptest.NewRequest("POST", "/api/usage/browser", bytes.NewReader(payload))
			req.Header.Set("X-Relay-Token", "tok")
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK {
				t.Errorf("worker %d POST status = %d", idx, rec.Code)
			}

			req2 := httptest.NewRequest("GET", "/api/extension/status", nil)
			req2.Header.Set("Authorization", "Bearer tok")
			rec2 := httptest.NewRecorder()
			h.ServeHTTP(rec2, req2)
			if rec2.Code != http.StatusOK {
				t.Errorf("worker %d status GET = %d", idx, rec2.Code)
			}
		}(g)
	}
	wg.Wait()

	_, st, err := s.store.Get()
	if err != nil {
		t.Fatal(err)
	}
	today := s.now().Format(dateLayout)
	if got := st.BrowserUsage.Days[today].ByDomain["github.com"].Seconds; got != 480 {
		t.Fatalf("concurrent merged github.com seconds = %d, want 480", got)
	}
}

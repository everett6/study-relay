package main

// Integrations: Canvas deep access (server token), Discord (bot read + webhook post),
// email (IMAP read + SMTP send of user-approved drafts). Every credential comes from the
// environment (.env / systemd EnvironmentFile), is held in memory, and is never written to
// SQLite or logged. Nothing is ever sent without an explicit user action in the web UI.

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"mime/quotedprintable"
	"net"
	"net/http"
	"net/mail"
	"net/url"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"study-relay/drivesync"
)

type InboxItem struct {
	ID         string   `json:"id"`
	Source     string   `json:"source"` // discord | email | screenshot | canvas
	ExternalID string   `json:"external_id"`
	From       string   `json:"from"`
	Subject    string   `json:"subject"`
	Text       string   `json:"text"`
	URL        string   `json:"url,omitempty"`
	ReceivedAt string   `json:"received_at"`
	Tags       []string `json:"tags"`
	Status     string   `json:"status"` // new | accepted | dismissed
}

type Draft struct {
	ID        string `json:"id"`
	To        string `json:"to"`
	Subject   string `json:"subject"`
	Body      string `json:"body"`
	Reason    string `json:"reason"`
	Status    string `json:"status"` // draft | sent | failed
	CreatedAt string `json:"created_at"`
	SentAt    string `json:"sent_at,omitempty"`
	Error     string `json:"error,omitempty"`
	InboxID   string `json:"inbox_id,omitempty"`
}

type Integrations struct {
	CanvasToken string
	Discord     DiscordConfig
	IMAP        IMAPConfig
	SMTP        SMTPConfig
	PollEvery   time.Duration

	// Google Drive configuration
	Drive        drivesync.Config
	DriveFolders string
	DriveIDsFile string

	mu       sync.Mutex
	lastPoll string
	lastErr  map[string]string
}

type DiscordConfig struct {
	BotToken   string
	ChannelIDs []string
	WebhookURL string
	APIBase    string // tests override
}

type IMAPConfig struct {
	Addr      string // host:port
	User      string
	Password  string
	Filters   []string // sender/subject keywords for clubs and the counselor
	Counselor []string // keywords that tag a message as counselor
	Plain     bool     // tests only: no TLS
}

type SMTPConfig struct {
	Addr     string
	User     string
	Password string
	From     string
}

// ------------------------------------------------------------------ URL validation for configured endpoints

// allowLoopbackDevURLs permits loopback hosts (local Canvas/Discord test
// doubles) when RELAY_ALLOW_LOOPBACK_URLS=1; production saves reject them.
func allowLoopbackDevURLs() bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv("RELAY_ALLOW_LOOPBACK_URLS")))
	return v == "1" || v == "true" || v == "yes"
}

// isMetadataHost reports whether host targets a cloud metadata endpoint.
func isMetadataHost(host string) bool {
	h := strings.ToLower(strings.Trim(host, "[]"))
	if h == "metadata.google.internal" || h == "metadata" {
		return true
	}
	if ip := net.ParseIP(h); ip != nil {
		// 169.254.169.254 (AWS/GCP/Azure IMDS) and the IPv6 link-local twin.
		return ip.Equal(net.ParseIP("169.254.169.254")) || ip.Equal(net.ParseIP("fd00:ec2::254"))
	}
	return false
}

// validateExternalURL validates a user-configured endpoint URL (Canvas base,
// Discord webhook): http/https scheme, host present, no embedded credentials,
// no cloud-metadata host. Loopback/private hosts are rejected unless
// allowLoopbackDevURLs() (dev opt-in). Empty is allowed (means "unset").
func validateExternalURL(raw string) error {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil
	}
	u, err := url.Parse(raw)
	if err != nil {
		return fmt.Errorf("invalid URL: %w", err)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return fmt.Errorf("URL must use http or https")
	}
	if u.Host == "" || u.Hostname() == "" {
		return fmt.Errorf("URL must include a host")
	}
	if u.User != nil {
		return fmt.Errorf("URL must not contain credentials")
	}
	if isMetadataHost(u.Hostname()) {
		return fmt.Errorf("URL host is a cloud metadata endpoint")
	}
	if !allowLoopbackDevURLs() {
		if loopbackHost(u.Host) {
			return fmt.Errorf("URL host must not be loopback (set RELAY_ALLOW_LOOPBACK_URLS=1 for local development)")
		}
		if ip := net.ParseIP(u.Hostname()); ip != nil && (ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast()) {
			return fmt.Errorf("URL host must not be a private or link-local address")
		}
	}
	return nil
}

// checkPostableURL is the runtime guard before posting/fetching a configured
// URL: same scheme/host/credential/metadata rules, but loopback/private hosts
// are tolerated so local test doubles (httptest on 127.0.0.1) keep working.
func checkPostableURL(raw string) error {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return fmt.Errorf("URL is not set")
	}
	u, err := url.Parse(raw)
	if err != nil {
		return fmt.Errorf("invalid URL: %w", err)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return fmt.Errorf("URL must use http or https")
	}
	if u.Host == "" || u.Hostname() == "" {
		return fmt.Errorf("URL must include a host")
	}
	if u.User != nil {
		return fmt.Errorf("URL must not contain credentials")
	}
	if isMetadataHost(u.Hostname()) {
		return fmt.Errorf("URL host is a cloud metadata endpoint")
	}
	return nil
}

func splitList(v string) []string {
	out := []string{}
	for _, p := range strings.Split(v, ",") {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}

func IntegrationsFromEnv() *Integrations {
	poll, _ := strconv.Atoi(env("POLL_MINUTES", "10"))
	return &Integrations{
		CanvasToken: os.Getenv("CANVAS_API_TOKEN"),
		Discord: DiscordConfig{BotToken: os.Getenv("DISCORD_BOT_TOKEN"), ChannelIDs: splitList(os.Getenv("DISCORD_CHANNEL_IDS")),
			WebhookURL: os.Getenv("DISCORD_WEBHOOK_URL"), APIBase: "https://discord.com/api/v10"},
		IMAP: IMAPConfig{Addr: os.Getenv("IMAP_ADDR"), User: os.Getenv("IMAP_USER"), Password: os.Getenv("IMAP_PASSWORD"),
			Filters: splitList(os.Getenv("IMAP_FILTERS")), Counselor: splitList(env("COUNSELOR_KEYWORDS", "counselor,college,naviance,scholarship"))},
		SMTP:      SMTPConfig{Addr: os.Getenv("SMTP_ADDR"), User: os.Getenv("SMTP_USER"), Password: os.Getenv("SMTP_PASSWORD"), From: os.Getenv("SMTP_FROM")},
		PollEvery: time.Duration(max(2, poll)) * time.Minute,
		// Google Drive configuration
		Drive: drivesync.Config{
			RcloneConf:   os.Getenv("GOOGLE_DRIVE_RCLONE_CONF"),
			RcloneRemote: os.Getenv("GOOGLE_DRIVE_RCLONE_REMOTE"),
			RcloneBin:    os.Getenv("GOOGLE_DRIVE_RCLONE_BIN"),
			RootFolder:   os.Getenv("GOOGLE_DRIVE_ROOT_FOLDER"),
			ClientID:     os.Getenv("GOOGLE_DRIVE_CLIENT_ID"),
			ClientSecret: os.Getenv("GOOGLE_DRIVE_CLIENT_SECRET"),
			RefreshToken: os.Getenv("GOOGLE_DRIVE_REFRESH_TOKEN"),
			AccessToken:  os.Getenv("GOOGLE_DRIVE_ACCESS_TOKEN"),
			APIKey:       os.Getenv("GOOGLE_DRIVE_API_KEY"),
		},
		DriveFolders: os.Getenv("GOOGLE_DRIVE_FOLDERS"),
		DriveIDsFile: os.Getenv("DRIVE_IDS_FILE"),
		lastErr:      map[string]string{},
	}
}

// loadDotEnv sets variables from a KEY=VALUE file without overriding the real environment.
func loadDotEnv(path string) {
	f, err := os.Open(path)
	if err != nil {
		return
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		k, v = strings.TrimSpace(k), strings.Trim(strings.TrimSpace(v), `"'`)
		if _, set := os.LookupEnv(k); !set {
			os.Setenv(k, v)
		}
	}
}

func (in *Integrations) Status() map[string]any {
	in.mu.Lock()
	defer in.mu.Unlock()
	errs := map[string]string{}
	for k, v := range in.lastErr {
		errs[k] = v
	}
	driveStatus := in.Drive.Status()
	return map[string]any{
		"canvas_server_token":  in.CanvasToken != "",
		"discord_read":         in.Discord.BotToken != "" && len(in.Discord.ChannelIDs) > 0,
		"discord_post":         in.Discord.WebhookURL != "",
		"email_read":           in.IMAP.Addr != "" && in.IMAP.User != "",
		"email_send":           in.SMTP.Addr != "" && in.SMTP.From != "",
		"google_drive_read":    driveStatus.Read,
		"google_drive_write":   driveStatus.Write,
		"google_drive_mode":    driveStatus.Mode,
		"google_drive_folders": in.DriveFolders,
		"last_poll":            in.lastPoll,
		"errors":               errs,
	}
}

func (in *Integrations) setErr(k string, err error) {
	in.mu.Lock()
	defer in.mu.Unlock()
	if err == nil {
		delete(in.lastErr, k)
	} else {
		in.lastErr[k] = err.Error()
	}
}

// ------------------------------------------------------------------ Canvas deep access

var tagRe = regexp.MustCompile(`(?s)<[^>]*>`)
var spaceRe = regexp.MustCompile(`[ \t\r\f]+|\n{3,}`)

func htmlText(s string, limit int) string {
	s = tagRe.ReplaceAllString(strings.NewReplacer("<br>", "\n", "</p>", "\n", "</li>", "\n", "&nbsp;", " ",
		"&amp;", "&", "&lt;", "<", "&gt;", ">", "&quot;", `"`, "&#39;", "'").Replace(s), "")
	s = strings.TrimSpace(spaceRe.ReplaceAllStringFunc(s, func(m string) string {
		if strings.Contains(m, "\n") {
			return "\n\n"
		}
		return " "
	}))
	return truncateRunes(s, limit) + ellipsisIfTruncated(s, limit)
}

// ellipsisIfTruncated returns "…" when s has more than n runes.
func ellipsisIfTruncated(s string, n int) string {
	if n <= 0 {
		return ""
	}
	c := 0
	for range s {
		c++
		if c > n {
			return "…"
		}
	}
	return ""
}

var courseCodeRe = regexp.MustCompile(`^[A-Z]{1,2}-([A-Z])`)

// cleanCourse turns "P-BIOLOGY - Q2000XX - NGUYEN - Period 04" into "Biology".
func cleanCourse(name string) string {
	n := courseCodeRe.ReplaceAllString(strings.TrimSpace(name), "$1")
	n = strings.TrimSpace(strings.SplitN(n, " - ", 2)[0])
	if n != strings.ToUpper(n) {
		return n
	}
	words := strings.Fields(n)
	for i, w := range words {
		parts := strings.Split(w, "/")
		for j, p := range parts {
			keep := strings.ContainsAny(p, "0123456789") || p == "AP" || p == "IB" || p == "BC" || p == "AB"
			if !keep && len(p) > 0 {
				parts[j] = p[:1] + strings.ToLower(p[1:])
			}
		}
		words[i] = strings.Join(parts, "/")
	}
	return strings.Join(words, " ")
}

type canvasETagEntry struct {
	etag string
	body []byte
	next string
}

var (
	canvasETagMu sync.Mutex
	canvasETags  = map[string]canvasETagEntry{}
)

// parseNextLink extracts a same-origin relative path for rel="next" from an HTTP Link header.
func parseNextLink(linkHeader, baseURL string) string {
	if linkHeader == "" {
		return ""
	}
	base, err := url.Parse(baseURL)
	if err != nil || base.Scheme == "" || base.Host == "" {
		return ""
	}
	for _, part := range strings.Split(linkHeader, ",") {
		segs := strings.Split(strings.TrimSpace(part), ";")
		if len(segs) < 2 {
			continue
		}
		isNext := false
		for _, p := range segs[1:] {
			if strings.EqualFold(strings.TrimSpace(p), `rel="next"`) {
				isNext = true
				break
			}
		}
		if !isNext {
			continue
		}
		raw := strings.TrimSpace(segs[0])
		if !strings.HasPrefix(raw, "<") || !strings.HasSuffix(raw, ">") {
			continue
		}
		u, err := url.Parse(raw[1 : len(raw)-1])
		if err != nil {
			continue
		}
		// Never follow a cross-origin next link (would leak Authorization: Bearer).
		if (u.Scheme != "" && !strings.EqualFold(u.Scheme, base.Scheme)) ||
			(u.Host != "" && !strings.EqualFold(u.Host, base.Host)) {
			return ""
		}
		return u.RequestURI()
	}
	return ""
}

func (s *Server) canvasGetPage(ctx context.Context, path string, out any) (string, error) {
	if s.integ().CanvasToken == "" {
		return "", fmt.Errorf("no server-side Canvas token: set CANVAS_API_TOKEN in the relay's .env")
	}
	base := strings.TrimRight(s.canvasBase(), "/")
	if err := checkPostableURL(base); err != nil {
		return "", fmt.Errorf("CANVAS_BASE_URL: %w", err)
	}
	fullURL := base + path
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, fullURL, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Authorization", "Bearer "+s.integ().CanvasToken)
	canvasETagMu.Lock()
	cached, hasCached := canvasETags[fullURL]
	canvasETagMu.Unlock()
	if hasCached && cached.etag != "" {
		req.Header.Set("If-None-Match", cached.etag)
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return "", fmt.Errorf("canvas unreachable")
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotModified && hasCached {
		return cached.next, json.Unmarshal(cached.body, out)
	}
	if resp.StatusCode >= 300 {
		return "", fmt.Errorf("canvas returned %d for %s", resp.StatusCode, strings.SplitN(path, "?", 2)[0])
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return "", err
	}
	next := parseNextLink(resp.Header.Get("Link"), base)
	if etag := resp.Header.Get("ETag"); etag != "" {
		canvasETagMu.Lock()
		if len(canvasETags) > 64 {
			canvasETags = map[string]canvasETagEntry{}
		}
		canvasETags[fullURL] = canvasETagEntry{etag: etag, body: body, next: next}
		canvasETagMu.Unlock()
	}
	return next, json.Unmarshal(body, out)
}

func (s *Server) canvasGet(ctx context.Context, path string, out any) error {
	_, err := s.canvasGetPage(ctx, path, out)
	return err
}

func canvasGetAll[T any](s *Server, ctx context.Context, path string, maxPages int) ([]T, error) {
	if maxPages <= 0 {
		maxPages = 10
	}
	var all []T
	cur := path
	for page := 0; page < maxPages && cur != ""; page++ {
		var chunk []T
		next, err := s.canvasGetPage(ctx, cur, &chunk)
		if err != nil {
			return nil, err
		}
		all = append(all, chunk...)
		cur = next
	}
	return all, nil
}

type canvasCourse struct {
	ID          json.Number `json:"id"`
	Name        string      `json:"name"`
	Syllabus    string      `json:"syllabus_body"`
	Enrollments []struct {
		Score *float64 `json:"computed_current_score"`
		Grade *string  `json:"computed_current_grade"`
	} `json:"enrollments"`
}

type exploreArgs struct {
	What    string `json:"what"`
	Course  string `json:"course"`
	Search  string `json:"search"`
	Refresh bool   `json:"refresh"`
}

// parseCourseTeacherPeriod extracts teacher and period from a Canvas course
// name like "P-BIOLOGY - Q2000XX - NGUYEN - Period 04" -> ("Nguyen", "04").
// Teacher is title-cased; period keeps its digits (e.g. "4"). Empty when absent.
func parseCourseTeacherPeriod(name string) (teacher, period string) {
	parts := strings.Split(name, " - ")
	for i, p := range parts {
		low := strings.ToLower(strings.TrimSpace(p))
		if strings.HasPrefix(low, "period") {
			rest := strings.TrimSpace(low[len("period"):])
			rest = strings.Trim(rest, "#: ")
			if rest != "" {
				period = rest
			}
			continue
		}
		if i >= 1 && p == strings.ToUpper(p) && len(strings.Fields(p)) <= 3 && !strings.ContainsAny(p, "0123456789") {
			w := strings.Fields(strings.ToLower(p))
			for j := range w {
				if len(w[j]) > 0 {
					w[j] = strings.ToUpper(w[j][:1]) + w[j][1:]
				}
			}
			teacher = strings.Join(w, " ")
		}
	}
	return teacher, period
}

func (s *Server) canvasConfigured() bool {
	return s.integ() != nil && s.integ().CanvasToken != ""
}

type canvasCacheEntry struct {
	at  time.Time
	out map[string]any
}

type canvasCoursesEntry struct {
	at      time.Time
	courses []canvasCourse
}

var (
	canvasCacheMu        sync.Mutex
	canvasCache          = map[string]canvasCacheEntry{}
	canvasCoursesCacheMu sync.Mutex
	canvasCoursesCache   = map[string]canvasCoursesEntry{}
)

// fetchCoursesParallel runs fn across pick with up to 4 concurrent workers, preserving course order.
func fetchCoursesParallel[T any](pick []canvasCourse, fn func(canvasCourse) ([]T, error)) ([]T, error) {
	type res struct {
		items []T
		err   error
	}
	results := make([]res, len(pick))
	sem := make(chan struct{}, 4)
	var wg sync.WaitGroup
	for i, c := range pick {
		wg.Add(1)
		go func(idx int, course canvasCourse) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			items, err := fn(course)
			results[idx] = res{items: items, err: err}
		}(i, c)
	}
	wg.Wait()
	var out []T
	for _, r := range results {
		if r.err != nil {
			return nil, r.err
		}
		out = append(out, r.items...)
	}
	return out, nil
}

// canvasExplore lets the AI dig through classes: courses+grades, assignments, announcements,
// modules, syllabus. Output is condensed text-friendly JSON, cached for 90s with concurrent course fetches.
func (s *Server) canvasExplore(ctx context.Context, a exploreArgs) (map[string]any, error) {
	cacheKey := strings.ToLower(s.canvasBase() + "|" + a.What + "|" + a.Course + "|" + a.Search)
	if !a.Refresh {
		canvasCacheMu.Lock()
		ent, ok := canvasCache[cacheKey]
		canvasCacheMu.Unlock()
		if ok && time.Since(ent.at) < 10*time.Minute {
			return ent.out, nil
		}
	}
	var courses []canvasCourse
	if !a.Refresh {
		canvasCoursesCacheMu.Lock()
		cent, ok := canvasCoursesCache[s.canvasBase()]
		canvasCoursesCacheMu.Unlock()
		if ok && time.Since(cent.at) < 60*time.Second {
			courses = cent.courses
		}
	}
	if courses == nil {
		var err error
		courses, err = canvasGetAll[canvasCourse](s, ctx, "/api/v1/courses?enrollment_state=active&include[]=total_scores&per_page=50", 5)
		if err != nil {
			return nil, err
		}
		canvasCoursesCacheMu.Lock()
		if len(canvasCoursesCache) > 20 {
			canvasCoursesCache = map[string]canvasCoursesEntry{}
		}
		canvasCoursesCache[s.canvasBase()] = canvasCoursesEntry{at: time.Now(), courses: courses}
		canvasCoursesCacheMu.Unlock()
	}
	pick := []canvasCourse{}
	for _, c := range courses {
		if a.Course == "" || strings.Contains(strings.ToLower(c.Name+" "+cleanCourse(c.Name)), strings.ToLower(a.Course)) {
			pick = append(pick, c)
		}
	}
	if len(pick) == 0 {
		return nil, fmt.Errorf("no active course matches %q", a.Course)
	}
	q := strings.ToLower(a.Search)
	match := func(parts ...string) bool {
		return q == "" || strings.Contains(strings.ToLower(strings.Join(parts, " ")), q)
	}
	what := a.What
	if what == "" {
		what = "courses"
	}
	out := map[string]any{"what": what}
	switch what {
	case "courses", "grades":
		list := []map[string]any{}
		for _, c := range pick {
			teacher, period := parseCourseTeacherPeriod(c.Name)
			m := map[string]any{"id": c.ID, "course": cleanCourse(c.Name), "full_name": c.Name, "teacher": teacher, "period": period}
			if len(c.Enrollments) > 0 {
				m["current_score"], m["current_grade"] = c.Enrollments[0].Score, c.Enrollments[0].Grade
			}
			list = append(list, m)
		}
		out["courses"] = list
		if a.Course == "" && a.Search == "" {
			s.saveGradesFromCourses(list) // keeps the grade history the planner uses
		}
	case "assignments":
		list, err := fetchCoursesParallel(pick, func(course canvasCourse) ([]map[string]any, error) {
			as, err := canvasGetAll[struct {
				Name       string   `json:"name"`
				Desc       string   `json:"description"`
				Due        *string  `json:"due_at"`
				Points     *float64 `json:"points_possible"`
				URL        string   `json:"html_url"`
				Submission *struct {
					State    string   `json:"workflow_state"`
					Score    *float64 `json:"score"`
					Late     bool     `json:"late"`
					Miss     bool     `json:"missing"`
					Comments []struct {
						Author  string `json:"author_name"`
						Comment string `json:"comment"`
					} `json:"submission_comments"`
				} `json:"submission"`
			}](s, ctx, "/api/v1/courses/"+course.ID.String()+"/assignments?include[]=submission&include[]=submission_comments&order_by=due_at&per_page=100", 10)
			if err != nil {
				return nil, err
			}
			var items []map[string]any
			for _, x := range as {
				var cmtList []string
				if x.Submission != nil {
					for _, cm := range x.Submission.Comments {
						txt := strings.TrimSpace(cm.Comment)
						if txt != "" {
							if cm.Author != "" {
								cmtList = append(cmtList, cm.Author+": "+txt)
							} else {
								cmtList = append(cmtList, txt)
							}
						}
					}
				}
				if !match(x.Name, x.Desc, strings.Join(cmtList, " ")) {
					continue
				}
				dirs := htmlText(x.Desc, 1500)
				teacher, period := parseCourseTeacherPeriod(course.Name)
				m := map[string]any{"course": cleanCourse(course.Name), "teacher": teacher, "period": period, "title": x.Name, "due_at": x.Due, "points": x.Points,
					"directions": dirs, "details": htmlText(x.Desc, 400), "comments": cmtList, "url": x.URL}
				if x.Submission != nil {
					m["status"], m["score"], m["late"], m["missing"] = x.Submission.State, x.Submission.Score, x.Submission.Late, x.Submission.Miss
				}
				items = append(items, m)
			}
			return items, nil
		})
		if err != nil {
			return nil, err
		}
		if list == nil {
			list = []map[string]any{}
		}
		// Keep the soonest 60: sort by due_at ascending (nil/empty due last,
		// ties keep discovery order), then take the first 60.
		sort.SliceStable(list, func(i, j int) bool {
			di, _ := list[i]["due_at"].(*string)
			dj, _ := list[j]["due_at"].(*string)
			si, sj := "", ""
			if di != nil {
				si = *di
			}
			if dj != nil {
				sj = *dj
			}
			if si == "" && sj != "" {
				return false
			}
			if sj == "" && si != "" {
				return true
			}
			return si < sj
		})
		if len(list) > 60 {
			list = list[:60]
		}
		out["assignments"] = list
	case "announcements":
		params := url.Values{}
		for _, c := range pick {
			params.Add("context_codes[]", "course_"+c.ID.String())
		}
		params.Set("start_date", s.now().AddDate(0, 0, -30).Format(dateLayout))
		params.Set("per_page", "100")
		anns, err := canvasGetAll[struct {
			Title   string `json:"title"`
			Message string `json:"message"`
			Posted  string `json:"posted_at"`
			Context string `json:"context_code"`
			URL     string `json:"html_url"`
		}](s, ctx, "/api/v1/announcements?"+params.Encode(), 5)
		if err != nil {
			return nil, err
		}
		names := map[string]string{}
		for _, c := range pick {
			names["course_"+c.ID.String()] = cleanCourse(c.Name)
		}
		list := []map[string]any{}
		for _, x := range anns {
			if match(x.Title, x.Message) {
				list = append(list, map[string]any{"course": names[x.Context], "title": x.Title, "posted_at": x.Posted,
					"text": htmlText(x.Message, 600), "url": x.URL})
			}
		}
		out["announcements"] = list
	case "modules":
		list, err := fetchCoursesParallel(pick, func(c canvasCourse) ([]map[string]any, error) {
			mods, err := canvasGetAll[struct {
				Name  string `json:"name"`
				Items []struct {
					Title string `json:"title"`
					Type  string `json:"type"`
				} `json:"items"`
			}](s, ctx, "/api/v1/courses/"+c.ID.String()+"/modules?include[]=items&per_page=50", 5)
			if err != nil {
				return nil, err
			}
			var itemsOut []map[string]any
			for _, m := range mods {
				items := []string{}
				for _, it := range m.Items {
					if match(m.Name, it.Title) {
						items = append(items, it.Type+": "+it.Title)
					}
				}
				if len(items) > 0 || match(m.Name) {
					itemsOut = append(itemsOut, map[string]any{"course": cleanCourse(c.Name), "module": m.Name, "items": items})
				}
			}
			return itemsOut, nil
		})
		if err != nil {
			return nil, err
		}
		if list == nil {
			list = []map[string]any{}
		}
		out["modules"] = list
	case "syllabus":
		list, err := fetchCoursesParallel(pick, func(c canvasCourse) ([]map[string]any, error) {
			var full canvasCourse
			if err := s.canvasGet(ctx, "/api/v1/courses/"+c.ID.String()+"?include[]=syllabus_body", &full); err != nil {
				return nil, err
			}
			teacher, period := parseCourseTeacherPeriod(c.Name)
			return []map[string]any{map[string]any{"course": cleanCourse(c.Name), "teacher": teacher, "period": period, "syllabus": htmlText(full.Syllabus, 3000)}}, nil
		})
		if err != nil {
			return nil, err
		}
		if list == nil {
			list = []map[string]any{}
		}
		out["syllabus"] = list
	default:
		return nil, fmt.Errorf("what must be courses, grades, assignments, announcements, modules, or syllabus")
	}
	canvasCacheMu.Lock()
	if len(canvasCache) > 20 {
		canvasCache = map[string]canvasCacheEntry{}
	}
	canvasCache[cacheKey] = canvasCacheEntry{at: time.Now(), out: out}
	canvasCacheMu.Unlock()
	return out, nil
}

// knowledgeSnapshot builds the combined school/classes/syllabus/homework/
// class-notes/teachers/graph snapshot shared by GET /api/knowledge and the
// get_school_knowledge MCP tool. Live Canvas data is merged in when configured
// and refresh is set or the cache is cold; Canvas failures degrade gracefully.
func (s *Server) knowledgeSnapshot(topic, courseFilter, query string, refresh bool) (map[string]any, error) {
	_, st, err := s.store.Get()
	if err != nil {
		return nil, err
	}
	now := s.now()
	topic = strings.ToLower(strings.TrimSpace(topic))
	if topic == "" {
		topic = "all"
	}
	switch topic {
	case "all", "school", "classes", "syllabus", "homework", "class_notes", "teachers", "graph":
	default:
		return nil, fmt.Errorf("topic must be all, school, classes, syllabus, homework, class_notes, teachers, or graph")
	}
	if len([]rune(courseFilter)) > 120 {
		return nil, fmt.Errorf("course filter too long (max 120 letters)")
	}
	if len([]rune(query)) > 200 {
		return nil, fmt.Errorf("query too long (max 200 letters)")
	}
	want := func(names ...string) bool {
		if topic == "all" {
			return true
		}
		for _, n := range names {
			if topic == n {
				return true
			}
		}
		return false
	}
	cf := strings.ToLower(strings.TrimSpace(courseFilter))
	q := strings.ToLower(strings.TrimSpace(query))
	matchCourse := func(parts ...string) bool {
		if cf == "" {
			return true
		}
		return strings.Contains(strings.ToLower(strings.Join(parts, " ")), cf)
	}
	matchQuery := func(parts ...string) bool {
		if q == "" {
			return true
		}
		return strings.Contains(strings.ToLower(strings.Join(parts, " ")), q)
	}
	out := map[string]any{"topic": topic, "now": now.Format(localLayout)}
	if cf != "" {
		out["course_filter"] = courseFilter
	}
	if q != "" {
		out["query"] = query
	}
	// School rules / rotation.
	if want("school", "all") {
		out["school"] = map[string]any{
			"rules":       st.Rules,
			"school_days": st.Rules.SchoolDays, "rest_days": st.Rules.RestDays,
			"school_start": st.Rules.SchoolStart, "school_end": st.Rules.SchoolEnd,
			"school_end_by_day": st.Rules.SchoolEndByDay,
			"day_focus":         st.Rules.DayFocus, "goal_days": st.Rules.GoalDays,
			"no_school_dates":     st.Rules.NoSchoolDates,
			"is_school_day_today": isSchoolDay(st.Rules, now),
			"holiday_today":       schoolHolidayName(now),
		}
	}
	// Classes + syllabus from stored CourseContexts.
	contexts := []CourseContext{}
	for _, c := range sanitizeCourseContexts(st.CourseContexts) {
		if !matchCourse(c.Course, c.Teacher, c.CurrentUnit) {
			continue
		}
		if !matchQuery(c.Course, c.Teacher, c.Syllabus, c.CurrentUnit, strings.Join(moduleNames(c.Modules), " "), strings.Join(moduleNames(c.Announcements), " ")) {
			continue
		}
		contexts = append(contexts, c)
	}
	if contexts == nil {
		contexts = []CourseContext{}
	}
	// Live Canvas syllabus/assignments when configured and needed.
	var liveSyllabus, liveAssignments []map[string]any
	var canvasErr string
	needCanvas := s.canvasConfigured() && (want("syllabus", "classes", "homework", "all"))
	if needCanvas {
		ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
		syl, serr := s.canvasExplore(ctx, exploreArgs{What: "syllabus", Course: courseFilter, Refresh: refresh})
		if serr != nil {
			canvasErr = serr.Error()
		} else if v, ok := syl["syllabus"].([]map[string]any); ok {
			liveSyllabus = v
		}
		if want("homework", "all") {
			asg, aerr := s.canvasExplore(ctx, exploreArgs{What: "assignments", Course: courseFilter, Refresh: refresh})
			if aerr != nil && canvasErr == "" {
				canvasErr = aerr.Error()
			} else if v, ok := asg["assignments"].([]map[string]any); ok {
				liveAssignments = v
			}
		}
		cancel()
	}
	if want("classes", "syllabus", "all") {
		merged := mergeCourseContextsWithCanvas(contexts, liveSyllabus)
		out["course_contexts"] = merged
		out["classes"] = merged
		if liveSyllabus != nil {
			out["canvas_syllabus"] = liveSyllabus
		}
	}
	// Open homework (state tasks) with directions.
	if want("homework", "all") {
		hw := []map[string]any{}
		for _, t := range st.Tasks {
			if t.Status != "open" || t.WorkMode == "classwork" {
				continue
			}
			if !matchCourse(t.Course, t.Title) || !matchQuery(t.Course, t.Title, t.Description) {
				continue
			}
			hw = append(hw, map[string]any{
				"id": t.ID, "course": t.Course, "title": t.Title, "due_at": t.DueAt,
				"category": t.Category, "task_type": t.TaskType, "est_minutes": t.EstMinutes,
				"priority": t.Priority, "directions": t.Description, "first_step": t.FirstStep,
				"points": t.Points,
			})
		}
		sort.Slice(hw, func(i, j int) bool { return fmt.Sprint(hw[i]["due_at"]) < fmt.Sprint(hw[j]["due_at"]) })
		if len(hw) > 60 {
			hw = hw[:60]
		}
		out["open_homework"] = hw
		if liveAssignments != nil {
			out["canvas_assignments"] = liveAssignments
		}
	}
	// Class notes + nodes.
	if want("class_notes", "all") {
		notes := []ClassNoteRecord{}
		for _, n := range st.ClassNotes {
			if !matchCourse(n.ClassName, n.Teacher) || !matchQuery(n.ClassName, n.Teacher, n.Summary, n.FileName) {
				continue
			}
			notes = append(notes, n)
		}
		if notes == nil {
			notes = []ClassNoteRecord{}
		}
		if len(notes) > 20 {
			notes = notes[len(notes)-20:]
		}
		nodes := []ClassNoteNode{}
		for _, n := range st.ClassNoteNodes {
			if !matchCourse(n.ClassName, n.Subject, n.Label) || !matchQuery(n.Label, n.Detail, n.ClassName, n.Subject) {
				continue
			}
			nodes = append(nodes, n)
			if len(nodes) >= 60 {
				break
			}
		}
		if nodes == nil {
			nodes = []ClassNoteNode{}
		}
		out["class_notes"] = notes
		out["class_note_nodes"] = nodes
	}
	// Teacher profiles.
	if want("teachers", "class_notes", "all") {
		profs := []TeacherClassProfile{}
		for _, p := range st.TeacherProfiles {
			if !matchCourse(p.ClassName, p.Teacher, p.Subject) {
				continue
			}
			if q != "" {
				hay := p.ClassName + " " + p.Teacher + " " + p.Subject
				for k := range p.Keywords {
					hay += " " + k
				}
				if !strings.Contains(strings.ToLower(hay), q) {
					continue
				}
			}
			profs = append(profs, *sanitizeTeacherProfile(&p))
		}
		if profs == nil {
			profs = []TeacherClassProfile{}
		}
		if len(profs) > 40 {
			profs = profs[:40]
		}
		out["teacher_profiles"] = profs
	}
	// Worksheets (brief).
	if want("all") {
		ws := []map[string]any{}
		for i := len(st.Worksheets) - 1; i >= 0 && len(ws) < 10; i-- {
			w := st.Worksheets[i]
			if !matchCourse(w.Course, w.Title, w.Track) {
				continue
			}
			ws = append(ws, map[string]any{"id": w.ID, "title": w.Title, "course": w.Course, "track": w.Track, "subtitle": w.Subtitle})
		}
		out["worksheets"] = ws
	}
	// Study graph highlights / bottlenecks.
	if want("graph", "all") {
		g := BuildStudyGraph(st, now)
		rep := queryBuiltStudyGraph(g, query, 400)
		out["graph"] = map[string]any{
			"stats": rep.Stats, "summary_lines": rep.SummaryLines,
			"top_bridges": rep.TopBridges, "query_hits": rep.QueryHits,
		}
		out["bottlenecks"] = rep.SummaryLines
	}
	if canvasErr != "" {
		out["canvas_note"] = "live Canvas unavailable: " + canvasErr
	}
	// Concise human-readable lines for agents that skim text content.
	out["summary_lines"] = knowledgeSummaryLines(st, contexts, now)
	return out, nil
}

func mergeCourseContextsWithCanvas(stored []CourseContext, live []map[string]any) []CourseContext {
	if len(live) == 0 {
		return stored
	}
	byCourse := map[string]int{}
	out := append([]CourseContext(nil), stored...)
	for i := range out {
		byCourse[strings.ToLower(out[i].Course)] = i
	}
	for _, m := range live {
		course, _ := m["course"].(string)
		if course == "" {
			continue
		}
		syl, _ := m["syllabus"].(string)
		teacher, _ := m["teacher"].(string)
		period, _ := m["period"].(string)
		if idx, ok := byCourse[strings.ToLower(course)]; ok {
			if out[idx].Syllabus == "" {
				out[idx].Syllabus = syl
			}
			if out[idx].Teacher == "" {
				out[idx].Teacher = teacher
			}
			if out[idx].Period == "" {
				out[idx].Period = period
			}
			continue
		}
		out = append(out, CourseContext{Course: course, Teacher: teacher, Period: period, Syllabus: syl})
		byCourse[strings.ToLower(course)] = len(out) - 1
	}
	return out
}

// knowledgeSummaryLines renders concise class/syllabus/recent-note lines.
func knowledgeSummaryLines(st *State, contexts []CourseContext, now time.Time) []string {
	lines := []string{}
	for _, c := range contexts {
		line := "Class: " + c.Course
		if c.Teacher != "" {
			line += " (" + c.Teacher + ")"
		}
		if c.Period != "" {
			line += " period " + c.Period
		}
		if c.CurrentUnit != "" {
			line += " — unit: " + c.CurrentUnit
		}
		lines = append(lines, line)
		if c.Syllabus != "" {
			syl := c.Syllabus
			if len([]rune(syl)) > 300 {
				syl = string([]rune(syl)[:300])
			}
			lines = append(lines, "Syllabus ("+c.Course+"): "+syl)
		}
		if len(lines) >= 20 {
			break
		}
	}
	for i := len(st.ClassNotes) - 1; i >= 0 && len(lines) < 20; i-- {
		n := st.ClassNotes[i]
		line := "Recent class note: " + n.ClassName
		if n.Teacher != "" {
			line += " (" + n.Teacher + ")"
		}
		if n.CreatedAt != "" {
			line += " " + n.CreatedAt
		}
		if n.Summary != "" {
			s := n.Summary
			if len([]rune(s)) > 160 {
				s = string([]rune(s)[:160])
			}
			line += " — " + s
		}
		lines = append(lines, line)
	}
	_ = now
	return lines
}

func (s *Server) knowledgeHTTP(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	refresh := q.Get("refresh") == "1" || strings.EqualFold(q.Get("refresh"), "true")
	out, err := s.knowledgeSnapshot(q.Get("topic"), q.Get("course"), q.Get("q"), refresh)
	if fail500(w, err) {
		return
	}
	writeJSON(w, http.StatusOK, out)
}

// ------------------------------------------------------------------ Discord
func (s *Server) pollDiscord(ctx context.Context) ([]InboxItem, error) {
	d := s.integ().Discord
	if d.BotToken == "" || len(d.ChannelIDs) == 0 {
		return nil, nil
	}
	items := []InboxItem{}
	for _, ch := range d.ChannelIDs {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, d.APIBase+"/channels/"+url.PathEscape(ch)+"/messages?limit=30", nil)
		if err != nil {
			return items, fmt.Errorf("discord request: %w", err)
		}
		req.Header.Set("Authorization", "Bot "+d.BotToken)
		resp, err := s.client.Do(req)
		if err != nil {
			return items, fmt.Errorf("discord unreachable")
		}
		var msgs []struct {
			ID        string `json:"id"`
			Content   string `json:"content"`
			Timestamp string `json:"timestamp"`
			Author    struct {
				Username string `json:"username"`
				Bot      bool   `json:"bot"`
			} `json:"author"`
		}
		err = json.NewDecoder(io.LimitReader(resp.Body, 2<<20)).Decode(&msgs)
		resp.Body.Close()
		if resp.StatusCode >= 300 || err != nil {
			return items, fmt.Errorf("%s", discordErr(resp.StatusCode, "channel "+ch))
		}
		for _, m := range msgs {
			if m.Author.Bot || strings.TrimSpace(m.Content) == "" {
				continue
			}
			text := m.Content
			if len([]rune(text)) > 1500 {
				text = truncateRunes(text, 1500) + "…"
			}
			items = append(items, InboxItem{Source: "discord", ExternalID: "discord:" + m.ID, From: m.Author.Username,
				Subject: firstLine(text, 80), Text: text, ReceivedAt: m.Timestamp, Tags: []string{"club"},
				URL: "https://discord.com/channels/@me/" + ch + "/" + m.ID})
		}
	}
	return items, nil
}

func (s *Server) postDiscord(ctx context.Context, content string) error {
	if s.integ().Discord.WebhookURL == "" {
		return fmt.Errorf("DISCORD_WEBHOOK_URL is not set")
	}
	if err := checkPostableURL(s.integ().Discord.WebhookURL); err != nil {
		return fmt.Errorf("DISCORD_WEBHOOK_URL: %w", err)
	}
	if len([]rune(content)) > 1900 {
		content = truncateRunes(content, 1900) + "…"
	}
	body, _ := json.Marshal(map[string]any{"content": content, "allowed_mentions": map[string]any{"parse": []string{}}})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.integ().Discord.WebhookURL, bytes.NewReader(body))
	if err != nil {
		return fmt.Errorf("discord webhook request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := s.client.Do(req)
	if err != nil {
		return fmt.Errorf("discord unreachable")
	}
	resp.Body.Close()
	if resp.StatusCode >= 300 {
		return fmt.Errorf("discord webhook returned %d", resp.StatusCode)
	}
	return nil
}

func firstLine(s string, n int) string {
	s = strings.TrimSpace(strings.SplitN(s, "\n", 2)[0])
	if len([]rune(s)) > n {
		s = truncateRunes(s, n) + "…"
	}
	return s
}

// ------------------------------------------------------------------ IMAP (minimal client)

type imapConn struct {
	c   net.Conn
	r   *bufio.Reader
	seq int
}

func dialIMAP(cfg IMAPConfig) (*imapConn, error) {
	d := &net.Dialer{Timeout: 15 * time.Second}
	var c net.Conn
	var err error
	if cfg.Plain {
		c, err = d.Dial("tcp", cfg.Addr)
	} else {
		host, _, _ := net.SplitHostPort(cfg.Addr)
		c, err = tls.DialWithDialer(d, "tcp", cfg.Addr, &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12})
	}
	if err != nil {
		return nil, fmt.Errorf("imap connect failed")
	}
	_ = c.SetDeadline(time.Now().Add(60 * time.Second))
	ic := &imapConn{c: c, r: bufio.NewReaderSize(c, 8192)}
	if _, err := ic.r.ReadString('\n'); err != nil { // greeting
		c.Close()
		return nil, err
	}
	return ic, nil
}

func imapQuote(s string) string {
	return `"` + strings.NewReplacer(`\`, `\\`, `"`, `\"`).Replace(s) + `"`
}

// cmd sends a command and returns untagged response lines with literals inlined as
// separate byte chunks.
func (ic *imapConn) cmd(format string, a ...any) ([][]byte, error) {
	ic.seq++
	tag := fmt.Sprintf("a%d", ic.seq)
	if _, err := fmt.Fprintf(ic.c, "%s %s\r\n", tag, fmt.Sprintf(format, a...)); err != nil {
		return nil, err
	}
	var out [][]byte
	for {
		line, err := ic.r.ReadString('\n')
		if err != nil {
			return out, err
		}
		if strings.HasPrefix(line, tag+" ") {
			if !strings.HasPrefix(line, tag+" OK") {
				return out, fmt.Errorf("imap: %s", strings.TrimSpace(strings.TrimPrefix(line, tag)))
			}
			return out, nil
		}
		out = append(out, []byte(line))
		for { // literal {n}
			trim := strings.TrimRight(line, "\r\n")
			if !strings.HasSuffix(trim, "}") {
				break
			}
			i := strings.LastIndex(trim, "{")
			n, err := strconv.Atoi(trim[i+1 : len(trim)-1])
			if err != nil || n > 1<<20 {
				break
			}
			buf := make([]byte, n)
			if _, err := io.ReadFull(ic.r, buf); err != nil {
				return out, err
			}
			out = append(out, buf)
			line, err = ic.r.ReadString('\n')
			if err != nil {
				return out, err
			}
			out = append(out, []byte(line))
		}
	}
}

func (s *Server) pollEmail() ([]InboxItem, error) {
	cfg := s.integ().IMAP
	if cfg.Addr == "" || cfg.User == "" {
		return nil, nil
	}
	ic, err := dialIMAP(cfg)
	if err != nil {
		return nil, err
	}
	defer ic.c.Close()
	if _, err := ic.cmd("LOGIN %s %s", imapQuote(cfg.User), imapQuote(cfg.Password)); err != nil {
		return nil, fmt.Errorf("imap login failed")
	}
	defer ic.cmd("LOGOUT") //nolint:errcheck
	if _, err := ic.cmd("EXAMINE INBOX"); err != nil {
		return nil, err
	}
	since := s.now().AddDate(0, 0, -14).Format("02-Jan-2006")
	lines, err := ic.cmd("UID SEARCH SINCE %s", since)
	if err != nil {
		return nil, err
	}
	var uids []string
	for _, l := range lines {
		if f := strings.Fields(string(l)); len(f) > 2 && f[1] == "SEARCH" {
			uids = append(uids, f[2:]...)
		}
	}
	if len(uids) > 25 {
		uids = uids[len(uids)-25:]
	}
	items := []InboxItem{}
	for _, uid := range uids {
		chunks, err := ic.cmd("UID FETCH %s (BODY.PEEK[]<0.65536>)", uid)
		if err != nil {
			continue
		}
		var raw []byte
		for _, c := range chunks {
			if len(c) > len(raw) && !bytes.HasPrefix(c, []byte("* ")) {
				raw = c
			}
		}
		it, ok := parseEmail(raw, cfg)
		if ok {
			it.ExternalID = "email:" + uid
			items = append(items, it)
		}
	}
	return items, nil
}

func parseEmail(raw []byte, cfg IMAPConfig) (InboxItem, bool) {
	msg, err := mail.ReadMessage(bytes.NewReader(raw))
	if err != nil {
		return InboxItem{}, false
	}
	dec := new(mime.WordDecoder)
	from, _ := dec.DecodeHeader(msg.Header.Get("From"))
	subj, _ := dec.DecodeHeader(msg.Header.Get("Subject"))
	hay := strings.ToLower(from + " " + subj)
	if len(cfg.Filters) > 0 {
		hit := false
		for _, f := range cfg.Filters {
			hit = hit || strings.Contains(hay, strings.ToLower(f))
		}
		if !hit {
			return InboxItem{}, false
		}
	}
	tags := []string{"club"}
	for _, k := range cfg.Counselor {
		if strings.Contains(hay, strings.ToLower(k)) {
			tags = []string{"counselor"}
		}
	}
	when := msg.Header.Get("Date")
	if t, err := mail.ParseDate(when); err == nil {
		when = t.Format(time.RFC3339)
	}
	text := bodyText(msg.Header.Get("Content-Type"), msg.Header.Get("Content-Transfer-Encoding"), msg.Body)
	if len([]rune(text)) > 1500 {
		text = truncateRunes(text, 1500) + "…"
	}
	return InboxItem{Source: "email", From: from, Subject: subj, Text: text, ReceivedAt: when, Tags: tags}, true
}

func decodeBody(enc string, r io.Reader) []byte {
	var rd io.Reader = r
	switch strings.ToLower(strings.TrimSpace(enc)) {
	case "quoted-printable":
		rd = quotedprintable.NewReader(r)
	case "base64":
		rd = base64.NewDecoder(base64.StdEncoding, newLineStripper(r))
	}
	b, _ := io.ReadAll(io.LimitReader(rd, 64<<10))
	return b
}

func bodyText(ctype, enc string, r io.Reader) string {
	mt, params, err := mime.ParseMediaType(ctype)
	if err != nil || ctype == "" {
		mt = "text/plain"
	}
	if strings.HasPrefix(mt, "multipart/") {
		mr := multipart.NewReader(r, params["boundary"])
		var html string
		for {
			p, err := mr.NextPart()
			if err != nil {
				break
			}
			t := bodyText(p.Header.Get("Content-Type"), p.Header.Get("Content-Transfer-Encoding"), p)
			pt, _, _ := mime.ParseMediaType(p.Header.Get("Content-Type"))
			if pt == "text/plain" && strings.TrimSpace(t) != "" {
				return t
			}
			if html == "" {
				html = t
			}
		}
		return html
	}
	b := string(decodeBody(enc, r))
	if mt == "text/html" {
		return htmlText(b, 4000)
	}
	return strings.TrimSpace(b)
}

type lineStripper struct{ r io.Reader }

func newLineStripper(r io.Reader) io.Reader { return &lineStripper{r} }
func (l *lineStripper) Read(p []byte) (int, error) {
	n, err := l.r.Read(p)
	j := 0
	for i := 0; i < n; i++ {
		if p[i] != '\r' && p[i] != '\n' {
			p[j] = p[i]
			j++
		}
	}
	return j, err
}

// ------------------------------------------------------------------ SMTP

var headerSafe = strings.NewReplacer("\r", " ", "\n", " ")

func (s *Server) sendEmail(d Draft) error {
	c := s.integ().SMTP
	if c.Addr == "" || c.From == "" {
		return fmt.Errorf("SMTP_ADDR / SMTP_FROM are not set")
	}
	to, err := mail.ParseAddressList(d.To)
	if err != nil || len(to) == 0 {
		return fmt.Errorf("bad recipient address")
	}
	rcpt := []string{}
	for _, a := range to {
		rcpt = append(rcpt, a.Address)
	}
	var msg bytes.Buffer
	fmt.Fprintf(&msg, "From: %s\r\nTo: %s\r\nSubject: %s\r\nDate: %s\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n%s\r\n",
		headerSafe.Replace(c.From), headerSafe.Replace(d.To), mime.QEncoding.Encode("utf-8", headerSafe.Replace(d.Subject)),
		s.now().Format(time.RFC1123Z), strings.ReplaceAll(d.Body, "\n", "\r\n"))
	return smtpSend(c, rcpt, msg.Bytes())
}

// ------------------------------------------------------------------ polling

// pollOnce fetches Discord + email and merges new items into the inbox (deduped).
func (s *Server) pollOnce(ctx context.Context) (int, error) {
	var all []InboxItem
	var firstErr error
	if items, err := s.pollDiscord(ctx); err != nil {
		s.integ().setErr("discord", err)
		firstErr = err
	} else {
		s.integ().setErr("discord", nil)
		all = append(all, items...)
	}
	if items, err := s.pollEmail(); err != nil {
		s.integ().setErr("email", err)
		if firstErr == nil {
			firstErr = err
		}
	} else {
		s.integ().setErr("email", nil)
		all = append(all, items...)
	}
	s.integ().mu.Lock()
	s.integ().lastPoll = s.now().Format(localLayout)
	s.integ().mu.Unlock()
	if len(all) == 0 {
		return 0, firstErr
	}
	added := 0
	_, _, err := s.store.Update(func(st *State) error {
		seen := map[string]bool{}
		for _, it := range st.Inbox {
			seen[it.ExternalID] = true
		}
		for _, it := range all {
			if seen[it.ExternalID] {
				continue
			}
			it.ID, it.Status = s.newID(), "new"
			st.Inbox = append(st.Inbox, it)
			seen[it.ExternalID] = true
			added++
		}
		sort.SliceStable(st.Inbox, func(i, j int) bool { return st.Inbox[i].ReceivedAt < st.Inbox[j].ReceivedAt })
		if added == 0 {
			return errNoChange
		}
		return nil
	})
	if err == errNoChange {
		err = nil
	}
	if err != nil {
		return 0, err
	}
	return added, firstErr
}

type noChange struct{}

func (noChange) Error() string { return "no change" }

var errNoChange error = noChange{}

func (s *Server) pollLoop(ctx context.Context) {
	for {
		// Read the settings every round: they can be saved while the relay runs.
		in := s.integ()
		st := in.Status()
		pctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
		discordRead, _ := st["discord_read"].(bool)
		emailRead, _ := st["email_read"].(bool)
		if discordRead || emailRead {
			_, _ = s.pollOnce(pctx)
		}
		if in.CanvasToken != "" {
			_, _ = s.canvasExplore(pctx, exploreArgs{What: "courses", Refresh: true})
			_, _ = s.canvasExplore(pctx, exploreArgs{What: "assignments", Refresh: true})
		}
		cancel()
		select {
		case <-ctx.Done():
			return
		case <-time.After(in.PollEvery):
		}
	}
}

package main

// Read-only web lookup for the Relay AI: Wikipedia search plus a fixed list of trusted pages.
// Only these addresses are ever fetched; the student's query never picks a URL.

import (
	"encoding/json"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"study-relay/drivepdf"
)

var (
	lookupWikiAPI = "https://en.wikipedia.org/w/api.php"
	// The AoPS wiki is left out: it blocks programs with a bot check.
	lookupPages = map[string][]string{
		"maa":    {"https://maa.org/student-programs/amc/", "https://maa.org/maa-invitational-competitions/"},
		"usaaio": {"https://www.usaaio.org/"},
	}
	lookupClient = &http.Client{Timeout: 12 * time.Second, CheckRedirect: func(req *http.Request, via []*http.Request) error {
		if len(via) > 3 || !lookupHostAllowed(req.URL.Host) {
			return fmt.Errorf("redirect away from the trusted sites")
		}
		return nil
	}}
	lookupCache sync.Map // page URL -> lookupPage
)

const lookupPageTTL = 6 * time.Hour

type lookupPage struct {
	at   time.Time
	text string
}

type lookupHit struct {
	Title string `json:"title"`
	URL   string `json:"url"`
	Text  string `json:"text"`
}

// GET /api/lookup?q=...&site=wikipedia|maa|usaaio
func (s *Server) lookupHTTP(w http.ResponseWriter, r *http.Request) {
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	site := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("site")))
	if q == "" || len(q) > 200 {
		httpError(w, http.StatusBadRequest, "q is required (under 200 characters)")
		return
	}
	if site == "" {
		site = "wikipedia"
	}
	var hits []lookupHit
	var err error
	if site == "wikipedia" {
		hits, err = lookupWikipedia(r, q)
	} else if pages, ok := lookupPages[site]; ok {
		hits, err = lookupOnPages(r, pages, q)
	} else {
		httpError(w, http.StatusBadRequest, "site must be wikipedia, maa or usaaio")
		return
	}
	if err != nil {
		httpError(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"site": site, "query": q, "results": hits})
}

func lookupHostAllowed(host string) bool {
	urls := []string{lookupWikiAPI}
	for _, p := range lookupPages {
		urls = append(urls, p...)
	}
	for _, u := range urls {
		if pu, err := url.Parse(u); err == nil && pu.Host == host {
			return true
		}
	}
	return false
}

func lookupGet(r *http.Request, u string) ([]byte, error) {
	req, err := http.NewRequestWithContext(r.Context(), "GET", u, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "StudyRelay/1.1 (personal study planner)")
	resp, err := lookupClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("could not reach %s", req.URL.Host) // no raw error: keep it short
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("%s answered %s", req.URL.Host, resp.Status)
	}
	return io.ReadAll(io.LimitReader(resp.Body, 3<<20))
}

func lookupWikipedia(r *http.Request, q string) ([]lookupHit, error) {
	v := url.Values{"action": {"query"}, "format": {"json"}, "generator": {"search"}, "gsrsearch": {q},
		"gsrlimit": {"3"}, "prop": {"extracts|info"}, "exintro": {"1"}, "explaintext": {"1"},
		"exchars": {"1200"}, "inprop": {"url"}}
	raw, err := lookupGet(r, lookupWikiAPI+"?"+v.Encode())
	if err != nil {
		return nil, err
	}
	var out struct {
		Query struct {
			Pages map[string]struct {
				Title   string `json:"title"`
				Index   int    `json:"index"`
				Extract string `json:"extract"`
				URL     string `json:"fullurl"`
			} `json:"pages"`
		} `json:"query"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, fmt.Errorf("wikipedia sent an unreadable answer")
	}
	type ranked struct {
		i int
		h lookupHit
	}
	var rs []ranked
	for _, p := range out.Query.Pages {
		rs = append(rs, ranked{p.Index, lookupHit{Title: p.Title, URL: p.URL, Text: p.Extract}})
	}
	sort.Slice(rs, func(a, b int) bool { return rs[a].i < rs[b].i })
	hits := []lookupHit{}
	for _, x := range rs {
		hits = append(hits, x.h)
	}
	return hits, nil
}

var (
	lookupSentence = regexp.MustCompile(`[^.!?]+[.!?]?`)
	lookupWhen     = regexp.MustCompile(`(?i)\b(when|date|dates|deadline|due|day|schedule)\b`)
	lookupDated    = regexp.MustCompile(`\b(January|February|March|April|May|June|July|August|September|October|November|December) \d`)
)

// lookupOnPages returns the sentences of the trusted pages that best match q. A word found in
// many sentences (like the site's own name) counts for little, so menus don't win.
func lookupOnPages(r *http.Request, pages []string, q string) ([]lookupHit, error) {
	words := lookupWords(q)
	type sentence struct {
		url, text string
		score     float64
		order     int
	}
	var all []sentence
	var lastErr error
	for _, u := range pages {
		text, err := lookupPageText(r, u)
		if err != nil {
			lastErr = err
			continue
		}
		for _, t := range lookupSentence.FindAllString(text, -1) {
			if t = strings.TrimSpace(t); len(t) > 20 && len(t) < 500 { // longer runs are menus, not sentences
				all = append(all, sentence{url: u, text: t, order: len(all)})
			}
		}
	}
	if len(all) == 0 && lastErr != nil {
		return nil, lastErr
	}
	df := map[string]int{}
	for _, w := range words {
		for _, x := range all {
			if strings.Contains(strings.ToLower(x.text), w) {
				df[w]++
			}
		}
	}
	wantDate := lookupWhen.MatchString(q)
	var hits []sentence
	for _, x := range all {
		low := strings.ToLower(x.text)
		if wantDate && lookupDated.MatchString(x.text) {
			x.score += 0.5
		}
		for _, w := range words {
			if strings.Contains(low, w) {
				x.score += 1 / float64(df[w])
			}
		}
		if x.score > 0.5 || (x.score > 0 && !wantDate) {
			hits = append(hits, x)
		}
	}
	sort.SliceStable(hits, func(a, b int) bool { return hits[a].score > hits[b].score })
	if len(hits) > 8 {
		hits = hits[:8]
	}
	sort.SliceStable(hits, func(a, b int) bool { return hits[a].order < hits[b].order }) // page order reads better
	out := []lookupHit{}
	for _, x := range hits {
		if len(x.text) > 320 {
			x.text = strings.ToValidUTF8(x.text[:320], "") // the cut can land inside a letter
		}
		out = append(out, lookupHit{URL: x.url, Text: x.text})
	}
	return out, nil
}

func lookupPageText(r *http.Request, u string) (string, error) {
	if c, ok := lookupCache.Load(u); ok && time.Since(c.(lookupPage).at) < lookupPageTTL {
		return c.(lookupPage).text, nil
	}
	raw, err := lookupGet(r, u)
	if err != nil {
		return "", err
	}
	text := html.UnescapeString(drivepdf.ExtractReadableText("page.html", "text/html", raw))
	text = strings.Join(strings.Fields(text), " ")
	lookupCache.Store(u, lookupPage{at: time.Now(), text: text})
	return text, nil
}

var lookupStop = map[string]bool{"the": true, "and": true, "for": true, "when": true, "what": true,
	"are": true, "does": true, "how": true, "who": true, "with": true, "this": true, "that": true, "from": true, "will": true}

func lookupWords(q string) []string {
	var out []string
	for _, w := range strings.FieldsFunc(strings.ToLower(q), func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9')
	}) {
		if len(w) > 3 && strings.HasSuffix(w, "s") {
			w = strings.TrimSuffix(w, "s") // "dates" finds "date"
		}
		if len(w) >= 3 && !lookupStop[w] {
			out = append(out, w)
		}
	}
	return out
}

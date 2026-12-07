package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"unicode/utf8"
)

// The lookup reads only the configured pages, returns the matching sentences with their
// source, searches Wikipedia, and refuses sites that are not on the list.
func TestLookupTrustedSitesOnly(t *testing.T) {
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/aime":
			_, _ = w.Write([]byte(`<html><script>var aime = 1;</script><p>Pearson testing centers will administer AIME on February 5 and 6, 2027.</p><p>The fee is $85.</p></html>`))
		case "/w/api.php":
			if r.URL.Query().Get("gsrsearch") != "photosynthesis" {
				t.Errorf("wiki query = %q", r.URL.RawQuery)
			}
			_, _ = w.Write([]byte(`{"query":{"pages":{"9":{"title":"Photosynthesis","index":1,"extract":"Plants turn light into energy.","fullurl":"https://en.wikipedia.org/wiki/Photosynthesis"}}}}`))
		case "/long": // a letter of two bytes sits across the 320-byte cut
			_, _ = w.Write([]byte("<p>AIME " + strings.Repeat("a", 314) + "\u00e9 and more words after it.</p>"))
		case "/away":
			http.Redirect(w, r, "https://example.com/", http.StatusFound)
		}
	}))
	defer ts.Close()
	oldWiki, oldPages := lookupWikiAPI, lookupPages
	defer func() { lookupWikiAPI, lookupPages = oldWiki, oldPages }()
	lookupWikiAPI = ts.URL + "/w/api.php"
	lookupPages = map[string][]string{"maa": {ts.URL + "/aime"}, "usaaio": {ts.URL + "/away"}, "long": {ts.URL + "/long"}}

	s, _, _ := newTestServer(t, Config{})
	get := func(q string) (int, map[string]any) {
		rec := httptest.NewRecorder()
		s.lookupHTTP(rec, httptest.NewRequest("GET", "/api/lookup?"+q, nil))
		var out map[string]any
		_ = json.Unmarshal(rec.Body.Bytes(), &out)
		return rec.Code, out
	}
	code, out := get("site=maa&q=when+is+the+AIME")
	hits, _ := out["results"].([]any)
	if code != 200 || len(hits) != 1 {
		t.Fatalf("maa: code=%d out=%v", code, out)
	}
	hit := hits[0].(map[string]any)
	if !strings.Contains(hit["text"].(string), "February 5 and 6, 2027") || hit["url"] != ts.URL+"/aime" {
		t.Fatalf("maa hit = %v", hit)
	}
	code, out = get("site=wikipedia&q=photosynthesis")
	if hits, _ := out["results"].([]any); code != 200 || len(hits) != 1 || hits[0].(map[string]any)["title"] != "Photosynthesis" {
		t.Fatalf("wikipedia: code=%d out=%v", code, out)
	}
	code, out = get("site=long&q=aime")
	if hits, _ := out["results"].([]any); code != 200 || len(hits) != 1 || !utf8.ValidString(hits[0].(map[string]any)["text"].(string)) ||
		strings.ContainsRune(hits[0].(map[string]any)["text"].(string), utf8.RuneError) {
		t.Fatalf("long sentence: code=%d out=%v", code, out)
	}
	if code, _ := get("site=usaaio&q=round+1"); code != http.StatusBadGateway {
		t.Fatalf("redirect off the list: code=%d, want 502", code)
	}
	if code, _ := get("site=example.com&q=x"); code != http.StatusBadRequest {
		t.Fatalf("unknown site: code=%d, want 400", code)
	}
}

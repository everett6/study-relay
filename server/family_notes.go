package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"mime/multipart"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"
	"unicode"

	"study-relay/drivesync"
)

// Parent link: a second secret that can only add a task. The page and endpoint never
// return anything from the student's plan; the secret is kept as a SHA-256 hash only.

const parentSecret = "parent_link"

func (st *Store) secretHash(name string) string {
	st.mu.Lock()
	defer st.mu.Unlock()
	var h string
	if err := st.db.QueryRow(`SELECT hash FROM secrets WHERE name = ?`, name).Scan(&h); err != nil && !errors.Is(err, sql.ErrNoRows) {
		return ""
	}
	return h
}

func (st *Store) setSecretHash(name, hash string) error {
	st.mu.Lock()
	defer st.mu.Unlock()
	if hash == "" {
		_, err := st.db.Exec(`DELETE FROM secrets WHERE name = ?`, name)
		return err
	}
	_, err := st.db.Exec(`INSERT INTO secrets(name, hash) VALUES(?, ?)
		ON CONFLICT(name) DO UPDATE SET hash = excluded.hash`, name, hash)
	return err
}

func sha256Hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func (s *Server) parentOK(token string) bool {
	want := s.store.secretHash(parentSecret)
	return want != "" && token != "" && subtle.ConstantTimeCompare([]byte(sha256Hex(token)), []byte(want)) == 1
}

func (s *Server) parentLinkStatusHTTP(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"on": s.store.secretHash(parentSecret) != ""})
}

// parentLinkHTTP makes a new parent secret (any old link stops working) and returns it once.
func (s *Server) parentLinkHTTP(w http.ResponseWriter, _ *http.Request) {
	b := make([]byte, 24)
	if _, err := rand.Read(b); err != nil {
		httpError(w, http.StatusInternalServerError, "no randomness")
		return
	}
	tok := hex.EncodeToString(b)
	if err := s.store.setSecretHash(parentSecret, sha256Hex(tok)); err != nil {
		httpError(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.store.LogAudit("owner", "parent_link", "new parent link made")
	writeJSON(w, http.StatusOK, map[string]any{"token": tok})
}

func (s *Server) parentLinkOffHTTP(w http.ResponseWriter, _ *http.Request) {
	if err := s.store.setSecretHash(parentSecret, ""); err != nil {
		httpError(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.store.LogAudit("owner", "parent_link", "parent link turned off")
	writeJSON(w, http.StatusOK, map[string]any{"on": false})
}

// parentGate checks mom's key; on failure it has already written the reply.
func (s *Server) parentGate(w http.ResponseWriter, r *http.Request) bool {
	ok, wait := s.parentLogin.try(s.clock(), func() bool { return s.parentOK(r.Header.Get("X-Parent-Token")) })
	if wait {
		httpError(w, http.StatusTooManyRequests, tooManyTries)
	} else if !ok {
		httpError(w, http.StatusUnauthorized, "this link is not valid any more; ask for a new one")
	}
	return ok && !wait
}

func (s *Server) parentTaskHTTP(w http.ResponseWriter, r *http.Request) {
	if !s.parentGate(w, r) {
		return
	}
	var in struct {
		Title   string  `json:"title"`
		Note    string  `json:"note"`
		Due     string  `json:"due"` // YYYY-MM-DD
		Minutes float64 `json:"minutes"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 8<<10)).Decode(&in); err != nil {
		httpError(w, http.StatusBadRequest, "invalid json")
		return
	}
	in.Title, in.Note = strings.TrimSpace(in.Title), strings.TrimSpace(in.Note)
	if in.Title == "" || len([]rune(in.Title)) > 120 || len([]rune(in.Note)) > 1000 {
		httpError(w, http.StatusBadRequest, "the task needs a title (up to 120 letters); the note can be up to 1000")
		return
	}
	a := taskArgs{Title: in.Title, Description: in.Note, Course: "From Mom"}
	if in.Due != "" {
		if _, err := time.ParseInLocation("2006-01-02", in.Due, s.loc); err != nil {
			httpError(w, http.StatusBadRequest, "due date must be YYYY-MM-DD")
			return
		}
		a.DueAt = in.Due + "T21:00"
	}
	if in.Minutes != 0 {
		a.EstMinutes = &in.Minutes
	}
	if _, err := s.toolTask(a); err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	s.store.LogAudit("parent", "add_task", in.Title)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true}) // nothing about the plan goes back
}

// parentEventHTTP adds an appointment; study blocks it overlaps move elsewhere.
func (s *Server) parentEventHTTP(w http.ResponseWriter, r *http.Request) {
	if !s.parentGate(w, r) {
		return
	}
	var in struct{ Title, Date, Start, End string }
	if err := json.NewDecoder(io.LimitReader(r.Body, 4<<10)).Decode(&in); err != nil {
		httpError(w, http.StatusBadRequest, "invalid json")
		return
	}
	in.Title = strings.TrimSpace(in.Title)
	if in.Title == "" || len([]rune(in.Title)) > 120 {
		httpError(w, http.StatusBadRequest, "the appointment needs a title (up to 120 letters)")
		return
	}
	if _, err := time.ParseInLocation("2006-01-02", in.Date, s.loc); err != nil {
		httpError(w, http.StatusBadRequest, "date must be YYYY-MM-DD")
		return
	}
	if _, err := s.toolEvent(eventArgs{Title: "Mom: " + in.Title, Date: in.Date, Start: in.Start, End: in.End}); err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	s.store.LogAudit("parent", "add_event", in.Title)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// parentViewHTTP is mom's read-only view: the next 7 days, this week's goal hours and tasks
// due soon. Notes, inbox, drafts, AI memory, grades and browsing stay private.
func (s *Server) parentViewHTTP(w http.ResponseWriter, r *http.Request) {
	if !s.parentGate(w, r) {
		return
	}
	_, st, err := s.store.Get()
	if err != nil {
		httpError(w, http.StatusInternalServerError, err.Error())
		return
	}
	now := s.now()
	st.normalizeWeek(now)
	type item struct {
		Start  string `json:"start"`
		End    string `json:"end"`
		Title  string `json:"title"`
		Kind   string `json:"kind"`
		Status string `json:"status,omitempty"`
	}
	type day struct {
		Date  string `json:"date"`
		Items []item `json:"items"`
	}
	days := make([]day, 7)
	idx := map[string]int{}
	for i := range days {
		days[i] = day{Date: now.AddDate(0, 0, i).Format(dateLayout), Items: []item{}}
		idx[days[i].Date] = i
	}
	for _, b := range st.Blocks {
		if i, ok := idx[b.Date]; ok && b.Status != "missed" {
			days[i].Items = append(days[i].Items, item{b.Start, b.End, b.Title, "study", b.Status})
		}
	}
	for _, e := range st.Events {
		if e.DeletedAt != 0 || isHiddenHoldEvent(e) || len(e.Start) < 10 {
			continue
		}
		if i, ok := idx[e.Start[:10]]; ok {
			days[i].Items = append(days[i].Items, item{e.Start, e.End, e.Title, e.Kind, ""})
		}
	}
	for i := range days {
		sort.Slice(days[i].Items, func(a, b int) bool { return days[i].Items[a].Start < days[i].Items[b].Start })
	}
	type goal struct {
		Name   string  `json:"name"`
		Target float64 `json:"target_hours"`
		Done   float64 `json:"done_hours"`
	}
	goals := []goal{}
	for _, b := range st.Buckets {
		if b.TargetHours > 0 {
			goals = append(goals, goal{b.Name, b.TargetHours, math.Round(b.LoggedMinutes/6) / 10})
		}
	}
	type task struct {
		Title  string `json:"title"`
		Course string `json:"course"`
		Due    string `json:"due"`
		Status string `json:"status"`
	}
	soon := now.AddDate(0, 0, 7).Format(localLayout)
	weekAgo := now.AddDate(0, 0, -7).Format(localLayout)
	tasks := []task{}
	for _, t := range st.Tasks {
		if t.DueAt != "" && t.DueAt <= soon && t.DueAt >= weekAgo && t.Status != "dismissed" {
			tasks = append(tasks, task{t.Title, t.Course, t.DueAt, t.Status})
		}
	}
	sort.Slice(tasks, func(a, b int) bool { return tasks[a].Due < tasks[b].Due })
	writeJSON(w, http.StatusOK, map[string]any{"now": now.Format(localLayout), "days": days, "goals": goals, "tasks": tasks})
}

func (s *Server) parentPageHTTP(w http.ResponseWriter, _ *http.Request) {
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Cache-Control", "no-store")
	h.Set("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'")
	_, _ = io.WriteString(w, parentPage)
}

// The secret travels in the URL fragment (#…), which browsers never send to the server.
const parentPage = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Study plan (Mom)</title><style>
body{font:16px system-ui,sans-serif;max-width:40rem;margin:1.5rem auto;padding:0 1rem;color:#1d2433;background:#f6f7fb}
h1{font-size:1.5rem;margin:.2rem 0}h2{font-size:1.1rem;margin:1.6rem 0 .6rem}
.card{background:#fff;border-radius:12px;padding:.8rem 1rem;margin:.5rem 0;box-shadow:0 1px 3px #0001}
.day b{display:block;margin-bottom:.3rem}.it{display:flex;gap:.6rem;padding:.2rem 0;font-size:.95rem}.it time{min-width:7.5rem;color:#5b6475}
.done{color:#17703a}.done::after{content:" \2713"}.event{color:#8a4b00}.blackout{color:#8a4b00}
.bar{height:8px;background:#e6e9f0;border-radius:4px;overflow:hidden;margin-top:.3rem}.bar i{display:block;height:100%;background:#2f5bd3}
.t{display:flex;justify-content:space-between;gap:.5rem;padding:.25rem 0;font-size:.95rem}
label{display:block;margin:.7rem 0 .25rem;font-weight:600}input,textarea,button,select{font:inherit;width:100%;box-sizing:border-box}
input,textarea,select{padding:.55rem;border:1px solid #b9c0cc;border-radius:8px;background:#fff}
button{margin-top:1rem;padding:.75rem;border:0;border-radius:8px;background:#2f5bd3;color:#fff;font-weight:600}
.row{display:flex;gap:.6rem}.row>*{flex:1}#msg{margin-top:.8rem;min-height:1.4em}.ok{color:#17703a}.err{color:#b3261e}small,.muted{color:#5b6475}
</style></head><body>
<h1>Study plan</h1><p class="muted" id="sub">Loading…</p>
<h2>Goals this week</h2><div id="goals"></div>
<h2>Due soon</h2><div class="card" id="tasks"></div>
<h2>Next 7 days</h2><div id="days"></div>
<h2>Add something</h2><div class="card"><form id="f">
<label for="k">What is it?</label><select id="k"><option value="task">A task to do</option><option value="event">An appointment (fixed time)</option></select>
<label for="t">Title</label><input id="t" maxlength="120" required placeholder="Practice piano 30 minutes">
<div id="taskF"><label for="n">Note (optional)</label><textarea id="n" rows="2" maxlength="1000"></textarea>
<div class="row"><div><label for="d">Due date (optional)</label><input id="d" type="date"></div>
<div><label for="m">Minutes (optional)</label><input id="m" type="number" min="5" max="1200" step="5"></div></div></div>
<div id="evF" hidden><label for="ed">Date</label><input id="ed" type="date">
<div class="row"><div><label for="es">Start</label><input id="es" type="time"></div><div><label for="ee">End</label><input id="ee" type="time"></div></div></div>
<button>Add</button><p id="msg" role="status"></p></form></div>
<script>
var tok=location.hash.slice(1),H={"Content-Type":"application/json","X-Parent-Token":tok};
function $(id){return document.getElementById(id)}
function el(tag,cls,text){var e=document.createElement(tag);if(cls)e.className=cls;if(text!=null)e.textContent=text;return e}
function hm(s){var h=+s.slice(11,13),m=s.slice(14,16);return ((h+11)%12+1)+":"+m+(h<12?" AM":" PM")}
function dayName(d,today){if(d===today)return "Today";var x=new Date(d+"T12:00");return x.toLocaleDateString("en-US",{weekday:"long",month:"short",day:"numeric"})}
function load(){if(!tok){$("sub").textContent="This link is missing its key. Ask for the full link.";return}
fetch("/api/parent/view",{headers:H}).then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.error||r.status);return j})}).then(function(v){
var today=v.now.slice(0,10);$("sub").textContent="Updated "+hm(v.now)+". You can add tasks and appointments; you can't change the plan.";
var g=$("goals");g.textContent="";if(!v.goals.length)g.appendChild(el("p","muted","No weekly goals set."));
v.goals.forEach(function(x){var c=el("div","card");c.appendChild(el("div","t")).append(el("span",null,x.name),el("span","muted",x.done_hours+" of "+x.target_hours+" h"));
var b=c.appendChild(el("div","bar")).appendChild(el("i"));b.style.width=Math.min(100,100*x.done_hours/Math.max(.1,x.target_hours))+"%";g.appendChild(c)});
var t=$("tasks");t.textContent="";if(!v.tasks.length)t.appendChild(el("span","muted","Nothing due in the next week."));
v.tasks.forEach(function(x){var r=el("div","t");r.append(el("span",x.status==="done"?"done":"",x.title+(x.course?" ("+x.course+")":"")),el("span","muted",dayName(x.due.slice(0,10),today)));t.appendChild(r)});
var d=$("days");d.textContent="";v.days.forEach(function(day){var c=el("div","card day");c.appendChild(el("b",null,dayName(day.date,today)));
if(!day.items.length)c.appendChild(el("span","muted","Nothing planned"));
day.items.forEach(function(x){var r=el("div","it");r.append(el("time",null,hm(x.start)+" – "+hm(x.end)),el("span",x.status==="done"?"done":x.kind,x.title));c.appendChild(r)});d.appendChild(c)})
}).catch(function(e){$("sub").className="err";$("sub").textContent=e.message})}
$("k").onchange=function(){var ev=$("k").value==="event";$("taskF").hidden=ev;$("evF").hidden=!ev;$("t").placeholder=ev?"Dentist":"Practice piano 30 minutes"};
$("f").onsubmit=function(e){e.preventDefault();var v=function(id){return $(id).value.trim()},ev=$("k").value==="event";
var body=ev?{title:v("t"),date:v("ed"),start:v("es"),end:v("ee")}:{title:v("t"),note:v("n"),due:v("d"),minutes:Number(v("m"))||0};
$("msg").className="";$("msg").textContent="Adding…";
fetch(ev?"/api/parent/event":"/api/parent/task",{method:"POST",headers:H,body:JSON.stringify(body)}).then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.error||r.status)})})
.then(function(){$("msg").className="ok";$("msg").textContent="Added: "+body.title;$("f").reset();$("k").onchange();load()})
.catch(function(err){$("msg").className="err";$("msg").textContent=err.message})};
load();setInterval(load,120000);
</script></body></html>`

// sanitizeClassNoteNodes defensively clamps/dedupes untrusted node payloads:
// label <=80 runes, detail <=240, max 60 per request, seen_count clamped 1..999.
func sanitizeClassNoteNodes(in []ClassNoteNode, fallbackClass string) []ClassNoteNode {
	if len(in) > 60 {
		in = in[:60]
	}
	clamp := func(s string, max int) string {
		s = strings.Join(strings.Fields(s), " ")
		if r := []rune(s); len(r) > max {
			s = string(r[:max])
		}
		return strings.TrimSpace(s)
	}
	seen := map[string]bool{}
	out := make([]ClassNoteNode, 0, len(in))
	for _, n := range in {
		label := clamp(n.Label, 80)
		if label == "" {
			continue
		}
		key := strings.ToLower(label)
		if seen[key] {
			continue
		}
		seen[key] = true
		kind := clamp(n.Kind, 20)
		switch kind {
		case "concept", "term", "procedure", "example":
		default:
			kind = "concept"
		}
		source := clamp(n.Source, 20)
		switch source {
		case "graph", "transcript", "distill", "manual", "server":
		default:
			source = "transcript"
		}
		sc := n.SeenCount
		if sc < 1 {
			sc = 1
		}
		if sc > 999 {
			sc = 999
		}
		out = append(out, ClassNoteNode{
			ID:         clamp(n.ID, 80),
			ClassName:  clamp(n.ClassName, 60),
			Label:      label,
			Detail:     clamp(n.Detail, 240),
			Kind:       kind,
			Subject:    clamp(n.Subject, 60),
			Source:     source,
			SeenCount:  sc,
			LastSeenAt: clamp(n.LastSeenAt, 40),
			UpdatedAt:  n.UpdatedAt,
		})
		if out[len(out)-1].ClassName == "" {
			out[len(out)-1].ClassName = fallbackClass
		}
		if out[len(out)-1].ID == "" {
			slug := strings.ToLower(label)
			slug = strings.Map(func(r rune) rune {
				if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
					return r
				}
				return '-'
			}, slug)
			for strings.Contains(slug, "--") {
				slug = strings.ReplaceAll(slug, "--", "-")
			}
			slug = strings.Trim(slug, "-")
			if len([]rune(slug)) > 48 {
				slug = string([]rune(slug)[:48])
			}
			if slug == "" {
				slug = "node"
			}
			out[len(out)-1].ID = slug
		}
	}
	return out
}

// mergeClassNoteNodes merges incoming (sanitised) nodes into existing ones:
// case-insensitive dedupe, seen counts summed, richer detail wins, cap 200.
func mergeClassNoteNodes(existing, incoming []ClassNoteNode) []ClassNoteNode {
	byKey := map[string]*ClassNoteNode{}
	order := []string{}
	add := func(n ClassNoteNode, sumSeen bool) {
		key := strings.ToLower(strings.Join(strings.Fields(n.Label), " "))
		if prev, ok := byKey[key]; ok {
			if sumSeen {
				prev.SeenCount += n.SeenCount
				if prev.SeenCount > 999 {
					prev.SeenCount = 999
				}
			} else if n.SeenCount > prev.SeenCount {
				prev.SeenCount = n.SeenCount
			}
			if len([]rune(n.Detail)) > len([]rune(prev.Detail)) {
				prev.Detail = n.Detail
			}
			if n.LastSeenAt != "" {
				prev.LastSeenAt = n.LastSeenAt
			}
			if prev.Subject == "" {
				prev.Subject = n.Subject
			}
			return
		}
		cp := n
		byKey[key] = &cp
		order = append(order, key)
	}
	for _, n := range existing {
		add(n, false)
	}
	for _, n := range incoming {
		add(n, true)
	}
	out := make([]ClassNoteNode, 0, len(order))
	for _, k := range order {
		out = append(out, *byKey[k])
	}
	// Highest seen first so the 200-cap drops the least-used nodes.
	for i := 0; i < len(out); i++ {
		for j := i + 1; j < len(out); j++ {
			if out[j].SeenCount > out[i].SeenCount {
				out[i], out[j] = out[j], out[i]
			}
		}
	}
	if len(out) > 200 {
		out = out[:200]
	}
	return out
}

// classNotesNodesMarkdown renders the Concept Nodes section for the Drive file.
func classNotesNodesMarkdown(nodes []ClassNoteNode) string {
	if len(nodes) == 0 {
		return ""
	}
	var b strings.Builder
	b.WriteString("## Concept Nodes\n\n")
	for _, n := range nodes {
		b.WriteString("- **" + n.Label + "**")
		if n.Detail != "" {
			b.WriteString(" — " + n.Detail)
		}
		if n.SeenCount > 1 {
			b.WriteString(fmt.Sprintf(" (seen ×%d)", n.SeenCount))
		}
		b.WriteString("\n")
	}
	b.WriteString("\n")
	return b.String()
}

// clampRunes collapses whitespace and truncates to max runes.
func clampRunes(s string, max int) string {
	s = strings.Join(strings.Fields(s), " ")
	if r := []rune(s); len(r) > max {
		s = string(r[:max])
	}
	return strings.TrimSpace(s)
}

func finiteClamp(v, lo, hi float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

// sanitizeTeacherProfile defensively clamps an untrusted profile: names <=60
// runes, <=80 keywords (keys <=40 runes, finite weights clamped 0..10),
// hours/weekdays finite and clamped, voice finite. Returns nil when there is
// no usable identity (no class_name and no teacher).
func sanitizeTeacherProfile(in *TeacherClassProfile) *TeacherClassProfile {
	if in == nil {
		return nil
	}
	out := &TeacherClassProfile{
		ClassName:      clampRunes(in.ClassName, 60),
		Teacher:        clampRunes(in.Teacher, 60),
		Subject:        clampRunes(in.Subject, 60),
		Keywords:       map[string]float64{},
		Hours:          make([]float64, 24),
		Weekdays:       make([]float64, 7),
		NoteCount:      in.NoteCount,
		ConfirmedCount: in.ConfirmedCount,
		UpdatedAt:      clampRunes(in.UpdatedAt, 40),
	}
	if out.ClassName == "" && out.Teacher == "" {
		return nil
	}
	if out.NoteCount < 0 {
		out.NoteCount = 0
	}
	if out.NoteCount > 100000 {
		out.NoteCount = 100000
	}
	if out.ConfirmedCount < 0 {
		out.ConfirmedCount = 0
	}
	if out.ConfirmedCount > 100000 {
		out.ConfirmedCount = 100000
	}
	if len(in.Keywords) > 0 {
		for k, v := range in.Keywords {
			key := strings.ToLower(clampRunes(k, 40))
			if key == "" {
				continue
			}
			w := finiteClamp(v, 0, 10)
			if w == 0 {
				continue // web drops zero/negative weights
			}
			out.Keywords[key] = w
		}
		if len(out.Keywords) > 80 {
			type kv struct {
				k string
				v float64
			}
			list := make([]kv, 0, len(out.Keywords))
			for k, v := range out.Keywords {
				list = append(list, kv{k, v})
			}
			sort.Slice(list, func(i, j int) bool {
				if list[i].v != list[j].v {
					return list[i].v > list[j].v
				}
				return list[i].k < list[j].k
			})
			out.Keywords = map[string]float64{}
			for i := 0; i < 80 && i < len(list); i++ {
				out.Keywords[list[i].k] = list[i].v
			}
		}
	}
	// Histograms are positional: pad/truncate to dense 24h / 7d bins,
	// replacing non-finite bins with 0 in place (never shifting indices).
	for i := 0; i < 24 && i < len(in.Hours); i++ {
		out.Hours[i] = finiteClamp(in.Hours[i], 0, 23)
	}
	for i := 0; i < 7 && i < len(in.Weekdays); i++ {
		out.Weekdays[i] = finiteClamp(in.Weekdays[i], 0, 7)
	}
	if in.Voice != nil {
		out.Voice = &VoiceSignature{
			CentroidHz: finiteClamp(in.Voice.CentroidHz, 0, 20000),
			ZCR:        finiteClamp(in.Voice.ZCR, 0, 1),
			Energy:     finiteClamp(in.Voice.Energy, 0, 1),
			Samples:    in.Voice.Samples,
		}
		if out.Voice.Samples < 0 {
			out.Voice.Samples = 0
		}
		if out.Voice.Samples > 100000 {
			out.Voice.Samples = 100000
		}
	}
	return out
}

func teacherProfileKey(p TeacherClassProfile) string {
	if p.ClassName != "" {
		return "c:" + strings.ToLower(p.ClassName)
	}
	return "t:" + strings.ToLower(p.Teacher)
}

// mergeTeacherProfile incrementally merges a sanitised incoming profile into
// existing: keywords summed (capped 10, <=80 kept), hours/weekdays averaged,
// voice averaged by samples, counts summed. Cap 40 profiles.
func mergeTeacherProfile(existing []TeacherClassProfile, incoming *TeacherClassProfile, now time.Time) []TeacherClassProfile {
	inc := sanitizeTeacherProfile(incoming)
	if inc == nil {
		return existing
	}
	key := teacherProfileKey(*inc)
	out := make([]TeacherClassProfile, 0, len(existing)+1)
	found := false
	for _, cur := range existing {
		if teacherProfileKey(cur) != key {
			out = append(out, cur)
			continue
		}
		found = true
		m := cur
		if inc.ClassName != "" {
			m.ClassName = inc.ClassName
		}
		if inc.Teacher != "" {
			m.Teacher = inc.Teacher
		}
		if inc.Subject != "" {
			m.Subject = inc.Subject
		}
		if len(inc.Keywords) > 0 {
			if m.Keywords == nil {
				m.Keywords = map[string]float64{}
			}
			for k, v := range inc.Keywords {
				m.Keywords[k] = finiteClamp(m.Keywords[k]+v, 0, 10)
			}
			if len(m.Keywords) > 80 {
				m.Keywords = sanitizeTeacherProfile(&TeacherClassProfile{ClassName: "x", Keywords: m.Keywords}).Keywords
			}
		}
		avg := func(old, newv []float64, bins int) []float64 {
			res := make([]float64, bins)
			for i := 0; i < bins; i++ {
				var a, b float64
				if i < len(old) {
					a = old[i]
				}
				if i < len(newv) {
					b = newv[i]
				}
				res[i] = (a + b) / 2
			}
			return res
		}
		m.Hours = avg(m.Hours, inc.Hours, 24)
		m.Weekdays = avg(m.Weekdays, inc.Weekdays, 7)
		if inc.Voice != nil {
			if m.Voice == nil {
				cp := *inc.Voice
				m.Voice = &cp
			} else {
				ow, nw := float64(m.Voice.Samples), float64(inc.Voice.Samples)
				if ow+nw > 0 {
					m.Voice.CentroidHz = (m.Voice.CentroidHz*ow + inc.Voice.CentroidHz*nw) / (ow + nw)
					m.Voice.ZCR = (m.Voice.ZCR*ow + inc.Voice.ZCR*nw) / (ow + nw)
					m.Voice.Energy = (m.Voice.Energy*ow + inc.Voice.Energy*nw) / (ow + nw)
					m.Voice.Samples = m.Voice.Samples + inc.Voice.Samples
				}
			}
		}
		if inc.NoteCount > 0 {
			m.NoteCount += inc.NoteCount
		}
		if inc.ConfirmedCount > 0 {
			m.ConfirmedCount += inc.ConfirmedCount
		}
		m.UpdatedAt = now.Format(localLayout)
		out = append(out, m)
	}
	if !found {
		if inc.UpdatedAt == "" {
			inc.UpdatedAt = now.Format(localLayout)
		}
		out = append(out, *inc)
	}
	if len(out) > 40 {
		out = out[len(out)-40:]
	}
	return out
}

// sanitizeTeacherProfiles sanitizes a list (cap 40, identity-less dropped).
func sanitizeTeacherProfiles(in []TeacherClassProfile) []TeacherClassProfile {
	if len(in) > 40 {
		in = in[:40]
	}
	out := make([]TeacherClassProfile, 0, len(in))
	for i := range in {
		if p := sanitizeTeacherProfile(&in[i]); p != nil {
			out = append(out, *p)
		}
	}
	return out
}

func sanitizeCourseContexts(in []CourseContext) []CourseContext {
	if len(in) > 40 {
		in = in[:40]
	}
	out := make([]CourseContext, 0, len(in))
	for _, c := range in {
		c.Course = clampRunes(c.Course, 80)
		c.CourseID = clampRunes(c.CourseID, 80)
		c.Teacher = clampRunes(c.Teacher, 60)
		c.Period = clampRunes(c.Period, 40)
		c.Syllabus = clampRunes(c.Syllabus, 3000)
		c.CurrentUnit = clampRunes(c.CurrentUnit, 120)
		c.UpdatedAt = clampRunes(c.UpdatedAt, 40)
		// Preserve entries verbatim (strings or objects, as web store.ts does);
		// cap 50 items, strings <=200 runes, object keys <=40 / values <=200.
		trimList := func(list []json.RawMessage) []json.RawMessage {
			if len(list) > 50 {
				list = list[:50]
			}
			res := make([]json.RawMessage, 0, len(list))
			for _, raw := range list {
				if v := sanitizeListEntry(raw); v != nil {
					res = append(res, v)
				}
			}
			if len(res) == 0 {
				return nil
			}
			return res
		}
		c.Modules = trimList(c.Modules)
		c.Announcements = trimList(c.Announcements)
		if c.Course == "" && c.CourseID == "" {
			continue
		}
		out = append(out, c)
	}
	return out
}

// sanitizeListEntry clamps one module/announcement entry: strings <=200
// runes; objects keep <=12 scalar fields (keys <=40 runes, string values
// <=200 runes, finite numbers, bools). Returns nil for junk.
func sanitizeListEntry(raw json.RawMessage) json.RawMessage {
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		v := clampRunes(s, 200)
		if v == "" {
			return nil
		}
		b, _ := json.Marshal(v)
		return b
	}
	var o map[string]any
	if err := json.Unmarshal(raw, &o); err != nil {
		return nil
	}
	keys := make([]string, 0, len(o))
	for k := range o {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	clean := map[string]any{}
	for _, k := range keys {
		if len(clean) >= 12 {
			break
		}
		key := clampRunes(k, 40)
		if key == "" {
			continue
		}
		switch v := o[k].(type) {
		case string:
			clean[key] = clampRunes(v, 200)
		case bool:
			clean[key] = v
		case float64:
			if !math.IsNaN(v) && !math.IsInf(v, 0) {
				clean[key] = v
			}
		}
	}
	if len(clean) == 0 {
		return nil
	}
	b, err := json.Marshal(clean)
	if err != nil {
		return nil
	}
	return b
}

func classNotesMetaMarkdown(teacher string, confidence float64, autoSent bool) string {
	if teacher == "" && confidence == 0 && !autoSent {
		return ""
	}
	var b strings.Builder
	b.WriteString("## Classification\n\n")
	if teacher != "" {
		b.WriteString("- Teacher: " + teacher + "\n")
	}
	if confidence != 0 {
		b.WriteString(fmt.Sprintf("- Classification confidence: %.2f\n", confidence))
	}
	if autoSent {
		b.WriteString("- Auto-sent: yes\n")
	}
	b.WriteString("\n")
	return b.String()
}

// classNotesHTTP uploads one voice-transcribed class note as a Markdown file to Drive.
func (s *Server) classNotesHTTP(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Class                    string               `json:"class"`
		ClassName                string               `json:"class_name"`
		Text                     string               `json:"text"`
		Summary                  string               `json:"summary"`
		Seconds                  float64              `json:"seconds"`
		FolderID                 string               `json:"folder_id"`
		Folder                   string               `json:"folder"`
		AudioName                string               `json:"audio_name"`
		Nodes                    []ClassNoteNode      `json:"nodes"`
		Teacher                  string               `json:"teacher"`
		ClassificationConfidence float64              `json:"classification_confidence"`
		AutoSent                 bool                 `json:"auto_sent"`
		TeacherProfile           *TeacherClassProfile `json:"teacher_profile"`
		ClientID                 string               `json:"client_id"`
		ClientNoteID             string               `json:"client_note_id"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 512<<10)).Decode(&in); err != nil {
		httpError(w, http.StatusBadRequest, "invalid json")
		return
	}
	in.Text = strings.TrimSpace(in.Text)
	if in.Text == "" {
		httpError(w, http.StatusBadRequest, "nothing to save yet")
		return
	}
	reqFolder := strings.TrimSpace(in.FolderID)
	if reqFolder == "" {
		reqFolder = strings.TrimSpace(in.Folder)
	}
	if reqFolder != "" {
		if err := drivesync.ValidateFolderID(reqFolder); err != nil {
			httpError(w, http.StatusBadRequest, "folder_id must be a Google Drive folder id")
			return
		}
	}
	_, st, err := s.store.Get()
	if err != nil {
		httpError(w, http.StatusInternalServerError, err.Error())
		return
	}
	// Idempotency: a retry with the same client_id/client_note_id returns the
	// existing record instead of re-uploading to Drive or double-counting the
	// teacher profile (web offline queue reuses the stable cn-… id).
	clientID := clampRunes(in.ClientID, 80)
	if clientID == "" {
		clientID = clampRunes(in.ClientNoteID, 80)
	}
	if clientID != "" {
		for i := range st.ClassNotes {
			if st.ClassNotes[i].ClientID == clientID {
				existing := st.ClassNotes[i]
				s.store.LogAudit("owner", "class_note_deduped", clientID)
				writeJSON(w, http.StatusOK, map[string]any{
					"ok": true, "name": existing.FileName, "url": existing.URL,
					"folder_id": s.classNotesFolder(st, reqFolder), "history": existing,
					"nodes": []ClassNoteNode{}, "deduped": true,
				})
				return
			}
		}
	}
	folder := s.classNotesFolder(st, reqFolder)
	if !s.driveStatus().Write {
		httpError(w, http.StatusServiceUnavailable, "Google Drive is not writable on the relay; connect Drive (rclone or OAuth) to save class notes")
		return
	}
	class := noteName(in.Class)
	if class == "" {
		class = noteName(in.ClassName)
	}
	if class == "" {
		class = "Class"
	}
	teacher := clampRunes(in.Teacher, 60)
	confidence := finiteClamp(in.ClassificationConfidence, 0, 1)
	profile := sanitizeTeacherProfile(in.TeacherProfile)
	if profile != nil {
		if teacher == "" {
			teacher = profile.Teacher
		}
		if profile.ClassName == "" {
			profile.ClassName = class
		}
		if profile.Teacher == "" {
			profile.Teacher = teacher
		}
		if profile.NoteCount == 0 {
			profile.NoteCount = 1
		}
	}
	nodes := sanitizeClassNoteNodes(in.Nodes, class)
	now := s.now()
	name := fmt.Sprintf("%s %s.md", now.Format("2006-01-02 1504"), class)
	nodesMd := classNotesNodesMarkdown(nodes)
	metaMd := classNotesMetaMarkdown(teacher, confidence, in.AutoSent)
	body := fmt.Sprintf("# %s, %s\n\n%s%s%s\n", class, now.Format("Mon Jan 2 2006, 3:04 PM"), metaMd, nodesMd, in.Text)
	if sum := strings.TrimSpace(in.Summary); sum != "" {
		body = fmt.Sprintf("# %s, %s\n\n## Summary & Extracted Homework\n\n%s\n\n%s%s## Full Transcript\n\n%s\n",
			class, now.Format("Mon Jan 2 2006, 3:04 PM"), sum, metaMd, nodesMd, in.Text)
	}
	ctx, cancel := context.WithTimeout(r.Context(), 60*time.Second)
	defer cancel()
	s.drivePushMu.Lock()
	// Recheck inside the push lock: a concurrent retry may have landed while
	// we waited, and the pre-lock check above would miss it (double upload).
	if clientID != "" {
		if _, curSt, gerr := s.store.Get(); gerr == nil {
			for i := range curSt.ClassNotes {
				if curSt.ClassNotes[i].ClientID == clientID {
					existing := curSt.ClassNotes[i]
					s.drivePushMu.Unlock()
					cancel()
					s.store.LogAudit("owner", "class_note_deduped", clientID)
					writeJSON(w, http.StatusOK, map[string]any{
						"ok": true, "name": existing.FileName, "url": existing.URL,
						"folder_id": folder, "history": existing,
						"nodes": []ClassNoteNode{}, "deduped": true,
					})
					return
				}
			}
		}
	}
	f, err := s.driveConfig().UploadFile(ctx, folder, name, []byte(body), "")
	s.drivePushMu.Unlock()
	if err != nil {
		httpError(w, http.StatusBadGateway, "Drive upload failed: "+err.Error())
		return
	}
	rec := ClassNoteRecord{
		ID:                       s.newID(),
		ClassName:                class,
		FileName:                 name,
		URL:                      f.WebViewLink,
		Summary:                  strings.TrimSpace(in.Summary),
		CreatedAt:                now.Format(localLayout),
		Chars:                    len([]rune(in.Text)),
		Seconds:                  finiteClamp(in.Seconds, 0, 86400),
		Teacher:                  teacher,
		NodesCount:               len(nodes),
		ClassificationConfidence: confidence,
		AutoSent:                 in.AutoSent,
		DistilledAt:              now.Format(localLayout),
		ClientID:                 clientID,
	}
	var savedProfile *TeacherClassProfile
	duplicate := false
	if _, _, uerr := s.store.Update(func(st *State) error {
		if clientID != "" {
			for i := range st.ClassNotes {
				if st.ClassNotes[i].ClientID == clientID {
					duplicate = true
					return nil
				}
			}
		}
		st.ClassNotes = append(st.ClassNotes, rec)
		if len(st.ClassNotes) > 50 {
			st.ClassNotes = st.ClassNotes[len(st.ClassNotes)-50:]
		}
		if len(nodes) > 0 {
			st.ClassNoteNodes = mergeClassNoteNodes(st.ClassNoteNodes, nodes)
		}
		if profile != nil {
			st.TeacherProfiles = mergeTeacherProfile(st.TeacherProfiles, profile, now)
			for i := range st.TeacherProfiles {
				if teacherProfileKey(st.TeacherProfiles[i]) == teacherProfileKey(*profile) {
					cp := st.TeacherProfiles[i]
					savedProfile = &cp
				}
			}
		}
		return nil
	}); uerr != nil {
		s.store.LogAudit("owner", "class_note_history_failed", uerr.Error())
	}
	if duplicate {
		// A concurrent retry won the race inside Update; report its record.
		if _, curSt, gerr := s.store.Get(); gerr == nil {
			for i := range curSt.ClassNotes {
				if curSt.ClassNotes[i].ClientID == clientID {
					existing := curSt.ClassNotes[i]
					s.store.LogAudit("owner", "class_note_deduped", clientID)
					writeJSON(w, http.StatusOK, map[string]any{
						"ok": true, "name": existing.FileName, "url": existing.URL,
						"folder_id": folder, "history": existing,
						"nodes": []ClassNoteNode{}, "deduped": true,
					})
					return
				}
			}
		}
	}
	s.store.LogAudit("owner", "class_note", name)
	resp := map[string]any{"ok": true, "name": name, "url": f.WebViewLink, "folder_id": folder, "history": rec, "nodes": nodes}
	if savedProfile != nil {
		resp["teacher_profile"] = savedProfile
	}
	writeJSON(w, http.StatusOK, resp)
}

// classNotesProfileHTTP saves/updates one confirmed TeacherClassProfile (owner only).
func (s *Server) classNotesProfileHTTP(w http.ResponseWriter, r *http.Request) {
	var rawProfile *TeacherClassProfile
	dec := json.NewDecoder(io.LimitReader(r.Body, 64<<10))
	var probe map[string]json.RawMessage
	if err := dec.Decode(&probe); err != nil {
		httpError(w, http.StatusBadRequest, "invalid json")
		return
	}
	if raw, ok := probe["profile"]; ok {
		if err := json.Unmarshal(raw, &rawProfile); err != nil || rawProfile == nil {
			httpError(w, http.StatusBadRequest, "profile required")
			return
		}
	} else {
		// Bare profile object.
		b, _ := json.Marshal(probe)
		if err := json.Unmarshal(b, &rawProfile); err != nil || rawProfile == nil {
			httpError(w, http.StatusBadRequest, "profile required")
			return
		}
	}
	clean := sanitizeTeacherProfile(rawProfile)
	if clean == nil {
		httpError(w, http.StatusBadRequest, "teacher profile needs a class_name or teacher")
		return
	}
	now := s.now()
	var saved *TeacherClassProfile
	_, _, err := s.store.Update(func(st *State) error {
		st.TeacherProfiles = mergeTeacherProfile(st.TeacherProfiles, clean, now)
		for i := range st.TeacherProfiles {
			if teacherProfileKey(st.TeacherProfiles[i]) == teacherProfileKey(*clean) {
				cp := st.TeacherProfiles[i]
				saved = &cp
			}
		}
		return nil
	})
	if err != nil {
		httpError(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.store.LogAudit("owner", "teacher_profile", clean.ClassName)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "profile": saved, "teacher_profile": saved})
}

// ---------------------------------------------------------------------------
// Linked contributors: named accounts (Mom, Dad, Tutor, ...) with scoped
// permissions. Each has its own token (shown once, stored only as a SHA-256
// hash) and can view a limited schedule/progress summary and add tasks/events.
// ---------------------------------------------------------------------------

// linkedAccountView is the sanitised shape returned to the owner: never the token hash.
type linkedAccountView struct {
	ID              string `json:"id"`
	Name            string `json:"name"`
	Role            string `json:"role,omitempty"`
	CanAddTasks     bool   `json:"can_add_tasks"`
	CanAddEvents    bool   `json:"can_add_events"`
	CanViewSchedule bool   `json:"can_view_schedule"`
	AutoSchedule    bool   `json:"auto_schedule"`
	DefaultCourse   string `json:"default_course,omitempty"`
	CreatedAt       string `json:"created_at"`
	LastUsedAt      string `json:"last_used_at,omitempty"`
	Revoked         bool   `json:"revoked,omitempty"`
}

func toLinkedView(a LinkedAccount) linkedAccountView {
	return linkedAccountView{
		ID: a.ID, Name: a.Name, Role: a.Role,
		CanAddTasks: a.CanAddTasks, CanAddEvents: a.CanAddEvents, CanViewSchedule: a.CanViewSchedule,
		AutoSchedule: a.AutoSchedule, DefaultCourse: a.DefaultCourse,
		CreatedAt: a.CreatedAt, LastUsedAt: a.LastUsedAt, Revoked: a.Revoked,
	}
}

// mergeLinkedAccounts keeps server-side token hashes when the browser posts state back:
// the browser only ever sees sanitised accounts (TokenHash stripped by sanitizeStateForClient, json:"token_hash,omitempty"), so a
// known account ALWAYS keeps the stored hash (an incoming non-empty hash is
// never trusted — the browser cannot legitimately set one), an unknown
// incoming account gets TokenHash blanked (it cannot mint a credential by
// posting state back), and a revocation made on the server sticks.
func mergeLinkedAccounts(incoming, current []LinkedAccount) []LinkedAccount {
	if len(current) == 0 {
		out := make([]LinkedAccount, len(incoming))
		for i, a := range incoming {
			a.TokenHash = ""
			out[i] = a
		}
		return out
	}
	if len(incoming) == 0 {
		return current
	}
	byID := map[string]LinkedAccount{}
	for _, a := range current {
		byID[a.ID] = a
	}
	out := make([]LinkedAccount, 0, len(incoming))
	for _, a := range incoming {
		if cur, ok := byID[a.ID]; ok {
			a.TokenHash = cur.TokenHash
			if cur.Revoked {
				a.Revoked = true
			}
			delete(byID, a.ID)
		} else {
			a.TokenHash = ""
		}
		out = append(out, a)
	}
	// Accounts the browser dropped (e.g. it never saw a just-created one) stay on the server.
	for _, a := range current {
		if _, ok := byID[a.ID]; ok {
			out = append(out, a)
		}
	}
	return out
}

func (s *Server) linkedAccountsHTTP(w http.ResponseWriter, _ *http.Request) {
	_, st, err := s.store.Get()
	if err != nil {
		httpError(w, http.StatusInternalServerError, err.Error())
		return
	}
	out := []linkedAccountView{}
	for _, a := range st.LinkedAccounts {
		out = append(out, toLinkedView(a))
	}
	writeJSON(w, http.StatusOK, map[string]any{"accounts": out})
}

func (s *Server) linkedAccountCreateHTTP(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Name            string `json:"name"`
		Label           string `json:"label"`
		Role            string `json:"role"`
		CanAddTasks     *bool  `json:"can_add_tasks"`
		CanAddEvents    *bool  `json:"can_add_events"`
		CanViewSchedule *bool  `json:"can_view_schedule"`
		AutoSchedule    *bool  `json:"auto_schedule"`
		DefaultCourse   string `json:"default_course"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 8<<10)).Decode(&in); err != nil {
		httpError(w, http.StatusBadRequest, "invalid json")
		return
	}
	name := strings.TrimSpace(in.Name)
	if name == "" {
		name = strings.TrimSpace(in.Label)
	}
	if name == "" || len([]rune(name)) > 60 {
		httpError(w, http.StatusBadRequest, "the linked account needs a name (up to 60 letters)")
		return
	}
	b := make([]byte, 24)
	if _, err := rand.Read(b); err != nil {
		httpError(w, http.StatusInternalServerError, "no randomness")
		return
	}
	tok := hex.EncodeToString(b)
	acc := LinkedAccount{
		ID:              s.newID(),
		Name:            name,
		Role:            strings.TrimSpace(in.Role),
		TokenHash:       sha256Hex(tok),
		CanAddTasks:     in.CanAddTasks == nil || *in.CanAddTasks,
		CanAddEvents:    in.CanAddEvents == nil || *in.CanAddEvents,
		CanViewSchedule: in.CanViewSchedule == nil || *in.CanViewSchedule,
		AutoSchedule:    in.AutoSchedule != nil && *in.AutoSchedule,
		DefaultCourse:   strings.TrimSpace(in.DefaultCourse),
		CreatedAt:       s.now().Format(localLayout),
	}
	if _, _, err := s.store.Update(func(st *State) error {
		st.LinkedAccounts = append(st.LinkedAccounts, acc)
		return nil
	}); err != nil {
		httpError(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.store.LogAudit("owner", "linked_account_create", name)
	writeJSON(w, http.StatusOK, map[string]any{"account": toLinkedView(acc), "token": tok})
}

func (s *Server) linkedAccountRevokeHTTP(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		httpError(w, http.StatusBadRequest, "account id required")
		return
	}
	found := false
	_, _, err := s.store.Update(func(st *State) error {
		for i := range st.LinkedAccounts {
			if st.LinkedAccounts[i].ID == id {
				st.LinkedAccounts[i].Revoked = true
				found = true
				return nil
			}
		}
		return nil
	})
	if err != nil {
		httpError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if !found {
		httpError(w, http.StatusNotFound, "no linked account with that id")
		return
	}
	s.store.LogAudit("owner", "linked_account_revoke", id)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "revoked": true})
}

// linkedGate authenticates a linked contributor by X-Linked-Token (rate-limited like the
// parent link), returning the account on success. It also stamps LastUsedAt.
func (s *Server) linkedGate(w http.ResponseWriter, r *http.Request) (*LinkedAccount, bool) {
	tok := strings.TrimSpace(r.Header.Get("X-Linked-Token"))
	var acc *LinkedAccount
	ok, wait := s.linkedLogin.try(s.clock(), func() bool {
		if tok == "" {
			return false
		}
		want := sha256Hex(tok)
		_, st, err := s.store.Get()
		if err != nil {
			return false
		}
		for i := range st.LinkedAccounts {
			a := &st.LinkedAccounts[i]
			if a.Revoked || a.TokenHash == "" {
				continue
			}
			if subtle.ConstantTimeCompare([]byte(want), []byte(a.TokenHash)) == 1 {
				cp := *a
				acc = &cp
				return true
			}
		}
		return false
	})
	if wait {
		httpError(w, http.StatusTooManyRequests, tooManyTries)
		return nil, false
	}
	if !ok || acc == nil {
		httpError(w, http.StatusUnauthorized, "this link is not valid any more; ask for a new one")
		return nil, false
	}
	// Stamp LastUsedAt at most hourly: a store.Update on every ~2-min poll
	// bumps the document version each time and causes spurious postSync 409s.
	nowT := s.now()
	if last, err := time.ParseInLocation(localLayout, acc.LastUsedAt, s.loc); err != nil || nowT.Sub(last) >= time.Hour {
		now := nowT.Format(localLayout)
		_, _, _ = s.store.Update(func(st *State) error {
			for i := range st.LinkedAccounts {
				if st.LinkedAccounts[i].ID == acc.ID {
					st.LinkedAccounts[i].LastUsedAt = now
					acc.LastUsedAt = now
					return nil
				}
			}
			return nil
		})
	}
	return acc, true
}

// linkedViewHTTP is the contributor's limited view: weekly goals, due-soon tasks, the
// next 7 days (when allowed) and the tasks this account assigned. Notes, inbox, drafts,
// AI memory, grades and browsing stay private.
func (s *Server) linkedViewHTTP(w http.ResponseWriter, r *http.Request) {
	acc, ok := s.linkedGate(w, r)
	if !ok {
		return
	}
	_, st, err := s.store.Get()
	if err != nil {
		httpError(w, http.StatusInternalServerError, err.Error())
		return
	}
	now := s.now()
	st.normalizeWeek(now)
	type item struct {
		Start  string `json:"start"`
		End    string `json:"end"`
		Title  string `json:"title"`
		Kind   string `json:"kind"`
		Status string `json:"status,omitempty"`
	}
	type day struct {
		Date  string `json:"date"`
		Items []item `json:"items"`
	}
	days := []day{}
	if acc.CanViewSchedule {
		days = make([]day, 7)
		idx := map[string]int{}
		for i := range days {
			days[i] = day{Date: now.AddDate(0, 0, i).Format(dateLayout), Items: []item{}}
			idx[days[i].Date] = i
		}
		for _, b := range st.Blocks {
			if i, ok := idx[b.Date]; ok && b.Status != "missed" {
				days[i].Items = append(days[i].Items, item{b.Start, b.End, b.Title, "study", b.Status})
			}
		}
		for _, e := range st.Events {
			if e.DeletedAt != 0 || isHiddenHoldEvent(e) || len(e.Start) < 10 {
				continue
			}
			if i, ok := idx[e.Start[:10]]; ok {
				days[i].Items = append(days[i].Items, item{e.Start, e.End, e.Title, e.Kind, ""})
			}
		}
		for i := range days {
			sort.Slice(days[i].Items, func(a, b int) bool { return days[i].Items[a].Start < days[i].Items[b].Start })
		}
	}
	type goal struct {
		Name   string  `json:"name"`
		Target float64 `json:"target_hours"`
		Done   float64 `json:"done_hours"`
	}
	goals := []goal{}
	for _, b := range st.Buckets {
		if b.TargetHours > 0 {
			goals = append(goals, goal{b.Name, b.TargetHours, math.Round(b.LoggedMinutes/6) / 10})
		}
	}
	type task struct {
		Title      string `json:"title"`
		Course     string `json:"course"`
		Due        string `json:"due"`
		Status     string `json:"status"`
		AssignedBy string `json:"assigned_by,omitempty"`
	}
	soon := now.AddDate(0, 0, 7).Format(localLayout)
	weekAgo := now.AddDate(0, 0, -7).Format(localLayout)
	tasks := []task{}
	assigned := []task{}
	for _, t := range st.Tasks {
		if t.AssignedBy == acc.Name && t.Status != "dismissed" {
			assigned = append(assigned, task{t.Title, t.Course, t.DueAt, t.Status, t.AssignedBy})
		}
		if t.DueAt != "" && t.DueAt <= soon && t.DueAt >= weekAgo && t.Status != "dismissed" {
			tasks = append(tasks, task{t.Title, t.Course, t.DueAt, t.Status, t.AssignedBy})
		}
	}
	sort.Slice(tasks, func(a, b int) bool { return tasks[a].Due < tasks[b].Due })
	sort.Slice(assigned, func(a, b int) bool { return assigned[a].Due < assigned[b].Due })
	writeJSON(w, http.StatusOK, map[string]any{
		"account": toLinkedView(*acc),
		"now":     now.Format(localLayout), "days": days, "goals": goals,
		"tasks": tasks, "assigned_tasks": assigned,
	})
}

// linkedTaskHTTP adds a task for a contributor. With AutoSchedule the task is scheduled
// straight away; otherwise it lands in the student's inbox for review/approval.
func (s *Server) linkedTaskHTTP(w http.ResponseWriter, r *http.Request) {
	acc, ok := s.linkedGate(w, r)
	if !ok {
		return
	}
	if !acc.CanAddTasks {
		httpError(w, http.StatusForbidden, "this link cannot add tasks")
		return
	}
	var in struct {
		Title       string  `json:"title"`
		Course      string  `json:"course"`
		Category    string  `json:"category"`
		Due         string  `json:"due"`
		DueAt       string  `json:"due_at"`
		DoToday     bool    `json:"do_today"`
		Minutes     float64 `json:"minutes"`
		EstMinutes  float64 `json:"estimated_minutes"`
		Note        string  `json:"note"`
		Description string  `json:"description"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 8<<10)).Decode(&in); err != nil {
		httpError(w, http.StatusBadRequest, "invalid json")
		return
	}
	in.Title = strings.TrimSpace(in.Title)
	note := strings.TrimSpace(in.Note)
	if note == "" {
		note = strings.TrimSpace(in.Description)
	}
	if in.Title == "" || len([]rune(in.Title)) > 120 || len([]rune(note)) > 1000 {
		httpError(w, http.StatusBadRequest, "the task needs a title (up to 120 letters); the note can be up to 1000")
		return
	}
	course := strings.TrimSpace(in.Course)
	if course == "" {
		course = strings.TrimSpace(acc.DefaultCourse)
	}
	if course == "" {
		course = "From " + acc.Name
	}
	dueAt := strings.TrimSpace(in.DueAt)
	if dueAt == "" && strings.TrimSpace(in.Due) != "" {
		due := strings.TrimSpace(in.Due)
		if _, err := time.ParseInLocation("2006-01-02", due, s.loc); err != nil {
			if _, err2 := parseLocal(due, s.loc); err2 != nil {
				httpError(w, http.StatusBadRequest, "due date must be YYYY-MM-DD")
				return
			}
			dueAt = due
		} else {
			dueAt = due + "T21:00"
		}
	}
	minutes := in.Minutes
	if minutes == 0 {
		minutes = in.EstMinutes
	}
	if !acc.AutoSchedule {
		now := s.now()
		text := note
		if dueAt != "" {
			if text != "" {
				text += "\n"
			}
			text += "Due: " + dueAt
		}
		if minutes != 0 {
			if text != "" {
				text += "\n"
			}
			text += fmt.Sprintf("About %g minutes", minutes)
		}
		if in.DoToday {
			if text != "" {
				text += "\n"
			}
			text += "Needed today"
		}
		item := InboxItem{
			ID:         s.newID(),
			Source:     "linked",
			From:       acc.Name,
			Subject:    in.Title,
			Text:       text,
			ReceivedAt: now.Format(localLayout),
			Tags:       []string{"linked-task", acc.Name},
			Status:     "new",
		}
		if _, _, err := s.store.Update(func(st *State) error {
			st.Inbox = append(st.Inbox, item)
			return nil
		}); err != nil {
			httpError(w, http.StatusInternalServerError, err.Error())
			return
		}
		s.store.LogAudit("linked:"+acc.Name, "add_task_inbox", in.Title)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "inbox": true, "item": item})
		return
	}
	a := taskArgs{Title: in.Title, Description: note, Course: course, Category: strings.TrimSpace(in.Category),
		DueAt: dueAt, AssignedBy: acc.Name, DoToday: in.DoToday}
	if minutes != 0 {
		a.EstMinutes = &minutes
	}
	res, err := s.toolTask(a)
	if err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	s.store.LogAudit("linked:"+acc.Name, "add_task", in.Title)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "task": res["task"]})
}

// linkedEventHTTP adds an appointment for a contributor (respecting CanAddEvents).
func (s *Server) linkedEventHTTP(w http.ResponseWriter, r *http.Request) {
	acc, ok := s.linkedGate(w, r)
	if !ok {
		return
	}
	if !acc.CanAddEvents {
		httpError(w, http.StatusForbidden, "this link cannot add events")
		return
	}
	var in struct {
		Title string `json:"title"`
		Date  string `json:"date"`
		Start string `json:"start"`
		End   string `json:"end"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4<<10)).Decode(&in); err != nil {
		httpError(w, http.StatusBadRequest, "invalid json")
		return
	}
	in.Title = strings.TrimSpace(in.Title)
	if in.Title == "" || len([]rune(in.Title)) > 120 {
		httpError(w, http.StatusBadRequest, "the appointment needs a title (up to 120 letters)")
		return
	}
	if _, err := time.ParseInLocation("2006-01-02", in.Date, s.loc); err != nil {
		httpError(w, http.StatusBadRequest, "date must be YYYY-MM-DD")
		return
	}
	title := in.Title
	if !strings.HasPrefix(title, acc.Name+":") {
		title = acc.Name + ": " + title
	}
	if _, err := s.toolEvent(eventArgs{Title: title, Date: in.Date, Start: in.Start, End: in.End}); err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	s.store.LogAudit("linked:"+acc.Name, "add_event", in.Title)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) linkedPageHTTP(w http.ResponseWriter, _ *http.Request) {
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Cache-Control", "no-store")
	h.Set("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'")
	_, _ = io.WriteString(w, linkedPage)
}

// The contributor secret travels in the URL fragment (#…), which browsers never send to
// the server, and is sent back only in the X-Linked-Token header.
const linkedPage = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Study plan (linked)</title><style>
body{font:16px system-ui,sans-serif;max-width:40rem;margin:1.5rem auto;padding:0 1rem;color:#1d2433;background:#f6f7fb}
h1{font-size:1.5rem;margin:.2rem 0}h2{font-size:1.1rem;margin:1.6rem 0 .6rem}
.card{background:#fff;border-radius:12px;padding:.8rem 1rem;margin:.5rem 0;box-shadow:0 1px 3px #0001}
.day b{display:block;margin-bottom:.3rem}.it{display:flex;gap:.6rem;padding:.2rem 0;font-size:.95rem}.it time{min-width:7.5rem;color:#5b6475}
.done{color:#17703a}.done::after{content:" \2713"}.event{color:#8a4b00}.blackout{color:#8a4b00}
.bar{height:8px;background:#e6e9f0;border-radius:4px;overflow:hidden;margin-top:.3rem}.bar i{display:block;height:100%;background:#2f5bd3}
.t{display:flex;justify-content:space-between;gap:.5rem;padding:.25rem 0;font-size:.95rem}
label{display:block;margin:.7rem 0 .25rem;font-weight:600}input,textarea,button,select{font:inherit;width:100%;box-sizing:border-box}
input,textarea,select{padding:.55rem;border:1px solid #b9c0cc;border-radius:8px;background:#fff}
button{margin-top:1rem;padding:.75rem;border:0;border-radius:8px;background:#2f5bd3;color:#fff;font-weight:600}
.row{display:flex;gap:.6rem}.row>*{flex:1}#msg{margin-top:.8rem;min-height:1.4em}.ok{color:#17703a}.err{color:#b3261e}small,.muted{color:#5b6475}
.check{display:flex;align-items:center;gap:.5rem;font-weight:400}.check input{width:auto}
.quick{display:flex;flex-wrap:wrap;gap:.4rem;margin-top:.4rem}.quick button{margin-top:0;width:auto;padding:.35rem .6rem;background:#e6e9f0;color:#1d2433;font-size:.9rem}
</style></head><body>
<h1>Study plan</h1><p class="muted" id="sub">Loading…</p>
<h2>Goals this week</h2><div id="goals"></div>
<h2>Due soon</h2><div class="card" id="tasks"></div>
<h2>Tasks you assigned</h2><div class="card" id="assigned"></div>
<h2>Next 7 days</h2><div id="days"></div>
<h2>Add something</h2><div class="card"><form id="f">
<label for="k">What is it?</label><select id="k"><option value="task">A task to do</option><option value="event">An appointment (fixed time)</option></select>
<label for="t">Title</label><input id="t" maxlength="120" required placeholder="Practice piano 30 minutes">
<div id="taskF">
<div class="row"><div><label for="c">Course / category</label><input id="c" maxlength="80" placeholder="Optional"></div>
<div><label for="cat">Type</label><select id="cat"><option value="homework">Homework</option><option value="quiz">Quiz</option><option value="test">Test</option><option value="lab">Lab</option><option value="project">Project</option></select></div></div>
<label class="check"><input id="today" type="checkbox"> Need to do today</label>
<div class="row"><div><label for="d">Due date (optional)</label><input id="d" type="date"></div>
<div><label for="m">Minutes (optional)</label><input id="m" type="number" min="5" max="1200" step="5"></div></div>
<label for="n">Note (optional)</label><textarea id="n" rows="2" maxlength="1000"></textarea></div>
<div id="evF" hidden><label for="ed">Date</label><input id="ed" type="date">
<div class="row"><div><label for="es">Start</label><input id="es" type="time"></div><div><label for="ee">End</label><input id="ee" type="time"></div></div>
<div class="quick" id="quick"></div></div>
<button>Add</button><p id="msg" role="status"></p></form></div>
<script>
var tok=location.hash.slice(1),H={"Content-Type":"application/json","X-Linked-Token":tok};
function $(id){return document.getElementById(id)}
function el(tag,cls,text){var e=document.createElement(tag);if(cls)e.className=cls;if(text!=null)e.textContent=text;return e}
function hm(s){var h=+s.slice(11,13),m=s.slice(14,16);return ((h+11)%12+1)+":"+m+(h<12?" AM":" PM")}
function dayName(d,today){if(d===today)return "Today";var x=new Date(d+"T12:00");return x.toLocaleDateString("en-US",{weekday:"long",month:"short",day:"numeric"})}
function taskRow(x,today){var r=el("div","t");r.append(el("span",x.status==="done"?"done":"",x.title+(x.course?" ("+x.course+")":"")),el("span","muted",x.due?dayName(x.due.slice(0,10),today):""));return r}
function load(){if(!tok){$("sub").textContent="This link is missing its key. Ask for the full link.";return}
fetch("/api/linked/view",{headers:H}).then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.error||r.status);return j})}).then(function(v){
var today=v.now.slice(0,10);$("sub").textContent="Updated "+hm(v.now)+". You can add tasks and appointments; you can't change the plan.";
var g=$("goals");g.textContent="";if(!v.goals.length)g.appendChild(el("p","muted","No weekly goals set."));
v.goals.forEach(function(x){var c=el("div","card");c.appendChild(el("div","t")).append(el("span",null,x.name),el("span","muted",x.done_hours+" of "+x.target_hours+" h"));
var b=c.appendChild(el("div","bar")).appendChild(el("i"));b.style.width=Math.min(100,100*x.done_hours/Math.max(.1,x.target_hours))+"%";g.appendChild(c)});
var t=$("tasks");t.textContent="";if(!v.tasks.length)t.appendChild(el("span","muted","Nothing due in the next week."));
v.tasks.forEach(function(x){t.appendChild(taskRow(x,today))});
var a=$("assigned");a.textContent="";if(!v.assigned_tasks.length)a.appendChild(el("span","muted","Nothing assigned by you yet."));
v.assigned_tasks.forEach(function(x){a.appendChild(taskRow(x,today))});
var d=$("days");d.textContent="";if(!v.days.length)d.appendChild(el("p","muted","Schedule view is turned off for this link."));
v.days.forEach(function(day){var c=el("div","card day");c.appendChild(el("b",null,dayName(day.date,today)));
if(!day.items.length)c.appendChild(el("span","muted","Nothing planned"));
day.items.forEach(function(x){var r=el("div","it");r.append(el("time",null,hm(x.start)+" – "+hm(x.end)),el("span",x.status==="done"?"done":x.kind,x.title));c.appendChild(r)});d.appendChild(c)})
}).catch(function(e){$("sub").className="err";$("sub").textContent=e.message})}
$("k").onchange=function(){var ev=$("k").value==="event";$("taskF").hidden=ev;$("evF").hidden=!ev;$("t").placeholder=ev?"Dentist":"Practice piano 30 minutes"};
[["Free 4–5 PM","16:00","17:00"],["Free 5–6 PM","17:00","18:00"],["Free 6–7 PM","18:00","19:00"],["Free 7–8 PM","19:00","20:00"]].forEach(function(q){
var b=el("button",null,q[0]);b.type="button";b.onclick=function(){$("es").value=q[1];$("ee").value=q[2]};$("quick").appendChild(b)});
$("f").onsubmit=function(e){e.preventDefault();var v=function(id){return $(id).value.trim()},ev=$("k").value==="event";
var body=ev?{title:v("t"),date:v("ed"),start:v("es"),end:v("ee")}:{title:v("t"),course:v("c"),category:v("cat"),due:v("d"),do_today:$("today").checked,minutes:Number(v("m"))||0,note:v("n")};
$("msg").className="";$("msg").textContent="Adding…";
fetch(ev?"/api/linked/event":"/api/linked/task",{method:"POST",headers:H,body:JSON.stringify(body)}).then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.error||r.status)})})
.then(function(){$("msg").className="ok";$("msg").textContent="Added: "+body.title;$("f").reset();$("k").onchange();load()})
.catch(function(err){$("msg").className="err";$("msg").textContent=err.message})};
load();setInterval(load,120000);
</script></body></html>`

// ---------------------------------------------------------------------------
// Browser-extension endpoints: quick task capture and timer control, served
// with extension CORS and the owner's relay auth.
// ---------------------------------------------------------------------------

func (s *Server) extensionTaskHTTP(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Title       string  `json:"title"`
		Course      string  `json:"course"`
		Category    string  `json:"category"`
		DueAt       string  `json:"due_at"`
		Due         string  `json:"due"`
		DoToday     bool    `json:"do_today"`
		EstMinutes  float64 `json:"estimated_minutes"`
		Minutes     float64 `json:"minutes"`
		URL         string  `json:"url"`
		Description string  `json:"description"`
		Note        string  `json:"note"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 16<<10)).Decode(&in); err != nil {
		httpError(w, http.StatusBadRequest, "invalid json")
		return
	}
	in.Title = strings.TrimSpace(in.Title)
	if in.Title == "" || len([]rune(in.Title)) > 200 {
		httpError(w, http.StatusBadRequest, "the task needs a title (up to 200 letters)")
		return
	}
	desc := strings.TrimSpace(in.Description)
	if desc == "" {
		desc = strings.TrimSpace(in.Note)
	}
	if u := strings.TrimSpace(in.URL); u != "" && len([]rune(u)) <= 2000 {
		if desc != "" {
			desc += "\n"
		}
		desc += u
	}
	if len([]rune(desc)) > 2000 {
		httpError(w, http.StatusBadRequest, "description is too long")
		return
	}
	dueAt := strings.TrimSpace(in.DueAt)
	if dueAt == "" {
		dueAt = strings.TrimSpace(in.Due)
	}
	if dueAt != "" {
		if _, err := time.ParseInLocation("2006-01-02", dueAt, s.loc); err == nil {
			dueAt += "T21:00"
		} else if _, err := parseLocal(dueAt, s.loc); err != nil {
			httpError(w, http.StatusBadRequest, "due_at must be YYYY-MM-DD or YYYY-MM-DDTHH:MM")
			return
		}
	}
	minutes := in.EstMinutes
	if minutes == 0 {
		minutes = in.Minutes
	}
	a := taskArgs{Title: in.Title, Course: strings.TrimSpace(in.Course), Category: strings.TrimSpace(in.Category),
		DueAt: dueAt, Description: desc, DoToday: in.DoToday}
	if minutes != 0 {
		a.EstMinutes = &minutes
	}
	res, err := s.toolTask(a)
	if err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	s.store.LogAudit("extension", "add_task", in.Title)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "task": res["task"]})
}

func (s *Server) extensionTimerHTTP(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Action  string   `json:"action"`
		TaskID  string   `json:"task_id"`
		Bucket  string   `json:"bucket"`
		BlockID string   `json:"block_id"`
		Minutes *float64 `json:"minutes"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 8<<10)).Decode(&in); err != nil {
		httpError(w, http.StatusBadRequest, "invalid json")
		return
	}
	action := strings.ToLower(strings.TrimSpace(in.Action))
	if action == "stop" {
		action = "complete"
	}
	if action != "start" && action != "pause" && action != "resume" && action != "complete" && action != "status" {
		httpError(w, http.StatusBadRequest, "action must be start, pause, resume, or stop")
		return
	}
	if _, err := s.toolTimer(timerArgs{Action: action, TaskID: strings.TrimSpace(in.TaskID),
		Bucket: strings.TrimSpace(in.Bucket), BlockID: strings.TrimSpace(in.BlockID), Minutes: in.Minutes}); err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	_, st, gerr := s.store.Get()
	if gerr != nil {
		httpError(w, http.StatusInternalServerError, gerr.Error())
		return
	}
	s.store.LogAudit("extension", "timer_"+action, in.TaskID)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "timer": st.Timer})
}

// noteName keeps a class name safe for a Drive file name.
func noteName(s string) string {
	var b strings.Builder
	for _, r := range strings.TrimSpace(s) {
		if unicode.IsLetter(r) || unicode.IsDigit(r) || r == ' ' || r == '-' {
			b.WriteRune(r)
		}
	}
	out := strings.Join(strings.Fields(b.String()), " ")
	if rs := []rune(out); len(rs) > 40 {
		out = string(rs[:40])
	}
	return out
}

// Groq's hosted Whisper is the cheapest transcriber we found (about $0.04 per audio hour
// for whisper-large-v3-turbo, Dec 2026). It is off until GROQ_API_KEY is set; the page then
// falls back to the browser's own free speech recognition.
const groqTranscribeURL = "https://api.groq.com/openai/v1/audio/transcriptions"
const groqUSDPerHour = 0.04

const openRouterTranscribeURL = "https://openrouter.ai/api/v1/audio/transcriptions"

// sttBackend is one hosted Whisper; the URLs can be pointed at fake servers in tests.
type sttBackend struct{ name, url, key, model string }

// sttBackends lists the transcribers in the order tried: Groq (cheapest), then OpenRouter as a backup.
func (s *Server) sttBackends() []sttBackend {
	var b []sttBackend
	if s.cfg.GroqKey != "" {
		b = append(b, sttBackend{"groq", env("GROQ_TRANSCRIBE_URL", groqTranscribeURL), s.cfg.GroqKey,
			env("CLASS_NOTES_STT_MODEL", "whisper-large-v3-turbo")})
	}
	if k := strings.TrimSpace(os.Getenv("OPENROUTER_API_KEY")); k != "" {
		b = append(b, sttBackend{"openrouter", env("OPENROUTER_TRANSCRIBE_URL", openRouterTranscribeURL), k,
			env("CLASS_NOTES_OPENROUTER_MODEL", "openai/whisper-large-v3-turbo")})
	}
	return b
}

func (s *Server) classNotesStatusHTTP(w http.ResponseWriter, r *http.Request) {
	mode := "browser"
	if b := s.sttBackends(); len(b) > 0 {
		mode = b[0].name
	}
	_, st, err := s.store.Get()
	folder := ""
	var nodes []ClassNoteNode
	var profiles []TeacherClassProfile
	if err == nil && st != nil {
		folder = s.classNotesFolder(st, "")
		nodes = st.ClassNoteNodes
		profiles = st.TeacherProfiles
	}
	if nodes == nil {
		nodes = []ClassNoteNode{}
	}
	if profiles == nil {
		profiles = []TeacherClassProfile{}
	}
	if r != nil {
		if classQ := strings.TrimSpace(r.URL.Query().Get("class")); classQ != "" {
			filtered := []ClassNoteNode{}
			for _, n := range nodes {
				if strings.EqualFold(n.ClassName, classQ) || strings.EqualFold(n.Subject, classQ) {
					filtered = append(filtered, n)
				}
			}
			nodes = filtered
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"transcriber": mode, "drive": folder != "" || s.driveStatus().Write,
		"folder_id": folder, "write": s.driveStatus().Write, "nodes": nodes, "teacher_profiles": profiles})
}

// classNotesFolder resolves where class-note files go, in order: an explicit request folder,
// the folder saved in state rules, the CLASS_NOTES_FOLDER env/config value, the configured
// Drive root folder, and finally "" (the remote root) when Drive is writable. The last step
// is what lets uploads work cleanly even when CLASS_NOTES_FOLDER was never set.
func (s *Server) classNotesFolder(st *State, reqFolder string) string {
	if v := strings.TrimSpace(reqFolder); v != "" {
		if err := drivesync.ValidateFolderID(v); err == nil {
			return v
		}
		return ""
	}
	if st != nil {
		if v := strings.TrimSpace(st.Rules.ClassNotesFolder); v != "" {
			if err := drivesync.ValidateFolderID(v); err == nil {
				return v
			}
		}
	}
	if v := strings.TrimSpace(s.cfg.ClassNotesFolder); v != "" {
		if err := drivesync.ValidateFolderID(v); err == nil {
			return v
		}
	}
	if v := strings.TrimSpace(s.driveConfig().RootFolder); v != "" {
		if err := drivesync.ValidateFolderID(v); err == nil {
			return v
		}
	}
	if s.driveStatus().Write {
		return ""
	}
	return ""
}

// classNotesFolderHTTP saves the Drive folder class notes go to (owner only).
func (s *Server) classNotesFolderHTTP(w http.ResponseWriter, r *http.Request) {
	var in struct {
		FolderID string `json:"folder_id"`
		Folder   string `json:"folder"`
		ID       string `json:"id"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 8<<10)).Decode(&in); err != nil {
		httpError(w, http.StatusBadRequest, "invalid json")
		return
	}
	folder := strings.TrimSpace(in.FolderID)
	if folder == "" {
		folder = strings.TrimSpace(in.Folder)
	}
	if folder == "" {
		folder = strings.TrimSpace(in.ID)
	}
	if folder != "" {
		if err := drivesync.ValidateFolderID(folder); err != nil {
			httpError(w, http.StatusBadRequest, "folder_id must be a Google Drive folder id (8-128 letters, digits, - or _)")
			return
		}
	}
	_, _, err := s.store.Update(func(st *State) error {
		st.Rules.ClassNotesFolder = folder
		return nil
	})
	if err != nil {
		httpError(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.store.LogAudit("owner", "class_notes_folder", folder)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "folder_id": folder})
}

// classNotesHistoryHTTP reports recent saved class notes plus the active folder and
// transcriber/Drive status (owner only).
func (s *Server) classNotesHistoryHTTP(w http.ResponseWriter, r *http.Request) {
	_, st, err := s.store.Get()
	if err != nil {
		httpError(w, http.StatusInternalServerError, err.Error())
		return
	}
	mode := "browser"
	if b := s.sttBackends(); len(b) > 0 {
		mode = b[0].name
	}
	history := st.ClassNotes
	if history == nil {
		history = []ClassNoteRecord{}
	}
	nodes := st.ClassNoteNodes
	if nodes == nil {
		nodes = []ClassNoteNode{}
	}
	profiles := st.TeacherProfiles
	if profiles == nil {
		profiles = []TeacherClassProfile{}
	}
	if classQ := strings.TrimSpace(r.URL.Query().Get("class")); classQ != "" {
		filtered := []ClassNoteNode{}
		for _, n := range nodes {
			if strings.EqualFold(n.ClassName, classQ) || strings.EqualFold(n.Subject, classQ) {
				filtered = append(filtered, n)
			}
		}
		nodes = filtered
	}
	ds := s.driveStatus()
	writeJSON(w, http.StatusOK, map[string]any{
		"history":          history,
		"nodes":            nodes,
		"teacher_profiles": profiles,
		"folder_id":        s.classNotesFolder(st, strings.TrimSpace(r.URL.Query().Get("folder_id"))),
		"save_audio":       st.Rules.ClassNotesSaveAudio,
		"transcriber":      mode,
		"drive":            ds.Write,
		"drive_status":     map[string]any{"read": ds.Read, "write": ds.Write, "mode": ds.Mode},
	})
}

// classNotesAudioHTTP either updates the audio-backup preference (JSON) or uploads one class
// audio recording next to its transcript in Drive (multipart/form-data).
func (s *Server) classNotesAudioHTTP(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(strings.ToLower(strings.TrimSpace(r.Header.Get("Content-Type"))), "application/json") {
		var in struct {
			SaveAudio        *bool `json:"save_audio"`
			Enabled          *bool `json:"enabled"`
			SaveAudioToDrive *bool `json:"saveAudioToDrive"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 4<<10)).Decode(&in); err != nil {
			httpError(w, http.StatusBadRequest, "invalid json")
			return
		}
		enabled := false
		switch {
		case in.SaveAudio != nil:
			enabled = *in.SaveAudio
		case in.Enabled != nil:
			enabled = *in.Enabled
		case in.SaveAudioToDrive != nil:
			enabled = *in.SaveAudioToDrive
		}
		if _, _, err := s.store.Update(func(st *State) error {
			st.Rules.ClassNotesSaveAudio = enabled
			return nil
		}); err != nil {
			httpError(w, http.StatusInternalServerError, err.Error())
			return
		}
		s.store.LogAudit("owner", "class_notes_save_audio", fmt.Sprintf("%v", enabled))
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "save_audio": enabled})
		return
	}
	if !s.driveStatus().Write {
		httpError(w, http.StatusServiceUnavailable, "Google Drive is not writable on the relay; connect Drive (rclone or OAuth) to save class audio")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 25<<20)
	if err := r.ParseMultipartForm(8 << 20); err != nil {
		httpError(w, http.StatusBadRequest, "send the audio as form field \"file\" (max 25 MB)")
		return
	}
	defer r.MultipartForm.RemoveAll()
	f, hdr, err := r.FormFile("file")
	if err != nil {
		httpError(w, http.StatusBadRequest, "missing audio file")
		return
	}
	defer f.Close()
	audio, err := io.ReadAll(f)
	if err != nil {
		httpError(w, http.StatusBadRequest, "could not read the audio")
		return
	}
	if len(audio) == 0 {
		httpError(w, http.StatusBadRequest, "empty audio file")
		return
	}
	class := noteName(r.FormValue("class"))
	if class == "" {
		class = "Class"
	}
	ext := audioExtForUpload(hdr.Filename, hdr.Header.Get("Content-Type"))
	now := s.now()
	name := fmt.Sprintf("%s %s audio%s", now.Format("2006-01-02 1504"), class, ext)
	reqFolder := strings.TrimSpace(r.FormValue("folder_id"))
	if reqFolder == "" {
		reqFolder = strings.TrimSpace(r.FormValue("folder"))
	}
	if reqFolder != "" {
		if err := drivesync.ValidateFolderID(reqFolder); err != nil {
			httpError(w, http.StatusBadRequest, "folder_id must be a Google Drive folder id")
			return
		}
	}
	_, st, gerr := s.store.Get()
	if gerr != nil {
		httpError(w, http.StatusInternalServerError, gerr.Error())
		return
	}
	folder := s.classNotesFolder(st, reqFolder)
	ctx, cancel := context.WithTimeout(r.Context(), 90*time.Second)
	defer cancel()
	s.drivePushMu.Lock()
	rf, err := s.driveConfig().UploadFile(ctx, folder, name, audio, "")
	s.drivePushMu.Unlock()
	if err != nil {
		httpError(w, http.StatusBadGateway, "Drive upload failed: "+err.Error())
		return
	}
	s.store.LogAudit("owner", "class_note_audio", name)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "name": name, "url": rf.WebViewLink, "folder_id": folder})
}

// classNotesTranscribeHTTP passes one recorded audio chunk to the first transcriber that answers.
func (s *Server) classNotesTranscribeHTTP(w http.ResponseWriter, r *http.Request) {
	backends := s.sttBackends()
	if len(backends) == 0 {
		httpError(w, http.StatusServiceUnavailable, "no transcriber key on the relay (GROQ_API_KEY or OPENROUTER_API_KEY)")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 20<<20)
	if err := r.ParseMultipartForm(8 << 20); err != nil {
		httpError(w, http.StatusBadRequest, "send the audio as form field \"file\" (max 20 MB)")
		return
	}
	defer r.MultipartForm.RemoveAll()
	f, hdr, err := r.FormFile("file")
	if err != nil {
		httpError(w, http.StatusBadRequest, "missing audio file")
		return
	}
	defer f.Close()
	audio, err := io.ReadAll(f)
	if err != nil {
		httpError(w, http.StatusBadRequest, "could not read the audio")
		return
	}
	name := normalizeAudioName(filepath.Base(hdr.Filename), hdr.Header.Get("Content-Type"))
	prompt := r.FormValue("prompt") // the end of the last chunk keeps names and spelling consistent
	if rs := []rune(prompt); len(rs) > 400 {
		prompt = string(rs[len(rs)-400:])
	}
	var errs []string
	for _, b := range backends {
		text, secs, cost, err := s.transcribeWith(r.Context(), b, name, audio, prompt)
		if err != nil {
			errs = append(errs, b.name+": "+err.Error())
			continue
		}
		_ = s.store.RecordUsage(UsageRow{At: s.clock().Unix(), Model: b.name + "/" + b.model, Purpose: "class-notes", Cost: cost})
		writeJSON(w, http.StatusOK, map[string]any{"text": text, "seconds": secs})
		return
	}
	httpError(w, http.StatusBadGateway, "transcriber failed: "+strings.Join(errs, "; "))
}

func (s *Server) transcribeWith(ctx context.Context, b sttBackend, name string, audio []byte, prompt string) (string, float64, float64, error) {
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	_ = mw.WriteField("model", b.model)
	if b.name == "groq" { // Groq reports the duration only in verbose_json; OpenRouter sends usage either way
		_ = mw.WriteField("response_format", "verbose_json")
	}
	_ = mw.WriteField("temperature", "0")
	if prompt != "" {
		_ = mw.WriteField("prompt", prompt)
	}
	part, _ := mw.CreateFormFile("file", name)
	_, _ = part.Write(audio)
	_ = mw.Close()
	ctx, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, b.url, &buf)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.Header.Set("Authorization", "Bearer "+b.key)
	client := &http.Client{Transport: s.client.Transport, Timeout: 90 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return "", 0, 0, fmt.Errorf("unreachable: %w", err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode != http.StatusOK {
		msg := strings.TrimSpace(string(raw))
		if len(msg) > 300 {
			msg = msg[:300]
		}
		return "", 0, 0, fmt.Errorf("said %d: %s", resp.StatusCode, msg)
	}
	var out struct {
		Text     string  `json:"text"`
		Duration float64 `json:"duration"`
		Usage    struct {
			Seconds float64 `json:"seconds"`
			Cost    float64 `json:"cost"`
		} `json:"usage"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return "", 0, 0, fmt.Errorf("sent something unreadable")
	}
	secs, cost := out.Duration, out.Usage.Cost
	if secs == 0 {
		secs = out.Usage.Seconds
	}
	if b.name == "groq" {
		cost = secs / 3600 * groqUSDPerHour
	}
	return strings.TrimSpace(out.Text), secs, cost, nil
}

// audioExtForUpload maps an uploaded audio filename/MIME to a safe extension.
// Safari records .mp4 (audio/mp4 / audio/x-m4a); without this it fell through
// to .webm and the Drive copy was mislabelled/unplayable.
func audioExtForUpload(filename, mime string) string {
	ext := strings.ToLower(path.Ext(filepath.Base(filename)))
	switch ext {
	case ".webm", ".m4a", ".mp3", ".wav", ".ogg", ".opus", ".mp4":
		return ext
	}
	switch strings.ToLower(strings.TrimSpace(strings.SplitN(mime, ";", 2)[0])) {
	case "audio/mp4", "audio/x-m4a", "audio/m4a", "audio/mp4a-latm":
		return ".mp4"
	case "audio/webm":
		return ".webm"
	case "audio/mpeg":
		return ".mp3"
	case "audio/wav", "audio/x-wav":
		return ".wav"
	case "audio/ogg":
		return ".ogg"
	case "audio/opus":
		return ".opus"
	}
	return ".webm"
}

// normalizeAudioName returns a safe chunk filename with a correct audio
// extension (Safari .mp4 names are preserved, extensionless uploads get one
// from their MIME type).
func normalizeAudioName(name, mime string) string {
	if name == "." || name == "/" || name == "" {
		name = "chunk" + audioExtForUpload("", mime)
		return name
	}
	if path.Ext(name) == "" {
		name += audioExtForUpload(name, mime)
	} else {
		ext := strings.ToLower(path.Ext(name))
		known := map[string]bool{".webm": true, ".m4a": true, ".mp3": true, ".wav": true, ".ogg": true, ".opus": true, ".mp4": true}
		if !known[ext] {
			name = strings.TrimSuffix(name, path.Ext(name)) + audioExtForUpload(name, mime)
		}
	}
	return name
}

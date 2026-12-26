package main

import (
	"fmt"
	"math"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Server-side scheduling is deliberately small: protected buffers, gap finding and the
// evening-event override. Full weekly planning runs in the browser (web/src/core/schedule.ts)
// which re-plans whenever meta.needs_replan is set.

type span struct{ s, e time.Time }

func hm(v string) int {
	parts := strings.SplitN(v, ":", 2)
	if len(parts) != 2 {
		return 0
	}
	h, _ := strconv.Atoi(parts[0])
	m, _ := strconv.Atoi(parts[1])
	return h*60 + m
}

func at(day time.Time, minutes int) time.Time {
	y, mo, d := day.Date()
	return time.Date(y, mo, d, minutes/60, minutes%60, 0, 0, day.Location())
}

// splitChunks mirrors splitChunks in web/src/core/schedule.ts: floor blocks of
// block minutes, remainder kept if >= minBlock, folded into the last block if
// <=10, otherwise spread evenly in 5-minute steps so no block exceeds block
// and none is a sliver (unless it is the only block).
func splitChunks(minutes, block, minBlock int) []int {
	minutes = int(math.Round(float64(minutes)))
	if minutes <= 0 {
		return []int{}
	}
	block = max(15, block)
	out := []int{}
	for i := 0; i < minutes/block; i++ {
		out = append(out, block)
	}
	rem := minutes % block
	if rem == 0 {
		return out
	}
	if len(out) == 0 {
		return []int{max(rem, minBlock)}
	}
	if rem >= minBlock {
		return append(out, rem)
	}
	if rem <= 10 {
		out[len(out)-1] += rem
		return out
	}
	n := len(out) + 1
	even := make([]int, n)
	base := (minutes / n / 5) * 5
	for i := range even {
		even[i] = base
	}
	left := minutes
	for _, v := range even {
		left -= v
	}
	for i := 0; left > 0; i = (i + 1) % n {
		d := min(5, left)
		even[i] += d
		left -= d
	}
	return even
}

// studyCapGo mirrors studyCap in web/src/core/schedule.ts.
func studyCapGo(r Rules, day string) int {
	if v, ok := r.DayCaps[day]; ok {
		return v
	}
	if r.DailyStudyMin != nil { // explicit 0 is a real cap (TS `??`), distinct from unset
		return *r.DailyStudyMin
	}
	return 150
}

// schedQuietAt mirrors quietRanges+isQuietMs in web/src/core/schedule.ts: the
// per-weekday quiet list if set, else weekday/weekend list by isSchoolDay.
func schedQuietAt(r Rules, t time.Time) bool {
	var wins []string
	if v, ok := r.QuietByDay[strconv.Itoa(isoDOW(t))]; ok {
		wins = v
	} else if isSchoolDay(r, t) {
		wins = r.QuietWeekday
	} else {
		wins = r.QuietWeekend
	}
	cur := float64(t.Hour()*60+t.Minute()) + float64(t.Second())/60
	for _, w := range wins {
		parts := strings.SplitN(w, "-", 2)
		if len(parts) != 2 {
			continue
		}
		if cur >= float64(hm(parts[0])) && cur < float64(hm(parts[1])) {
			return true
		}
	}
	return false
}

// schedQuietMid reports whether the midpoint of [s,e] is quiet (TS isQuietMs on the placed block).
func schedQuietMid(r Rules, s, e time.Time) bool {
	return schedQuietAt(r, s.Add(e.Sub(s)/2))
}

// schoolHolidayName returns the US federal/public+private school holiday name if no school is held on day.
func schoolHolidayName(day time.Time) string {
	m := day.Month()
	d := day.Day()
	wd := int(day.Weekday()) // 0=Sun..6=Sat
	// Observed fixed-date federal holidays (Fri if Sat, Mon if Sun)
	isObserved := func(month time.Month, target int) bool {
		if m == month && d == target {
			return true
		}
		if wd == 5 && day.AddDate(0, 0, 1).Month() == month && day.AddDate(0, 0, 1).Day() == target {
			return true
		}
		if wd == 1 && day.AddDate(0, 0, -1).Month() == month && day.AddDate(0, 0, -1).Day() == target {
			return true
		}
		return false
	}
	if (m == time.December && d >= 24) || (m == time.January && d == 1) || isObserved(time.January, 1) {
		return "Winter Break / New Year's"
	}
	if m == time.January && wd == 1 && d >= 15 && d <= 21 {
		return "MLK Jr. Day"
	}
	if m == time.February && wd == 1 && d >= 15 && d <= 21 {
		return "Presidents' Day"
	}
	if m == time.May && wd == 1 && d >= 25 {
		return "Memorial Day"
	}
	if isObserved(time.June, 19) {
		return "Juneteenth"
	}
	if isObserved(time.July, 4) {
		return "Independence Day"
	}
	if m == time.September && wd == 1 && d <= 7 {
		return "Labor Day"
	}
	if m == time.October && wd == 1 && d >= 8 && d <= 14 {
		return "Indigenous Peoples' / Columbus Day"
	}
	if isObserved(time.November, 11) {
		return "Veterans Day"
	}
	if m == time.November && ((wd == 4 && d >= 22 && d <= 28) || (wd == 5 && d >= 23 && d <= 29)) {
		return "Thanksgiving Break"
	}
	return ""
}

func isSchoolDay(r Rules, day time.Time) bool {
	if schoolHolidayName(day) != "" {
		return false
	}
	if slices.Contains(r.NoSchoolDates, day.Format("2006-01-02")) {
		return false
	}
	wd := int(day.Weekday())
	if wd == 0 {
		wd = 7
	}
	for _, d := range r.SchoolDays {
		if d == wd {
			return true
		}
	}
	return false
}

func isManualDay(r Rules, date string) bool {
	return slices.Contains(r.ManualDays, date)
}

func parseLocal(v string, loc *time.Location) (time.Time, error) {
	if len(v) > 16 {
		v = v[:16]
	}
	return parseLocalInLoc(v, loc)
}

// sleepMin is the sleep cutoff in minutes. A cutoff after midnight ("00:30") would empty the whole
// day, so it is capped at midnight (one calendar day is planned at a time).
func sleepMin(r Rules) int {
	cutoff := r.SleepCutoff
	if strings.TrimSpace(cutoff) == "" {
		cutoff = "22:30" // TS sleepMin defaults an empty cutoff to 22:30
	}
	if m := hm(cutoff); m >= 12*60 {
		return m
	}
	return 24 * 60
}

var dinnerWordRE = regexp.MustCompile(`(?i)\b(dinner|lunch|meal|banquet|supper)\b`)
var pianoWordRE = regexp.MustCompile(`(?i)\bpiano\b`)

// isPianoItem mirrors isPianoItem in web/src/core/schedule.ts.
func isPianoItem(course, title string) bool {
	return pianoWordRE.MatchString(course + " " + title)
}

func isPianoTask(t Task) bool { return isPianoItem(t.Course, t.Title) }

func isPianoBlock(b Block, st *State) bool {
	if isPianoItem("", b.Title) {
		return true
	}
	if b.TaskID != "" && st != nil {
		if t := st.task(b.TaskID); t != nil && isPianoTask(*t) {
			return true
		}
	}
	return false
}

// dinnerStart mirrors web/src/core/schedule.ts dinnerStart: when an event run (an evening class
// with its drives) covers dinner, dinner moves to just before the run (not before 16:00), else
// just after it if that ends by the sleep cutoff; otherwise it stays at the usual time. It also
// stays when an "event" (banquet, party) or a dinner block overlaps it.
func dinnerStart(r Rules, day time.Time, events []Event) int {
	n, want := r.DinnerMin, hm(r.DinnerStart)
	d0 := at(day, 0)
	// Live events only: not deleted, not hidden holds, not piano (TS dinnerStart).
	type evSpan struct {
		a, b int
		kind string
	}
	var live []evSpan
	for _, ev := range events {
		if ev.DeletedAt > 0 || isHiddenHoldEvent(ev) || isPianoItem("", ev.Title) {
			continue
		}
		sv, err1 := parseLocal(ev.Start, day.Location())
		ev2, err2 := parseLocal(ev.End, day.Location())
		if err1 != nil || err2 != nil {
			continue
		}
		a, b := int(sv.Sub(d0).Minutes()), int(ev2.Sub(d0).Minutes())
		// Only a meal-titled event overlapping the usual slot may BE the meal: keep dinner put.
		if dinnerWordRE.MatchString(ev.Title) && a < want+n && b > want {
			return want
		}
		live = append(live, evSpan{a, b, ev.Kind})
	}
	// Busy run = blackouts plus evening events (prep span counts too).
	var busy [][2]int
	for _, x := range live {
		if x.kind != "blackout" && x.kind != "event" {
			continue
		}
		if x.b > 0 && x.a < 24*60 {
			busy = append(busy, [2]int{x.a, x.b})
		}
		if x.kind == "event" && r.EventPrepMin > 0 {
			pa, pb := x.a-r.EventPrepMin, x.a
			if pb > 0 && pa < 24*60 {
				busy = append(busy, [2]int{pa, pb})
			}
		}
	}
	hits := func(s, e int) bool {
		for _, x := range busy {
			if x[0] < e && x[1] > s {
				return true
			}
		}
		return false
	}
	var first [][2]int
	for _, x := range busy {
		if x[0] < want+n && x[1] > want {
			first = append(first, x)
		}
	}
	if n <= 0 || len(first) == 0 {
		return want
	}
	rs, re := 24*60, 0
	for _, x := range first {
		rs, re = min(rs, x[0]), max(re, x[1])
	}
	for grew := true; grew; { // widen to every event that touches the run
		grew = false
		for _, x := range busy {
			if x[0] <= re && x[1] >= rs && (x[0] < rs || x[1] > re) {
				rs, re, grew = min(rs, x[0]), max(re, x[1]), true
			}
		}
	}
	if rs-n >= 16*60 && !hits(rs-n, rs) {
		return rs - n
	}
	if re+n <= sleepMin(r) && !hits(re, re+n) {
		return re
	}
	return want
}

// FixedSpans returns the protected blocks of a day: school, snack break, dinner, events, sleep.
func FixedSpans(r Rules, day time.Time, events []Event) []struct {
	Kind, Title string
	S, E        time.Time
} {
	return fixedSpans(r, day, events, false)
}

func fixedSpans(r Rules, day time.Time, events []Event, includePiano bool) []struct {
	Kind, Title string
	S, E        time.Time
} {
	type fx = struct {
		Kind, Title string
		S, E        time.Time
	}
	out := []fx{}
	add := func(kind, title string, sv, ev time.Time) {
		if ev.After(sv) { // TS add(): e>s guard (zero-length spans protect nothing)
			out = append(out, fx{kind, title, sv, ev})
		}
	}
	if isSchoolDay(r, day) {
		end := hm(schoolEnd(r, day))
		comm := max(0, r.CommuteMin)
		add("school", "School", at(day, hm(r.SchoolStart)), at(day, end))
		if comm > 0 {
			add("buffer", "Commute", at(day, end), at(day, end+comm))
		}
		add("buffer", "Snack & decompress", at(day, end+comm), at(day, end+comm+r.AfterSchoolMin))
	}
	d := dinnerStart(r, day, events)
	add("dinner", "Dinner & family", at(day, d), at(day, d+r.DinnerMin))
	add("sleep", "Sleep (hard cutoff)", at(day, sleepMin(r)), at(day, 24*60))
	dayS, dayE := at(day, 0), at(day, 24*60)
	for _, ev := range events {
		if ev.DeletedAt > 0 { // tombstone: a deleted event protects no time
			continue
		}
		if !includePiano && isPianoItem("", ev.Title) {
			continue
		}
		sv, err1 := parseLocal(ev.Start, day.Location())
		ev2, err2 := parseLocal(ev.End, day.Location())
		if err1 != nil || err2 != nil || !ev2.After(dayS) || !sv.Before(dayE) {
			continue
		}
		if ev.Kind == "event" && r.EventPrepMin > 0 && !sv.Before(dayS) { // TS: prep only if s>=d0
			add("prep", "Get ready: "+ev.Title, sv.Add(-time.Duration(r.EventPrepMin)*time.Minute), sv)
		}
		cs, ce := sv, ev2 // clamp to [d0, d1]
		if cs.Before(dayS) {
			cs = dayS
		}
		if ce.After(dayE) {
			ce = dayE
		}
		add(ev.Kind, ev.Title, cs, ce)
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].S.Before(out[j].S) })
	return out
}

// schoolEnd is the day's dismissal time, honouring per-weekday overrides.
func schoolEnd(r Rules, day time.Time) string {
	dow := int(day.Weekday())
	if dow == 0 {
		dow = 7
	}
	if v, ok := r.SchoolEndByDay[strconv.Itoa(dow)]; ok && v != "" {
		return v
	}
	return r.SchoolEnd
}

// StudyWindow is the earliest/latest study minute of the day.
func StudyWindow(r Rules, day time.Time) (time.Time, time.Time) {
	start := hm(r.WeekendStart)
	if isSchoolDay(r, day) {
		start = hm(schoolEnd(r, day))
	}
	return at(day, start), at(day, sleepMin(r))
}

// FreeGaps returns free study time on a day after removing fixed spans and planned blocks.
func FreeGaps(r Rules, day time.Time, events []Event, blocks []Block, now time.Time) []span {
	return freeGapsOpt(r, day, events, blocks, now, false)
}

func freeGapsOpt(r Rules, day time.Time, events []Event, blocks []Block, now time.Time, includeSoftBuffers bool) []span {
	if slices.Contains(r.RestDays, isoDOW(day)) {
		return nil
	}
	ws, we := StudyWindow(r, day)
	if now.After(ws) && sameDay(now, day) {
		ws = now.Truncate(5 * time.Minute).Add(5 * time.Minute)
	}
	gaps := []span{{ws, we}}
	cut := func(bs, be time.Time) {
		next := gaps[:0:0]
		for _, g := range gaps {
			if !be.After(g.s) || !bs.Before(g.e) {
				next = append(next, g)
				continue
			}
			if bs.After(g.s) {
				next = append(next, span{g.s, bs})
			}
			if be.Before(g.e) {
				next = append(next, span{be, g.e})
			}
		}
		gaps = next
	}
	for _, f := range fixedSpans(r, day, events, true) {
		if isSlotHoldTitle(f.Kind, f.Title) {
			continue
		}
		if includeSoftBuffers && (f.Kind == "buffer" || f.Kind == "prep") { // dinner stays protected
			continue
		}
		cut(f.S, f.E)
	}
	brk := time.Duration(r.BreakMin) * time.Minute
	for _, b := range blocks {
		if b.Date != day.Format(dateLayout) || b.DeletedAt > 0 || b.Status == "missed" {
			continue
		}
		if b.Status != "planned" && (!includeSoftBuffers || b.Status != "done") {
			continue
		}
		s, err1 := parseLocal(b.Start, day.Location())
		e, err2 := parseLocal(b.End, day.Location())
		if err1 == nil && err2 == nil {
			cut(s, e.Add(brk))
		}
	}
	return gaps
}

func sameDay(a, b time.Time) bool {
	ay, am, ad := a.Date()
	by, bm, bd := b.Date()
	return ay == by && am == bm && ad == bd
}

func isSlotHoldTitle(kind, title string) bool {
	if kind != "blackout" {
		return false
	}
	t := strings.TrimSpace(title)
	return strings.EqualFold(t, "Removed block") || strings.EqualFold(t, "Skipped block")
}

func isHiddenHoldTitle(kind, title string) bool {
	if isSlotHoldTitle(kind, title) {
		return true
	}
	return kind == "blackout" && strings.EqualFold(strings.TrimSpace(title), "Late start")
}

func isHiddenHoldEvent(ev Event) bool {
	return isHiddenHoldTitle(ev.Kind, ev.Title)
}

// clearHiddenHoldsOver removes cancellation holds reclaimed by a newly placed block.
func clearHiddenHoldsOver(st *State, start, end string, loc *time.Location) {
	s, err1 := parseLocal(start, loc)
	e, err2 := parseLocal(end, loc)
	if err1 != nil || err2 != nil || !e.After(s) {
		return
	}
	kept := st.Events[:0]
	for _, ev := range st.Events {
		if isHiddenHoldEvent(ev) {
			es, err1 := parseLocal(ev.Start, loc)
			ee, err2 := parseLocal(ev.End, loc)
			if err1 == nil && err2 == nil && s.Before(ee) && e.After(es) {
				continue
			}
		}
		kept = append(kept, ev)
	}
	st.Events = kept
}

// ValidateBlock rejects a block that touches protected time.
func ValidateBlock(r Rules, events []Event, b Block, loc *time.Location) error {
	s, err := parseLocal(b.Start, loc)
	if err != nil {
		return err
	}
	e, err := parseLocal(b.End, loc)
	if err != nil {
		return err
	}
	if !e.After(s) || !sameDay(s, e) {
		return fmt.Errorf("block must start and end on the same day")
	}
	ws, we := StudyWindow(r, s)
	if s.Before(ws) || e.After(we) {
		return fmt.Errorf("outside study hours (school or sleep cutoff)")
	}
	for _, f := range FixedSpans(r, s, events) {
		if isHiddenHoldTitle(f.Kind, f.Title) {
			continue
		}
		if s.Before(f.E) && e.After(f.S) {
			return fmt.Errorf("overlaps protected block: %s", f.Title)
		}
	}
	return nil
}

func minutesOf(b Block, loc *time.Location) int {
	s, err1 := parseLocal(b.Start, loc)
	e, err2 := parseLocal(b.End, loc)
	if err1 != nil || err2 != nil {
		return 0
	}
	return int(e.Sub(s).Minutes())
}

// OverrideResult reports what an evening-event override changed.
type OverrideResult struct {
	Event     Event    `json:"event"`
	Dropped   []Block  `json:"dropped_blocks"`
	Preclear  []string `json:"precleared_tasks"`
	Placed    []Block  `json:"placed_blocks"`
	AtRisk    []AtRisk `json:"at_risk"`
	CutoffHHM string   `json:"sleep_cutoff"`
}

// ApplyEventOverride adds an evening event, drops study blocks from the event (minus prep)
// to the sleep cutoff, and re-places Tier 1 work due by the end of the next day into free
// time before the event. Work that cannot fit is reported; sleep is never used.
func ApplyEventOverride(st *State, ev Event, preclearCourse string, preclearBefore *time.Time,
	dropAfter bool, now time.Time, newID func() string) (OverrideResult, error) {
	loc := now.Location()
	r := st.Rules
	start, err := parseLocal(ev.Start, loc)
	if err != nil {
		return OverrideResult{}, fmt.Errorf("bad start: %w", err)
	}
	end, err := parseLocal(ev.End, loc)
	if err != nil || !end.After(start) {
		end = start.Add(150 * time.Minute)
		ev.End = end.Format(localLayout)
	}
	if ev.ID == "" {
		ev.ID = newID()
	}
	if ev.Kind == "" {
		ev.Kind = "event"
	}
	day := at(start, 0)
	cutoff := at(day, sleepMin(r))
	ready := start.Add(-time.Duration(r.EventPrepMin) * time.Minute)
	res := OverrideResult{Event: ev, CutoffHHM: r.SleepCutoff}
	st.Events = append(st.Events, ev)
	if dropAfter && cutoff.After(start) {
		st.Events = append(st.Events, Event{ID: newID(), Title: "No study after " + ev.Title,
			Kind: "blackout", Start: start.Format(localLayout), End: cutoff.Format(localLayout)})
	}

	// Which Tier 1 tasks must be cleared before the event?
	horizon := at(day, 2*24*60) // due by the end of tomorrow
	need := map[string]int{}
	order := []*Task{}
	for i := range st.Tasks {
		t := &st.Tasks[i]
		if t.DeletedAt > 0 || isPianoTask(*t) || t.Status != "open" || t.DueAt == "" || t.WorkMode == "classwork" {
			continue
		}
		due, err := parseLocal(t.DueAt, loc)
		if err != nil || !due.Before(horizon) {
			continue
		}
		deadline := ready
		if preclearBefore != nil && preclearCourse != "" &&
			strings.Contains(strings.ToLower(t.Course+" "+t.Title), strings.ToLower(preclearCourse)) {
			if preclearBefore.Before(deadline) {
				deadline = *preclearBefore
			}
		}
		t.PreclearBy = deadline.Format(localLayout)
		res.Preclear = append(res.Preclear, t.Title)
		order = append(order, t)
	}
	sort.SliceStable(order, func(i, j int) bool { return order[i].PreclearBy < order[j].PreclearBy })

	// Lift unlocked blocks: the pre-clear tasks' blocks (any day), everything on the event day
	// from the get-ready time on, and today's competitive blocks before it (Tier 1 goes first;
	// those are put back below if time remains).
	keep := st.Blocks[:0:0]
	var lifted []Block
	for _, b := range st.Blocks {
		bs, err := parseLocal(b.Start, loc)
		today := err == nil && b.Date == day.Format(dateLayout) && !bs.Before(now)
		if b.Status != "planned" || b.Locked {
			keep = append(keep, b)
			continue
		}
		switch {
		case b.Kind == "task" && isIn(order, b.TaskID):
			res.Dropped = append(res.Dropped, b)
		case today && !bs.Before(ready):
			res.Dropped = append(res.Dropped, b)
		case today && b.Kind == "bucket":
			lifted = append(lifted, b)
		default:
			keep = append(keep, b)
		}
	}
	st.Blocks = keep

	// Remaining minutes per pre-clear task (minus time already planned before the deadline).
	for _, t := range order {
		est := t.EstMinutes
		if t.HumanMinutes != nil {
			est = *t.HumanMinutes
		}
		needMin := est - int(t.LoggedMinutes)
		deadline, _ := parseLocal(t.PreclearBy, loc)
		for _, b := range st.Blocks {
			if b.TaskID != t.ID || b.DeletedAt > 0 || b.Status == "missed" {
				continue
			}
			bs, err := parseLocal(b.Start, loc)
			if err != nil || !bs.Before(deadline) {
				continue
			}
			// kept/locked planned (and done) minutes before the deadline count toward the need.
			if b.Status == "done" || b.Locked || b.Status == "planned" {
				needMin -= minutesOf(b, loc)
			}
		}
		need[t.ID] = max(0, needMin)
	}
	for _, t := range order {
		deadline, _ := parseLocal(t.PreclearBy, loc)
		left := 0
		chunks := blocksFor(need[t.ID], r.BlockMin, r.MinBlockMin)
		for len(chunks) > 0 {
			c := chunks[0]
			chunks = chunks[1:]
			placed := false
			for _, g := range FreeGaps(r, day, st.Events, st.Blocks, now) {
				e := g.e
				if deadline.Before(e) {
					e = deadline
				}
				avail := int(e.Sub(g.s).Minutes())
				dur := min(c, avail)
				if dur < c && c-dur < r.MinBlockMin { // never leave a sliver
					dur = c - r.MinBlockMin
				}
				if dur < min(c, r.MinBlockMin) {
					continue
				}
				b := Block{ID: newID(), Date: day.Format(dateLayout), Start: g.s.Format(localLayout),
					End: g.s.Add(time.Duration(dur) * time.Minute).Format(localLayout), Kind: "task",
					TaskID: t.ID, Bucket: school, Title: t.Course + ": " + t.Title, Load: t.CognitiveLoad,
					Status: "planned"}
				st.Blocks = append(st.Blocks, b)
				res.Placed = append(res.Placed, b)
				if dur < c {
					chunks = append([]int{c - dur}, chunks...)
				}
				placed = true
				break
			}
			if !placed {
				left += c
			}
		}
		if left >= 5 {
			res.AtRisk = append(res.AtRisk, AtRisk{TaskID: t.ID, Title: t.Title, Minutes: left,
				Reason: "does not fit before " + deadline.Format("3:04 PM") + "; the planner will move it to the next free slot before its due time (sleep is protected)"})
		}
	}
	// Put lifted competitive blocks back into free time before the event, if any is left.
	for _, b := range lifted {
		dur := minutesOf(b, loc)
		placed := false
		for _, g := range FreeGaps(r, day, st.Events, st.Blocks, now) {
			e := g.e
			if ready.Before(e) {
				e = ready
			}
			if int(e.Sub(g.s).Minutes()) >= dur {
				b.Start = g.s.Format(localLayout)
				b.End = g.s.Add(time.Duration(dur) * time.Minute).Format(localLayout)
				st.Blocks = append(st.Blocks, b)
				placed = true
				break
			}
		}
		if !placed {
			res.Dropped = append(res.Dropped, b)
		}
	}
	sort.SliceStable(st.Blocks, func(i, j int) bool { return st.Blocks[i].Start < st.Blocks[j].Start })
	if res.AtRisk == nil {
		res.AtRisk = []AtRisk{}
	}
	st.Meta.AtRisk = res.AtRisk
	st.Meta.NeedsReplan = true
	return res, nil
}

func isIn(ts []*Task, id string) bool {
	for _, t := range ts {
		if t.ID == id {
			return true
		}
	}
	return false
}

// goalWindow is each time-of-day window in minutes of the day.
var goalWindow = map[string][2]int{"morning": {0, 12 * 60}, "afternoon": {12 * 60, 17 * 60}, "evening": {17 * 60, 24 * 60}}

type gradeFocusInfo struct {
	Course    string  `json:"course"`
	Score     float64 `json:"score"`
	Target    float64 `json:"target"`
	Gap       float64 `json:"gap"`
	Trend     float64 `json:"trend,omitempty"`
	Level     string  `json:"level"`
	Boost     float64 `json:"boost"`
	ReviewMin int     `json:"review_min"`
}

var nonAlnumRE = regexp.MustCompile(`[^a-z0-9]+`)

func normCourseName(s string) string {
	return strings.TrimSpace(nonAlnumRE.ReplaceAllString(strings.ToLower(s), " "))
}

func matchCourseGrade(list []gradeFocusInfo, course string) (gradeFocusInfo, bool) {
	c := normCourseName(course)
	if c == "" {
		return gradeFocusInfo{}, false
	}
	for _, f := range list {
		if normCourseName(f.Course) == c {
			return f, true
		}
	}
	for _, f := range list {
		n := normCourseName(f.Course)
		if n != "" && (strings.HasPrefix(n, c) || strings.HasPrefix(c, n)) {
			return f, true
		}
	}
	first := strings.Fields(c)[0]
	if len(first) >= 4 {
		for _, f := range list {
			for _, tok := range strings.Fields(normCourseName(f.Course)) {
				if strings.HasPrefix(tok, first) {
					return f, true
				}
			}
		}
	}
	return gradeFocusInfo{}, false
}

func courseGradeFocusMap(st *State, now time.Time) []gradeFocusInfo {
	out := []gradeFocusInfo{}
	open := openFlags(st)
	for _, g := range st.Grades {
		if g.Ignore || g.Score == nil {
			continue
		}
		target := defaultGradeTarget
		if g.Target != nil {
			target = *g.Target
		}
		gap := round1(math.Max(0, target-*g.Score))
		trend, hasTrend := gradeTrend(g, now)
		drop := math.Max(0, -trend)
		boost := round1(1 + math.Min(0.4, gap*0.03+drop*0.05) + 1e-9)
		reviewMin := 0
		if gap >= 2 || drop >= 2 {
			reviewMin = int(math.Min(120, math.Max(30, math.Round((20+gap*6+drop*8)/5)*5)))
		}
		level := "ok"
		switch {
		case reviewMin > 0 && (gap >= 5 || drop >= 3):
			level = "focus"
		case reviewMin > 0:
			level = "watch"
		case hasTrend && trend >= 1:
			level = "improving"
		}
		if level == "ok" || level == "improving" {
			nc := normCourseName(g.Course)
			for _, f := range open {
				if normCourseName(f.Course) == nc {
					level = "watch"
					break
				}
			}
		}
		out = append(out, gradeFocusInfo{
			Course:    g.Course,
			Score:     *g.Score,
			Target:    target,
			Gap:       gap,
			Trend:     trend,
			Level:     level,
			Boost:     boost,
			ReviewMin: reviewMin,
		})
	}
	rank := map[string]int{"focus": 0, "watch": 1, "improving": 2, "ok": 3}
	sort.SliceStable(out, func(i, j int) bool {
		if rank[out[i].Level] != rank[out[j].Level] {
			return rank[out[i].Level] < rank[out[j].Level]
		}
		return out[i].Gap > out[j].Gap
	})
	return out
}

func clamp01(x float64) float64 {
	if x < 0 {
		return 0
	}
	if x > 1 {
		return 1
	}
	return x
}

func taskRemainingMin(t Task) int {
	est := t.EstMinutes
	if t.HumanMinutes != nil {
		est = *t.HumanMinutes
	}
	rem := est - int(t.LoggedMinutes)
	if rem < 0 {
		return 0
	}
	return rem
}

func taskEffectiveDeadline(t Task, now time.Time, loc *time.Location) (dl, hard time.Time, late bool) {
	due, errDue := parseLocal(t.DueAt, loc)
	pre, errPre := parseLocal(t.PreclearBy, loc)
	hasPre := errPre == nil && pre.After(now)
	if hasPre {
		dl = pre
	} else if errDue == nil {
		dl = due
	}
	if !dl.IsZero() && !dl.After(now) {
		late = true
		return time.Time{}, time.Time{}, true
	}
	hard = dl
	if t.Priority == "high" && !dl.IsZero() && dl.After(now) {
		half := dl.Sub(now) / 2
		if half > 48*time.Hour {
			half = 48 * time.Hour
		}
		pulled := now.Add(half)
		if pulled.Before(dl) {
			dl = pulled
		}
	}
	return dl, hard, false
}

func taskPriorityScore(t Task, st *State, focus []gradeFocusInfo, now time.Time, loc *time.Location) float64 {
	urgency := 0.05
	pre, errPre := parseLocal(t.PreclearBy, loc)
	due, errDue := parseLocal(t.DueAt, loc)
	var dl time.Time
	if errPre == nil && pre.After(now) {
		dl = pre
	} else if errDue == nil {
		dl = due
	}
	if !dl.IsZero() {
		h := dl.Sub(now).Hours()
		if h <= 0 {
			urgency = 1
		} else {
			urgency = max(0.1, clamp01(1/(1+h/72)))
		}
	}

	maxPts := 0.0
	for _, x := range st.Tasks {
		if x.Status == "open" && x.Course == t.Course && x.Points != nil && *x.Points > maxPts {
			maxPts = *x.Points
		}
	}
	pts := 0.4
	if t.Points != nil && maxPts > 0 {
		pts = clamp01(*t.Points / maxPts)
	}
	cat := 0.0
	switch {
	case t.Category == "test" || t.TaskType == "Exam":
		cat = 0.35
	case t.Category == "project" || t.Category == "quiz":
		cat = 0.2
	}
	pri := 0.0
	if t.Priority == "high" {
		pri = 0.3
	} else if t.Priority == "low" {
		pri = -0.3
	}
	gapBonus := 0.0
	if f, ok := matchCourseGrade(focus, t.Course); ok {
		gapBonus = clamp01(f.Gap/10) * 0.25
	}
	flagged := 0.0
	if t.Source == "makeup" {
		flagged = 0.25
	} else {
		for _, f := range st.Flags {
			if f.TaskID == t.ID && f.Status != "dismissed" {
				flagged = 0.25
				break
			}
		}
	}
	importance := clamp01(0.25 + pts*0.35 + cat + pri + gapBonus + flagged)
	rem := float64(taskRemainingMin(t))
	if rem == 0 {
		rem = 30
	}
	load := max(1, t.CognitiveLoad)
	effort := clamp01(0.65*clamp01(rem/120) + 0.35*clamp01(float64(load-1)/4))
	impact := clamp01(importance + gapBonus*0.5)
	return round2(0.45*urgency + 0.4*importance + 0.15*(1-effort)*impact)
}

// ReplanServer deterministically regenerates future unlocked planned blocks across a 7-day horizon
// using FreeGaps, preserving done/locked blocks, protected buffers, and rest_days.
func ReplanServer(st *State, now time.Time, newID func() string, loc *time.Location) {
	st.normalizeWeek(now)
	kept := make([]Block, 0, len(st.Blocks))
	lockedTaskMin := map[string]int{}
	// lockedBucketWeek: "bucket|ISOweek" -> locked planned minutes in that week.
	lockedBucketWeek := map[string]int{}
	// lockedReviewWeek: "course|ISOweek" -> locked planned Review minutes in that week.
	lockedReviewWeek := map[string]int{}
	// Piano blocks are kept verbatim (TS strips them from plan() and re-adds them);
	// they are never replanned as study work, but their time stays protected via FreeGaps.
	pianoTaskIDs := map[string]bool{}
	for _, t := range st.Tasks {
		if t.DeletedAt == 0 && isPianoTask(t) {
			pianoTaskIDs[t.ID] = true
		}
	}
	var inProgress []Block
	for _, b := range st.Blocks {
		if b.DeletedAt > 0 { // tombstone: never retained/resurrected, never credited (#1)
			continue
		}
		s, err := parseLocal(b.Start, loc)
		e, errE := parseLocal(b.End, loc)
		isPiano := pianoTaskIDs[b.TaskID] || isPianoItem("", b.Title)
		if isPiano && b.Status != "missed" {
			kept = append(kept, b) // piano time is preserved as-is, not replanned
			continue
		}
		dropTaskBlock := false
		if b.Status == "planned" && b.TaskID != "" && err == nil && !s.Before(now) {
			if t := st.task(b.TaskID); t == nil || t.DeletedAt > 0 || t.Status != "open" || t.WorkMode == "classwork" {
				dropTaskBlock = true
			}
		}
		keep := !dropTaskBlock && (b.Status == "done" || b.Locked || (err == nil && s.Before(now)))
		if keep {
			kept = append(kept, b)
			if b.Status == "planned" && b.Locked {
				m := minutesOf(b, loc)
				if b.TaskID != "" {
					lockedTaskMin[b.TaskID] += m
				} else if strings.HasPrefix(b.Title, "Review: ") {
					lockedReviewWeek[strings.TrimPrefix(b.Title, "Review: ")+"|"+isoWeek(s)] += m
				} else {
					lockedBucketWeek[b.Bucket+"|"+isoWeek(s)] += m
				}
			}
			// In-progress (started, not ended, unlocked): credit remaining minutes (now..end)
			// like TS, so the task/bucket is not double-scheduled for the same minutes.
			if b.Status == "planned" && !b.Locked && err == nil && errE == nil && s.Before(now) && e.After(now) {
				inProgress = append(inProgress, b)
			}
			// Done review time in a week counts toward that week's review target (TS lines ~434-437).
			if b.Status == "done" && strings.HasPrefix(b.Title, "Review: ") {
				lockedReviewWeek[strings.TrimPrefix(b.Title, "Review: ")+"|"+isoWeek(s)] += minutesOf(b, loc)
			}
		}
	}
	st.Blocks = kept
	for _, b := range inProgress {
		sv, _ := parseLocal(b.Start, loc)
		ev, _ := parseLocal(b.End, loc)
		rem := int(ev.Sub(now).Minutes())
		if rem <= 0 {
			continue
		}
		if b.TaskID != "" {
			lockedTaskMin[b.TaskID] += rem
		} else if strings.HasPrefix(b.Title, "Review: ") {
			lockedReviewWeek[strings.TrimPrefix(b.Title, "Review: ")+"|"+isoWeek(sv)] += rem
		} else {
			lockedBucketWeek[b.Bucket+"|"+isoWeek(sv)] += rem
		}
	}
	aimeDaysUsed := map[string]bool{}
	for _, b := range st.Blocks {
		if b.DeletedAt > 0 || b.Status == "missed" || b.Date == "" {
			continue
		}
		course := ""
		if b.TaskID != "" {
			if t := st.task(b.TaskID); t != nil {
				course = t.Course
			}
		}
		if isThinkAcademyOrAIME(b.Bucket, course, b.Title) {
			aimeDaysUsed[b.Date] = true
		}
	}
	blockMin := max(15, st.Rules.BlockMin)
	minBlock := max(15, st.Rules.MinBlockMin)
	brk := max(0, st.Rules.BreakMin)

	daySlots := make([][]span, 7)
	days := make([]time.Time, 7)
	for i := 0; i < 7; i++ {
		d := now.AddDate(0, 0, i)
		days[i] = d
		if isManualDay(st.Rules, d.Format(dateLayout)) {
			daySlots[i] = nil
		} else {
			daySlots[i] = FreeGaps(st.Rules, d, st.Events, st.Blocks, now)
		}
	}

	// takeIn claims the first free time from day `from` to `maxDay`, ending by `by` (zero = any time).
	takeFromSlot := func(i, j int, dur int, by time.Time) (span, bool) {
		g := daySlots[i][j]
		if !by.IsZero() && g.e.After(by) {
			g.e = by
		}
		avail := int(g.e.Sub(g.s).Minutes())
		if avail < min(dur, minBlock) {
			return span{}, false
		}
		use := min(dur, avail)
		s := g.s
		e := s.Add(time.Duration(use) * time.Minute)
		daySlots[i][j].s = e.Add(time.Duration(brk) * time.Minute)
		if int(daySlots[i][j].e.Sub(daySlots[i][j].s).Minutes()) < minBlock {
			daySlots[i] = append(daySlots[i][:j], daySlots[i][j+1:]...)
		}
		return span{s, e}, true
	}
	takeInFiltered := func(from, maxDay int, dur int, by time.Time, preferQuiet bool, dayOK func(int) bool) (span, bool) {
		tryRange := func(lo, hi int, quietOnly bool) (span, bool) {
			for i := lo; i <= hi && i < 7; i++ {
				if dayOK != nil && !dayOK(i) {
					continue
				}
				for j := range daySlots[i] {
					// Midpoint quiet test (TS isQuietMs): a block starting at the gap
					// start is quiet if its midpoint (start+dur/2) falls in a quiet window.
					if quietOnly {
						mid := daySlots[i][j].s.Add(time.Duration(dur/2) * time.Minute)
						if !schedQuietAt(st.Rules, mid) {
							continue
						}
					}
					if sp, ok := takeFromSlot(i, j, dur, by); ok {
						return sp, true
					}
				}
			}
			return span{}, false
		}
		if preferQuiet {
			if !by.IsZero() && by.Sub(now) < 48*time.Hour {
				for i := from; i <= maxDay && i < 7; i++ {
					if sp, ok := tryRange(i, i, true); ok {
						return sp, true
					}
					if sp, ok := tryRange(i, i, false); ok {
						return sp, true
					}
				}
				return span{}, false
			}
			if sp, ok := tryRange(from, maxDay, true); ok {
				return sp, true
			}
		}
		return tryRange(from, maxDay, false)
	}
	takeIn := func(from, maxDay int, dur int, by time.Time, preferQuiet bool) (span, bool) {
		return takeInFiltered(from, maxDay, dur, by, preferQuiet, nil)
	}

	// takeAt claims exactly [at, at+dur] on day i when that time is free (fixed-time routines).
	takeAt := func(i int, at time.Time, dur int) (span, bool) {
		e := at.Add(time.Duration(dur) * time.Minute)
		gap := time.Duration(brk) * time.Minute
		for j, g := range daySlots[i] {
			if g.s.After(at) || g.e.Before(e) {
				continue
			}
			parts := []span{}
			if left := (span{s: g.s, e: at.Add(-gap)}); int(left.e.Sub(left.s).Minutes()) >= minBlock {
				parts = append(parts, left)
			}
			if right := (span{s: e.Add(gap), e: g.e}); int(right.e.Sub(right.s).Minutes()) >= minBlock {
				parts = append(parts, right)
			}
			rest := append([]span{}, daySlots[i][:j]...)
			rest = append(rest, parts...)
			daySlots[i] = append(rest, daySlots[i][j+1:]...)
			return span{at, e}, true
		}
		return span{}, false
	}

	// takeGoalFiltered prefers the least-loaded matching day when GoalDays is set so a goal spreads across
	// all its rotation days (e.g. Tue & Thu Physics), honoring skipped dates and time-of-day windows.
	dayGoalMin := map[string]int{}
	goalSpecDayMin := map[string]int{}
	takeGoalFiltered := func(key string, dur int, dayOK func(int) bool) (span, bool) {
		windows := [][2]int{}
		for _, w := range st.Rules.GoalWindows[key] {
			if r, ok := goalWindow[w]; ok {
				windows = append(windows, r)
			}
		}
		if len(windows) == 0 {
			windows = [][2]int{{0, 24 * 60}}
		}
		order := make([]int, len(days))
		for i := range days {
			order[i] = i
		}
		if len(st.Rules.GoalDays[key]) > 1 {
			sort.SliceStable(order, func(a, b int) bool {
				da := days[order[a]].Format(dateLayout)
				db := days[order[b]].Format(dateLayout)
				ga, gb := goalSpecDayMin[key+"|"+da], goalSpecDayMin[key+"|"+db]
				if ga != gb {
					return ga < gb
				}
				if dayGoalMin[da] != dayGoalMin[db] {
					return dayGoalMin[da] < dayGoalMin[db]
				}
				return order[a] < order[b]
			})
		}
		for _, i := range order {
			d := days[i]
			if dayOK != nil && !dayOK(i) {
				continue
			}
			wd := isoDOW(d)
			if slices.Contains(st.Rules.SkipGoalDates[d.Format(dateLayout)], key) {
				continue
			}
			if on := st.Rules.GoalDays[key]; len(on) > 0 && !slices.Contains(on, wd) {
				continue
			}
			// the student's daily study budget, like studyCap in core/schedule.ts
			room := studyCapGo(st.Rules, d.Format(dateLayout))
			for _, b := range st.Blocks {
				end, err := parseLocal(b.End, loc)
				if b.Date == d.Format(dateLayout) && (b.Status == "done" || b.Locked || b.Status == "planned" && b.Habit == "" && err == nil && end.After(now)) {
					room -= minutesOf(b, loc)
				}
			}
			useDur := min(dur, room)
			if useDur < minBlock {
				continue
			}
			for _, g := range daySlots[i] {
				for _, w := range windows {
					s, e := g.s, g.e
					if from := at(d, w[0]); s.Before(from) {
						s = from
					}
					if to := at(d, w[1]); e.After(to) {
						e = to
					}
					if use := min(useDur, int(e.Sub(s).Minutes())); use >= min(useDur, minBlock) {
						if sp, ok := takeAt(i, s, use); ok {
							ds := d.Format(dateLayout)
							dayGoalMin[ds] += use
							goalSpecDayMin[key+"|"+ds] += use
							return sp, true
						}
					}
				}
			}
		}
		return span{}, false
	}

	// 0. Habits: one block on each of their days, before anything else takes the time.
	for i, d := range days {
		wd := int(d.Weekday())
		if wd == 0 {
			wd = 7
		}
		ds := d.Format(dateLayout)
		if isManualDay(st.Rules, ds) {
			continue
		}
		for _, h := range st.Rules.Habits {
			if h.Minutes < 5 || !h.On(wd, st.Rules.RestDays) || hasHabitBlock(st.Blocks, h.ID, ds) ||
				slices.Contains(st.Rules.SkipGoalDates[ds], h.ID) {
				continue
			}
			// TS ~460: a habit tied to a bucket goal does not run on days that goal excludes.
			if h.Bucket != "" {
				if gd := st.Rules.GoalDays[h.Bucket]; len(gd) > 0 && !slices.Contains(gd, wd) {
					continue
				}
			}
			sp, ok := span{}, false
			if at, err := parseLocalInLoc(ds+"T"+h.Start, loc); h.Start != "" && err == nil {
				sp, ok = takeAt(i, at, h.Minutes)
			}
			if !ok {
				sp, ok = takeIn(i, i, h.Minutes, time.Time{}, false)
			}
			if !ok {
				continue
			}
			bucket := h.Bucket
			if bucket == "" {
				bucket = "SCHOOL"
			}
			st.Blocks = append(st.Blocks, Block{ID: newID(), Date: ds, Start: sp.s.Format(localLayout), End: sp.e.Format(localLayout),
				Kind: "bucket", Habit: h.ID, Bucket: bucket, Title: h.Title, Load: 2, Quiet: schedQuietMid(st.Rules, sp.s, sp.e), Status: "planned"})
		}
	}

	// 1. Place open Tier 1 tasks ordered by effective due date, then priority-matrix score, applying grade focus boosts.
	tier1Day := map[string]int{}
	for _, b := range st.Blocks {
		if b.DeletedAt > 0 || b.Status == "missed" || (b.Status != "done" && !b.Locked) {
			continue
		}
		if b.Date != "" {
			tier1Day[b.Date] += minutesOf(b, loc)
		}
	}
	for _, b := range inProgress {
		if b.Locked {
			continue // already counted above
		}
		if b.Date != "" {
			tier1Day[b.Date] += minutesOf(b, loc)
		}
	}
	sunAimeCap := map[string]int{}
	{
		wkNow := isoWeek(now)
		bucketRemWeek := func(key string) int {
			for _, b := range st.Buckets {
				if b.Key == key && b.TargetHours > 0 {
					rem := int(math.Round(b.TargetHours*60/5) * 5)
					if b.Week == wkNow {
						rem -= int(b.LoggedMinutes)
					}
					rem -= lockedBucketWeek[key+"|"+wkNow]
					return max(0, rem)
				}
			}
			return 0
		}
		lower := func(m map[string]string, k string) string { return strings.ToLower(m[k]) }
		friHasAimeReview := strings.Contains(lower(st.Rules.DayFocus, "5"), "aime") && strings.Contains(lower(st.Rules.DayFocus, "5"), "review")
		sunHasAimeHalf := strings.Contains(lower(st.Rules.DayFocus, "7"), "aime") && strings.Contains(lower(st.Rules.DayFocus, "7"), "half")
		thuDual := slices.Contains(st.Rules.GoalDays["PHYSICS"], 4) && slices.Contains(st.Rules.GoalDays["RESEARCH"], 4)
		satHasProj := strings.Contains(lower(st.Rules.DayFocus, "6"), "project") && slices.Contains(st.Rules.GoalDays["RESEARCH"], 6)
		aimeRemWeek := bucketRemWeek("AIME")
		physRemWeek := bucketRemWeek("PHYSICS")
		resRemWeek := bucketRemWeek("RESEARCH")
		usaRemWeek := bucketRemWeek("USAAIO")
		for i, d := range days {
			ds := d.Format(dateLayout)
			capMin := 0
			for _, g := range daySlots[i] {
				capMin += int(g.e.Sub(g.s).Minutes())
			}
			budget := min(capMin, studyCapGo(st.Rules, ds))
			dow := isoDOW(d)
			reserve := 0
			switch {
			case dow == 7 && sunHasAimeHalf && aimeRemWeek >= minBlock:
				reserve = min(aimeRemWeek, ((budget/2)/5)*5)
			case (dow == 5 && friHasAimeReview || dow == 3 && strings.Contains(lower(st.Rules.DayFocus, "3"), "aime")) && aimeRemWeek >= minBlock:
				reserve = min(aimeRemWeek, blockMin)
			case dow == 4 && thuDual && (physRemWeek >= minBlock || resRemWeek >= minBlock):
				want := 0
				if physRemWeek >= minBlock {
					want += blockMin
				}
				if resRemWeek >= minBlock {
					want += blockMin
				}
				reserve = min(want, ((budget*55/100)/5)*5)
			case dow == 6 && satHasProj && resRemWeek >= minBlock:
				reserve = min(resRemWeek, blockMin)
			case dow == 1 && strings.Contains(lower(st.Rules.DayFocus, "1"), "usaaio") && usaRemWeek >= minBlock:
				reserve = min(usaRemWeek, blockMin)
			case dow == 2 && strings.Contains(lower(st.Rules.DayFocus, "2"), "physics") && physRemWeek >= minBlock:
				reserve = min(physRemWeek, blockMin)
			}
			if reserve > 0 && budget-reserve >= minBlock {
				sunAimeCap[ds] = budget - reserve
			}
		}
	}
	focus := courseGradeFocusMap(st, now)
	type rankedTask struct {
		t         *Task
		dl        time.Time
		hard      time.Time
		dayKey    string
		score     float64
		late      bool
		mustToday bool
	}
	todayStr := now.Format(dateLayout)
	monAimeDayFocus := isoDOW(now) == 1 && aimeWordRE.MatchString(strings.ToLower(st.Rules.DayFocus["1"]))
	open := []rankedTask{}
	for i := range st.Tasks {
		t := &st.Tasks[i]
		if t.DeletedAt > 0 || isPianoTask(*t) || t.Status != "open" || t.WorkMode == "classwork" {
			continue
		}
		due, errDue := parseLocal(t.DueAt, loc)
		mondayAimeFinish := monAimeDayFocus && isThinkAcademyOrAIME("", t.Course, t.Title) &&
			errDue == nil && due.After(now) && !due.After(at(now, 0).AddDate(0, 0, 3))
		mustToday := isDoTodayTask(*t, now, loc) || mondayAimeFinish
		dl, hard, late := taskEffectiveDeadline(*t, now, loc)
		dayKey := "9999-99-99"
		if mustToday {
			eod := at(now, 23*60+59)
			dl, hard, late = eod, eod, false
			dayKey = "0000-00-00"
		} else if late {
			dayKey = "0000-00-00"
		} else if !dl.IsZero() {
			dayKey = dl.Format(dateLayout)
		}
		open = append(open, rankedTask{
			t:         t,
			dl:        dl,
			hard:      hard,
			dayKey:    dayKey,
			score:     taskPriorityScore(*t, st, focus, now, loc),
			late:      late,
			mustToday: mustToday,
		})
	}
	sort.Slice(open, func(i, j int) bool {
		if open[i].mustToday != open[j].mustToday {
			return open[i].mustToday
		}
		if open[i].dayKey != open[j].dayKey {
			return open[i].dayKey < open[j].dayKey
		}
		if math.Abs(open[i].score-open[j].score) > 1e-6 {
			return open[i].score > open[j].score
		}
		if !open[i].dl.Equal(open[j].dl) {
			if open[i].dl.IsZero() {
				return false
			}
			if open[j].dl.IsZero() {
				return true
			}
			return open[i].dl.Before(open[j].dl)
		}
		return open[i].t.Title < open[j].t.Title
	})

	taskDayMin := map[string]int{}
	atRisk := []AtRisk{}
	// Like the web planner: work with no due date, or due past the 7-day window, is planned later, not "at risk".
	risky := func(mustToday, late bool, hard time.Time) bool {
		return mustToday || late || (!hard.IsZero() && !hard.After(at(now, 7*24*60)))
	}
	for _, rt := range open {
		t := rt.t
		est := t.EstMinutes
		if t.HumanMinutes != nil {
			est = *t.HumanMinutes
		}
		need := est - int(t.LoggedMinutes) - lockedTaskMin[t.ID]
		if t.HumanMinutes == nil && need > 0 {
			if f, ok := matchCourseGrade(focus, t.Course); ok && f.Boost > 1 {
				need = int(math.Round(float64(need)*f.Boost/5.0) * 5)
			}
		}
		if need < 5 {
			continue
		}
		minDay, maxDay, by := 0, 6, time.Time{}
		if rt.mustToday {
			minDay, maxDay, by = 0, 0, rt.hard
		} else if !rt.late && !rt.hard.IsZero() && rt.hard.After(now) { // overdue work goes in the first free time
			by = rt.hard
			if diff := int(rt.hard.Sub(at(now, 0)).Hours() / 24); t.ReviewGap > 0 && diff > 0 {
				minDay = max(1, diff-1)
			}
		}
		// TS Tier-1 first-day spread window (planWork/schedule.ts placeTask): non-urgent
		// work starts days before its deadline instead of front-loading from today.
		// Urgent = mustToday/late/preclear/high-priority-pulled (rt.dl before hard).
		isTAEarly := isThinkAcademyOrAIME("", t.Course, t.Title)
		urgentEarly := rt.mustToday || rt.late || (rt.hard.IsZero() == false && !rt.dl.IsZero() && rt.dl.Before(rt.hard)) || t.Priority == "high"
		if !rt.mustToday && !rt.late {
			deadlineDay := rt.dl
			if deadlineDay.IsZero() {
				deadlineDay = days[6]
			}
			firstDay := at(now, 0)
			switch {
			case isTAEarly && need >= 50:
				// AIME homework: start max(4, chunks*2+1) days before the deadline.
				nChunks := len(splitChunks(need, blockMin, minBlock))
				if need <= 120 {
					firstDay = at(deadlineDay, 0).AddDate(0, 0, -max(4, 2*2+1))
				} else {
					firstDay = at(deadlineDay, 0).AddDate(0, 0, -max(4, nChunks*2+1))
				}
			case t.ReviewGap > 0:
				if t.ReviewGap > 1 {
					firstDay = at(deadlineDay, 0).AddDate(0, 0, -1)
				} else {
					firstDay = at(deadlineDay, 0)
				}
			case urgentEarly:
				firstDay = at(now, 0)
			case t.Category == "test" || t.Category == "project":
				nChunks := len(splitChunks(need, blockMin, minBlock))
				back := nChunks + 1
				if t.Category == "project" {
					back = (nChunks+1)/2 + 1
				}
				if _, ok := matchCourseGrade(focus, t.Course); ok {
					if f, fok := matchCourseGrade(focus, t.Course); fok && f.Level == "focus" {
						back++
					}
				}
				firstDay = at(deadlineDay, 0).AddDate(0, 0, -back)
			default:
				back := 3
				if f, fok := matchCourseGrade(focus, t.Course); fok && f.Level == "focus" {
					back = 4
				}
				firstDay = at(deadlineDay, 0).AddDate(0, 0, -back)
			}
			if fd := int(firstDay.Sub(at(now, 0)).Hours() / 24); fd > minDay {
				minDay = fd
			}
			if minDay > 6 {
				minDay = 6
			}
		}
		preferQuiet := t.CognitiveLoad >= 4 || t.Priority == "high"
		isTA := isThinkAcademyOrAIME("", t.Course, t.Title)
		if isTA && need >= 50 && !rt.mustToday {
			placeTA := func(dur int, minGap int) (span, bool) {
				for i := minDay; i < 7; i++ {
					if !aimeGapOk(days[i].Format(dateLayout), aimeDaysUsed, minGap) {
						continue
					}
					ds := days[i].Format(dateLayout)
					if capMin, hasCap := sunAimeCap[ds]; hasCap && tier1Day[ds]+dur > capMin {
						continue
					}
					if sp, ok := takeInFiltered(i, i, dur, by, preferQuiet, nil); ok {
						return sp, true
					}
				}
				return span{}, false
			}
			rem := need
			sittings := 0
			sittingCap := max(blockMin, 60)
			for rem > 0 {
				var chunk int
				if sittings == 0 {
					chunk = max(minBlock, min(60, ((rem/2+4)/5)*5))
				} else if rem <= sittingCap {
					chunk = rem
				} else {
					chunk = sittingCap
				}
				sp, ok := placeTA(chunk, 2)
				if !ok {
					sp, ok = placeTA(chunk, 1)
				}
				// No same-day fallback ignoring aimeGapOk (TS never stacks a second
				// AIME sitting on a used day): unplaced minutes are reported at-risk.
				if !ok {
					if risky(rt.mustToday, rt.late, rt.hard) {
						atRisk = append(atRisk, AtRisk{TaskID: t.ID, Title: t.Title, Minutes: rem, Reason: "not enough free time before deadline"})
					}
					break
				}
				ds := sp.s.Format(dateLayout)
				aimeDaysUsed[ds] = true
				sittings++
				got := int(sp.e.Sub(sp.s).Minutes())
				tier1Day[ds] += got
				st.Blocks = append(st.Blocks, Block{
					ID: newID(), Date: ds, Start: sp.s.Format(localLayout), End: sp.e.Format(localLayout),
					Kind: "task", TaskID: t.ID, Bucket: school, Title: t.Title, Load: max(1, t.CognitiveLoad),
					Quiet: schedQuietMid(st.Rules, sp.s, sp.e), Status: "planned",
				})
				rem -= got
			}
			continue
		}
		rem := need
		// TS splitChunks: evenly spread chunks, no slivers, none > blockMin.
		chunks := splitChunks(need, blockMin, minBlock)
		// Daily cap (TS studyCap, lines 586-603): generic (non-urgent, non-mustToday)
		// tasks must fit under day_caps[day] ?? daily_study_min ?? 150 accounting for
		// tier1Day already placed that day. Due/mustToday/late tasks may exceed the cap
		// as a last resort (TS takeFromPool fallbacks), so the cap is a preference for
		// them and a hard filter for generic tasks.
		capExempt := rt.mustToday || rt.late || !rt.hard.IsZero()
		// TS per-day spread caps for multi-day categories: test 1 block/day,
		// project 2 blocks/day (in blockMin units), applied in the cap layer.
		perDayCap := 0
		if t.Category == "test" {
			perDayCap = blockMin
		} else if t.Category == "project" {
			perDayCap = 2 * blockMin
		}
		dayCapOK := func(i int, c int) bool {
			if capExempt {
				return true
			}
			ds := days[i].Format(dateLayout)
			if perDayCap > 0 && taskDayMin[t.ID+"|"+ds]+c > perDayCap {
				return false
			}
			return tier1Day[ds]+c <= studyCapGo(st.Rules, ds)
		}
		for ci := 0; ci < len(chunks); ci++ {
			chunk := chunks[ci]
			var sp span
			var ok bool
			// Layer 1: sunAimeCap + daily cap (hard for generic tasks).
			sp, ok = takeInFiltered(minDay, maxDay, chunk, by, preferQuiet, func(i int) bool {
				ds := days[i].Format(dateLayout)
				if capMin, hasCap := sunAimeCap[ds]; hasCap && !rt.mustToday && tier1Day[ds]+chunk > capMin {
					return false
				}
				return dayCapOK(i, chunk)
			})
			// Layer 2 (exempt tasks only): ignore caps, keep sunAimeCap preference.
			if !ok && capExempt {
				sp, ok = takeInFiltered(minDay, maxDay, chunk, by, preferQuiet, func(i int) bool {
					ds := days[i].Format(dateLayout)
					if capMin, hasCap := sunAimeCap[ds]; hasCap && !rt.mustToday && tier1Day[ds]+chunk > capMin {
						return false
					}
					return true
				})
			}
			if !ok && capExempt {
				sp, ok = takeIn(minDay, maxDay, chunk, by, preferQuiet)
			}
			if !ok {
				continue
			}
			ds := sp.s.Format(dateLayout)
			if isTA {
				aimeDaysUsed[ds] = true
			}
			got := int(sp.e.Sub(sp.s).Minutes())
			tier1Day[ds] += got
			taskDayMin[t.ID+"|"+ds] += got
			st.Blocks = append(st.Blocks, Block{
				ID: newID(), Date: ds, Start: sp.s.Format(localLayout), End: sp.e.Format(localLayout),
				Kind: "task", TaskID: t.ID, Bucket: school, Title: t.Title, Load: max(1, t.CognitiveLoad),
				Quiet: schedQuietMid(st.Rules, sp.s, sp.e), Status: "planned",
			})
			rem -= got
			if got < chunk {
				// Partial fit: retry the remainder next (TS unshifts c-dur).
				chunks = append([]int{chunk - got}, chunks[ci+1:]...)
				ci = -1
			}
		}
		if rt.mustToday && rem > 0 {
			var softSlots []span
			if !isManualDay(st.Rules, todayStr) {
				softSlots = freeGapsOpt(st.Rules, days[0], st.Events, st.Blocks, now, true)
			}
			brkDur := time.Duration(brk) * time.Minute
			cutDay0 := func(cs, ce time.Time) {
				next := make([]span, 0, len(daySlots[0])+1)
				bs := cs.Add(-brkDur)
				be := ce.Add(brkDur)
				for _, g := range daySlots[0] {
					if !be.After(g.s) || !bs.Before(g.e) {
						next = append(next, g)
						continue
					}
					if bs.After(g.s) && int(bs.Sub(g.s).Minutes()) >= minBlock {
						next = append(next, span{g.s, bs})
					}
					if be.Before(g.e) && int(g.e.Sub(be).Minutes()) >= minBlock {
						next = append(next, span{be, g.e})
					}
				}
				daySlots[0] = next
			}
			for rem >= minBlock && len(softSlots) > 0 {
				g := softSlots[0]
				if !by.IsZero() && g.e.After(by) {
					g.e = by
				}
				avail := int(g.e.Sub(g.s).Minutes())
				if avail < minBlock {
					softSlots = softSlots[1:]
					continue
				}
				use := min(min(rem, blockMin), avail)
				s := g.s
				e := s.Add(time.Duration(use) * time.Minute)
				softSlots[0].s = e.Add(brkDur)
				if int(softSlots[0].e.Sub(softSlots[0].s).Minutes()) < minBlock {
					softSlots = softSlots[1:]
				}
				cutDay0(s, e)
				if isTA {
					aimeDaysUsed[todayStr] = true
				}
				tier1Day[todayStr] += use
				st.Blocks = append(st.Blocks, Block{
					ID: newID(), Date: todayStr, Start: s.Format(localLayout), End: e.Format(localLayout),
					Kind: "task", TaskID: t.ID, Bucket: school, Title: t.Title, Load: max(1, t.CognitiveLoad),
					Quiet: schedQuietMid(st.Rules, s, e), Status: "planned",
				})
				rem -= use
			}
			if rem > 0 {
				atRisk = append(atRisk, AtRisk{TaskID: t.ID, Title: t.Title, Minutes: rem, Reason: "not enough free time today before sleep cutoff"})
			}
		} else if rem > 0 && risky(rt.mustToday, rt.late, rt.hard) {
			atRisk = append(atRisk, AtRisk{TaskID: t.ID, Title: t.Title, Minutes: rem, Reason: "not enough free time before deadline"})
		}
	}

	// 2. Place remaining weekly Tier 2 bucket hours, per distinct ISO week in the horizon.
	// Remaining per week = target - (logged if week==current week) - lockedBucketWeek[key|week]
	// (- tier1 AIME minutes that week). Next-week locks never subtract from this week.
	aimeTier1ByWeek := map[string]int{}
	curWeek := isoWeek(now)
	for _, blk := range st.Blocks {
		if blk.DeletedAt > 0 || blk.Status == "missed" || blk.Bucket == "AIME" || blk.TaskID == "" {
			continue
		}
		course := ""
		if t := st.task(blk.TaskID); t != nil {
			course = t.Course
		}
		if !isThinkAcademyOrAIME(blk.Bucket, course, blk.Title) {
			continue
		}
		bs, err := parseLocal(blk.Start, loc)
		if err != nil {
			continue
		}
		aimeTier1ByWeek[isoWeek(bs)] += minutesOf(blk, loc)
	}
	// Distinct ISO weeks in horizon order, with their day-index ranges.
	type weekRange struct {
		wk     string
		lo, hi int
		dayIdx []int
	}
	weekRanges := []weekRange{}
	{
		idxByWeek := map[string]int{}
		for i, d := range days {
			wk := isoWeek(d)
			if pos, ok := idxByWeek[wk]; ok {
				weekRanges[pos].hi = i
				weekRanges[pos].dayIdx = append(weekRanges[pos].dayIdx, i)
			} else {
				idxByWeek[wk] = len(weekRanges)
				weekRanges = append(weekRanges, weekRange{wk: wk, lo: i, hi: i, dayIdx: []int{i}})
			}
		}
	}
	thuShared := slices.Contains(st.Rules.GoalDays["PHYSICS"], 4) && slices.Contains(st.Rules.GoalDays["RESEARCH"], 4)
	thuDayCap := map[string]int{}
	if thuShared {
		for i, d := range days {
			if isoDOW(d) == 4 {
				ds := d.Format(dateLayout)
				capMin := 0
				for _, g := range daySlots[i] {
					capMin += int(g.e.Sub(g.s).Minutes())
				}
				room := studyCapGo(st.Rules, ds)
				for _, b := range st.Blocks {
					end, err := parseLocal(b.End, loc)
					if b.Date == ds && (b.Status == "done" || b.Locked || b.Status == "planned" && b.Habit == "" && err == nil && end.After(now)) {
						room -= minutesOf(b, loc)
					}
				}
				budget := min(capMin, max(0, room))
				thuDayCap[ds] = max(minBlock, ((budget*55/100)/5)*5)
			}
		}
	}
	goalDayMin := map[string]int{}
	// Per-week remaining per bucket: goalRemWeek[weekIdx][bucketIdx].
	goalRemWeek := make([][]int, len(weekRanges))
	for wi, wr := range weekRanges {
		goalRemWeek[wi] = make([]int, len(st.Buckets))
		for bi, b := range st.Buckets {
			if b.Key == school || b.TargetHours <= 0 {
				continue
			}
			target := int(math.Round(b.TargetHours*60/5) * 5)
			rem := target - lockedBucketWeek[b.Key+"|"+wr.wk]
			if wr.wk == curWeek && b.Week == curWeek {
				rem -= int(b.LoggedMinutes)
			}
			if b.Key == "AIME" {
				rem -= aimeTier1ByWeek[wr.wk]
			}
			if rem > 0 {
				goalRemWeek[wi][bi] = rem
			}
		}
	}
	for pass := 1; pass <= 2; pass++ {
		for wi, wr := range weekRanges {
			_ = wr
			for bi, b := range st.Buckets {
				rem := goalRemWeek[wi][bi]
				for rem >= minBlock {
					chunk := min(rem, blockMin)
					var sp span
					var ok bool
					thuFilter := func(i int) bool {
						if pass == 1 && thuShared && isoDOW(days[i]) == 4 && (b.Key == "PHYSICS" || b.Key == "RESEARCH") {
							ds := days[i].Format(dateLayout)
							return goalDayMin[b.Key+"|"+ds]+chunk <= thuDayCap[ds]
						}
						return true
					}
					// Restrict placement to days in this ISO week.
					inWeek := func(i int) bool { return isoWeek(days[i]) == wr.wk }
					if b.Key == "AIME" {
						sp, ok = takeGoalFiltered(b.Key, chunk, func(i int) bool {
							return inWeek(i) && aimeGapOk(days[i].Format(dateLayout), aimeDaysUsed, 2)
						})
						if !ok {
							sp, ok = takeGoalFiltered(b.Key, chunk, func(i int) bool {
								return inWeek(i) && aimeGapOk(days[i].Format(dateLayout), aimeDaysUsed, 1)
							})
						}
					} else {
						sp, ok = takeGoalFiltered(b.Key, chunk, func(i int) bool { return inWeek(i) && thuFilter(i) })
					}
					if !ok {
						break
					}
					ds := sp.s.Format(dateLayout)
					if b.Key == "AIME" {
						aimeDaysUsed[ds] = true
					}
					got := int(sp.e.Sub(sp.s).Minutes())
					goalDayMin[b.Key+"|"+ds] += got
					wdStr := fmt.Sprintf("%d", isoDOW(sp.s))
					focusHint := strings.ToLower(st.Rules.DayFocus[wdStr])
					blockTitle := b.Name
					if b.Key == "AIME" && strings.Contains(focusHint, "review") {
						blockTitle = "AIME Review"
					} else if b.Key == "RESEARCH" && strings.Contains(focusHint, "project") {
						blockTitle = "Synopsys Project"
					}
					st.Blocks = append(st.Blocks, Block{
						ID: newID(), Date: ds, Start: sp.s.Format(localLayout), End: sp.e.Format(localLayout),
						Kind: "bucket", Bucket: b.Key, Title: blockTitle, Load: max(1, b.Load), Quiet: schedQuietMid(st.Rules, sp.s, sp.e), Status: "planned",
					})
					rem -= got
				}
				goalRemWeek[wi][bi] = rem
			}
		}
	}

	// 3. Place weekly review blocks for courses below target or dropping in grade.
	for _, f := range focus {
		if f.ReviewMin <= 0 {
			continue
		}
		// Current-week review remaining: locked planned + done review minutes this ISO week.
		rem := f.ReviewMin - lockedReviewWeek[f.Course+"|"+curWeek]
		for rem >= minBlock {
			chunk := min(rem, blockMin)
			sp, ok := takeIn(0, 6, chunk, time.Time{}, true)
			if !ok {
				break
			}
			got := int(sp.e.Sub(sp.s).Minutes())
			st.Blocks = append(st.Blocks, Block{
				ID: newID(), Date: sp.s.Format(dateLayout), Start: sp.s.Format(localLayout), End: sp.e.Format(localLayout),
				Kind: "bucket", Bucket: school, Title: "Review: " + f.Course, Load: 4, Quiet: schedQuietMid(st.Rules, sp.s, sp.e), Status: "planned",
			})
			rem -= got
		}
	}

	sort.Slice(st.Blocks, func(i, j int) bool { return st.Blocks[i].Start < st.Blocks[j].Start })
	if atRisk == nil {
		atRisk = []AtRisk{}
	}
	st.Meta.AtRisk = atRisk
	st.Meta.NeedsReplan = true // the page plans again with the full rules when it next opens
}

func hasHabitBlock(blocks []Block, id, date string) bool {
	for _, b := range blocks {
		if b.Habit == id && b.Date == date && b.Status != "missed" {
			return true
		}
	}
	return false
}

var aimeWordRE = regexp.MustCompile(`(?i)\baime\b`)

func isThinkAcademyOrAIME(bucket, course, title string) bool {
	if strings.EqualFold(strings.TrimSpace(bucket), "AIME") || strings.EqualFold(strings.TrimSpace(course), "AIME") {
		return true
	}
	combined := strings.ToLower(course + " " + title)
	return strings.Contains(combined, "think academy") ||
		strings.Contains(combined, "thinkacademy") ||
		aimeWordRE.MatchString(combined)
}

func aimeGapOk(dayStr string, used map[string]bool, minGapDays int) bool {
	if used[dayStr] {
		return false
	}
	if minGapDays <= 1 {
		return true
	}
	d, err := time.Parse(dateLayout, dayStr)
	if err != nil {
		return false
	}
	for u := range used {
		ud, err := time.Parse(dateLayout, u)
		if err != nil {
			continue
		}
		diff := d.Sub(ud)
		if diff < 0 {
			diff = -diff
		}
		if int(diff/(24*time.Hour)) < minGapDays {
			return false
		}
	}
	return true
}

func isoDOW(d time.Time) int {
	wd := int(d.Weekday())
	if wd == 0 {
		return 7
	}
	return wd
}

var doTodayRE = regexp.MustCompile(`(?i)\b(need\s+to\s+do|must\s+do|have\s+to\s+do|do\s+(?:this|it)|finish)\s+(?:this\s+|it\s+)?(?:today|tonight)\b`)

func isDoTodayTask(t Task, now time.Time, loc *time.Location) bool {
	// Mirror web schedule.ts isDoTodayTask exactly (incl. do_today_date expiry).
	todayStr := now.Format(dateLayout)
	// Phrased "need to do today" always counts, even for future-due tasks.
	if doTodayRE.MatchString(t.Title + " " + t.Description) {
		return true
	}
	if t.DueAt != "" {
		due, err := parseLocal(t.DueAt, loc)
		if err != nil {
			return t.DoToday
		}
		dueDay := due.Format(dateLayout)
		if dueDay < todayStr {
			return true // overdue
		}
		if dueDay == todayStr {
			return t.Priority != "low"
		}
		// Future due date: a stale DATED pin must not force today; an undated
		// legacy pin, or a pin dated today, still counts.
		if t.DoToday && t.DoTodayDate != "" && t.DoTodayDate < todayStr {
			return false
		}
		if t.DoToday && t.DoTodayDate == todayStr {
			return true
		}
		if t.DoToday && t.DoTodayDate == "" {
			return true
		}
		return false
	}
	// Undated pin expires once its pin date is in the past.
	if t.DoTodayDate != "" && t.DoTodayDate < todayStr {
		return false
	}
	return t.DoToday
}

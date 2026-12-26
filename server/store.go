package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	_ "modernc.org/sqlite" // pure-Go SQLite, CGO_ENABLED=0 friendly
)

var ErrConflict = errors.New("version conflict")

const maxStateBytes = 2 << 20 // 2 MB document cap

// Store keeps one versioned JSON document in SQLite.
type Store struct {
	db *sql.DB
	mu sync.Mutex
}

func OpenStore(path string) (*Store, error) {
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1) // one connection: tiny memory, serialised writes
	db.SetMaxIdleConns(1)
	for _, p := range []string{
		"PRAGMA journal_mode = WAL;",
		"PRAGMA synchronous = NORMAL;",
		"PRAGMA busy_timeout = 5000;",
		"PRAGMA foreign_keys = ON;",
		"PRAGMA cache_size = -2000;",
		"PRAGMA mmap_size = 0;",
		"PRAGMA temp_store = MEMORY;",
		`CREATE TABLE IF NOT EXISTS state (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			version INTEGER NOT NULL,
			doc TEXT NOT NULL,
			updated_at TEXT NOT NULL)`,
		`CREATE TABLE IF NOT EXISTS audit_log (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			at TEXT NOT NULL,
			actor TEXT NOT NULL,
			action TEXT NOT NULL,
			detail TEXT NOT NULL)`,
		`CREATE TABLE IF NOT EXISTS secrets (
			name TEXT PRIMARY KEY,
			hash TEXT NOT NULL)`,
		`CREATE TABLE IF NOT EXISTS llm_usage (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			at INTEGER NOT NULL,
			model TEXT NOT NULL,
			purpose TEXT NOT NULL,
			prompt_tokens INTEGER NOT NULL,
			completion_tokens INTEGER NOT NULL,
			reasoning_tokens INTEGER NOT NULL,
			cached_tokens INTEGER NOT NULL,
			cost REAL NOT NULL,
			context_window INTEGER NOT NULL)`,
	} {
		if _, err := db.Exec(p); err != nil {
			db.Close()
			return nil, fmt.Errorf("%s: %w", p, err)
		}
	}
	return &Store{db: db}, nil
}

func (s *Store) Close() error { return s.db.Close() }

type AuditEntry struct {
	ID     int64  `json:"id"`
	At     string `json:"at"`
	Actor  string `json:"actor"`
	Action string `json:"action"`
	Detail string `json:"detail"`
}

func (s *Store) LogAudit(actor, action, detail string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	at := time.Now().UTC().Format(time.RFC3339)
	_, _ = s.db.Exec("INSERT INTO audit_log (at, actor, action, detail) VALUES (?, ?, ?, ?)", at, actor, action, detail)
	_, _ = s.db.Exec("DELETE FROM audit_log WHERE id NOT IN (SELECT id FROM audit_log ORDER BY id DESC LIMIT 500)")
}

func (s *Store) ListAudit(limit int) ([]AuditEntry, error) {
	if limit <= 0 || limit > 500 {
		limit = 50
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	rows, err := s.db.Query("SELECT id, at, actor, action, detail FROM audit_log ORDER BY id DESC LIMIT ?", limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []AuditEntry{}
	for rows.Next() {
		var e AuditEntry
		if err := rows.Scan(&e.ID, &e.At, &e.Actor, &e.Action, &e.Detail); err == nil {
			out = append(out, e)
		}
	}
	return out, rows.Err()
}

func (s *Store) Reset() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	// FERPA wipe: remove usage, secrets, audit history, and reset state atomically
	// in a single SQLite transaction so a failure cannot leave a half-reset database.
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, stmt := range []string{
		"DELETE FROM llm_usage",
		"DELETE FROM secrets",
		"DELETE FROM audit_log",
		"DROP TABLE IF EXISTS correction_history",
	} {
		if _, err := tx.Exec(stmt); err != nil {
			return err
		}
	}
	// The plan is replaced, not deleted: the version keeps counting up, so a device that slept
	// through the reset can't mistake its old copy for the current one and save it back.
	var v int64
	if err := tx.QueryRow("SELECT version FROM state WHERE id = 1").Scan(&v); err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	st := DefaultState()
	st.fillDefaults()
	doc, err := json.Marshal(st)
	if err != nil {
		return err
	}
	now := time.Now().UTC().Format(time.RFC3339)
	if v == 0 {
		res, err := tx.Exec("INSERT OR IGNORE INTO state (id, version, doc, updated_at) VALUES (1, 1, ?, ?)", string(doc), now)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return ErrConflict
		}
	} else {
		res, err := tx.Exec("UPDATE state SET version = ?, doc = ?, updated_at = ? WHERE id = 1 AND version = ?", v+1, string(doc), now, v)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return ErrConflict
		}
	}
	return tx.Commit()
}

// Get returns the current version and document (version 0 + default state when empty).
func (s *Store) Get() (int64, *State, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.getLocked()
}

// Version returns only the version number, without parsing the document.
func (s *Store) Version() (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var v int64
	err := s.db.QueryRow("SELECT version FROM state WHERE id = 1").Scan(&v)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	return v, nil
}

func (s *Store) getLocked() (int64, *State, error) {
	var v int64
	var doc string
	err := s.db.QueryRow("SELECT version, doc FROM state WHERE id = 1").Scan(&v, &doc)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, DefaultState(), nil
	}
	if err != nil {
		return 0, nil, err
	}
	st := &State{}
	if err := json.Unmarshal([]byte(doc), st); err != nil {
		return 0, nil, err
	}
	st.fillDefaults()
	return v, st, nil
}

func (s *Store) putLocked(base int64, st *State) (int64, bool, error) {
	st.fillDefaults()
	trimmed := false
	doc, err := json.Marshal(st)
	if err != nil {
		return 0, trimmed, err
	}
	if len(doc) > maxStateBytes {
		log.Printf("state is %d bytes (cap %d): trimming old sessions and inbox items", len(doc), maxStateBytes)
		// NOTE: trimming below mutates st in place (legacy behaviour relied on
		// by callers/tests); it is logged above and again once the trimmed
		// document fits, rather than silently.
		trimmed = true
		if len(st.Sessions) > 200 {
			st.Sessions = st.Sessions[len(st.Sessions)-200:]
		}
		if len(st.Inbox) > 200 {
			st.Inbox = st.Inbox[len(st.Inbox)-200:]
		}
		doc, err = json.Marshal(st)
		if err != nil {
			return 0, trimmed, err
		}
	}
	if len(doc) > maxStateBytes {
		trimmed = true
		// Second trim pass: prune oldest completed Tasks and cap Blocks/Events
		var nonDone []Task
		var done []Task
		for _, t := range st.Tasks {
			if t.Status == "done" {
				done = append(done, t)
			} else {
				nonDone = append(nonDone, t)
			}
		}
		// Keep all non-done tasks + newest 100 done tasks
		if len(done) > 100 {
			done = done[len(done)-100:]
		}
		st.Tasks = append(nonDone, done...)

		// Cap Blocks to newest 200 entries
		if len(st.Blocks) > 200 {
			st.Blocks = st.Blocks[len(st.Blocks)-200:]
		}

		// Cap Events to newest 200 entries
		if len(st.Events) > 200 {
			st.Events = st.Events[len(st.Events)-200:]
		}

		doc, err = json.Marshal(st)
		if err != nil {
			return 0, trimmed, err
		}
	}
	if len(doc) > maxStateBytes {
		return 0, trimmed, fmt.Errorf("state too large (%d bytes > %d)", len(doc), maxStateBytes)
	}
	if trimmed {
		log.Printf("state trimmed to fit %d byte cap (caller document was trimmed in place)", maxStateBytes)
	}
	now := time.Now().UTC().Format(time.RFC3339)
	next := base + 1
	if base == 0 {
		res, err := s.db.Exec("INSERT OR IGNORE INTO state (id, version, doc, updated_at) VALUES (1, 1, ?, ?)",
			string(doc), now)
		if err != nil {
			return 0, trimmed, err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return 0, trimmed, ErrConflict
		}
		return 1, trimmed, nil
	}
	res, err := s.db.Exec("UPDATE state SET version = ?, doc = ?, updated_at = ? WHERE id = 1 AND version = ?",
		next, string(doc), now, base)
	if err != nil {
		return 0, trimmed, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return 0, trimmed, ErrConflict
	}
	return next, trimmed, nil
}

// Put stores a client document if base matches the stored version (optimistic concurrency).
func (s *Store) Put(base int64, st *State) (int64, error) {
	nv, _, err := s.PutWithTrimmed(base, st)
	return nv, err
}

// PutWithTrimmed is Put plus a flag reporting whether the document was
// trimmed in place to fit the size cap (silent-data-loss guard: callers
// surface it, e.g. postSync's "trimmed" response field).
func (s *Store) PutWithTrimmed(base int64, st *State) (int64, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.putLocked(base, st)
}

// Update applies fn to the current document atomically (used by MCP tools).
func (s *Store) Update(fn func(*State) error) (int64, *State, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	v, st, err := s.getLocked()
	if err != nil {
		return 0, nil, err
	}
	if err := fn(st); err != nil {
		return v, nil, err
	}
	nv, _, err := s.putLocked(v, st)
	return nv, st, err
}

// BackupOnce writes a zero-downtime SQLite snapshot via VACUUM INTO and prunes backups > 7 days old.
func (s *Store) BackupOnce(dir string, now time.Time) error {
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return err
	}
	dst := filepath.Join(dir, "study-"+now.Format("2006-01-02")+".db")
	tmp := dst + ".tmp" // a failed backup must not cost us today's good one
	_ = os.Remove(tmp)
	s.mu.Lock()
	_, err := s.db.Exec("VACUUM INTO '" + strings.ReplaceAll(tmp, "'", "''") + "'")
	s.mu.Unlock()
	if err != nil {
		return err
	}
	// Backups contain the full state (including FERPA data): keep them 0600.
	if err := os.Chmod(tmp, 0o600); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("backup chmod: %w", err)
	}
	// Integrity-check the snapshot before it replaces today's good backup.
	if err := checkSQLiteIntegrity(tmp); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("backup integrity_check failed: %w", err)
	}
	// fsync the temp file (and below, its rename) so a crash can't leave a torn backup.
	if f, ferr := os.OpenFile(tmp, os.O_RDWR, 0o600); ferr == nil {
		_ = f.Sync()
		_ = f.Close()
	}
	if err := os.Rename(tmp, dst); err != nil {
		return err
	}
	if err := os.Chmod(dst, 0o600); err != nil {
		return fmt.Errorf("backup chmod: %w", err)
	}
	if df, derr := os.Open(dir); derr == nil {
		_ = df.Sync()
		_ = df.Close()
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	var names []string
	for _, e := range entries {
		if !e.IsDir() && strings.HasPrefix(e.Name(), "study-") && strings.HasSuffix(e.Name(), ".db") {
			names = append(names, e.Name())
		}
	}
	sort.Strings(names)
	for len(names) > 7 {
		_ = os.Remove(filepath.Join(dir, names[0]))
		names = names[1:]
	}
	return nil
}

// checkSQLiteIntegrity opens path read-only and runs PRAGMA integrity_check.
func checkSQLiteIntegrity(path string) error {
	// Escape ?/# in the path so they cannot break out of the file: URL.
	escaped := strings.NewReplacer("%", "%25", "?", "%3f", "#", "%23").Replace(path)
	db, err := sql.Open("sqlite", "file:"+escaped+"?mode=ro")
	if err != nil {
		return err
	}
	defer db.Close()
	var result string
	if err := db.QueryRow("PRAGMA integrity_check").Scan(&result); err != nil {
		return err
	}
	if result != "ok" {
		return fmt.Errorf("integrity_check: %s", result)
	}
	return nil
}

// BackupLoop runs a daily zero-downtime SQLite backup while ctx is active.
func (s *Store) BackupLoop(ctx context.Context, dbPath string) {
	if dbPath == "" || dbPath == ":memory:" || strings.HasPrefix(dbPath, "file:") {
		return
	}
	dir := filepath.Join(filepath.Dir(dbPath), "backups")
	if err := s.BackupOnce(dir, time.Now()); err != nil {
		log.Printf("sqlite backup warning: %v", err)
	}
	t := time.NewTicker(24 * time.Hour)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-t.C:
			if err := s.BackupOnce(dir, now); err != nil {
				log.Printf("sqlite backup warning: %v", err)
			}
		}
	}
}

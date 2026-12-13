package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/mail"
	"net/smtp"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

// Check is the result of one connection self-test. Detail never contains secrets.
type Check struct {
	Configured bool   `json:"configured"`
	OK         bool   `json:"ok"`
	Detail     string `json:"detail"`
}

// smtpDial connects (implicit TLS on 465, STARTTLS otherwise) and logs in.
func smtpDial(c SMTPConfig) (*smtp.Client, error) {
	host, port, err := net.SplitHostPort(c.Addr)
	if err != nil {
		return nil, fmt.Errorf("SMTP_ADDR must be host:port")
	}
	d := &net.Dialer{Timeout: 15 * time.Second}
	var conn net.Conn
	if port == "465" {
		conn, err = tls.DialWithDialer(d, "tcp", c.Addr, &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12})
	} else {
		conn, err = d.Dial("tcp", c.Addr)
	}
	if err != nil {
		return nil, fmt.Errorf("can't reach %s", c.Addr)
	}
	_ = conn.SetDeadline(time.Now().Add(60 * time.Second))
	cl, err := smtp.NewClient(conn, host)
	if err != nil {
		conn.Close()
		return nil, fmt.Errorf("%s did not answer like a mail server", c.Addr)
	}
	if port != "465" {
		if ok, _ := cl.Extension("STARTTLS"); ok {
			if err := cl.StartTLS(&tls.Config{ServerName: host, MinVersion: tls.VersionTLS12}); err != nil {
				cl.Close()
				return nil, fmt.Errorf("secure connection to %s failed", host)
			}
		} else if (c.User != "" || c.Password != "") && !loopbackHost(host) {
			// Fail closed: never send credentials or message DATA in cleartext
			// when STARTTLS is absent (possible STARTTLS-strip downgrade).
			cl.Close()
			return nil, fmt.Errorf("%s does not offer STARTTLS; refusing to send credentials or mail in cleartext", host)
		}
	}
	if c.User != "" {
		if ok, _ := cl.Extension("AUTH"); ok {
			if err := cl.Auth(smtp.PlainAuth("", c.User, c.Password, host)); err != nil {
				cl.Close()
				return nil, fmt.Errorf("login rejected: check the address and app password")
			}
		}
	}
	return cl, nil
}

func smtpSend(c SMTPConfig, rcpt []string, msg []byte) error {
	from := c.From
	if a, err := mail.ParseAddress(c.From); err == nil {
		from = a.Address
	}
	cl, err := smtpDial(c)
	if err != nil {
		return err
	}
	defer cl.Close()
	if err := cl.Mail(from); err != nil {
		return fmt.Errorf("server refused sender %s", from)
	}
	for _, r := range rcpt {
		if err := cl.Rcpt(r); err != nil {
			return fmt.Errorf("server refused recipient %s", r)
		}
	}
	w, err := cl.Data()
	if err != nil {
		return err
	}
	if _, err := w.Write(msg); err != nil {
		return err
	}
	if err := w.Close(); err != nil {
		return err
	}
	return cl.Quit()
}

func discordErr(status int, what string) string {
	switch status {
	case 401:
		return "bot token rejected (copy it again from the Developer Portal: Bot → Reset Token)"
	case 403:
		return what + ": the bot can't see it (invite the bot, and give it View Channel + Read Message History)"
	case 404:
		return what + ": not found (check the ID; turn on Developer Mode, right-click the channel → Copy Channel ID)"
	}
	return fmt.Sprintf("%s: Discord returned %d", what, status)
}

func (s *Server) discordGet(ctx context.Context, u string, auth bool, out any) (int, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return 0, fmt.Errorf("discord unreachable")
	}
	if auth {
		req.Header.Set("Authorization", "Bot "+s.integ().Discord.BotToken)
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return 0, fmt.Errorf("discord unreachable")
	}
	defer resp.Body.Close()
	if resp.StatusCode < 300 && out != nil {
		_ = json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(out)
	}
	return resp.StatusCode, nil
}

// testIntegrations checks every configured connection without posting or sending anything.
func (s *Server) testIntegrations(ctx context.Context) map[string]Check {
	out := map[string]Check{}
	d := s.integ().Discord

	// Discord bot: who am I, then read one message from each channel
	c := Check{Configured: d.BotToken != "" && len(d.ChannelIDs) > 0}
	if c.Configured {
		var me struct {
			Username string `json:"username"`
		}
		st, err := s.discordGet(ctx, d.APIBase+"/users/@me", true, &me)
		switch {
		case err != nil:
			c.Detail = err.Error()
		case st != 200:
			c.Detail = discordErr(st, "bot")
		default:
			c.OK, c.Detail = true, "bot "+me.Username+" can read "+fmt.Sprint(len(d.ChannelIDs))+" channel(s)"
			emptyOnly := true
			for _, ch := range d.ChannelIDs {
				var msgs []struct {
					Content     string `json:"content"`
					Attachments []any  `json:"attachments"`
				}
				st, err := s.discordGet(ctx, d.APIBase+"/channels/"+url.PathEscape(ch)+"/messages?limit=5", true, &msgs)
				if err != nil || st != 200 {
					c.OK = false
					if err != nil {
						c.Detail = err.Error()
					} else {
						c.Detail = discordErr(st, "channel "+ch)
					}
					break
				}
				for _, m := range msgs {
					if m.Content != "" || len(m.Attachments) > 0 {
						emptyOnly = emptyOnly && m.Content == ""
					}
				}
			}
			if c.OK && emptyOnly {
				c.Detail += " (if messages show up blank, turn on Message Content Intent under Bot in the Developer Portal)"
			}
		}
	}
	out["discord_read"] = c

	// Discord webhook: GET returns its info without posting
	c = Check{Configured: d.WebhookURL != ""}
	if c.Configured {
		var hook struct {
			Name string `json:"name"`
		}
		st, err := s.discordGet(ctx, d.WebhookURL, false, &hook)
		switch {
		case err != nil:
			c.Detail = err.Error()
		case st != 200:
			c.Detail = fmt.Sprintf("webhook URL rejected (%d): create a new one in Channel Settings → Integrations → Webhooks", st)
		default:
			c.OK, c.Detail = true, "webhook “"+hook.Name+"” is ready (nothing was posted)"
		}
	}
	out["discord_post"] = c

	// IMAP: log in and open the inbox read-only
	im := s.integ().IMAP
	c = Check{Configured: im.Addr != "" && im.User != ""}
	if c.Configured {
		ic, err := dialIMAP(im)
		if err != nil {
			c.Detail = "can't reach " + im.Addr
		} else {
			if _, err := ic.cmd("LOGIN %s %s", imapQuote(im.User), imapQuote(im.Password)); err != nil {
				c.Detail = "login rejected: use an app password (Gmail: 2-Step Verification on, then myaccount.google.com/apppasswords)"
			} else if lines, err := ic.cmd("EXAMINE INBOX"); err != nil {
				c.Detail = "logged in but couldn't open INBOX"
			} else {
				n := "?"
				for _, l := range lines {
					if f := strings.Fields(string(l)); len(f) == 3 && f[2] == "EXISTS" {
						n = f[1]
					}
				}
				filt := "all senders"
				if len(im.Filters) > 0 {
					filt = "only mail matching: " + strings.Join(im.Filters, ", ")
				}
				c.OK, c.Detail = true, "signed in as "+im.User+" ("+n+" messages; keeping "+filt+")"
				_, _ = ic.cmd("LOGOUT")
			}
			ic.c.Close()
		}
	}
	out["email_read"] = c

	// SMTP: connect, secure, log in, quit (no message is sent)
	sm := s.integ().SMTP
	c = Check{Configured: sm.Addr != "" && sm.From != ""}
	if c.Configured {
		if cl, err := smtpDial(sm); err != nil {
			c.Detail = err.Error()
		} else {
			_ = cl.Quit()
			c.OK, c.Detail = true, "can send as "+sm.From+" (nothing was sent)"
		}
	}
	out["email_send"] = c

	// Relay AI / LLM: check /models endpoint and report active model pool + auto-route mode
	baseURL, llmModel, _, llmKey := localLLMConfig(s.cfg)
	llmConfigured := strings.TrimSpace(s.cfg.LocalLLMURL) != "" || strings.TrimSpace(os.Getenv("LOCAL_LLM_URL")) != "" || llmKey != ""
	c = Check{Configured: llmConfigured}
	if c.Configured {
		if err := checkPostableURL(baseURL); err != nil {
			// Never send the LLM key to an unvalidated/attacker-chosen host.
			c.Detail = "invalid LOCAL_LLM_URL: " + err.Error()
		} else if llmKey == "" && isCloudLLM(baseURL) {
			c.Detail = "no API key yet: add it in Settings → Connections"
		} else {
			reqCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
			req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, baseURL+"/models", nil)
			if err == nil && llmKey != "" {
				req.Header.Set("Authorization", "Bearer "+llmKey)
				req.Header.Set("api-key", llmKey)
			}
			var resp *http.Response
			if err == nil {
				resp, err = s.client.Do(req)
			}
			cancel()
			if err != nil {
				c.Detail = "can't reach " + baseURL + ": " + err.Error()
			} else {
				_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1<<16))
				resp.Body.Close()
				if resp.StatusCode == http.StatusOK || (llmKey != "" && resp.StatusCode == http.StatusNotFound) {
					routeMode := strings.ToLower(strings.TrimSpace(os.Getenv("LOCAL_LLM_AUTO_ROUTE")))
					if routeMode == "" {
						routeMode = "auto"
					}
					_, pool := selectAutoRouteModels(llmModel, os.Getenv("LOCAL_LLM_FALLBACKS"), routeMode, "")
					if len(pool) > 1 {
						c.OK, c.Detail = true, fmt.Sprintf("%s (%s across %d models: %s)", llmModel, routeMode, len(pool), strings.Join(pool, ", "))
					} else {
						c.OK, c.Detail = true, llmModel+" ("+routeMode+")"
					}
				} else {
					c.Detail = fmt.Sprintf("LLM server returned HTTP %d", resp.StatusCode)
				}
			}
		}
	}
	out["local_llm"] = c

	for k, v := range out {
		if v.Configured {
			key := strings.SplitN(k, "_", 2)[0]
			if v.OK {
				s.integ().setErr(key, nil)
			} else if v.Detail != "" {
				s.integ().setErr(key, fmt.Errorf("%s", v.Detail))
			}
		} else {
			v.Detail = "not set up"
			out[k] = v
		}
	}
	return out
}

func (s *Server) testHTTP(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 45*time.Second)
	defer cancel()
	writeJSON(w, http.StatusOK, s.testIntegrations(ctx))
}

func (s *Server) getIntegrationsConfigHTTP(w http.ResponseWriter, _ *http.Request) {
	baseURL, model, ctxLen, apiKey := localLLMConfig(s.cfg)
	writeJSON(w, http.StatusOK, map[string]any{
		"canvas_base_url":            s.canvasBase(),
		"canvas_configured":          s.integ().CanvasToken != "",
		"imap_addr":                  s.integ().IMAP.Addr,
		"imap_user":                  s.integ().IMAP.User,
		"imap_filters":               strings.Join(s.integ().IMAP.Filters, ","),
		"imap_configured":            s.integ().IMAP.Addr != "" && s.integ().IMAP.User != "" && s.integ().IMAP.Password != "",
		"smtp_addr":                  s.integ().SMTP.Addr,
		"smtp_user":                  s.integ().SMTP.User,
		"smtp_from":                  s.integ().SMTP.From,
		"smtp_configured":            s.integ().SMTP.Addr != "" && s.integ().SMTP.Password != "",
		"discord_channel_ids":        strings.Join(s.integ().Discord.ChannelIDs, ","),
		"discord_bot_configured":     s.integ().Discord.BotToken != "",
		"discord_webhook_configured": s.integ().Discord.WebhookURL != "",
		"local_llm_url":              baseURL,
		"local_llm_model":            model,
		"local_llm_fallbacks":        strings.TrimSpace(os.Getenv("LOCAL_LLM_FALLBACKS")),
		"local_llm_auto_route":       strings.TrimSpace(os.Getenv("LOCAL_LLM_AUTO_ROUTE")),
		"local_llm_ctx":              ctxLen,
		"local_llm_key_configured":   apiKey != "",
		"openrouter_key_configured":  strings.TrimSpace(os.Getenv("OPENROUTER_API_KEY")) != "",
		"openai_key_configured":      strings.TrimSpace(os.Getenv("OPENAI_API_KEY")) != "",
		"azure_key_configured":       strings.TrimSpace(os.Getenv("AZURE_OPENAI_API_KEY")) != "",
		"local_key_configured":       strings.TrimSpace(os.Getenv("LOCAL_LLM_API_KEY")) != "",
		// Google Drive (Web Connect modal, src/main.ts). Program and config paths stay .env-only.
		"drive_rclone_remote": s.integ().Drive.RcloneRemote,
		"drive_root_folder":   s.integ().Drive.RootFolder,
		"drive_track_folders": s.integ().DriveFolders,
	})
}

var dotEnvMu sync.Mutex

func upsertDotEnv(path string, updates map[string]string) error {
	dotEnvMu.Lock()
	defer dotEnvMu.Unlock()
	if len(updates) == 0 {
		return nil
	}
	if dir := filepath.Dir(path); dir != "" && dir != "." {
		_ = os.MkdirAll(dir, 0o700)
	}
	raw, err := os.ReadFile(path)
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	lines := []string{}
	if len(raw) > 0 {
		lines = strings.Split(strings.TrimRight(string(raw), "\r\n"), "\n")
	}
	seen := map[string]bool{}
	for i, line := range lines {
		t := strings.TrimSpace(line)
		if t == "" || strings.HasPrefix(t, "#") {
			continue
		}
		if eq := strings.IndexByte(t, '='); eq > 0 {
			k := strings.TrimSpace(t[:eq])
			if v, ok := updates[k]; ok {
				lines[i] = k + "=" + v
				seen[k] = true
			}
		}
	}
	for k, v := range updates {
		if !seen[k] {
			lines = append(lines, k+"="+v)
		}
	}
	content := strings.Join(lines, "\n") + "\n"
	// Write via a fresh O_EXCL temp file in the same directory (never follow a
	// pre-planted symlink at path+".tmp"), fsync, then rename over the target.
	dir := filepath.Dir(path)
	if dir == "" {
		dir = "."
	}
	tf, err := os.CreateTemp(dir, ".env-tmp-*")
	if err != nil {
		return err
	}
	tmp := tf.Name()
	defer os.Remove(tmp)
	if err := tf.Chmod(0o600); err != nil {
		tf.Close()
		return err
	}
	if _, err := tf.WriteString(content); err != nil {
		tf.Close()
		return err
	}
	if err := tf.Sync(); err != nil {
		tf.Close()
		return err
	}
	if err := tf.Close(); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

var rcloneRemoteRe = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_.@+ -]*$`)

func cleanEnvVal(s string) string {
	s = strings.ReplaceAll(s, "\r", "")
	s = strings.ReplaceAll(s, "\n", "")
	return strings.TrimSpace(s)
}

func (s *Server) saveIntegrationsConfigHTTP(w http.ResponseWriter, r *http.Request) {
	var in struct {
		CanvasBaseURL     string  `json:"canvas_base_url"`
		CanvasAPIToken    string  `json:"canvas_api_token"`
		EmailProvider     string  `json:"email_provider"`
		EmailUser         string  `json:"email_user"`
		EmailPassword     string  `json:"email_password"`
		IMAPAddr          string  `json:"imap_addr"`
		IMAPFilters       string  `json:"imap_filters"`
		SMTPAddr          string  `json:"smtp_addr"`
		DiscordBotToken   string  `json:"discord_bot_token"`
		DiscordChannels   string  `json:"discord_channel_ids"`
		DiscordWebhook    string  `json:"discord_webhook_url"`
		LocalLLMURL       string  `json:"local_llm_url"`
		LocalLLMModel     string  `json:"local_llm_model"`
		LocalLLMFallbacks *string `json:"local_llm_fallbacks"`
		LocalLLMAutoRoute string  `json:"local_llm_auto_route"`
		LocalLLMCtx       int     `json:"local_llm_ctx"`
		LocalLLMAPIKey    string  `json:"local_llm_api_key"`
		LLMProvider       string  `json:"llm_provider"`
		// Google Drive (Web Connect modal, src/main.ts) — non-secret only.
		DriveRcloneRemote string `json:"drive_rclone_remote"`
		DriveRootFolder   string `json:"drive_root_folder"`
		DriveTrackFolders string `json:"drive_track_folders"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 32<<10)).Decode(&in); err != nil {
		httpError(w, http.StatusBadRequest, "invalid json")
		return
	}
	updates := map[string]string{}
	set := func(k, v string) {
		if v = cleanEnvVal(v); v != "" {
			updates[k] = v
		}
	}
	// Validate configured endpoint URLs before storing them: a saved
	// CANVAS_BASE_URL / DISCORD_WEBHOOK_URL must be a plain http(s) URL with
	// a host, no embedded credentials, and no metadata/loopback/private host
	// (unless the loopback-dev opt-in is set).
	if v := cleanEnvVal(in.CanvasBaseURL); v != "" {
		if err := validateExternalURL(v); err != nil {
			httpError(w, http.StatusBadRequest, "canvas_base_url: "+err.Error())
			return
		}
	}
	if v := cleanEnvVal(in.DiscordWebhook); v != "" {
		if err := validateExternalURL(v); err != nil {
			httpError(w, http.StatusBadRequest, "discord_webhook_url: "+err.Error())
			return
		}
	}
	if v := cleanEnvVal(in.LocalLLMURL); v != "" {
		// LOCAL_LLM_URL receives the API key in testIntegrations/chat: it must be
		// a plain http(s) URL with a host, no credentials, no metadata host.
		// Loopback/private hosts stay allowed (local Ollama/LM Studio) via
		// checkPostableURL, which testIntegrations also re-checks before sending.
		if err := checkPostableURL(v); err != nil {
			httpError(w, http.StatusBadRequest, "local_llm_url: "+err.Error())
			return
		}
	}
	set("CANVAS_BASE_URL", in.CanvasBaseURL)
	set("CANVAS_API_TOKEN", in.CanvasAPIToken)
	switch strings.ToLower(strings.TrimSpace(in.EmailProvider)) {
	case "gmail":
		updates["IMAP_ADDR"] = "imap.gmail.com:993"
		updates["SMTP_ADDR"] = "smtp.gmail.com:587"
	case "icloud":
		updates["IMAP_ADDR"] = "imap.mail.me.com:993"
		updates["SMTP_ADDR"] = "smtp.mail.me.com:587"
	case "yahoo":
		updates["IMAP_ADDR"] = "imap.mail.yahoo.com:993"
		updates["SMTP_ADDR"] = "smtp.mail.yahoo.com:587"
	}
	set("IMAP_ADDR", in.IMAPAddr)
	set("SMTP_ADDR", in.SMTPAddr)
	if u := cleanEnvVal(in.EmailUser); u != "" {
		updates["IMAP_USER"] = u
		updates["SMTP_USER"] = u
		updates["SMTP_FROM"] = u
	}
	if p := cleanEnvVal(in.EmailPassword); p != "" {
		updates["IMAP_PASSWORD"] = p
		updates["SMTP_PASSWORD"] = p
	}
	if in.IMAPFilters != "" {
		updates["IMAP_FILTERS"] = cleanEnvVal(in.IMAPFilters)
	}
	set("DISCORD_BOT_TOKEN", in.DiscordBotToken)
	if in.DiscordChannels != "" {
		updates["DISCORD_CHANNEL_IDS"] = cleanEnvVal(in.DiscordChannels)
	}
	set("DISCORD_WEBHOOK_URL", in.DiscordWebhook)
	set("LOCAL_LLM_URL", in.LocalLLMURL)
	set("LOCAL_LLM_MODEL", in.LocalLLMModel)
	if in.LocalLLMFallbacks != nil {
		updates["LOCAL_LLM_FALLBACKS"] = cleanEnvVal(*in.LocalLLMFallbacks)
	}
	if mode := strings.ToLower(cleanEnvVal(in.LocalLLMAutoRoute)); mode == "auto" || mode == "fallback" || mode == "pinned" {
		updates["LOCAL_LLM_AUTO_ROUTE"] = mode
	}
	provider := strings.ToLower(strings.TrimSpace(in.LLMProvider))
	switch provider {
	case "openrouter":
		set("OPENROUTER_API_KEY", in.LocalLLMAPIKey)
	case "openai":
		set("OPENAI_API_KEY", in.LocalLLMAPIKey)
	case "azure":
		set("AZURE_OPENAI_API_KEY", in.LocalLLMAPIKey)
	default:
		set("LOCAL_LLM_API_KEY", in.LocalLLMAPIKey)
	}
	if in.LocalLLMCtx >= 1024 {
		updates["LOCAL_LLM_CTX"] = fmt.Sprintf("%d", in.LocalLLMCtx)
	}
	// Google Drive: never the rclone program/config paths or DRIVE_IDS_FILE; the next sync would use them.
	if r := cleanEnvVal(in.DriveRcloneRemote); r != "" && !rcloneRemoteRe.MatchString(r) {
		httpError(w, http.StatusBadRequest, "invalid rclone remote name") // it lands in rclone's arguments
		return
	}
	set("GOOGLE_DRIVE_RCLONE_REMOTE", in.DriveRcloneRemote)
	set("GOOGLE_DRIVE_ROOT_FOLDER", in.DriveRootFolder)
	if in.DriveTrackFolders != "" {
		updates["GOOGLE_DRIVE_FOLDERS"] = cleanEnvVal(in.DriveTrackFolders)
	}

	envPath := env("RELAY_ENV_FILE", ".env")
	if err := upsertDotEnv(envPath, updates); err != nil {
		httpError(w, http.StatusInternalServerError, "could not save .env: "+err.Error())
		return
	}
	for k, v := range updates {
		_ = os.Setenv(k, v)
	}
	if v := updates["CANVAS_BASE_URL"]; v != "" {
		s.canvasURL.Store(v)
	}
	s.integPtr.Store(IntegrationsFromEnv())
	keys := make([]string, 0, len(updates))
	for k := range updates {
		keys = append(keys, k)
	}
	s.store.LogAudit("http", "save_integrations", strings.Join(keys, ","))
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "status": s.integ().Status()})
}

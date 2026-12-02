package site

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"sprime/internal/content"
)

// The contact form is the last thing on the page. A message is appended to
// data/messages.jsonl and, if a Notifier is configured, announced at once.
//
// Three quiet checks stop careless automated posts: a field people never see
// (bots fill it), a signed timestamp (a form sent within three seconds of being
// served, or a day later, is not a person), and a limit per address. A script
// that waits four seconds passes all three, so Cloudflare Turnstile (when its
// keys are set) asks for proof of a real browser.

// Notifier is told about each message as it arrives.
type Notifier interface {
	Notify(ctx context.Context, text string) error
}

type message struct {
	Time    string `json:"t"`
	Profile string `json:"p"`
	Name    string `json:"name"`
	Email   string `json:"email"`
	Text    string `json:"text,omitempty"`
	Device  string `json:"d,omitempty"`
}

const (
	minFillTime  = 3 * time.Second
	maxFormAge   = 24 * time.Hour
	perHourLimit = 5
	maxName      = 120
	maxEmail     = 200
	maxText      = 4000
)

var emailRE = regexp.MustCompile(`^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]{2,}$`)

// formErrors maps the codes that travel in the URL to what the reader is told.
var formErrors = map[string]string{
	"name":  "Add your name so I know who is writing.",
	"email": "That email address does not look complete. Check it and send again.",
	"long":  "The message is too long. Keep it under 4,000 characters.",
	"stale": "This form sat open too long. Reload the page and send again.",
	"fast":  "That was sent too quickly to be read. Wait a moment and send again.",
	"limit": "Several messages came from this connection in the last hour. Write on LinkedIn instead.",
	"human": "I couldn’t check that a person sent this. Reload the page and try again, or write on LinkedIn.",
	"save":  "The message could not be saved. Write on LinkedIn instead.",
}

type mailbox struct {
	mu     sync.Mutex
	path   string
	secret []byte
	recent map[string][]time.Time // sender address -> times of recent messages
}

func newMailbox(dataDir string) (*mailbox, error) {
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		return nil, err
	}
	// The signing secret is kept on disk so a form served before a restart
	// can still be sent after it.
	keyPath := filepath.Join(dataDir, "form.key")
	secret, err := os.ReadFile(keyPath)
	if err != nil || len(secret) < 32 {
		secret = make([]byte, 32)
		if _, err := rand.Read(secret); err != nil {
			return nil, err
		}
		if err := os.WriteFile(keyPath, secret, 0o600); err != nil {
			return nil, err
		}
	}
	return &mailbox{path: filepath.Join(dataDir, "messages.jsonl"), secret: secret, recent: map[string][]time.Time{}}, nil
}

// token returns the time a form was served, signed so it cannot be forged.
func (m *mailbox) token(now time.Time) string {
	ts := strconv.FormatInt(now.Unix(), 10)
	return ts + "." + m.sign(ts)
}

func (m *mailbox) sign(ts string) string {
	mac := hmac.New(sha256.New, m.secret)
	mac.Write([]byte(ts))
	return hex.EncodeToString(mac.Sum(nil))[:32]
}

// age returns how long ago a token was issued. ok is false for a forged or malformed token.
func (m *mailbox) age(token string, now time.Time) (age time.Duration, ok bool) {
	ts, sig, found := strings.Cut(token, ".")
	if !found || !hmac.Equal([]byte(sig), []byte(m.sign(ts))) {
		return 0, false
	}
	sec, err := strconv.ParseInt(ts, 10, 64)
	if err != nil {
		return 0, false
	}
	return now.Sub(time.Unix(sec, 0)), true
}

// allow records an attempt from addr and reports whether it is within the hourly limit.
func (m *mailbox) allow(addr string, now time.Time) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	cutoff := now.Add(-time.Hour)
	for a, times := range m.recent { // drop what has aged out, so the map cannot grow without bound
		kept := times[:0]
		for _, t := range times {
			if t.After(cutoff) {
				kept = append(kept, t)
			}
		}
		if len(kept) == 0 {
			delete(m.recent, a)
		} else {
			m.recent[a] = kept
		}
	}
	if len(m.recent[addr]) >= perHourLimit {
		return false
	}
	m.recent[addr] = append(m.recent[addr], now)
	return true
}

func (m *mailbox) save(msg message) error {
	b, err := json.Marshal(msg)
	if err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	f, err := os.OpenFile(m.path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	_, err = f.Write(append(b, '\n'))
	return err
}

// clean trims a field and removes control characters, keeping line breaks only where asked.
func clean(s string, multiline bool) string {
	s = strings.ToValidUTF8(s, "")
	s = strings.Map(func(r rune) rune {
		switch {
		case r == '\n' && multiline:
			return r
		case r == '\r':
			return -1
		case r < 0x20 || r == 0x7f:
			return ' '
		}
		return r
	}, s)
	return strings.TrimSpace(s)
}

func (s *Server) contact(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 16<<10)
	if err := r.ParseForm(); err != nil {
		s.formReply(w, r, content.DefaultLang, content.DefaultSlug, "long")
		return
	}
	lang := r.PostForm.Get("l")
	lib := s.Library().In(lang)
	if lib == nil {
		lang, lib = content.DefaultLang, s.Library()
	}
	slug := r.PostForm.Get("p")
	if lib.Profile(slug) == nil {
		slug = content.DefaultSlug
	}

	// The field no person sees. A bot that filled it is told all went well.
	if r.PostForm.Get("website") != "" {
		s.formReply(w, r, lang, slug, "")
		return
	}

	now := time.Now()
	age, ok := s.mail.age(r.PostForm.Get("t"), now)
	switch {
	case !ok || age > maxFormAge:
		s.formReply(w, r, lang, slug, "stale")
		return
	case age < minFillTime:
		s.formReply(w, r, lang, slug, "fast")
		return
	}

	msg := message{
		Time:    now.UTC().Format(time.RFC3339),
		Profile: slug,
		Name:    clean(r.PostForm.Get("name"), false),
		Email:   clean(r.PostForm.Get("email"), false),
		Text:    clean(r.PostForm.Get("message"), true),
		Device:  device(r.UserAgent()),
	}
	switch {
	case msg.Name == "" || utf8.RuneCountInString(msg.Name) > maxName:
		s.formReply(w, r, lang, slug, "name")
		return
	case utf8.RuneCountInString(msg.Email) > maxEmail || !emailRE.MatchString(msg.Email):
		s.formReply(w, r, lang, slug, "email")
		return
	case utf8.RuneCountInString(msg.Text) > maxText:
		s.formReply(w, r, lang, slug, "long")
		return
	}
	if !s.mail.allow(clientIP(r, s.opt.TrustProxy), now) {
		s.formReply(w, r, lang, slug, "limit")
		return
	}
	unchecked := false
	if s.opt.Turnstile != nil {
		ok, err := s.opt.Turnstile.Verify(r.Context(), r.PostForm.Get("cf-turnstile-response"), clientIP(r, s.opt.TrustProxy))
		switch {
		case err != nil: // Cloudflare could not be asked: a real message matters more than one spam
			s.opt.Log.Warn("contact: not checked", "err", err)
			unchecked = true
		case !ok:
			s.opt.Log.Info("contact: refused, not a person")
			s.formReply(w, r, lang, slug, "human")
			return
		}
	}
	if err := s.mail.save(msg); err != nil {
		s.opt.Log.Error("contact: save", "err", err)
		s.formReply(w, r, lang, slug, "save")
		return
	}
	s.opt.Log.Info("contact: message", "profile", slug)

	if s.opt.Notify != nil {
		path, company := "/", ""
		if slug != content.DefaultSlug {
			path, company = "/for/"+slug, firstOf(lib.Profile(slug).Company, slug)
		}
		v, g, loc := s.opt.Alerts.Sender(r, path, s.opt.TrustProxy, now)
		v.Company = company
		text := formatMessage(msg, v, g, loc, unchecked)
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			if err := s.opt.Notify.Notify(ctx, text); err != nil {
				s.opt.Log.Error("contact: notify", "err", err)
			}
		}()
	}
	s.formReply(w, r, lang, slug, "")
}

// formReply answers a form post: JSON for the page script, a redirect back to
// the form for a browser posting without it.
func (s *Server) formReply(w http.ResponseWriter, r *http.Request, lang, slug, code string) {
	if strings.Contains(r.Header.Get("Accept"), "application/json") {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		if code == "" {
			w.Write([]byte(`{"ok":true}`))
			return
		}
		// A message the visitor can fix (or send later) is an answer, not a failure: it is said on
		// the page, and the browser's console stays clean. Only the server failing is an error.
		if code == "save" {
			w.WriteHeader(http.StatusInternalServerError)
		}
		json.NewEncoder(w).Encode(map[string]any{"ok": false, "code": code, "error": formErrors[code]})
		return
	}
	if code != "" {
		// Without the script the refusal comes back as the page itself, with what was typed still in the
		// fields and the message in an alert at the field it is about: nothing personal in the URL.
		vals := formValues{Name: r.PostForm.Get("name"), Email: r.PostForm.Get("email"), Message: r.PostForm.Get("message")}
		s.pageWithForm(w, r, lang, slug, code, vals)
		return
	}
	path := langPrefix(lang) + "/"
	if slug != content.DefaultSlug {
		path += "for/" + url.PathEscape(slug)
	}
	http.Redirect(w, r, path+"?sent=1#contact", http.StatusSeeOther)
}

// formField is the field a refusal is about, if it is about one.
var formField = map[string]string{"name": "name", "email": "email", "long": "message"}

// ---- Telegram ----

// Telegram sends each message to one chat through a bot.
type Telegram struct {
	Token  string
	ChatID string
	Topic  string // TELEGRAM_MESSAGES_TOPIC: the forum topic ("Messages") the messages go to; the chat itself when empty
	Client *http.Client
	base   string // overridden in tests
}

func (t *Telegram) Notify(ctx context.Context, text string) error {
	base := t.base
	if base == "" {
		base = "https://api.telegram.org"
	}
	if r := []rune(text); len(r) > 3900 { // Telegram's limit is 4096 characters
		text = string(r[:3900]) + "…"
	}
	form := url.Values{"chat_id": {t.ChatID}, "text": {text}, "parse_mode": {"HTML"}, "disable_web_page_preview": {"true"}}
	if t.Topic != "" {
		form.Set("message_thread_id", t.Topic)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/bot"+t.Token+"/sendMessage", strings.NewReader(form.Encode()))
	if err != nil {
		return errors.New("telegram: could not build the request")
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	client := t.Client
	if client == nil {
		client = http.DefaultClient
	}
	res, err := client.Do(req)
	if err != nil {
		// The URL holds the bot token, so the transport error is not passed on as it is.
		var ue *url.Error
		if errors.As(err, &ue) {
			err = ue.Err
		}
		return fmt.Errorf("telegram: %w", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("telegram: status %d", res.StatusCode)
	}
	return nil
}

// formatMessage writes a contact-form message as a Telegram HTML card: who wrote and from which page in bold, tags to
// search by (the sender's own tag is the one their visits carry), the message as a quote, how to answer, and the same
// details a visit has. Every value is escaped.
func formatMessage(m message, v pageVisit, g geoInfo, loc *time.Location, unchecked bool) string {
	esc := alertEsc
	page, tag := "the home page", "home"
	if v.Path != "/" {
		slug := strings.TrimPrefix(v.Path, "/for/")
		page, tag = "the "+esc(firstOf(v.Company, slug))+" page", hashtag(slug)
	}
	tags := []string{"#message", "#" + tag}
	if who := g.company(); who != "" {
		tags = append(tags, "#"+hashtag(who))
	}
	tags = append(tags, visitorTag(v.IP))
	if unchecked {
		tags = append(tags, "#unchecked")
	}
	card := func(text string) string {
		var b strings.Builder
		b.WriteString("✉️ <b>" + esc(m.Name) + " wrote from " + page + "</b>\n" + strings.Join(tags, " ") + "\n\n")
		if text != "" {
			b.WriteString("<blockquote>" + html.EscapeString(text) + "</blockquote>\n\n")
		}
		b.WriteString("📧 <a href=\"mailto:" + esc(m.Email) + "\">" + esc(m.Email) + "</a>\n\n")
		b.WriteString(formatVisitor(v, g, loc))
		return b.String()
	}
	// The card must never be cut in the middle of a tag: a long message is shortened instead (the whole is in messages.jsonl).
	text := strings.TrimSpace(m.Text)
	out := card(text)
	for r := []rune(text); len([]rune(out)) > maxCard && len(r) > 0; {
		r = r[:len(r)*9/10]
		out = card(string(r) + "…")
	}
	return out
}

// maxCard keeps a card under Telegram's 4096 characters.
const maxCard = 3900

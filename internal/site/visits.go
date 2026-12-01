package site

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

// A visit log answers one question: did they open the link, and how far did
// they get. It stores no IP address and sets no cookie. Readers are told apart
// by a hash that is salted per process and per day, so it cannot be joined
// across days or traced back to a person.

type visit struct {
	Time    string `json:"t"`
	Profile string `json:"p"`
	Event   string `json:"e"`           // open | reach
	Section string `json:"s,omitempty"` // section id, for reach
	Visitor string `json:"v,omitempty"`
	Device  string `json:"d,omitempty"` // phone | desktop
}

// maxVisitLog stops the log from growing without bound if someone floods it.
const maxVisitLog = 8 << 20

type visitLog struct {
	mu   sync.Mutex
	path string
	salt []byte
}

func newVisitLog(dataDir string) (*visitLog, error) {
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		return nil, err
	}
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return nil, err
	}
	return &visitLog{path: filepath.Join(dataDir, "visits.jsonl"), salt: salt}, nil
}

var sectionRE = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,47}$`)

func (l *visitLog) write(v visit) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if st, err := os.Stat(l.path); err == nil && st.Size() > maxVisitLog {
		return nil // full: later events are dropped, the page is unaffected
	}
	f, err := os.OpenFile(l.path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	_, err = f.Write(append(b, '\n'))
	return err
}

func (l *visitLog) visitor(r *http.Request, now time.Time, trustProxy bool) string {
	// Do Not Track and Global Privacy Control are honoured: the event is
	// counted, the reader is not told apart from any other.
	if r.Header.Get("DNT") == "1" || r.Header.Get("Sec-GPC") == "1" {
		return ""
	}
	h := sha256.New()
	h.Write(l.salt)
	h.Write([]byte(now.UTC().Format("2006-01-02")))
	h.Write([]byte(clientIP(r, trustProxy)))
	h.Write([]byte(r.UserAgent()))
	return hex.EncodeToString(h.Sum(nil))[:10]
}

func clientIP(r *http.Request, trustProxy bool) string {
	if trustProxy {
		// Behind Cloudflare the visitor's address is in CF-Connecting-IP; the router only admits Cloudflare's addresses.
		if cf := strings.TrimSpace(r.Header.Get("CF-Connecting-IP")); cf != "" {
			return cf
		}
		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			return strings.TrimSpace(strings.Split(xff, ",")[0])
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

func device(ua string) string {
	ua = strings.ToLower(ua)
	if strings.Contains(ua, "mobi") || strings.Contains(ua, "iphone") || strings.Contains(ua, "android") {
		return "phone"
	}
	return "desktop"
}

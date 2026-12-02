package site

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// Turnstile is Cloudflare's check that a form was sent from a real browser. The page's script asks it for a token
// (usually without the visitor noticing) and the server has the token confirmed. Off when nil.
type Turnstile struct {
	SiteKey string // public, in the page
	Secret  string // TURNSTILE_SECRET, never in the page or the log
	Client  *http.Client
	URL     string // overridden in tests
}

const turnstileOrigin = "https://challenges.cloudflare.com"

// Verify reports whether the token is good. An error means Cloudflare could not be asked: the caller decides.
func (t *Turnstile) Verify(ctx context.Context, token, ip string) (bool, error) {
	if token == "" || len(token) > 2048 {
		return false, nil
	}
	u := t.URL
	if u == "" {
		u = turnstileOrigin + "/turnstile/v0/siteverify"
	}
	form := url.Values{"secret": {t.Secret}, "response": {token}}
	if ip != "" {
		form.Set("remoteip", ip)
	}
	ctx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, u, strings.NewReader(form.Encode()))
	if err != nil {
		return false, errors.New("turnstile: could not build the request")
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	client := t.Client
	if client == nil {
		client = http.DefaultClient
	}
	res, err := client.Do(req)
	if err != nil {
		return false, fmt.Errorf("turnstile: %w", err)
	}
	defer res.Body.Close()
	var out struct {
		Success bool     `json:"success"`
		Codes   []string `json:"error-codes"`
	}
	if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
		return false, fmt.Errorf("turnstile: status %d", res.StatusCode)
	}
	for _, c := range out.Codes {
		// Our own key being wrong, or Cloudflare failing, is not the visitor's fault.
		if strings.Contains(c, "input-secret") || c == "internal-error" {
			return false, errors.New("turnstile: " + c)
		}
	}
	return out.Success, nil
}

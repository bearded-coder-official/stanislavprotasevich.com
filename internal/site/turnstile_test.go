package site

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestTurnstileVerify(t *testing.T) {
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.ParseForm()
		switch {
		case r.PostForm.Get("secret") != "s" || r.PostForm.Get("remoteip") != "81.2.69.142":
			w.Write([]byte(`{"success":false,"error-codes":["invalid-input-secret"]}`))
		case r.PostForm.Get("response") == "good":
			w.Write([]byte(`{"success":true}`))
		default:
			w.Write([]byte(`{"success":false,"error-codes":["invalid-input-response"]}`))
		}
	}))
	defer ts.Close()
	for _, c := range []struct {
		secret, token string
		ok, err       bool
	}{{"s", "good", true, false}, {"s", "bad", false, false}, {"s", "", false, false}, {"wrong", "good", false, true}} {
		ok, err := (&Turnstile{Secret: c.secret, URL: ts.URL}).Verify(context.Background(), c.token, "81.2.69.142")
		if ok != c.ok || (err != nil) != c.err {
			t.Errorf("%+v: %v %v", c, ok, err)
		}
	}
	ts.Close()
	if ok, err := (&Turnstile{Secret: "s", URL: ts.URL}).Verify(context.Background(), "good", ""); ok || err == nil {
		t.Error("Cloudflare out of reach must be an error, not a verdict")
	}
}

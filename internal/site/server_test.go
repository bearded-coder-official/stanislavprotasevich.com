package site

import (
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"sprime/internal/content"
	"sprime/web"
)

const testSite = `{
  "person": {"name": "Test Person", "city": "Vancouver", "country": "Canada", "countryCode": "CA", "timezone": "America/Vancouver", "cv": "files/cv.pdf", "portrait": "img/portrait.jpg"},
  "seo": {"title": "Test Person, engineer", "description": "A short description.", "about": "Test Person is an engineer.", "jobTitle": "Engineer", "knowsAbout": ["Things"], "published": "2026-11-30", "created": "2026-11-01", "qa": [{"q": "Who is Test Person?", "a": "Test Person is an engineer in Vancouver."}, {"q": "Has Test Person used Houdini?", "a": "No. Test Person has not."}]},
  "cover": {"display": "I’m building something", "lead": "Lead paragraph."},
  "index": {"heading": "Three things", "fallbackHeading": "The work", "lead": "Index lead"},
  "projects": [{
    "id": "venue", "nav": "The venue", "title": "A concert hall", "indexTitle": "A hall", "indexLine": "Hall line", "intro": "Hall intro.", "summary": "Hall summary.",
    "titleClip": "venue/title", "film": {"clip": "venue/film", "published": "2026-10-15"},
    "facts": [{"label": "Built in", "value": "Blender"}, {"label": "Rig", "value": "Many fixtures"}, {"label": "Code", "value": "Python"}],
    "limit": "It is one hall.",
    "chapters": [
      {"id": "hall", "label": "The hall", "heading": "A big hall", "caption": "Hall caption.", "shot": "Wide shot.", "clip": "venue/hall"},
      {"id": "crew", "label": "The crew", "caption": "Crew caption.", "shot": "One cue, end to end.", "clip": "venue/crew"},
      {"id": "takes", "label": "Recordings", "caption": "Takes caption.", "shot": "Three takes.", "clip": "venue/takes"}
    ]
  }, {
    "id": "streemim", "nav": "The broadcast", "title": "On air", "indexTitle": "On air", "indexLine": "Broadcast line", "intro": "Broadcast intro.", "summary": "Broadcast summary.",
    "titleClip": "streemim/title", "film": {"clip": "streemim/film", "published": "2026-10-20"},
    "facts": [{"label": "A", "value": "a"}, {"label": "B", "value": "b"}, {"label": "C", "value": "c"}],
    "chapters": [{"id": "live", "label": "Live", "caption": "Live caption.", "shot": "The player.", "clip": "streemim/live"}]
  }],
  "answers": {"heading": "Short answers", "rows": [{"q": "Where are you?", "a": "Vancouver"}, {"q": "What is your status?", "a": "A permit", "private": true}, {"q": "How do I reach you?", "a": "The form below", "privateA": "The form below or phone"}]},
  "contact": {"heading": "Thirty minutes", "line": "Write.", "sent": "Thanks, {name}. Your message is with me", "failed": "That didn’t go through. Try again, or message me on LinkedIn"}
}`

const testDefault = `{"slug": "default", "hero": {"greeting": "Hello,", "display": "Engineer in Vancouver"}}`

// beta is a page written for one reader that hides nothing: the works, the index and the stages are read from it.
const testBeta = `{"slug": "beta", "company": "Beta", "hero": {"greeting": "Hello,", "ctaPrimary": "See the work", "ctaPrimaryTo": "work", "ctaSecondary": "CV, PDF"}}`

const testAcme = `{"slug": "acme", "company": "Acme", "role": "Engineer", "noindex": true, "showPhone": true,
  "hero": {"greeting": "Hello,", "ctaPrimary": "Read the letter", "ctaPrimaryTo": "letter", "ctaSecondary": "CV, PDF"},
  "fit": {"heading": "The fit", "lackHeading": "What I haven’t done", "lack": ["USD"], "bringHeading": "What I bring", "bring": ["Fifteen years"], "close": "I am applying anyway."},
  "hide": ["venue/crew"],
  "letter": {"heading": "The letter", "salutation": "Dear Acme team,", "paragraphs": ["Body."], "signature": "Test Person"}}`

func put(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

type fakeNotifier struct {
	mu   sync.Mutex
	got  []string
	done chan struct{}
}

func (f *fakeNotifier) Notify(_ context.Context, text string) error {
	f.mu.Lock()
	f.got = append(f.got, text)
	f.mu.Unlock()
	f.done <- struct{}{}
	return nil
}

type fixture struct {
	*httptest.Server
	srv    *Server
	data   string
	media  string
	notify *fakeNotifier
}

func newTestServer(t *testing.T, draft bool) *fixture {
	t.Helper()
	dir := t.TempDir()
	c, m, d := filepath.Join(dir, "content"), filepath.Join(dir, "media"), filepath.Join(dir, "data")
	put(t, filepath.Join(c, "en", "site.json"), testSite)
	put(t, filepath.Join(c, "en", "profiles", "default.json"), testDefault)
	put(t, filepath.Join(c, "en", "profiles", "acme.json"), testAcme)
	put(t, filepath.Join(c, "en", "profiles", "beta.json"), testBeta)
	put(t, filepath.Join(c, "files", "cv.pdf"), "%PDF-1.4 test")
	// venue is delivered whole; streemim has no film yet.
	put(t, filepath.Join(m, "venue", "title.mp4"), "title")
	put(t, filepath.Join(m, "venue", "title.jpg"), "poster")
	put(t, filepath.Join(m, "venue", "film.mp4"), "film")
	put(t, filepath.Join(m, "venue", "hall.mp4"), strings.Repeat("v", 4000))
	put(t, filepath.Join(m, "venue", "hall.jpg"), "poster")
	put(t, filepath.Join(m, "venue", "hall.v.mp4"), "tall")
	put(t, filepath.Join(m, "venue", "crew.mp4"), "crew")
	put(t, filepath.Join(m, "venue", "takes.mp4"), "takes")
	put(t, filepath.Join(m, "venue", "chapters.json"), `[{"id":"title","at":0,"seconds":3,"loopFrom":2},{"id":"hall","at":3,"seconds":4},{"id":"crew","at":7,"seconds":5,"loopFrom":3},{"id":"takes","at":12,"seconds":4}]`)
	put(t, filepath.Join(m, "streemim", "title.mp4"), "title")

	n := &fakeNotifier{done: make(chan struct{}, 8)}
	s, err := New(Options{ContentDir: c, MediaDir: m, DataDir: d, WebFS: web.FS, Draft: draft, Notify: n, Email: "t@example.com", Phone: "+1 555 0100"})
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(s.Handler())
	t.Cleanup(ts.Close)
	return &fixture{Server: ts, srv: s, data: d, media: m, notify: n}
}

func get(t *testing.T, url string, header ...string) (*http.Response, string) {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i+1 < len(header); i += 2 {
		req.Header.Set(header[i], header[i+1])
	}
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	b, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatal(err)
	}
	return res, string(b)
}

func mustContain(t *testing.T, what, body string, wants ...string) {
	t.Helper()
	for _, w := range wants {
		if !strings.Contains(body, w) {
			t.Errorf("%s should contain %q", what, w)
		}
	}
}

func mustNotContain(t *testing.T, what, body string, nots ...string) {
	t.Helper()
	for _, n := range nots {
		if strings.Contains(body, n) {
			t.Errorf("%s must not contain %q", what, n)
		}
	}
}

func TestDefaultPageIsGenericAndIndexable(t *testing.T) {
	ts := newTestServer(t, false)
	res, body := get(t, ts.URL+"/")
	if res.StatusCode != 200 {
		t.Fatalf("status %d", res.StatusCode)
	}
	// His photo, the greeting and the form with LinkedIn and the CV; nothing else.
	mustContain(t, "default page", body, `<html lang="en"`, `<p class="cover__hello">Hello,</p>`, `<p class="cover__display">Engineer in Vancouver</p>`, `action="/contact"`, `name="l" value="en"`, `id="write"`, `href="/cv.pdf" target="_blank"`)
	mustNotContain(t, "default page", body, "Acme", "Lead paragraph.", "A hall", `id="work"`, `data-stage`, `id="fit"`, `id="letter"`, `id="answers"`, "Where are you?", "555 0100", "noindex", `class="bar"`, "<footer")
	if res.Header.Get("X-Robots-Tag") != "" {
		t.Error("the default page should be indexable")
	}
}

func TestProfilePageIsAddressedAndUnlisted(t *testing.T) {
	ts := newTestServer(t, false)
	res, body := get(t, ts.URL+"/for/acme")
	if res.StatusCode != 200 {
		t.Fatalf("status %d", res.StatusCode)
	}
	mustContain(t, "profile page", body,
		`<span class="cover__giant"><span class="ln" data-lead="A"><span>Acme</span></span></span>`, `<span class="cover__display">I’m Test. I’m building something</span>`, "Here for Engineer", `id="fit"`, "What I bring", "Dear Acme team,",
		`class="key key--solid pick__plain" href="#letter"`, "555 0100", `<meta name="robots" content="noindex, nofollow, noarchive, nosnippet, noimageindex">`,
		"<title>Test Person for Acme</title>", `name="p" value="acme"`)
	if got := res.Header.Get("X-Robots-Tag"); !strings.Contains(got, "noindex") {
		t.Errorf("X-Robots-Tag = %q, want noindex", got)
	}
	csp := res.Header.Get("Content-Security-Policy")
	if !strings.Contains(csp, "form-action 'self'") || !strings.Contains(csp, "script-src 'self'") {
		t.Errorf("Content-Security-Policy = %q", csp)
	}
}

func TestSlidesComeInOrder(t *testing.T) {
	ts := newTestServer(t, true)
	_, body := get(t, ts.URL+"/for/acme")
	order := []string{`id="top"`, `id="work"`, `id="venue"`, `id="streemim"`, `id="fit"`, `id="answers"`, `id="letter"`, `id="contact"`}
	last := -1
	for _, id := range order {
		i := strings.Index(body, id)
		if i < 0 {
			t.Fatalf("%s is missing", id)
		}
		if i < last {
			t.Errorf("%s is out of order", id)
		}
		last = i
	}
	// None of the removed parts is left behind.
	mustNotContain(t, "page", body, `id="pipeline"`, `id="track"`, `id="gap"`, `id="doors"`, `id="opener"`, "house", "SINGEN", "my company", "on my own time", "outside work")
}

func TestEveryStageEndsWithHowItIsBuilt(t *testing.T) {
	ts := newTestServer(t, true)
	_, body := get(t, ts.URL+"/for/beta")
	mustContain(t, "stage", body, "How it is built", `<dt class="built__label">Where it stops</dt>`, "It is one hall.", "Blender", `data-stage`)
	// The title is the stage's h2, each chapter's heading an h3.
	mustContain(t, "stage", body, `<h2 id="venue-title">A concert hall</h2>`, `<h3>A big hall</h3>`, `<h3>The crew</h3>`, "Hall caption.", `<h3>How The venue is built</h3>`)
}

// The index is one list of every work on the page, the name over the hook; its heading counts them only while the
// page shows every work.
func TestIndexIsOneListOfEveryWork(t *testing.T) {
	ts := newTestServer(t, true)
	_, body := get(t, ts.URL+"/for/beta")
	mustContain(t, "index", body, `<span class="work__t">The venue</span>`, `<span class="work__l">A hall</span>`, `<span class="work__t">The broadcast</span>`, `<span class="work__n">02</span>`, "<h2>Three things</h2>")
	mustNotContain(t, "index", body, "index__more", "works--encore", "Hall line")
	live := newTestServer(t, false) // without draft the broadcast has no film: one of two works is shown
	_, body = get(t, live.URL+"/for/beta")
	mustContain(t, "index", body, "<h2>The work</h2>")
}

func TestUnknownProfileIsNotFound(t *testing.T) {
	ts := newTestServer(t, false)
	for _, p := range []string{"/for/nobody", "/nothing", "/for/acme/extra"} {
		res, body := get(t, ts.URL+p)
		if res.StatusCode != 404 {
			t.Errorf("%s: status %d, want 404", p, res.StatusCode)
		}
		mustContain(t, p, body, "Open the main page")
	}
	if res, _ := get(t, ts.URL+"/for/default"); res.StatusCode != http.StatusFound {
		t.Errorf("/for/default should redirect to /, got %d", res.StatusCode)
	}
	// A retyped or mangled link still reaches the page it was meant for.
	if res, body := get(t, ts.URL+"/for/Acme"); res.StatusCode != 200 || !strings.Contains(body, "Dear Acme team,") {
		t.Errorf("/for/Acme: status %d", res.StatusCode)
	}
	if res, _ := get(t, ts.URL+"/for/acme/"); res.StatusCode != http.StatusMovedPermanently || res.Header.Get("Location") != "/for/acme" {
		t.Errorf("/for/acme/: status %d, Location %q", res.StatusCode, res.Header.Get("Location"))
	}
}

func TestMediaThatIsMissingShowsOnlyInDraft(t *testing.T) {
	live := newTestServer(t, false)
	_, body := get(t, live.URL+"/for/beta")
	mustContain(t, "live page", body, "Hall caption.", "Crew caption.", "Takes caption.", "/media/venue/hall.v.mp4")
	// A work with no film is left out whole: no stage, no row in the index, no link to it.
	mustNotContain(t, "live page", body, "Broadcast intro.", `id="streemim"`, `href="#streemim"`, "Live caption.", "Not delivered yet")
	if res, _ := get(t, live.URL+"/_shots"); res.StatusCode != 404 {
		t.Errorf("/_shots must not exist outside draft mode, got %d", res.StatusCode)
	}

	draft := newTestServer(t, true)
	_, body = get(t, draft.URL+"/for/beta")
	mustContain(t, "draft page", body, "Broadcast intro.", `href="#streemim"`, "Not delivered yet", "media/streemim/live.mp4")
	res, shots := get(t, draft.URL+"/_shots")
	if res.StatusCode != 200 {
		t.Fatalf("/_shots: status %d", res.StatusCode)
	}
	mustContain(t, "shot list", shots, "Waiting", "In place", "media/venue/takes.mp4", "media/streemim/film.mp4")
}

// A film is one take: with one of its clips missing the work is not shown at all.
func TestAWorkWithAMissingClipIsHidden(t *testing.T) {
	ts := newTestServer(t, false)
	if err := os.Remove(filepath.Join(ts.media, "venue", "crew.mp4")); err != nil {
		t.Fatal(err)
	}
	ts.srv.reload()
	_, body := get(t, ts.URL+"/for/beta")
	mustNotContain(t, "page", body, `id="venue"`, "Hall caption.", `href="#venue"`)
	mustContain(t, "page", body, `id="answers"`, `id="contact"`)
}

func TestProfileCanHideAChapter(t *testing.T) {
	ts := newTestServer(t, false)
	_, def := get(t, ts.URL+"/for/beta")
	_, acme := get(t, ts.URL+"/for/acme")
	mustContain(t, "default page", def, "Crew caption.")
	mustNotContain(t, "acme page", acme, "Crew caption.")
	// The chapter after a hidden one does not begin where the one before it ends: it is not joined.
	i := strings.Index(acme, `&#34;id&#34;:&#34;takes&#34;`)
	if i < 0 || strings.Contains(acme[i:i+400], "joined") {
		t.Errorf("takes follows a hidden chapter and must not be joined to hall")
	}
}

func TestStageHasAnAnchorForEveryChapter(t *testing.T) {
	ts := newTestServer(t, true)
	_, body := get(t, ts.URL+"/for/beta")
	mustContain(t, "stage", body, `href="#venue"`, `href="#streemim"`, `id="venue-crew"`, `id="venue-built"`)
	// The section carries the stage's id; its title state has none of its own.
	if n := strings.Count(body, `id="venue"`); n != 1 {
		t.Errorf("id venue appears %d times", n)
	}
}

func TestMediaAnswersRangeRequests(t *testing.T) {
	ts := newTestServer(t, false)
	res, body := get(t, ts.URL+"/media/venue/hall.mp4", "Range", "bytes=100-199", "Accept-Encoding", "gzip")
	if res.StatusCode != http.StatusPartialContent || len(body) != 100 {
		t.Fatalf("range request: status %d, %d bytes", res.StatusCode, len(body))
	}
	if res.Header.Get("Content-Encoding") != "" {
		t.Error("media must not be gzipped")
	}
	if ct := res.Header.Get("Content-Type"); ct != "video/mp4" {
		t.Errorf("mp4 sent as %q", ct)
	}
	// WebM is served like MP4: its own type, byte ranges, no gzip.
	put(t, filepath.Join(ts.media, "venue", "hall.webm"), strings.Repeat("w", 4000))
	res, body = get(t, ts.URL+"/media/venue/hall.webm", "Range", "bytes=0-99", "Accept-Encoding", "gzip")
	if res.StatusCode != http.StatusPartialContent || len(body) != 100 || res.Header.Get("Content-Type") != "video/webm" || res.Header.Get("Content-Encoding") != "" {
		t.Errorf("webm range request: status %d, %d bytes, type %q, encoding %q", res.StatusCode, len(body), res.Header.Get("Content-Type"), res.Header.Get("Content-Encoding"))
	}
	// The address with the file's version is kept for a year; a bare or stale one for an hour.
	v := content.MediaVersion(filepath.Join(ts.media, "venue", "hall.mp4"))
	for q, want := range map[string]string{"?v=" + v: "public, max-age=31536000, immutable", "": "public, max-age=3600", "?v=old": "public, max-age=3600"} {
		if res, _ := get(t, ts.URL+"/media/venue/hall.mp4"+q); res.Header.Get("Cache-Control") != want {
			t.Errorf("hall.mp4%s: Cache-Control %q, want %q", q, res.Header.Get("Cache-Control"), want)
		}
	}
	for _, p := range []string{"/media/venue/hall.txt", "/media/venue/missing.mp4"} {
		if res, _ := get(t, ts.URL+p); res.StatusCode != 404 {
			t.Errorf("%s: status %d, want 404", p, res.StatusCode)
		}
	}
	// Climbing out of the media directory must never reach a file, even one
	// with an extension the media route is willing to serve.
	put(t, filepath.Join(ts.media, "..", "content", "secret.jpg"), "OUTSIDE")
	for _, p := range []string{
		"/media/../content/secret.jpg", "/media/%2e%2e/content/secret.jpg", "/media/venue/..%2f..%2fcontent/secret.jpg",
		"/media/..%2fcontent/secret.jpg", "/media/venue/../../content/secret.jpg", "/media//../content/secret.jpg",
	} {
		res, body := get(t, ts.URL+p)
		if strings.Contains(body, "OUTSIDE") {
			t.Errorf("%s: served a file outside media (status %d)", p, res.StatusCode)
		}
	}
}

func TestStaticNeverListsADirectory(t *testing.T) {
	ts := newTestServer(t, false)
	_, body := get(t, ts.URL+"/for/beta")
	i := strings.Index(body, "/static/")
	build := strings.Split(body[i:], "/")[2]
	for _, p := range []string{"/static/" + build + "/js/", "/static/" + build + "/js", "/static/" + build + "/", "/static/"} {
		res, body := get(t, ts.URL+p)
		if res.StatusCode == 200 || strings.Contains(body, "app.js") {
			t.Errorf("%s: status %d, a directory must not be listed", p, res.StatusCode)
		}
	}
}

func TestHeadOfCompressedFileHasNoStrayLength(t *testing.T) {
	ts := newTestServer(t, false)
	_, body := get(t, ts.URL+"/for/beta")
	i := strings.Index(body, "/static/")
	href := body[i : i+strings.Index(body[i:], `"`)]
	req, _ := http.NewRequest(http.MethodHead, ts.URL+href, nil)
	req.Header.Set("Accept-Encoding", "gzip")
	res, err := http.DefaultTransport.RoundTrip(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.ContentLength >= 0 && res.ContentLength < 100 {
		t.Errorf("HEAD reported Content-Length %d: the length of an empty gzip stream, not of the file", res.ContentLength)
	}
	if !strings.Contains(strings.Join(res.Header.Values("Vary"), ","), "Accept-Encoding") {
		t.Error("compressible responses must say Vary: Accept-Encoding")
	}
}

func TestDevModeRereadsContent(t *testing.T) {
	dir := t.TempDir()
	c := filepath.Join(dir, "content")
	put(t, filepath.Join(c, "en", "site.json"), testSite)
	put(t, filepath.Join(c, "en", "profiles", "default.json"), testDefault)
	put(t, filepath.Join(c, "en", "profiles", "beta.json"), testBeta)
	put(t, filepath.Join(c, "files", "cv.pdf"), "%PDF-1.4 test")
	s, err := New(Options{ContentDir: c, MediaDir: filepath.Join(dir, "media"), DataDir: filepath.Join(dir, "data"), WebFS: os.DirFS(filepath.Join("..", "..", "web")), Dev: true})
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()

	_, body := get(t, ts.URL+"/for/beta")
	mustContain(t, "page before the edit", body, "Lead paragraph.", "/static/dev/")
	put(t, filepath.Join(c, "en", "site.json"), strings.Replace(testSite, "Lead paragraph.", "Edited paragraph.", 1))
	_, body = get(t, ts.URL+"/for/beta")
	mustContain(t, "page after the edit", body, "Edited paragraph.")

	put(t, filepath.Join(c, "en", "profiles", "default.json"), `{"slug": "default", "hero": {`)
	res, body := get(t, ts.URL+"/")
	if res.StatusCode != http.StatusInternalServerError || !strings.Contains(body, "did not load") {
		t.Errorf("broken content in dev mode should be reported on the page, got %d", res.StatusCode)
	}
}

func TestRobotsAndCV(t *testing.T) {
	ts := newTestServer(t, false)
	_, robots := get(t, ts.URL+"/robots.txt")
	mustNotContain(t, "robots.txt", robots, "/for/")
	mustContain(t, "robots.txt", robots, "Sitemap: https://stanislavprotasevich.com/sitemap.xml", "Allow: /")
	res, _ := get(t, ts.URL+"/cv.pdf")
	if !strings.Contains(res.Header.Get("X-Robots-Tag"), "noindex") {
		t.Error("the CV carries a phone number and should not be indexed")
	}
}

func TestStaticIsVersionedAndCompressed(t *testing.T) {
	ts := newTestServer(t, false)
	_, body := get(t, ts.URL+"/for/beta")
	i := strings.Index(body, `/css/site.css`)
	if i < 0 {
		t.Fatal("no stylesheet link on the page")
	}
	i = strings.LastIndex(body[:i], "/static/")
	href := body[i : i+strings.Index(body[i:], `"`)]
	req, _ := http.NewRequest(http.MethodGet, ts.URL+href, nil)
	req.Header.Set("Accept-Encoding", "gzip")
	res, err := http.DefaultTransport.RoundTrip(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatalf("%s: status %d", href, res.StatusCode)
	}
	if !strings.Contains(res.Header.Get("Cache-Control"), "immutable") {
		t.Errorf("versioned static files should be cached for good, got %q", res.Header.Get("Cache-Control"))
	}
	if res.Header.Get("Content-Encoding") != "gzip" {
		t.Fatalf("text should be gzipped, got %q", res.Header.Get("Content-Encoding"))
	}
	zr, err := gzip.NewReader(res.Body)
	if err != nil {
		t.Fatal(err)
	}
	if b, err := io.ReadAll(zr); err != nil || len(b) == 0 {
		t.Fatalf("gzip body did not decode: %v", err)
	}
}

func TestCV(t *testing.T) {
	ts := newTestServer(t, false)
	res, body := get(t, ts.URL+"/cv.pdf")
	if res.StatusCode != 200 || !strings.HasPrefix(body, "%PDF") {
		t.Fatalf("status %d", res.StatusCode)
	}
	if got := res.Header.Get("Content-Disposition"); !strings.Contains(got, "Test-Person-CV.pdf") {
		t.Errorf("Content-Disposition = %q", got)
	}
}

func TestBeaconRecordsVisitsWithoutAddresses(t *testing.T) {
	ts := newTestServer(t, false)
	post := func(body string, header ...string) int {
		req, _ := http.NewRequest(http.MethodPost, ts.URL+"/b", strings.NewReader(body))
		req.Header.Set("User-Agent", "Mozilla/5.0 (iPhone)")
		for i := 0; i+1 < len(header); i += 2 {
			req.Header.Set(header[i], header[i+1])
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		return res.StatusCode
	}

	if got := post(`{"p":"acme","e":"open"}`); got != http.StatusNoContent {
		t.Fatalf("open: status %d", got)
	}
	if got := post(`{"p":"acme","e":"reach","s":"venue"}`, "DNT", "1"); got != http.StatusNoContent {
		t.Fatalf("reach: status %d", got)
	}
	if got := post(`{"p":"acme","e":"open"}`, "Referer", "https://"+strings.Repeat("a", 90000)+".example/"); got != http.StatusNoContent {
		t.Errorf("a huge Referer header must be ignored, status %d", got)
	}
	for _, bad := range []string{`{"p":"nobody","e":"open"}`, `{"p":"acme","e":"steal"}`, `{"p":"acme","e":"reach","s":"../../x"}`, `not json`, `{"p":"acme","e":"open","s":"` + strings.Repeat("a", 600) + `"}`} {
		if got := post(bad); got != http.StatusBadRequest {
			t.Errorf("%.40s: status %d, want 400", bad, got)
		}
	}

	b, err := os.ReadFile(filepath.Join(ts.data, "visits.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(b)), "\n")
	if len(lines) != 3 {
		t.Fatalf("want 3 recorded visits, got %d:\n%.600s", len(lines), b)
	}
	if len(b) > 1000 {
		t.Errorf("the log grew to %d bytes: a request header leaked into it", len(b))
	}
	if !strings.Contains(lines[0], `"v":"`) || !strings.Contains(lines[0], `"d":"phone"`) {
		t.Errorf("first visit should carry a visitor hash and a device: %s", lines[0])
	}
	if strings.Contains(lines[1], `"v":`) {
		t.Errorf("a Do Not Track reader must not be told apart: %s", lines[1])
	}
	if strings.Contains(string(b), "127.0.0.1") {
		t.Error("the visit log must not contain addresses")
	}
}

// ---- the contact form ----

func (f *fixture) send(t *testing.T, form url.Values, json bool) (*http.Response, string) {
	t.Helper()
	req, _ := http.NewRequest(http.MethodPost, f.URL+"/contact", strings.NewReader(form.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	if json {
		req.Header.Set("Accept", "application/json")
	}
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return res, string(b)
}

func (f *fixture) form(age time.Duration) url.Values {
	return url.Values{
		"p": {"acme"}, "t": {f.srv.mail.token(time.Now().Add(-age))},
		"name": {"Dana Reader"}, "email": {"dana@studio.example"}, "message": {"Thursday at ten?\nSecond line."},
	}
}

func (f *fixture) messages(t *testing.T) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(f.data, "messages.jsonl"))
	if os.IsNotExist(err) {
		return ""
	}
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestContactSavesAndAnnouncesAMessage(t *testing.T) {
	ts := newTestServer(t, false)
	res, body := ts.send(t, ts.form(10*time.Second), true)
	if res.StatusCode != 200 || !strings.Contains(body, `"ok":true`) {
		t.Fatalf("status %d, body %s", res.StatusCode, body)
	}
	saved := ts.messages(t)
	mustContain(t, "saved message", saved, `"name":"Dana Reader"`, `"email":"dana@studio.example"`, `"p":"acme"`, `Thursday at ten?\nSecond line.`)
	mustNotContain(t, "saved message", saved, "127.0.0.1")

	select {
	case <-ts.notify.done:
	case <-time.After(3 * time.Second):
		t.Fatal("the notifier was not called")
	}
	ts.notify.mu.Lock()
	defer ts.notify.mu.Unlock()
	mustContain(t, "notification", ts.notify.got[0], "Dana Reader", "dana@studio.example", "Thursday at ten?", "wrote from the Acme page</b>", "#message #acme", "<blockquote>", "mailto:dana@studio.example")
}

func TestContactWithoutScriptRedirectsBackToTheForm(t *testing.T) {
	ts := newTestServer(t, false)
	res, _ := ts.send(t, ts.form(10*time.Second), false)
	if res.StatusCode != http.StatusSeeOther || res.Header.Get("Location") != "/for/acme?sent=1#contact" {
		t.Fatalf("status %d, Location %q", res.StatusCode, res.Header.Get("Location"))
	}
	_, page := get(t, ts.URL+"/for/acme?sent=1")
	// The form stays in the page, unseen and inert, so that the slide keeps its height; the confirmation stands beside it.
	// Without the script the name is not in the address, so the confirmation thanks without it.
	mustContain(t, "page after sending", page, `<p class="form__done" role="status" tabindex="-1">Thanks. Your message is with me</p>`, ` inert`)
	// With it, the page puts the first name in, from data-done; and it has the words for a message that did not go.
	mustContain(t, "the form", page, `data-done="Thanks, {name}. Your message is with me"`, `data-failed="That didn’t go through. Try again, or message me on LinkedIn"`)

	bad := ts.form(10 * time.Second)
	bad.Set("email", "not-an-address")
	bad.Set("name", "Dana Reader")
	bad.Set("message", "Thursday at ten?")
	res, page = ts.send(t, bad, false)
	// A refusal comes back as the page itself: what was typed is still in the fields, the message is an alert
	// at its field, and nothing personal is in the address.
	if res.StatusCode != http.StatusOK || res.Header.Get("Location") != "" {
		t.Fatalf("status %d, Location %q", res.StatusCode, res.Header.Get("Location"))
	}
	mustContain(t, "page after an error", page, "does not look complete", `action="/contact"`, `value="not-an-address"`, `value="Dana Reader"`, "Thursday at ten?",
		`id="f-email-msg" role="alert">That email address`, `aria-invalid="true" autofocus`, `aria-describedby="f-email-msg"`)
	if got := res.Header.Get("Cache-Control"); got != "no-store" {
		t.Errorf("a refused message must not be cached, got %q", got)
	}
	_, page = get(t, ts.URL+"/for/acme?error=email")
	mustContain(t, "page with an error code", page, "does not look complete", `action="/contact"`)
	_, page = get(t, ts.URL+"/for/acme?error=%3Cscript%3E")
	mustNotContain(t, "page with a made-up error code", page, "<script>alert", "form__error")
}

func TestContactRejectsWhatIsNotAPersonWriting(t *testing.T) {
	ts := newTestServer(t, false)
	cases := []struct {
		name   string
		change func(url.Values)
		code   string
		status int
	}{
		{"no name", func(v url.Values) { v.Set("name", "  ") }, "name", 200},
		{"bad email", func(v url.Values) { v.Set("email", "dana@studio") }, "email", 200},
		{"email with a line break", func(v url.Values) { v.Set("email", "a@b.co\nBcc: x@y.zz") }, "email", 200},
		{"too long", func(v url.Values) { v.Set("message", strings.Repeat("a", 4001)) }, "long", 200},
		{"forged token", func(v url.Values) { v.Set("t", "1700000000.deadbeef") }, "stale", 200},
		{"no token", func(v url.Values) { v.Del("t") }, "stale", 200},
		{"old token", func(v url.Values) { v.Set("t", ts.srv.mail.token(time.Now().Add(-25*time.Hour))) }, "stale", 200},
		{"sent at once", func(v url.Values) { v.Set("t", ts.srv.mail.token(time.Now())) }, "fast", 200},
	}
	for _, c := range cases {
		form := ts.form(10 * time.Second)
		c.change(form)
		res, body := ts.send(t, form, true)
		if res.StatusCode != c.status || !strings.Contains(body, `"ok":false`) || !strings.Contains(body, `"code":"`+c.code+`"`) {
			t.Errorf("%s: status %d, body %s", c.name, res.StatusCode, body)
		}
	}
	if saved := ts.messages(t); saved != "" {
		t.Errorf("nothing should have been saved, got:\n%s", saved)
	}

	// A filled trap field is answered as if it worked, and dropped.
	trap := ts.form(10 * time.Second)
	trap.Set("website", "http://spam.example")
	res, body := ts.send(t, trap, true)
	if res.StatusCode != 200 || !strings.Contains(body, `"ok":true`) {
		t.Errorf("trap: status %d, body %s", res.StatusCode, body)
	}
	if saved := ts.messages(t); saved != "" {
		t.Errorf("a trapped post must not be saved, got:\n%s", saved)
	}
}

func TestContactLimitsMessagesPerAddress(t *testing.T) {
	ts := newTestServer(t, false)
	for i := 0; i < perHourLimit; i++ {
		if res, body := ts.send(t, ts.form(10*time.Second), true); res.StatusCode != 200 {
			t.Fatalf("message %d: status %d, body %s", i+1, res.StatusCode, body)
		}
		<-ts.notify.done
	}
	res, body := ts.send(t, ts.form(10*time.Second), true)
	if res.StatusCode != http.StatusOK || !strings.Contains(body, `"ok":false`) || !strings.Contains(body, `"code":"limit"`) {
		t.Fatalf("message over the limit: status %d, body %s", res.StatusCode, body)
	}
	if n := strings.Count(ts.messages(t), "\n"); n != perHourLimit {
		t.Errorf("saved %d messages, want %d", n, perHourLimit)
	}
}

func TestFormTokenSurvivesARestart(t *testing.T) {
	dir := t.TempDir()
	a, err := newMailbox(dir)
	if err != nil {
		t.Fatal(err)
	}
	token := a.token(time.Now().Add(-time.Minute))
	b, err := newMailbox(dir)
	if err != nil {
		t.Fatal(err)
	}
	if age, ok := b.age(token, time.Now()); !ok || age < 59*time.Second {
		t.Errorf("a token issued before a restart should still verify, ok=%v age=%v", ok, age)
	}
	other, err := newMailbox(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := other.age(token, time.Now()); ok {
		t.Error("a token signed with another key must not verify")
	}
}

// A contact message goes to the group's "Messages" topic when TELEGRAM_MESSAGES_TOPIC is set.
func TestTelegramMessageGoesToItsTopic(t *testing.T) {
	var thread string
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.ParseForm()
		thread = r.PostForm.Get("message_thread_id")
	}))
	defer api.Close()
	tg := &Telegram{Token: "SECRET", ChatID: "42", Topic: "9", base: api.URL}
	if err := tg.Notify(context.Background(), "hello"); err != nil || thread != "9" {
		t.Errorf("thread %q, err %v", thread, err)
	}
	tg.Topic = ""
	if err := tg.Notify(context.Background(), "hello"); err != nil || thread != "" {
		t.Errorf("without a topic: thread %q, err %v", thread, err)
	}
}

// -telegram-topics makes the two topics through createForumTopic once, prints their ids and never the token; a topic
// whose variable is set, or that an earlier run made, is not made again.
func TestEnsureTopics(t *testing.T) {
	var made []string
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.ParseForm()
		if r.URL.Path != "/botSECRET/createForumTopic" || r.PostForm.Get("chat_id") != "-1001" {
			w.WriteHeader(http.StatusBadRequest)
			io.WriteString(w, `{"ok":false,"description":"Bad Request: bot SECRET is not an admin"}`)
			return
		}
		made = append(made, r.PostForm.Get("name"))
		fmt.Fprintf(w, `{"ok":true,"result":{"message_thread_id":%d,"name":%q}}`, 10+len(made), r.PostForm.Get("name"))
	}))
	defer api.Close()
	data := t.TempDir()
	var out strings.Builder
	if err := EnsureTopics(context.Background(), nil, api.URL, "SECRET", "-1001", data, map[string]string{}, &out); err != nil {
		t.Fatal(err)
	}
	if strings.Join(made, ",") != "Visits,Messages" {
		t.Errorf("made %v", made)
	}
	mustContain(t, "output", out.String(), "TELEGRAM_VISITS_TOPIC=11", "TELEGRAM_MESSAGES_TOPIC=12")
	out.Reset()
	if err := EnsureTopics(context.Background(), nil, api.URL, "SECRET", "-1001", data, map[string]string{}, &out); err != nil || len(made) != 2 {
		t.Errorf("a second run makes nothing: %v %v", made, err)
	}
	mustContain(t, "second run", out.String(), "TELEGRAM_VISITS_TOPIC=11  (Visits, exists)")
	out.Reset()
	if err := EnsureTopics(context.Background(), nil, api.URL, "SECRET", "-1001", t.TempDir(), map[string]string{"TELEGRAM_VISITS_TOPIC": "5"}, &out); err != nil {
		t.Fatal(err)
	}
	mustContain(t, "with a variable", out.String(), "TELEGRAM_VISITS_TOPIC=5  (Visits, exists)", "TELEGRAM_MESSAGES_TOPIC=13  (Messages, created)")
	err := EnsureTopics(context.Background(), nil, api.URL, "SECRET", "-999", t.TempDir(), map[string]string{}, &out)
	if err == nil || strings.Contains(err.Error(), "SECRET") || !strings.Contains(err.Error(), "Manage topics") {
		t.Errorf("a refusal says what to do and hides the token: %v", err)
	}
	if strings.Contains(out.String(), "SECRET") {
		t.Error("the output holds the token")
	}
}

func TestTelegramSendsWithoutLeakingItsToken(t *testing.T) {
	var path, text string
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.ParseForm()
		path, text = r.URL.Path, r.PostForm.Get("text")
		if r.PostForm.Get("chat_id") != "42" {
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer api.Close()

	tg := &Telegram{Token: "SECRET", ChatID: "42", base: api.URL}
	if err := tg.Notify(context.Background(), "hello"); err != nil {
		t.Fatal(err)
	}
	if path != "/botSECRET/sendMessage" || text != "hello" {
		t.Errorf("path %q, text %q", path, text)
	}

	api.Close()
	err := tg.Notify(context.Background(), "hello")
	if err == nil {
		t.Fatal("want an error once the API is gone")
	}
	if strings.Contains(err.Error(), "SECRET") {
		t.Errorf("the error must not contain the bot token: %v", err)
	}
}

func TestHelpers(t *testing.T) {
	if got := clock(72); got != "1:12" {
		t.Errorf("clock(72) = %q", got)
	}
	if got := clean("  a\tb\r\nc\x00  ", false); got != "a b c" {
		t.Errorf("clean single line = %q", got)
	}
	if got := clean("a\r\nb", true); got != "a\nb" {
		t.Errorf("clean multiline = %q", got)
	}
}

func TestSearchAndAnswerEngines(t *testing.T) {
	ts := newTestServer(t, false)
	_, home := get(t, ts.URL+"/")
	mustContain(t, "home", home, `<html lang="en"`, `<title>Test Person, engineer</title>`, `<link rel="canonical" href="https://stanislavprotasevich.com/">`,
		`<link rel="alternate" hreflang="en" href="https://stanislavprotasevich.com/">`, `<link rel="alternate" hreflang="x-default" href="https://stanislavprotasevich.com/">`,
		`property="og:image" content="https://stanislavprotasevich.com/og.jpg?v=`, `name="twitter:card" content="summary_large_image"`,
		`application/ld+json`, `"@type":"Person"`,
		`type="image/avif"`, `<h1 class="cover__giant cover__giant--name">`, `<meta property="og:type" content="profile">`, `max-image-preview:large`, `name="twitter:image:alt"`)
	// The page for everyone names no work, for search engines either.
	mustNotContain(t, "home", home, `"@type":"VideoObject"`, `"@type":"FAQPage"`, `"name":"Where are you?"`, "A concert hall", "/for/")
	if strings.Count(home, "<h1") != 1 {
		t.Errorf("the page needs exactly one h1, found %d", strings.Count(home, "<h1"))
	}
	// With one language there is no language switch.
	mustNotContain(t, "home", home, `class="langs"`, `hreflang="en" lang="en"`)
	_, acme := get(t, ts.URL+"/for/acme")
	// The private page has link-preview tags and stays out of the index: no canonical, no structured data.
	mustContain(t, "private page", acme, `property="og:title" content="Test Person for Acme"`, `property="og:description" content="Lead paragraph."`,
		`property="og:image" content="https://stanislavprotasevich.com/og.jpg?v=`, `name="twitter:card" content="summary_large_image"`, `content="`+privateRobots+`"`, `<html lang="en"`)
	mustNotContain(t, "private page", acme, "application/ld+json", "rel=\"canonical\"", "og:url", "max-image-preview", "hreflang")

	_, map_ := get(t, ts.URL+"/sitemap.xml")
	mustContain(t, "sitemap", map_, "<loc>https://stanislavprotasevich.com/</loc>", "<lastmod>2026-11-30</lastmod>",
		`<xhtml:link rel="alternate" hreflang="en" href="https://stanislavprotasevich.com/"/>`, `<xhtml:link rel="alternate" hreflang="x-default" href="https://stanislavprotasevich.com/"/>`)
	mustNotContain(t, "sitemap", map_, "/for/", "/en/")
	_, llms := get(t, ts.URL+"/llms.txt")
	mustContain(t, "llms.txt", llms, "# Test Person", "## Questions and answers", "### Who is Test Person?", "- Page, with a contact form: https://stanislavprotasevich.com/\n")
	mustNotContain(t, "llms.txt", llms, "@", "555", "A permit", "Where are you?", "Hall summary.", "## Work", "## Limits", "It is one hall.")
	res, _ := get(t, ts.URL+"/og.jpg")
	if res.StatusCode != 200 || res.Header.Get("Content-Type") != "image/jpeg" {
		t.Errorf("/og.jpg: %d %q", res.StatusCode, res.Header.Get("Content-Type"))
	}
}

// Every response under /for/ (a page, a refused form, a redirect) tells crawlers to keep out of it, in the header and,
// for a page, in its meta; robots.txt does not disallow /for/ (a crawler must read the noindex); and nothing written for
// crawlers (the sitemap, llms.txt, the structured data of /) mentions /for/.
func TestPrivatePagesStayOutOfEveryIndex(t *testing.T) {
	ts := newTestServer(t, false)
	meta := `<meta name="robots" content="noindex, nofollow, noarchive, nosnippet, noimageindex">`
	for _, slug := range ts.srv.Library().Slugs() {
		if slug == content.DefaultSlug {
			continue
		}
		for _, path := range []string{"/for/" + slug, "/for/" + strings.ToUpper(slug), "/for/" + slug + "?error=email", "/for/" + slug + "/", "/en/for/" + slug} {
			res, body := get(t, ts.URL+path)
			if got := res.Header.Get("X-Robots-Tag"); got != "noindex, nofollow, noarchive, nosnippet, noimageindex" {
				t.Errorf("%s: X-Robots-Tag %q", path, got)
			}
			if res.StatusCode == 200 && !strings.Contains(body, meta) {
				t.Errorf("%s: no robots meta", path)
			}
		}
	}
	bad := ts.form(10 * time.Second)
	bad.Set("email", "nope")
	res, body := ts.send(t, bad, false)
	if !strings.Contains(res.Header.Get("X-Robots-Tag"), "noimageindex") || !strings.Contains(body, meta) {
		t.Error("a refused form on a private page carries the robots header and meta")
	}
	_, robots := get(t, ts.URL+"/robots.txt")
	mustNotContain(t, "robots.txt", robots, "/for")
	_, home := get(t, ts.URL+"/")
	ld := regexp.MustCompile(`(?s)<script type="application/ld\+json">(.*?)</script>`).FindStringSubmatch(home)
	if ld == nil {
		t.Fatal("no JSON-LD on /")
	}
	for name, body := range map[string]string{"JSON-LD": ld[1], "sitemap.xml": func() string { _, b := get(t, ts.URL+"/sitemap.xml"); return b }(), "llms.txt": func() string { _, b := get(t, ts.URL+"/llms.txt"); return b }()} {
		if strings.Contains(body, "/for/") || strings.Contains(body, "acme") {
			t.Errorf("%s mentions a private page", name)
		}
	}
}

// English, the default language, has the addresses without a prefix; /en/... moves there for good. Another language
// has its code in front, its own <html lang>, and both pages name each other (and x-default) as alternates.
func TestLanguages(t *testing.T) {
	ts := newTestServer(t, false)
	for from, to := range map[string]string{"/en/": "/", "/en": "/", "/en/for/acme": "/for/acme", "/en/for/acme?sent=1": "/for/acme?sent=1"} {
		res, _ := get(t, ts.URL+from)
		if res.StatusCode != http.StatusMovedPermanently || res.Header.Get("Location") != to {
			t.Errorf("%s: %d to %q, want 301 to %q", from, res.StatusCode, res.Header.Get("Location"), to)
		}
	}
	if res, _ := get(t, ts.URL+"/"); res.StatusCode != 200 {
		t.Errorf("/: %d", res.StatusCode)
	}
	// A second language.
	c := filepath.Join(filepath.Dir(ts.data), "content")
	put(t, filepath.Join(c, "fr", "site.json"), testSite)
	put(t, filepath.Join(c, "fr", "profiles", "default.json"), testDefault)
	put(t, filepath.Join(c, "fr", "profiles", "acme.json"), testAcme)
	s, err := New(Options{ContentDir: c, MediaDir: ts.media, DataDir: ts.data, WebFS: web.FS})
	if err != nil {
		t.Fatal(err)
	}
	fr := httptest.NewServer(s.Handler())
	defer fr.Close()
	res, page := get(t, fr.URL+"/fr/")
	if res.StatusCode != 200 {
		t.Fatalf("/fr/: %d", res.StatusCode)
	}
	mustContain(t, "/fr/", page, `<html lang="fr"`, `<link rel="canonical" href="https://stanislavprotasevich.com/fr/">`, `name="l" value="fr"`,
		`<link rel="alternate" hreflang="en" href="https://stanislavprotasevich.com/">`, `<link rel="alternate" hreflang="fr" href="https://stanislavprotasevich.com/fr/">`,
		`<link rel="alternate" hreflang="x-default" href="https://stanislavprotasevich.com/">`, `class="langs"`, `href="/fr/" hreflang="fr" lang="fr" aria-current="page"`)
	res, page = get(t, fr.URL+"/fr/for/acme")
	if res.StatusCode != 200 || !strings.Contains(res.Header.Get("X-Robots-Tag"), "noindex") || !strings.Contains(page, `<html lang="fr"`) {
		t.Errorf("/fr/for/acme: %d %q", res.StatusCode, res.Header.Get("X-Robots-Tag"))
	}
	if res, _ := get(t, fr.URL+"/fr"); res.StatusCode != http.StatusMovedPermanently || res.Header.Get("Location") != "/fr/" {
		t.Errorf("/fr: %d %q", res.StatusCode, res.Header.Get("Location"))
	}
	_, map_ := get(t, fr.URL+"/sitemap.xml")
	mustContain(t, "sitemap", map_, "<loc>https://stanislavprotasevich.com/</loc>", "<loc>https://stanislavprotasevich.com/fr/</loc>", `hreflang="fr" href="https://stanislavprotasevich.com/fr/"`)
	// A message sent from the French page comes back to it.
	f := url.Values{"p": {"acme"}, "l": {"fr"}, "t": {s.mail.token(time.Now().Add(-10 * time.Second))}, "name": {"Dana"}, "email": {"dana@studio.example"}}
	req, _ := http.NewRequest(http.MethodPost, fr.URL+"/contact", strings.NewReader(f.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	cl := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	r2, err := cl.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	r2.Body.Close()
	if r2.Header.Get("Location") != "/fr/for/acme?sent=1#contact" {
		t.Errorf("sent from /fr/for/acme, back to %q", r2.Header.Get("Location"))
	}
}

// The cover: on a page for a company its name is the giant word and his name is in the line under
// it, and the h1 is the whole greeting; on the page for everyone the giant word and the h1 are his name.
func TestCover(t *testing.T) {
	ts := newTestServer(t, false)
	_, acme := get(t, ts.URL+"/for/acme")
	h1 := regexp.MustCompile(`(?s)<h1[^>]*>(.*?)</h1>`).FindStringSubmatch(acme)
	if h1 == nil {
		t.Fatal("no h1")
	}
	text := strings.Join(strings.Fields(regexp.MustCompile(`<[^>]+>`).ReplaceAllString(h1[1], "")), " ")
	if text != "Hello, Acme. I’m Test. I’m building something" {
		t.Errorf("profile h1 = %q", text)
	}
	_, def := get(t, ts.URL+"/")
	h1 = regexp.MustCompile(`(?s)<h1[^>]*>(.*?)</h1>`).FindStringSubmatch(def)
	text = strings.Join(strings.Fields(regexp.MustCompile(`<[^>]+>`).ReplaceAllString(h1[1], "")), " ")
	if text != "Test Person" {
		t.Errorf("default h1 = %q", text)
	}
}

// What a reader sees uses typographic apostrophes and quotes, and nothing on the page carries an id twice.
func TestPageTypographyAndIDs(t *testing.T) {
	ts := newTestServer(t, true)
	for _, path := range []string{"/", "/for/acme", "/_shots"} {
		_, body := get(t, ts.URL+path)
		// Code samples (the shot list's file formats) are literal, and keep their straight quotes.
		visible := regexp.MustCompile(`(?s)<script.*?</script>|<style.*?</style>|<code>.*?</code>|<[^>]*>`).ReplaceAllString(body, " ")
		visible = strings.NewReplacer("&#39;", "'", "&#34;", `"`, "&quot;", `"`).Replace(visible)
		for _, line := range strings.Split(visible, "\n") {
			if strings.ContainsAny(line, `'"`) {
				t.Errorf("%s: straight quote in visible text: %q", path, strings.TrimSpace(line))
			}
		}
		seen := map[string]bool{}
		for _, m := range regexp.MustCompile(` id="([^"]+)"`).FindAllStringSubmatch(body, -1) {
			if seen[m[1]] {
				t.Errorf("%s: id %q is used twice", path, m[1])
			}
			seen[m[1]] = true
		}
	}
}

// One style: no per-work skin is left anywhere in what the site serves.
func TestOneStyle(t *testing.T) {
	for _, name := range []string{"static/css/site.css", "static/js/stage.js", "templates/page.html"} {
		b, err := fs.ReadFile(web.FS, name)
		if err != nil {
			t.Fatal(err)
		}
		for _, bad := range []string{"skin", "--stage-", "data-skin"} {
			if strings.Contains(string(b), bad) {
				t.Errorf("%s still mentions %q", name, bad)
			}
		}
	}
}

// The structured data of the page for everyone parses and says who he is: the person, the site and the page; like the
// page, it names no work (no films, no questions and answers).
func TestJSONLD(t *testing.T) {
	ts := newTestServer(t, false)
	// This test's person has a LinkedIn page.
	site := filepath.Join(filepath.Dir(ts.data), "content", "en", "site.json")
	put(t, site, strings.Replace(testSite, `"cv": "files/cv.pdf"`, `"linkedin": "https://www.linkedin.com/in/test-person", "cv": "files/cv.pdf"`, 1))
	if err := ts.srv.reload(); err != nil {
		t.Fatal(err)
	}
	_, home := get(t, ts.URL+"/")
	m := regexp.MustCompile(`(?s)<script type="application/ld\+json">(.*?)</script>`).FindStringSubmatch(home)
	if m == nil {
		t.Fatal("no JSON-LD on the page")
	}
	var doc struct {
		Context string           `json:"@context"`
		Graph   []map[string]any `json:"@graph"`
	}
	if err := json.Unmarshal([]byte(m[1]), &doc); err != nil {
		t.Fatalf("JSON-LD does not parse: %v\n%s", err, m[1])
	}
	if doc.Context != "https://schema.org" {
		t.Errorf("@context = %q", doc.Context)
	}
	for _, bad := range []string{"t@example.com", "555", "mailto", "tel:", "/for/", "venue"} {
		if strings.Contains(m[1], bad) {
			t.Errorf("JSON-LD must not contain %q", bad)
		}
	}
	byType := map[string][]map[string]any{}
	for _, n := range doc.Graph {
		ty, _ := n["@type"].(string)
		byType[ty] = append(byType[ty], n)
	}
	need := func(n map[string]any, what string, keys ...string) {
		t.Helper()
		for _, k := range keys {
			if v, ok := n[k]; !ok || v == "" || v == nil {
				t.Errorf("%s needs %q", what, k)
			}
		}
	}
	for _, ty := range []string{"Person", "WebSite", "ProfilePage"} {
		if len(byType[ty]) != 1 {
			t.Fatalf("want one %s, have %d", ty, len(byType[ty]))
		}
	}
	if len(doc.Graph) != 3 {
		t.Errorf("the graph has %d nodes, want the three (no VideoObject, no FAQPage)", len(doc.Graph))
	}
	person := byType["Person"][0]
	need(person, "Person", "name", "jobTitle", "address", "url", "image", "sameAs", "knowsAbout")
	addr, _ := person["address"].(map[string]any)
	if addr["addressLocality"] != "Vancouver" || addr["addressCountry"] != "CA" {
		t.Errorf("Person address = %v, want Vancouver and CA", addr)
	}
	if !strings.HasPrefix(person["image"].(string), "https://stanislavprotasevich.com/static/") || person["url"] != "https://stanislavprotasevich.com/" {
		t.Errorf("Person image = %v, url = %v", person["image"], person["url"])
	}
	if sa, _ := person["sameAs"].([]any); len(sa) != 1 || sa[0] != "https://www.linkedin.com/in/test-person" {
		t.Errorf("sameAs = %v", person["sameAs"])
	}
	need(byType["WebSite"][0], "WebSite", "url", "name")
	pp := byType["ProfilePage"][0]
	if me, _ := pp["mainEntity"].(map[string]any); me["@id"] != person["@id"] {
		t.Errorf("ProfilePage.mainEntity = %v, want the Person %v", pp["mainEntity"], person["@id"])
	}
	if pp["dateCreated"] != "2026-11-01" || pp["inLanguage"] != "en" {
		t.Errorf("ProfilePage = %v", pp)
	}
}

// No page carries the email address (the form is the way to write); the phone (SITE_PHONE) is only on the private page,
// and without it the row is simply not there.
func TestPublicPageHasNoEmailAndNoPhone(t *testing.T) {
	ts := newTestServer(t, true)
	_, home := get(t, ts.URL+"/")
	mustNotContain(t, "the public page", home, "t@example.com", "mailto:", "tel:", "555 0100", "5550100", "Email</small>")
	_, acme := get(t, ts.URL+"/for/acme")
	mustNotContain(t, "the private page", acme, "t@example.com", "mailto:", "Email</small>")
	mustContain(t, "the private page", acme, "tel:&#43;15550100", "555 0100", `action="/contact"`)

	dir := filepath.Dir(ts.data)
	s, err := New(Options{ContentDir: filepath.Join(dir, "content"), MediaDir: ts.media, DataDir: ts.data, WebFS: web.FS})
	if err != nil {
		t.Fatal(err)
	}
	bare := httptest.NewServer(s.Handler())
	defer bare.Close()
	_, acme = get(t, bare.URL+"/for/acme")
	mustNotContain(t, "the private page without SITE_PHONE", acme, "tel:", "555 0100", "Phone</small>")
	mustContain(t, "the private page without SITE_PHONE", acme, `action="/contact"`, "<small>CV</small>")
}

// The status row is for the pages written for one reader; the contact row says more there.
func TestShortAnswersDifferOnPrivatePages(t *testing.T) {
	ts := newTestServer(t, false)
	_, home := get(t, ts.URL+"/for/beta")
	mustContain(t, "/for/beta", home, "<dt>Where are you?</dt><dd>Vancouver</dd>", "<dd>The form below or phone</dd>", "<dt>What is your status?</dt>")
	_, home = get(t, ts.URL+"/")
	mustNotContain(t, "/", home, "Where are you?", "What is your status?", "A permit", "or phone")
	_, acme := get(t, ts.URL+"/for/acme")
	mustContain(t, "/for/acme", acme, "<dt>What is your status?</dt><dd>A permit</dd>", "<dd>The form below or phone</dd>")
	_, llms := get(t, ts.URL+"/llms.txt")
	mustNotContain(t, "llms.txt", llms, "A permit")
}

func TestForAndForSlashAreNotAPage(t *testing.T) {
	ts := newTestServer(t, false)
	for _, p := range []string{"/for", "/for/"} {
		res, body := get(t, ts.URL+p)
		if res.StatusCode != 404 || res.Header.Get("Location") != "" {
			t.Errorf("%s: status %d, Location %q, want the 404 page", p, res.StatusCode, res.Header.Get("Location"))
		}
		mustContain(t, p, body, "Open the main page")
	}
	res, _ := get(t, ts.URL+"/favicon.ico")
	if res.StatusCode != http.StatusFound || !strings.HasSuffix(res.Header.Get("Location"), "/img/favicon.svg") {
		t.Errorf("/favicon.ico: status %d, Location %q", res.StatusCode, res.Header.Get("Location"))
	}
}

func TestCachingOfPagesAndTextFiles(t *testing.T) {
	ts := newTestServer(t, false)
	for path, want := range map[string]string{"/": "no-cache", "/for/acme": "no-store", "/llms.txt": "public, max-age=3600", "/robots.txt": "public, max-age=3600", "/sitemap.xml": "public, max-age=3600"} {
		if res, _ := get(t, ts.URL+path); res.Header.Get("Cache-Control") != want {
			t.Errorf("%s: Cache-Control %q, want %q", path, res.Header.Get("Cache-Control"), want)
		}
	}
}

// The page asks no other host for anything: the font is its own, and the policy allows nothing else.
func TestFontIsSelfHosted(t *testing.T) {
	ts := newTestServer(t, false)
	res, body := get(t, ts.URL+"/for/beta")
	mustNotContain(t, "page", body, "googleapis", "gstatic", "preconnect")
	mustContain(t, "page", body, `rel="preload" as="font" type="font/woff"`, `/fonts/Archivo.woff" crossorigin`, `rel="modulepreload"`)
	csp := res.Header.Get("Content-Security-Policy")
	mustNotContain(t, "CSP", csp, "googleapis", "gstatic", "http")
	mustContain(t, "CSP", csp, "font-src 'self'", "style-src 'self' 'sha256-")
	mustNotContain(t, "CSP", csp, "unsafe-inline")
	i := strings.Index(body, `href="/static/`)
	href := regexp.MustCompile(`href="(/static/[^"]+/fonts/Archivo\.woff)"`).FindStringSubmatch(body)
	if href == nil {
		t.Fatalf("no font link (%d)", i)
	}
	fres, fbody := get(t, ts.URL+href[1])
	if fres.StatusCode != 200 || fres.Header.Get("Content-Type") != "font/woff" || len(fbody) < 20000 {
		t.Errorf("font: %d %q %d bytes", fres.StatusCode, fres.Header.Get("Content-Type"), len(fbody))
	}
	_, css := get(t, ts.URL+regexp.MustCompile(`href="(/static/[^"]+/css/site\.css)"`).FindStringSubmatch(body)[1])
	mustContain(t, "css", css, "font-display:swap", "size-adjust")
	mustNotContain(t, "css", css, "http://", "https://")
}

// llms.txt speaks about him in the third person and answers the questions people ask; like the page for everyone, it
// names no work.
func TestLlmsTxt(t *testing.T) {
	ts := newTestServer(t, false)
	_, llms := get(t, ts.URL+"/llms.txt")
	mustContain(t, "llms.txt", llms, "## Questions and answers", "### Has Test Person used Houdini?", "No. Test Person has not.", "## Contact")
	mustNotContain(t, "llms.txt", llms, "## Limits", "A concert hall", "## Work")
	mustNotContain(t, "llms.txt", llms, "@", "work permit", "I’m", "I ")
}

// The first screen's CSS is inlined and allowed by its hash; the whole stylesheet comes without blocking the paint;
// CSS and JS are served minified.
func TestCriticalCSSAndMinified(t *testing.T) {
	ts := newTestServer(t, false)
	res, body := get(t, ts.URL+"/for/beta")
	m := regexp.MustCompile(`<style>([^<]*)</style>`).FindStringSubmatch(body)
	if m == nil {
		t.Fatal("no inline <style> in the head")
	}
	crit := m[1]
	sum := sha256.Sum256([]byte(m[1]))
	if h := "'sha256-" + base64.StdEncoding.EncodeToString(sum[:]) + "'"; !strings.Contains(res.Header.Get("Content-Security-Policy"), h) {
		t.Errorf("CSP %q does not allow the inline style (%s)", res.Header.Get("Content-Security-Policy"), h)
	}
	mustContain(t, "critical", crit, ".cover__giant", ".bar{", "@font-face", "@keyframes cover-up", "/fonts/Archivo.woff")
	mustNotContain(t, "critical", crit, ".stage__screen{", ".form__wrap", "../fonts", "/*")
	mustContain(t, "page", body, `media="print" data-css>`, `<noscript><link rel="stylesheet"`)
	href := regexp.MustCompile(`src="(/static/[^"]+/js/app\.js)"`).FindStringSubmatch(body)
	if href == nil {
		t.Fatal("no app.js link")
	}
	_, js := get(t, ts.URL+href[1])
	src, _ := fs.ReadFile(web.FS, "static/js/app.js")
	if len(js) == 0 || len(js) > len(src)*3/4 || strings.Contains(js, "// ") || !strings.Contains(js, "import{createScroll}from'./scroll.js'") {
		t.Errorf("app.js is not minified (%d bytes of %d)", len(js), len(src))
	}
	_, css := get(t, ts.URL+strings.Replace(href[1], "js/app.js", "css/site.css", 1))
	if strings.Contains(css, "/*") || strings.Contains(css, "\n") {
		t.Error("site.css is not minified")
	}
}

func TestMinifyJSKeepsMeaning(t *testing.T) {
	for in, want := range map[string]string{
		"const a = b // c\n  + d;":                 "const a=b\n+d;",
		"x = y\n++z":                               "x=y\n++z",
		"if (a) {\n  f(`a  ${ {b: 1}.b }  c`);\n}": "if(a){f(`a  ${ {b: 1}.b }  c`);}",
		"return /\\/\\*x/.test(s) / 2":             "return/\\/\\*x/.test(s)/2",
		"a - -b; c + +d; e+ ++f":                   "a- -b;c+ +d;e+ ++f",
		"const s = 'a // b /* c */';":              "const s='a // b /* c */';",
		"i++\nf()":                                 "i++\nf()",
		"const o = {}\nf()":                        "const o={}\nf()",
	} {
		if got := minifyJS(in); got != want {
			t.Errorf("minifyJS(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestMinifyCSS(t *testing.T) {
	in := "/* c */\n.a :hover, .b > .c {\n  color: red;\n  margin: calc(1px + 2px);\n  content: \"a  /* b */\";\n}\n@media (min-width: 9px) and (orientation: portrait) { .d { x: y } }"
	want := `.a :hover,.b>.c{color:red;margin:calc(1px + 2px);content:"a  /* b */"}@media (min-width:9px) and (orientation:portrait){.d{x:y}}`
	if got := minifyCSS(in); got != want {
		t.Errorf("minifyCSS = %q\nwant         %q", got, want)
	}
}

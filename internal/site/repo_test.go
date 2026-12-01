package site

import (
	"encoding/json"
	"html/template"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"sprime/internal/content"
	"sprime/web"
)

// The page written for one reader that the repository keeps (the real ones are local only): the tests read the
// works, the index and the stages from it.
const ex = "/for/example"

// repoServer serves the content checked into the repository with a finished film (placeholder files) for
// every work, so that what the real pages say and list can be checked whatever is in media/.
func repoServer(t *testing.T) *fixture {
	t.Helper()
	root := filepath.Join("..", "..")
	lib, err := content.Load(filepath.Join(root, "content"), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	m := filepath.Join(dir, "media")
	for _, p := range lib.Site.Projects {
		base := filepath.Dir(p.Film.Clip)
		put(t, filepath.Join(m, base, "film.mp4"), "film")
		put(t, filepath.Join(m, filepath.FromSlash(p.TitleClip)+".mp4"), "title")
		timing := []map[string]any{{"id": "title", "at": 0, "seconds": 3}}
		for i, c := range p.Chapters {
			put(t, filepath.Join(m, filepath.FromSlash(c.Clip)+".mp4"), "clip")
			timing = append(timing, map[string]any{"id": c.ID, "at": 3 + 2*i, "seconds": 2})
		}
		b, _ := json.Marshal(timing)
		put(t, filepath.Join(m, base, "chapters.json"), string(b))
	}
	s, err := New(Options{ContentDir: filepath.Join(root, "content"), MediaDir: m, DataDir: filepath.Join(dir, "data"), WebFS: web.FS})
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(s.Handler())
	t.Cleanup(ts.Close)
	return &fixture{Server: ts, srv: s, data: filepath.Join(dir, "data"), media: m}
}

var stageID = regexp.MustCompile(`<section class="stage" id="([a-z]+)"`)

func stageIDs(body string) []string {
	var out []string
	for _, m := range stageID.FindAllStringSubmatch(body, -1) {
		out = append(out, m[1])
	}
	return out
}

func TestWorksComeInTheDecidedOrderEverywhere(t *testing.T) {
	ts := repoServer(t)
	want := []string{"search", "performer", "venue", "trends", "streemim", "effect"}
	_, page := get(t, ts.URL+ex)
	if got := stageIDs(page); strings.Join(got, ",") != strings.Join(want, ",") {
		t.Errorf("stages of %s = %v, want %v", ex, got, want)
	}
	// the index rows: one list of six, numbered in the page's order
	rows := regexp.MustCompile(`class="work" href="#([a-z]+)"`).FindAllStringSubmatch(page, -1)
	var got []string
	for _, r := range rows {
		got = append(got, r[1])
	}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Errorf("index rows = %v, want %v", got, want)
	}
	if n := strings.Count(page, `<ol class="works">`); n != 1 {
		t.Errorf("the index has %d lists, want one", n)
	}
	mustNotContain(t, ex, page, "index__more", "works--encore", "And three more")
	// the cover's menu and the bar's works switcher list the same six films in the same order
	for _, list := range []string{`(?s)<nav class="pick__list".*?</nav>`, `(?s)<nav class="menu__works".*?</nav>`} {
		var ids []string
		for _, m := range regexp.MustCompile(`href="#([a-z]+)"[^>]*><span`).FindAllStringSubmatch(regexp.MustCompile(list).FindString(page), -1) {
			ids = append(ids, m[1])
		}
		if strings.Join(ids, ",") != strings.Join(want, ",") {
			t.Errorf("%s lists %v, want %v", list, ids, want)
		}
	}
}

// The index: "Six things", one line under it, and each row the work's name over its hook. "Streaming Engine" is the
// name of the work whose id stays streemim, in every place that shows a title.
func TestTheIndexSaysWhatWasDecided(t *testing.T) {
	ts := repoServer(t)
	_, page := get(t, ts.URL+ex)
	mustContain(t, ex, page,
		"<h2>Six things</h2>",
		`<p class="index__lead">`,
		`<span class="work__n">01</span>`, `<span class="work__n">06</span>`,
		`<span class="work__t">Smart Asset Search</span>`,
		`<span class="work__l">I taught an asset library to understand what you mean</span>`,
		`<span class="work__t">Streaming Engine</span>`,
		`<span class="work__l">One engine, every platform, never off air</span>`,
		`<h2 id="streemim-title">Streaming Engine</h2>`, `id="streemim"`,
		`<span class="pick__t">Streaming Engine</span>`, `<span class="menu__t">Streaming Engine</span>`)
	mustNotContain(t, ex, page, `index__line`, "<h2>Three things</h2>", `<span class="work__t">Streemim</span>`)
}

// The page for everyone: his photo, the greeting, the form with LinkedIn and the CV. Nothing else: no works, no index,
// no fit, no short answers, no letter, no bar, no footer.
func TestThePublicPageIsTheGreetingAndTheForm(t *testing.T) {
	ts := repoServer(t)
	_, home := get(t, ts.URL+"/")
	mustContain(t, "/", home,
		`<p class="cover__hello">Hi, I’m</p>`,
		`<span>Stanislav</span></span><span class="vh"> Protasevich</span></h1>`,
		`<p class="cover__display">Software engineer in Vancouver</p>`,
		`action="/contact"`, `name="l" value="en"`, `id="f-name"`, `id="f-email"`, `id="f-message"`,
		"linkedin.com/in/stanprotasevich", `href="/cv.pdf" target="_blank" rel="noopener"`, "portrait-480.avif")
	visible := regexp.MustCompile(`(?s)<script.*?</script>|<style.*?</style>|<[^>]*>`).ReplaceAllString(home, " ")
	for _, not := range []string{"Smart Asset Search", "Ruin Queen", "Six things", "Short answers", "Thirty minutes", "The fit", "Streaming Engine", "Served by one Go binary", "©"} {
		if strings.Contains(visible, not) {
			t.Errorf("/en/ shows %q", not)
		}
	}
	mustNotContain(t, "/", home, `data-stage`, `id="work"`, `class="bar"`, `class="foot"`, `id="answers"`, `id="letter"`, "VideoObject", "FAQPage")
}

// The pages written for one reader have no footer either: no copyright line, no "Served by one Go binary".
func TestNoFooter(t *testing.T) {
	ts := repoServer(t)
	for _, path := range []string{"/", ex} {
		_, page := get(t, ts.URL+path)
		mustNotContain(t, path, page, "<footer", "Served by one Go binary", "©")
	}
}

// Every link to the CV opens the PDF in a new tab, and says so to a screen reader.
func TestCVLinksOpenInANewTab(t *testing.T) {
	ts := repoServer(t)
	for _, path := range []string{"/", ex} {
		_, page := get(t, ts.URL+path)
		links := regexp.MustCompile(`<a [^>]*href="/cv\.pdf"[^>]*>.*?</a>`).FindAllString(page, -1)
		if len(links) == 0 {
			t.Errorf("%s has no CV link", path)
		}
		for _, l := range links {
			if !strings.Contains(l, `target="_blank"`) || !strings.Contains(l, `rel="noopener"`) || !strings.Contains(l, "(PDF, opens in a new tab)") {
				t.Errorf("%s: %s", path, l)
			}
		}
	}
}

// The real company pages are local only; when one is there, what was decided for it is checked too.
func eyeline(t *testing.T, ts *fixture) string {
	t.Helper()
	if _, err := os.Stat(filepath.Join("..", "..", "content", "en", "profiles", "eyeline.json")); err != nil {
		t.Skip("content/en/profiles/eyeline.json is not here (it is not in the repository)")
	}
	_, eye := get(t, ts.URL+"/for/eyeline")
	return eye
}

// The words of these pages are the copywriter's; what is checked here is their shape.
func TestTheEyelinePage(t *testing.T) {
	ts := repoServer(t)
	eye := eyeline(t, ts)
	mustContain(t, "/for/eyeline", eye, `<p class="cover__role">Here for `, `id="fit"`, `class="fit__bring"`, `id="letter"`, `class="letter__salutation"`)
	mustNotContain(t, "/for/eyeline", eye, "cover__facts")
	bring := eye[strings.Index(eye, `class="fit__bring"`):]
	bring = bring[:strings.Index(bring, "</ol>")]
	if n := strings.Count(bring, "<li>"); n < 3 || n > 5 {
		t.Errorf("the fit has %d statements", n)
	}
	body := eye[strings.Index(eye, `class="letter__body"`):]
	body = body[:strings.Index(body, "</section>")]
	if !strings.Contains(body, `<p class="letter__signature">Stanislav Protasevich</p>`) {
		t.Error("the signature is in the letter's text column")
	}
}

// The title and the description of the page for everyone are the ones in seo, in every place that carries them, and
// its structured data and llms.txt list no work: no films, no questions and answers in the JSON-LD, no work links.
func TestTheDescriptionEverywhere(t *testing.T) {
	ts := repoServer(t)
	seo := ts.srv.Library().Site.SEO
	d := template.HTMLEscapeString(seo.Description)
	_, home := get(t, ts.URL+"/")
	mustContain(t, "/", home,
		"<title>"+template.HTMLEscapeString(seo.Title)+"</title>",
		`<meta name="description" content="`+d+`">`,
		`<meta property="og:description" content="`+d+`">`,
		`<meta name="twitter:description" content="`+d+`">`)
	m := regexp.MustCompile(`(?s)<script type="application/ld\+json">(.*?)</script>`).FindStringSubmatch(home)
	ld := strings.NewReplacer("&#34;", `"`, "&#39;", "'", "&amp;", "&").Replace(m[1])
	if !strings.Contains(ld, `"@type":"Person"`) || !strings.Contains(ld, `"@type":"ProfilePage"`) {
		t.Error("the structured data has the Person and the ProfilePage")
	}
	for _, not := range []string{"VideoObject", "FAQPage", "/for/", "#search", "-film"} {
		if strings.Contains(ld, not) {
			t.Errorf("the structured data of / names %q", not)
		}
	}
	_, llms := get(t, ts.URL+"/llms.txt")
	mustContain(t, "llms.txt", llms, "> "+seo.Description, "https://stanislavprotasevich.com/\n")
	mustNotContain(t, "llms.txt", llms, "## Work", "## Limits", "/#", "/for/")
}

func TestNoBannedWordsAnywhereOnThePages(t *testing.T) {
	ts := repoServer(t)
	for _, path := range []string{"/", ex, "/llms.txt"} {
		_, body := get(t, ts.URL+path)
		visible := regexp.MustCompile(`(?s)<script.*?</script>|<style.*?</style>|<[^>]*>`).ReplaceAllString(body, " ")
		for _, bad := range []string{"crew", "director", "department", "outside work", "my company", "SINGEN"} {
			if strings.Contains(strings.ToLower(visible), strings.ToLower(bad)) {
				i := strings.Index(strings.ToLower(visible), strings.ToLower(bad))
				t.Errorf("%s says %q: …%s…", path, bad, strings.TrimSpace(visible[max(0, i-40):min(len(visible), i+40)]))
			}
		}
	}
}

// The stage keeps the work's name and leaves the line under it to the film's chapters: no running-time meta and no fixed
// intro on screen (the intro stays in the chapter list for readers and search engines), one polite live region. The
// replay control is one of the film's own controls, beside the sound; nothing sits above the heading.
// The contact slide has no email row, and its direct ways have no icons.
func TestStageWordsAndContactWays(t *testing.T) {
	ts := repoServer(t)
	_, page := get(t, ts.URL+ex)
	mustNotContain(t, ex, page, "Film, ", "stage__time", "@gmail.com", "mailto:", "Email</small>", "stage__tools", "stage__play", "stage__kicker", "stage__hook")
	mustContain(t, ex, page,
		`<p class="stage__no" data-no aria-hidden="true"></p>`,
		`<p class="stage__sentence" data-sentence aria-hidden="true"></p>`,
		`<p class="vh" data-say aria-live="polite"></p>`,
		`<div class="screen__tools"><button class="ctl ctl--replay" type="button" data-replay hidden aria-label="Replay film">Replay</button><button class="ctl" type="button" data-sound hidden>Sound on</button></div>`,
		`class="answers"`)
	// The direct ways have no icons (the owner, 2026-12-01): a label above the value, LinkedIn and the CV (the phone only
	// with SITE_PHONE set).
	ways := page[strings.Index(page, `<ul class="contact__ways">`):]
	ways = ways[:strings.Index(ways, "</ul>")]
	if strings.Contains(ways, "<svg") || strings.Count(ways, "<small>") != 2 {
		t.Errorf("%s: the direct ways are two rows without icons: %s", ex, ways)
	}
	// each stage's intro is the caption of its title in the chapter list
	if !regexp.MustCompile(`<h2 id="search-title">[^<]+</h2>\s*<p>.+?</p>`).MatchString(page) {
		t.Error("the intro of a stage is no longer in its chapter list")
	}
}

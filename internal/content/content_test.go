package content

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const siteJSON = `{
  "person": {"name": "Test Person", "timezone": "UTC", "portrait": "img/p.jpg"},
  "seo": {"title": "Test Person, engineer", "description": "A short description.", "about": "Test Person is an engineer.", "jobTitle": "Engineer", "knowsAbout": ["Things"], "published": "2026-11-30", "created": "2026-11-30", "qa": [{"q": "Who is Test Person?", "a": "Test Person is an engineer."}]},
  "cover": {"display": "and I am building", "lead": "Lead."},
  "index": {"heading": "Three things", "fallbackHeading": "The work", "lead": "Lead line"},
  "projects": [{
    "id": "venue", "nav": "Venue", "title": "Venue", "indexTitle": "A hall", "indexLine": "Line", "intro": "Intro.", "summary": "Summary.",
    "titleClip": "venue/title", "film": {"clip": "venue/film", "published": "2026-11-30"},
    "facts": [{"label": "A", "value": "a"}, {"label": "B", "value": "b"}, {"label": "C", "value": "c"}],
    "chapters": [
      {"id": "hall", "label": "Hall", "caption": "Caption.", "clip": "venue/hall"},
      {"id": "pair", "label": "Pair", "caption": "Caption.", "clip": "venue/pair"},
      {"id": "map", "label": "Map", "caption": "Caption.", "clip": "venue/map"},
      {"id": "takes", "label": "Takes", "caption": "Caption.", "clip": "venue/takes"}
    ]
  }],
  "answers": {"heading": "Short answers", "rows": [{"q": "Q?", "a": "A"}]},
  "contact": {"heading": "Contact", "line": "Line."}
}`

const defaultProfile = `{"slug": "default", "hero": {"greeting": "I am", "ctaPrimary": "Go", "ctaSecondary": "CV"}}`

func write(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

// fixture writes a minimal valid content tree and returns (contentDir, mediaDir).
func fixture(t *testing.T) (string, string) {
	t.Helper()
	dir := t.TempDir()
	c, m := filepath.Join(dir, "content"), filepath.Join(dir, "media")
	write(t, filepath.Join(c, "en", "site.json"), siteJSON)
	write(t, filepath.Join(c, "en", "profiles", "default.json"), defaultProfile)
	if err := os.MkdirAll(m, 0o755); err != nil {
		t.Fatal(err)
	}
	return c, m
}

func TestLoadResolvesMedia(t *testing.T) {
	c, m := fixture(t)
	write(t, filepath.Join(m, "venue", "hall.mp4"), "x")
	write(t, filepath.Join(m, "venue", "hall.jpg"), "x")
	write(t, filepath.Join(m, "venue", "hall.v.mp4"), "x")
	write(t, filepath.Join(m, "venue", "pair.v.mp4"), "x")

	lib, err := Load(c, m)
	if err != nil {
		t.Fatal(err)
	}
	ch := lib.Site.Projects[0].Chapters
	hall := ch[0]
	// Every address carries the file's version, so that it can be kept for long.
	bare := func(u string) string {
		if !strings.Contains(u, "?v=") {
			t.Errorf("%s has no version", u)
		}
		u, _, _ = strings.Cut(u, "?")
		return u
	}
	if !hall.Ready() || hall.Main.Wide == nil || bare(hall.Main.Wide.MP4) != "/media/venue/hall.mp4" || bare(hall.Main.Wide.Poster) != "/media/venue/hall.jpg" {
		t.Errorf("a clip with a video and an image should be ready with a poster, got %+v", hall.Main.Wide)
	}
	if hall.Main.Tall == nil || bare(hall.Main.Tall.MP4) != "/media/venue/hall.v.mp4" {
		t.Errorf("name.v.mp4 should be picked up as the tall cut, got %+v", hall.Main.Tall)
	}
	if hall.Heading != "Hall" {
		t.Errorf("a chapter's heading defaults to its label, got %q", hall.Heading)
	}
	if !ch[1].Ready() || ch[1].Main.Wide != nil {
		t.Error("one cut is enough for a clip to be ready")
	}
	if ch[2].Ready() {
		t.Error("a chapter without its clip is not ready")
	}
	want := []string{"venue: venue/film", "venue: venue/title", "venue/map: venue/map", "venue/takes: venue/takes"}
	got := lib.Missing()
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("Missing() = %v, want %v", got, want)
	}
}

// A work is shown only when its film is delivered whole: film, chapters.json, title and every clip.
func TestAWorkIsFinishedOnlyWhenEveryPieceIsThere(t *testing.T) {
	c, m := fixture(t)
	finished := func() bool {
		lib, err := Load(c, m)
		if err != nil {
			t.Fatal(err)
		}
		return lib.Site.Projects[0].Finished()
	}
	for _, f := range []string{"film.mp4", "title.mp4", "hall.mp4", "pair.mp4", "map.mp4"} {
		write(t, filepath.Join(m, "venue", f), "x")
	}
	if finished() {
		t.Error("a work with a chapter missing must not be finished")
	}
	write(t, filepath.Join(m, "venue", "takes.mp4"), "x")
	if finished() {
		t.Error("a work without chapters.json must not be finished")
	}
	write(t, filepath.Join(m, "venue", "chapters.json"), `[{"id":"title","at":0,"seconds":2},{"id":"hall","at":2,"seconds":2},{"id":"pair","at":4,"seconds":2},{"id":"map","at":6,"seconds":2},{"id":"takes","at":8,"seconds":2}]`)
	if !finished() {
		t.Error("with every piece in place the work is finished")
	}
}

func TestProfileHidesProjectsAndChapters(t *testing.T) {
	p := &Profile{Hide: []string{"streemim", "venue/crew"}}
	for _, c := range []struct {
		project, chapter string
		want             bool
	}{
		{"streemim", "", true}, {"streemim", "control", true}, {"venue", "", false}, {"venue", "crew", true}, {"venue", "spec", false},
	} {
		if got := p.Hidden(c.project, c.chapter); got != c.want {
			t.Errorf("Hidden(%q, %q) = %v, want %v", c.project, c.chapter, got, c.want)
		}
	}
}

func TestLoadReportsEveryProblemAtOnce(t *testing.T) {
	c, m := fixture(t)
	bad := strings.NewReplacer(
		`"clip": "venue/takes"`, `"clip": "../secrets"`,
	).Replace(siteJSON)
	write(t, filepath.Join(c, "en", "site.json"), bad)
	write(t, filepath.Join(c, "en", "profiles", "acme.json"),
		`{"slug": "other", "hero": {"greeting": "Hi", "ctaPrimary": "Go.", "ctaSecondary": "CV"}, "hide": ["ghost"]}`)

	_, err := Load(c, m)
	if err == nil {
		t.Fatal("expected problems")
	}
	for _, want := range []string{"must match the file name", `unknown project or chapter "ghost"`, `chapter "takes": clip must be a media base name`, `hero.ctaPrimary "Go." must not end with a full stop`} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("error should mention %q, got:\n%v", want, err)
		}
	}
}

func TestLoadChecksThePersonAndTheButtons(t *testing.T) {
	c, m := fixture(t)
	bad := strings.NewReplacer(
		`"timezone": "UTC"`, `"timezone": "Mars/Olympus", "linkedin": "linkedin.com/in/x", "cv": "files/missing.pdf"`,
		`"id": "venue", "nav"`, `"id": "contact", "nav"`,
	).Replace(siteJSON)
	write(t, filepath.Join(c, "en", "site.json"), bad)
	write(t, filepath.Join(c, "en", "profiles", "acme.json"),
		`{"slug": "acme", "hero": {"greeting": "Hi", "ctaPrimary": "", "ctaSecondary": "CV", "ctaPrimaryTo": "nowhere"}}`)

	_, err := Load(c, m)
	if err == nil {
		t.Fatal("expected problems")
	}
	for _, want := range []string{"person.cv", "not a known time zone", "person.linkedin must start with https://", "taken by a fixed section", "button texts", `ctaPrimaryTo "nowhere"`} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("error should mention %q, got:\n%v", want, err)
		}
	}
}

func TestProfilesOtherThanDefaultAreNeverIndexed(t *testing.T) {
	c, m := fixture(t)
	write(t, filepath.Join(c, "en", "profiles", "acme.json"), strings.Replace(defaultProfile, `"default"`, `"acme"`, 1))
	lib, err := Load(c, m)
	if err != nil {
		t.Fatal(err)
	}
	if !lib.Profile("acme").NoIndex || lib.Profile(DefaultSlug).NoIndex {
		t.Error("a page written for one reader is always noindex; the page for everyone is not")
	}
}

func TestLoadRejectsUnknownFields(t *testing.T) {
	c, m := fixture(t)
	write(t, filepath.Join(c, "en", "profiles", "default.json"),
		`{"slug": "default", "hero": {"greeting": "Hi", "ctaPrimery": "typo"}}`)
	if _, err := Load(c, m); err == nil || !strings.Contains(err.Error(), "ctaPrimery") {
		t.Fatalf("a misspelled field should be reported, got %v", err)
	}
}

func TestLoadNeedsDefaultProfile(t *testing.T) {
	c, m := fixture(t)
	if err := os.Remove(filepath.Join(c, "en", "profiles", "default.json")); err != nil {
		t.Fatal(err)
	}
	if _, err := Load(c, m); err == nil || !strings.Contains(err.Error(), "default.json is missing") {
		t.Fatalf("want a missing default profile error, got %v", err)
	}
}

// The content checked into the repository must always load.
func TestRepositoryContentLoads(t *testing.T) {
	root := filepath.Join("..", "..")
	lib, err := Load(filepath.Join(root, "content"), filepath.Join(root, "media"))
	if err != nil {
		t.Fatal(err)
	}
	if lib.Profile(DefaultSlug) == nil {
		t.Fatal("no default profile")
	}
}

func TestHeadingsNeverEndWithAFullStop(t *testing.T) {
	c, m := fixture(t)
	bad := strings.NewReplacer(
		`"title": "Venue"`, `"title": "Venue."`,
		`"heading": "Three things"`, `"heading": "Three things."`,
		`"label": "Hall"`, `"label": "Hall."`,
	).Replace(siteJSON)
	write(t, filepath.Join(c, "en", "site.json"), bad)
	_, err := Load(c, m)
	if err == nil {
		t.Fatal("expected problems")
	}
	for _, want := range []string{`title "Venue." must not end with a full stop`, `index.heading "Three things." must not end`, `label "Hall." must not end`} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("error should mention %q, got:\n%v", want, err)
		}
	}
}

func TestChaptersAndRunningTimeComeFromChaptersJSON(t *testing.T) {
	c, m := fixture(t)
	write(t, filepath.Join(m, "venue", "chapters.json"), `[{"id":"title","at":0,"seconds":2,"loopFrom":1.5},{"id":"hall","at":1,"seconds":7,"loopFrom":4},{"id":"pair","at":8,"seconds":4},{"id":"map","at":12,"seconds":8},{"id":"takes","at":20,"seconds":10}]`)
	lib, err := Load(c, m)
	if err != nil {
		t.Fatal(err)
	}
	p := lib.Site.Projects[0]
	if p.Film.Seconds != 30 || p.Length() != 30 {
		t.Errorf("running time = %v, want 30", p.Film.Seconds)
	}
	if p.TitleSeconds != 2 || p.Chapters[0].Seconds != 7 || p.Chapters[3].Seconds != 10 || !p.Film.Timed {
		t.Errorf("seconds: title %v, hall %v, takes %v", p.TitleSeconds, p.Chapters[0].Seconds, p.Chapters[3].Seconds)
	}
	if p.Chapters[1].At != 8 || p.Chapters[3].At != 20 {
		t.Errorf("chapter starts = %v, %v", p.Chapters[1].At, p.Chapters[3].At)
	}

	write(t, filepath.Join(m, "venue", "chapters.json"), `[{"id":"hall","at":5,"seconds":1},{"id":"pair","at":2,"seconds":1},{"id":"map","at":12,"seconds":1}]`)
	_, err = Load(c, m)
	if err == nil || !strings.Contains(err.Error(), "not after the one before it") {
		t.Fatalf("want an ordering problem, got %v", err)
	}
	write(t, filepath.Join(m, "venue", "chapters.json"), `[{"id":"hall","at":1,"seconds":1}]`)
	_, err = Load(c, m)
	if err == nil || !strings.Contains(err.Error(), "venue/chapters.json has no entry for: pair, map, takes") {
		t.Fatalf("want every missing chapter named, got %v", err)
	}
	// The film brings chapters that site.json does not list (new films with new ids): both sides are named, all of them.
	write(t, filepath.Join(m, "venue", "chapters.json"), `[{"id":"title","at":0,"seconds":1},{"id":"hall","at":1,"seconds":1},{"id":"pair","at":2,"seconds":1},{"id":"map","at":3,"seconds":1},{"id":"new1","at":4,"seconds":1},{"id":"new2","at":5,"seconds":1}]`)
	_, err = Load(c, m)
	if err == nil || !strings.Contains(err.Error(), "has no entry for: takes") || !strings.Contains(err.Error(), "does not list for venue: new1, new2") {
		t.Fatalf("want the missing and the unlisted chapters named together, got %v", err)
	}
	// The order in site.json follows the film.
	write(t, filepath.Join(m, "venue", "chapters.json"), `[{"id":"hall","at":1,"seconds":1},{"id":"map","at":2,"seconds":1},{"id":"pair","at":3,"seconds":1},{"id":"takes","at":4,"seconds":1}]`)
	_, err = Load(c, m)
	if err == nil || !strings.Contains(err.Error(), `"map" is listed after "pair" in site.json but starts at 2.00`) {
		t.Fatalf("want a chapter order problem, got %v", err)
	}
	// Nothing loops any more: a chapters.json that still carries loopFrom (even a nonsensical one) is read, and the field ignored.
	write(t, filepath.Join(m, "venue", "chapters.json"), `[{"id":"hall","at":1,"seconds":1,"loopFrom":3},{"id":"pair","at":2,"seconds":1,"loopFrom":-1},{"id":"map","at":3,"seconds":1},{"id":"takes","at":4,"seconds":1}]`)
	if _, err = Load(c, m); err != nil {
		t.Fatalf("a leftover loopFrom must be ignored, got %v", err)
	}
}

func TestStraightQuotesAreRejected(t *testing.T) {
	c, m := fixture(t)
	write(t, filepath.Join(c, "en", "site.json"), strings.Replace(siteJSON, `"lead": "Lead."`, `"lead": "I'm here, and \"this\" is it."`, 1))
	_, err := Load(c, m)
	if err == nil || !strings.Contains(err.Error(), "straight quote or apostrophe") {
		t.Fatalf("want a typography problem, got %v", err)
	}
}

// Copy rules the owner set for the arena: no crew, director, department or staging; and the repository's own
// llms.txt sentences are in third person.
func TestRepositoryCopyRules(t *testing.T) {
	root := filepath.Join("..", "..")
	lib, err := Load(filepath.Join(root, "content"), filepath.Join(root, "media"))
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range lib.Site.Projects {
		if p.ID != "venue" {
			continue
		}
		words := []string{p.Title, p.IndexTitle, p.IndexLine, p.Intro, p.Limit, p.Summary}
		for _, c := range p.Chapters {
			words = append(words, c.Label, c.Heading, c.Caption)
		}
		for _, f := range p.Facts {
			words = append(words, f.Label, f.Value)
		}
		for _, w := range words {
			for _, bad := range []string{"crew", "director", "department", "staged"} {
				if strings.Contains(strings.ToLower(w), bad) {
					t.Errorf("venue copy must not say %q: %q", bad, w)
				}
			}
		}
	}
	for _, p := range lib.Site.Projects {
		if firstPerson.MatchString(p.Summary) || firstPerson.MatchString(p.LlmsLimit()) {
			t.Errorf("%s: summary and limit for llms.txt must be third person", p.ID)
		}
	}
	// The short answers: six rows, the status row private, the contact row longer on private pages.
	if n := len(lib.Site.Answers.Rows); n != 6 {
		t.Errorf("want six short answers, have %d", n)
	}
	if n := len(lib.Site.Answers.Visible(true)); n != 5 {
		t.Errorf("the public page shows %d answers, want 5", n)
	}
	if got := lib.Site.Answers.Visible(false)[5].A; !strings.Contains(got, "phone") {
		t.Errorf("private contact answer = %q", got)
	}
}

// Each language is a folder; the default language must be there, and the others are found beside it.
func TestLanguagesAreFolders(t *testing.T) {
	c, m := fixture(t)
	write(t, filepath.Join(c, "fr", "site.json"), siteJSON)
	write(t, filepath.Join(c, "fr", "profiles", "default.json"), defaultProfile)
	lib, err := Load(c, m)
	if err != nil {
		t.Fatal(err)
	}
	if got := lib.Languages(); len(got) != 2 || got[0] != "en" || got[1] != "fr" {
		t.Errorf("languages = %v, want [en fr]", got)
	}
	if lib.Lang != DefaultLang || lib.In("fr") == nil || lib.In("fr").Lang != "fr" || lib.In("de") != nil {
		t.Error("In finds each language and nothing else")
	}
	if err := os.RemoveAll(filepath.Join(c, "en")); err != nil {
		t.Fatal(err)
	}
	if _, err := Load(c, m); err == nil || !strings.Contains(err.Error(), "en/site.json is missing") {
		t.Errorf("without the default language: %v", err)
	}
}

// The email address and the phone number are never in the content: site.json may not hold them, and the
// server puts them on the person from the environment.
func TestEmailAndPhoneAreNotContent(t *testing.T) {
	c, m := fixture(t)
	write(t, filepath.Join(c, "en", "site.json"), strings.Replace(siteJSON, `"timezone": "UTC"`, `"timezone": "UTC", "email": "a@b.co"`, 1))
	if _, err := Load(c, m); err == nil || !strings.Contains(err.Error(), "email") {
		t.Errorf("an email address in site.json must be refused, got %v", err)
	}
	write(t, filepath.Join(c, "en", "site.json"), siteJSON)
	lib, err := Load(c, m)
	if err != nil {
		t.Fatal(err)
	}
	lib.SetContact("a@b.co", "+1 555 0100")
	if p := lib.In("en").Site.Person; p.Email != "a@b.co" || p.Phone != "+1 555 0100" {
		t.Errorf("SetContact: %+v", p)
	}
}

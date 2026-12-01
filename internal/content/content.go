// Package content loads and validates everything the site says.
//
// Copy lives in JSON files so that a new employer page is a new file, not a
// code change. Each language has its own folder, named by its code: content/en/site.json
// holds what is true for every reader, and content/en/profiles/<slug>.json holds what is
// addressed to one of them. Files shared by every language (the CV) stay at content/files/.
package content

import (
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"sort"
	"strings"
	"time"
)

// DefaultSlug is the profile served at "/<lang>/".
const DefaultSlug = "default"

// DefaultLang is the language "/" sends a visitor to, and the x-default of the alternates.
const DefaultLang = "en"

// ExampleSlug is the profile kept in the repository in place of the real ones (which are not):
// the site and its tests run from it when no real profile is there.
const ExampleSlug = "example"

var langRE = regexp.MustCompile(`^[a-z]{2}(-[a-z]{2})?$`)

type Person struct {
	Name        string `json:"name"`
	City        string `json:"city"`
	Country     string `json:"country"`
	CountryCode string `json:"countryCode"` // ISO 3166-1 alpha-2, for the structured data: "CA"
	Timezone    string `json:"timezone"`
	// The email address and the phone number are not in the content (it is published): the server
	// takes them from SITE_EMAIL and SITE_PHONE when it starts. Without them those rows are left out.
	Email    string `json:"-"`
	Phone    string `json:"-"`
	LinkedIn string `json:"linkedin"`
	Code     string `json:"code,omitempty"` // a link to readable code, if there is one to show
	Portrait string `json:"portrait"`
	CV       string `json:"cv"`
}

type Fact struct {
	Label string `json:"label"`
	Value string `json:"value"`
}

// Variant is one cut of a piece of media, as the browser will ask for it.
type Variant struct {
	MP4    string `json:"mp4,omitempty"`
	WebM   string `json:"webm,omitempty"`
	Still  string `json:"still,omitempty"`  // an image shown instead of a video
	Poster string `json:"poster,omitempty"` // the clip's rest frame, shown while the video loads
	First  string `json:"first,omitempty"`  // the clip's first frame ("name.first.jpg"), held while a title clip loads; chapters use the rest frame before them
	// The poster again as WebP ("name.webp"), and at half its size ("name.half.webp") for a screen that needs no more,
	// and 480 wide ("name.480.webp") for the index's thumbnails on a phone.
	PosterWebP  string `json:"posterWebp,omitempty"`
	PosterHalf  string `json:"posterHalf,omitempty"`
	PosterSmall string `json:"posterSmall,omitempty"`
}

func (v *Variant) ok() bool { return v != nil && (v.MP4 != "" || v.WebM != "" || v.Still != "") }

// Source is a piece of media in up to two cuts: wide (16:9, "name.mp4") for
// landscape screens and tall (9:16, "name.v.mp4") for a phone held upright.
// Either one is enough; the page fits the cut it has into the screen it gets.
type Source struct {
	Base string   `json:"base"`
	Wide *Variant `json:"wide,omitempty"`
	Tall *Variant `json:"tall,omitempty"`
	OK   bool     `json:"ok"`
}

// Chapter is one rest of a work's film: the page shows its clip, which begins on the frame the
// chapter before it ends on and ends on this chapter's rest.
type Chapter struct {
	ID      string  `json:"id"`                // also the clip's name: media/<work>/<id>.mp4
	Label   string  `json:"label"`             // its name on the ruler
	Heading string  `json:"heading,omitempty"` // the big line while it is on; the label if empty
	Caption string  `json:"caption"`           // the one sentence under the heading
	Shot    string  `json:"shot,omitempty"`    // what the clip shows; for the shot list in draft mode
	Clip    string  `json:"clip"`              // media base name, e.g. "venue/console"
	At      float64 `json:"-"`                 // where it starts in the film, in seconds; read from chapters.json beside the film
	Seconds float64 `json:"-"`                 // how long its clip is, in seconds; from chapters.json

	Main *Source `json:"main,omitempty"` // resolved by the loader
}

// Ready reports whether the chapter's clip is in place.
func (c Chapter) Ready() bool { return c.Main != nil && c.Main.OK }

// Film is the whole work in one file, with its music. Its chapters name the
// second at which each begins.
type Film struct {
	Clip      string  `json:"clip"`
	Published string  `json:"published"` // YYYY-MM-DD, a fixed date: the film's uploadDate in the structured data
	Seconds   float64 `json:"-"`         // running time; read from chapters.json beside the film
	Timed     bool    `json:"-"`         // chapters.json was found and read
	Src       *Source `json:"-"`         // resolved by the loader
}

// Project is one work: a stage the visitor scrolls through, with a last state
// that says how it is built.
type Project struct {
	ID           string    `json:"id"`
	Nav          string    `json:"nav"` // short name, for the page's own use
	Title        string    `json:"title"`
	IndexTitle   string    `json:"indexTitle"` // what the index calls it
	TitleLabel   string    `json:"titleLabel"` // the name of the film's opening chapter in the chapter row
	IndexLine    string    `json:"indexLine"`
	Intro        string    `json:"intro"`     // said on the stage's title state
	TitleClip    string    `json:"titleClip"` // plays while the stage shows its title
	Film         *Film     `json:"film"`
	Chapters     []Chapter `json:"chapters"`
	Facts        []Fact    `json:"facts"` // how it is built
	Limit        string    `json:"limit,omitempty"`
	LimitThird   string    `json:"limitThird,omitempty"` // the limit in third person, for llms.txt, when Limit speaks as "I"
	TitleSeconds float64   `json:"-"`                    // how long the title clip is, from the entry "title" in chapters.json
	Summary      string    `json:"summary"`              // two plain sentences in third person, for the film's description and llms.txt

	TitleSrc *Source `json:"-"` // resolved by the loader
}

// Contact is the last section: a line, a form, and the direct ways to write.
type Contact struct {
	Heading string `json:"heading"`
	Line    string `json:"line"`
	Prompt  string `json:"prompt,omitempty"` // placeholder inside the message box
	Send    string `json:"send,omitempty"`   // text on the button
	Sent    string `json:"sent,omitempty"`   // shown once a message has gone; "{name}" is the sender's first name
	Failed  string `json:"failed,omitempty"` // shown when it did not go; what was typed stays in the fields
}

// Index is the second slide: what the presenter is about to show.
type Index struct {
	Heading         string `json:"heading"`
	FallbackHeading string `json:"fallbackHeading"` // when the page does not show every work ("Six things" would not be true)
	Lead            string `json:"lead"`            // the first line under the heading, in the text colour
}

// Cover is the first slide's text that is the same for every reader.
type Cover struct {
	Display string `json:"display"` // the line under the giant word: "I’m building something special"
	Lead    string `json:"lead"`
}

// Answer is one row of the short answers.
type Answer struct {
	Q        string `json:"q"`
	A        string `json:"a"`
	Private  bool   `json:"private,omitempty"`  // shown only on the pages written for one reader, never at /
	PrivateA string `json:"privateA,omitempty"` // what those pages say instead of A
}

// Visible is the short answers one page shows: the public page leaves out the private rows, and a
// page written for one reader says PrivateA where a row has one.
func (a Answers) Visible(public bool) []Answer {
	var out []Answer
	for _, r := range a.Rows {
		if public && r.Private {
			continue
		}
		if !public && r.PrivateA != "" {
			r.A = r.PrivateA
		}
		out = append(out, r)
	}
	return out
}

// LlmsLimit is the work's "Where it stops" sentence as llms.txt tells it: in third person.
func (p Project) LlmsLimit() string {
	if p.LimitThird != "" {
		return p.LimitThird
	}
	return p.Limit
}

type Answers struct {
	Heading string   `json:"heading"`
	Rows    []Answer `json:"rows"`
}

// SEO is what search and answer engines are told about the page at "/".
type SEO struct {
	Title       string   `json:"title"`       // the page title, 60 characters at most
	Description string   `json:"description"` // the meta description, 155 characters at most
	About       string   `json:"about"`       // who he is, in plain third person
	JobTitle    string   `json:"jobTitle"`
	KnowsAbout  []string `json:"knowsAbout"`
	Published   string   `json:"published"` // YYYY-MM-DD, when the page was last changed
	Created     string   `json:"created"`   // YYYY-MM-DD, when the page was first made
	QA          []Answer `json:"qa"`        // questions and answers for llms.txt, in third person, each answer naming its subject
}

type Site struct {
	Person   Person    `json:"person"`
	SEO      SEO       `json:"seo"`
	Cover    Cover     `json:"cover"`
	Index    Index     `json:"index"`
	Projects []Project `json:"projects"`
	Answers  Answers   `json:"answers"`
	Contact  Contact   `json:"contact"`
}

// Hero is the cover's small greeting over the giant word, and its two buttons.
type Hero struct {
	Greeting     string `json:"greeting"` // "Hello,"
	CTAPrimary   string `json:"ctaPrimary"`
	CTAPrimaryTo string `json:"ctaPrimaryTo,omitempty"` // id of the section the main button opens
	CTASecondary string `json:"ctaSecondary"`
	Display      string `json:"display,omitempty"` // the cover's line under the giant word, on the page for everyone
}

// Fit is the slide that says what the posting asks and what he has: two short lists and a closing sentence.
type Fit struct {
	Heading      string   `json:"heading"`
	LackHeading  string   `json:"lackHeading"`
	Lack         []string `json:"lack"`
	BringHeading string   `json:"bringHeading"`
	Bring        []string `json:"bring"`
	Close        string   `json:"close"`
}

type Letter struct {
	Heading    string   `json:"heading"`
	Salutation string   `json:"salutation"`
	Paragraphs []string `json:"paragraphs"`
	Signature  string   `json:"signature"`
}

// Profile is the part of the page written for one reader.
type Profile struct {
	Slug      string  `json:"slug"`
	Company   string  `json:"company,omitempty"` // the giant word of the cover; his name when empty
	Role      string  `json:"role,omitempty"`
	NoIndex   bool    `json:"noindex,omitempty"`
	ShowPhone bool    `json:"showPhone,omitempty"`
	Hero      Hero    `json:"hero"`
	Fit       *Fit    `json:"fit,omitempty"`
	Letter    *Letter `json:"letter,omitempty"`
	// ContactLine replaces the site's contact line for this reader, for things
	// only an employer needs to know (work status, for example).
	ContactLine string   `json:"contactLine,omitempty"`
	Hide        []string `json:"hide,omitempty"` // project ids, or "project/chapter", left out for this reader
}

// Hidden reports whether a project (chapter == "") or one of its chapters is
// left out for this reader.
func (p *Profile) Hidden(project, chapter string) bool {
	for _, h := range p.Hide {
		if h == project || (chapter != "" && h == project+"/"+chapter) {
			return true
		}
	}
	return false
}

// Library is everything loaded from disk for one language. The one Load returns is the default
// language's; In finds the others.
type Library struct {
	Lang     string
	Site     *Site
	Profiles map[string]*Profile
	langs    map[string]*Library // every language, this one included
}

// In returns the content in a language, or nil.
func (l *Library) In(lang string) *Library {
	if l.langs == nil {
		if lang == l.Lang {
			return l
		}
		return nil
	}
	return l.langs[lang]
}

// Languages lists the language codes, the default first and the rest in order.
func (l *Library) Languages() []string {
	out := []string{}
	for k := range l.langs {
		if k != DefaultLang {
			out = append(out, k)
		}
	}
	sort.Strings(out)
	return append([]string{DefaultLang}, out...)
}

// SetContact puts the address and the phone number (from the environment, never from the content)
// on the person, in every language.
func (l *Library) SetContact(email, phone string) {
	for _, x := range l.langs {
		x.Site.Person.Email, x.Site.Person.Phone = email, phone
	}
}

// Profile returns the profile for a slug, or nil.
func (l *Library) Profile(slug string) *Profile { return l.Profiles[slug] }

// Slugs returns profile slugs in a stable order.
func (l *Library) Slugs() []string {
	out := make([]string, 0, len(l.Profiles))
	for s := range l.Profiles {
		out = append(out, s)
	}
	sort.Strings(out)
	return out
}

// sections are the fixed parts of the page, by element id.
var sections = map[string]bool{"work": true, "fit": true, "answers": true, "letter": true, "contact": true}

// firstPerson finds the words of a text that speaks as "I".
var firstPerson = regexp.MustCompile(`(^|[^A-Za-z’])(I|I’m|I’ve|I’ll|I’d|my|me|mine)([^A-Za-z]|$)`)

var (
	slugRE = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,47}$`)
	baseRE = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,47}(/[a-z0-9][a-z0-9_-]{0,47}){0,2}$`)
)

// Load reads every language folder of contentDir (content/en, ...) and resolves media against
// mediaDir. All problems are reported at once so a bad edit is fixed in one pass. It returns the
// default language's library.
func Load(contentDir, mediaDir string) (*Library, error) {
	entries, err := os.ReadDir(contentDir)
	if err != nil {
		return nil, err
	}
	langs := map[string]*Library{}
	var problems []string
	for _, e := range entries {
		if !e.IsDir() || !langRE.MatchString(e.Name()) || !fileExists(filepath.Join(contentDir, e.Name(), "site.json")) {
			continue
		}
		lib, err := loadLang(contentDir, e.Name(), mediaDir)
		if err != nil {
			for _, m := range strings.Split(strings.TrimPrefix(err.Error(), "content problems:\n  - "), "\n  - ") {
				problems = append(problems, e.Name()+"/"+m)
			}
			continue
		}
		langs[e.Name()] = lib
	}
	if len(problems) > 0 {
		return nil, errors.New("content problems:\n  - " + strings.Join(problems, "\n  - "))
	}
	if langs[DefaultLang] == nil {
		return nil, fmt.Errorf("content problems:\n  - %s/site.json is missing: it is the default language", DefaultLang)
	}
	for _, l := range langs {
		l.langs = langs
	}
	return langs[DefaultLang], nil
}

// loadLang reads one language folder, contentDir/<lang>.
func loadLang(contentDir, lang, mediaDir string) (*Library, error) {
	langDir := filepath.Join(contentDir, lang)
	var site Site
	if err := readJSON(filepath.Join(langDir, "site.json"), &site); err != nil {
		return nil, err
	}

	lib := &Library{Lang: lang, Site: &site, Profiles: map[string]*Profile{}}
	var problems []string
	bad := func(format string, a ...any) { problems = append(problems, fmt.Sprintf(format, a...)) }

	pn := &site.Person
	if strings.TrimSpace(pn.Name) == "" {
		bad("site.json: person.name is empty")
	}
	if pn.Portrait == "" {
		bad("site.json: person.portrait is empty")
	}
	if pn.CV != "" && (!strings.HasSuffix(pn.CV, ".pdf") || !fileExists(filepath.Join(contentDir, filepath.FromSlash(pn.CV)))) {
		bad("site.json: person.cv %q must be a .pdf that exists under the content directory", pn.CV)
	}
	if _, err := time.LoadLocation(pn.Timezone); err != nil || pn.Timezone == "" {
		bad("site.json: person.timezone %q is not a known time zone, for example \"America/Vancouver\"", pn.Timezone)
	}
	for name, link := range map[string]string{"linkedin": pn.LinkedIn, "code": pn.Code} {
		if link != "" && !strings.HasPrefix(link, "https://") {
			bad("site.json: person.%s must start with https://", name)
		}
	}
	if site.Contact.Heading == "" {
		bad("site.json: contact.heading is empty")
	}
	ix := site.Index
	if ix.Heading == "" || ix.FallbackHeading == "" || ix.Lead == "" {
		bad("site.json: index needs heading, fallbackHeading and lead")
	}
	if c := site.Cover; c.Display == "" || c.Lead == "" {
		bad("site.json: cover needs display and lead")
	}
	if site.Answers.Heading == "" || len(site.Answers.Rows) == 0 {
		bad("site.json: answers needs a heading and at least one row")
	}
	for i, r := range site.Answers.Rows {
		if r.Q == "" || r.A == "" {
			bad("site.json: answer %d needs q and a", i+1)
		}
	}
	sv := site.SEO
	if sv.Title == "" || sv.Description == "" || sv.About == "" || sv.JobTitle == "" || len(sv.KnowsAbout) == 0 {
		bad("site.json: seo needs title, description, about, jobTitle and knowsAbout")
	}
	if n := len([]rune(sv.Title)); n > 60 {
		bad("site.json: seo.title is %d characters, 60 at most", n)
	}
	if n := len([]rune(sv.Description)); n > 155 {
		bad("site.json: seo.description is %d characters, 155 at most", n)
	}
	if _, err := time.Parse("2006-01-02", sv.Published); err != nil {
		bad("site.json: seo.published must be a date like 2026-11-30")
	}
	if _, err := time.Parse("2006-01-02", sv.Created); err != nil {
		bad("site.json: seo.created must be a date like 2026-11-30")
	}
	if len(sv.QA) == 0 {
		bad("site.json: seo.qa needs the questions and answers for llms.txt")
	}
	for i, r := range sv.QA {
		if r.Q == "" || r.A == "" {
			bad("site.json: seo.qa %d needs q and a", i+1)
		}
		if strings.ContainsAny(r.A, "@") || firstPerson.MatchString(r.A) {
			bad("site.json: seo.qa %d: answers are in third person, with no address", i+1)
		}
	}
	// A heading, a title, a label or a button is not a sentence: none ends with a full stop.
	stop := func(where, what, text string) {
		if strings.HasSuffix(strings.TrimSpace(text), ".") {
			bad("%s: %s %q must not end with a full stop", where, what, text)
		}
	}
	stop("site.json", "index.heading", ix.Heading)
	stop("site.json", "index.fallbackHeading", ix.FallbackHeading)
	stop("site.json", "index.lead", ix.Lead)
	stop("site.json", "cover.display", site.Cover.Display)
	stop("site.json", "answers.heading", site.Answers.Heading)
	stop("site.json", "contact.heading", site.Contact.Heading)
	stop("site.json", "contact.send", site.Contact.Send)

	known := map[string]bool{} // project ids and "project/chapter" ids
	for pi := range site.Projects {
		p := &site.Projects[pi]
		where := fmt.Sprintf("site.json: project %q", p.ID)
		if !slugRE.MatchString(p.ID) {
			bad("%s: id must be lowercase letters, digits and dashes", where)
		}
		if known[p.ID] {
			bad("%s: duplicate id", where)
		}
		if sections[p.ID] || p.ID == "top" || p.ID == "main" {
			bad("%s: this id is taken by a fixed section of the page", where)
		}
		known[p.ID] = true
		if p.Title == "" || p.IndexTitle == "" || p.IndexLine == "" || p.Intro == "" || p.Nav == "" {
			bad("%s: title, indexTitle, indexLine, intro and nav are required", where)
		}
		stop(where, "title", p.Title)
		stop(where, "indexTitle", p.IndexTitle)
		if !baseRE.MatchString(p.TitleClip) {
			bad("%s: titleClip must be a media base name like \"performer/title\"", where)
		} else {
			p.TitleSrc = resolve(mediaDir, p.TitleClip)
		}
		if p.Film == nil || !baseRE.MatchString(p.Film.Clip) {
			bad("%s: film.clip must be a media base name like \"performer/film\"", where)
		} else {
			p.Film.Src = resolve(mediaDir, p.Film.Clip)
		}
		if p.Summary == "" {
			bad("%s: summary is required", where)
		}
		if p.Film != nil {
			if _, err := time.Parse("2006-01-02", p.Film.Published); err != nil {
				bad("%s: film.published must be a fixed date like 2026-11-30", where)
			}
		}
		if firstPerson.MatchString(p.Summary) || firstPerson.MatchString(p.LlmsLimit()) {
			bad("%s: summary and limit (or limitThird) are read by llms.txt and are in third person", where)
		}
		if n := len(p.Facts); n < 3 || n > 7 {
			bad("%s: facts must have three to seven label and value pairs, has %d", where, n)
		}
		for fi, f := range p.Facts {
			if f.Label == "" || f.Value == "" {
				bad("%s: fact %d needs a label and a value", where, fi+1)
			}
			stop(where, "fact label", f.Label)
		}
		for ci := range p.Chapters {
			c := &p.Chapters[ci]
			cw := fmt.Sprintf("%s chapter %q", where, c.ID)
			if !slugRE.MatchString(c.ID) {
				bad("%s: id must be lowercase letters, digits and dashes", cw)
			}
			if known[p.ID+"/"+c.ID] {
				bad("%s: duplicate id", cw)
			}
			known[p.ID+"/"+c.ID] = true
			if c.Label == "" || c.Caption == "" {
				bad("%s: label and caption are required", cw)
			}
			if c.Heading == "" {
				c.Heading = c.Label
			}
			stop(cw, "label", c.Label)
			stop(cw, "heading", c.Heading)
			if !baseRE.MatchString(c.Clip) {
				bad("%s: clip must be a media base name like \"performer/looks\"", cw)
				continue
			}
			c.Main = resolve(mediaDir, c.Clip)
		}
	}

	for pi := range site.Projects {
		if err := readTiming(mediaDir, &site.Projects[pi]); err != nil {
			bad("%v", err)
		}
	}

	files, err := filepath.Glob(filepath.Join(langDir, "profiles", "*.json"))
	if err != nil {
		return nil, err
	}
	for _, f := range files {
		var p Profile
		if err := readJSON(f, &p); err != nil {
			bad("%v", err)
			continue
		}
		name := strings.TrimSuffix(filepath.Base(f), ".json")
		where := "profiles/" + name + ".json"
		if p.Slug != name {
			bad("%s: slug %q must match the file name", where, p.Slug)
		}
		if !slugRE.MatchString(p.Slug) {
			bad("%s: slug must be lowercase letters, digits and dashes", where)
		}
		stop(where, "hero.ctaPrimary", p.Hero.CTAPrimary)
		stop(where, "hero.ctaSecondary", p.Hero.CTASecondary)
		if p.Hero.Greeting == "" {
			bad("%s: hero.greeting is required (\"I'm\" on the page for everyone)", where)
		}
		// The page for everyone has no buttons on its cover (its greeting is followed by the form).
		if p.Slug != DefaultSlug && (p.Hero.CTAPrimary == "" || p.Hero.CTASecondary == "") {
			bad("%s: hero.ctaPrimary and hero.ctaSecondary are the button texts and cannot be empty", where)
		}
		if to := p.Hero.CTAPrimaryTo; to != "" && !sections[to] && (!known[to] || strings.Contains(to, "/")) {
			bad("%s: hero.ctaPrimaryTo %q is not a section of the page", where, to)
		}
		// A page written for one reader is never offered to search engines.
		if p.Slug != DefaultSlug {
			p.NoIndex = true
		}
		for _, id := range p.Hide {
			if !known[id] {
				bad("%s: hide mentions unknown project or chapter %q", where, id)
			}
		}
		if f := p.Fit; f != nil {
			if f.Heading == "" || f.LackHeading == "" || f.BringHeading == "" || len(f.Lack) == 0 || len(f.Bring) == 0 || f.Close == "" {
				bad("%s: fit needs heading, lackHeading, lack, bringHeading, bring and close", where)
			}
			stop(where, "fit.heading", f.Heading)
			stop(where, "fit.lackHeading", f.LackHeading)
			stop(where, "fit.bringHeading", f.BringHeading)
		}
		if p.Letter != nil {
			stop(where, "letter.heading", p.Letter.Heading)
		}
		if p.Letter != nil && len(p.Letter.Paragraphs) == 0 {
			bad("%s: letter has no paragraphs", where)
		}
		lib.Profiles[p.Slug] = &p
	}
	if lib.Profiles[DefaultSlug] == nil {
		bad("profiles/%s.json is missing: it is the page served at /", DefaultSlug)
	}

	checkTypography("site.json", reflect.ValueOf(site), bad)
	for _, name := range lib.Slugs() {
		checkTypography("profiles/"+name+".json", reflect.ValueOf(*lib.Profiles[name]), bad)
	}

	if len(problems) > 0 {
		return nil, errors.New("content problems:\n  - " + strings.Join(problems, "\n  - "))
	}
	return lib, nil
}

// Missing lists every piece of media the site is still waiting for.
func (l *Library) Missing() []string {
	var out []string
	for _, p := range l.Site.Projects {
		for _, s := range []*Source{p.filmSrc(), p.TitleSrc} {
			if s != nil && !s.OK {
				out = append(out, fmt.Sprintf("%s: %s", p.ID, s.Base))
			}
		}
		if p.Film != nil && p.filmSrc() != nil && p.filmSrc().OK && !p.Film.Timed {
			out = append(out, fmt.Sprintf("%s: %s/chapters.json", p.ID, p.dir()))
		}
		for _, c := range p.Chapters {
			if !c.Ready() && c.Main != nil {
				out = append(out, fmt.Sprintf("%s/%s: %s", p.ID, c.ID, c.Main.Base))
			}
		}
	}
	return out
}

func (p Project) filmSrc() *Source {
	if p.Film == nil {
		return nil
	}
	return p.Film.Src
}

// dir is the work's media folder: where its film, clips and chapters.json are.
func (p Project) dir() string {
	if p.Film == nil {
		return p.ID
	}
	if i := strings.LastIndex(p.Film.Clip, "/"); i >= 0 {
		return p.Film.Clip[:i]
	}
	return p.ID
}

// HasFilm reports whether the film file is in place.
func (p Project) HasFilm() bool { s := p.filmSrc(); return s != nil && s.OK }

// Finished reports whether the work's film is delivered whole: the film, its chapters.json, the
// title clip and every chapter's clip. Only a finished work is shown to readers; a film is one
// take, and a missing piece would break it.
func (p Project) Finished() bool {
	if !p.HasFilm() || !p.Film.Timed || p.TitleSrc == nil || !p.TitleSrc.OK {
		return false
	}
	for _, c := range p.Chapters {
		if !c.Ready() {
			return false
		}
	}
	return true
}

// Length is the running time of the film, in whole seconds.
func (p Project) Length() int {
	if p.Film == nil {
		return 0
	}
	return int(p.Film.Seconds + 0.5)
}

// FindMedia returns the path of a media file, or "" if it is not there.
func FindMedia(mediaDir, rel string) string {
	p := filepath.Join(mediaDir, filepath.FromSlash(rel))
	if fileExists(p) {
		return p
	}
	return ""
}

// timing is one entry of the chapters.json that production writes beside a film. A "loopFrom" that
// older deliveries still carry is not a field here: nothing loops, and encoding/json skips it.
type timing struct {
	ID      string  `json:"id"`
	At      float64 `json:"at"`
	Seconds float64 `json:"seconds"`
}

// readTiming takes the running time of a film and the start of each chapter
// from the chapters.json beside the film file. Without the file (no film yet)
// the times stay zero.
func readTiming(mediaDir string, p *Project) error {
	if p.Film == nil || !baseRE.MatchString(p.Film.Clip) {
		return nil
	}
	dir := p.dir()
	path := FindMedia(mediaDir, dir+"/chapters.json")
	if path == "" {
		return nil
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	var list []timing
	if err := json.Unmarshal(b, &list); err != nil {
		return fmt.Errorf("%s/chapters.json: %w", dir, err)
	}
	at := map[string]timing{}
	end := 0.0
	prev := -1.0
	for _, t := range list {
		if t.ID == "title" {
			p.TitleSeconds = t.Seconds
			if e := t.At + t.Seconds; e > end {
				end = e
			}
			continue
		}
		if t.At <= prev && prev >= 0 {
			return fmt.Errorf("%s/chapters.json: %q starts at %.2f, not after the one before it", dir, t.ID, t.At)
		}
		prev = t.At
		at[t.ID] = t
		if e := t.At + t.Seconds; e > end {
			end = e
		}
	}
	p.Film.Seconds = end
	p.Film.Timed = true
	// A work's chapters are defined in one place, content/site.json (their names, words and clips); the film's
	// chapters.json says when each one starts and how long it is. When the two disagree, say exactly how, all of it.
	var lacking, extra, unordered []string
	listed := map[string]bool{}
	for i := range p.Chapters {
		c := &p.Chapters[i]
		listed[c.ID] = true
		v, ok := at[c.ID]
		if !ok {
			lacking = append(lacking, c.ID)
			continue
		}
		c.At, c.Seconds = v.At, v.Seconds
	}
	for _, t := range list {
		if t.ID != "title" && !listed[t.ID] {
			extra = append(extra, t.ID)
		}
	}
	for i := 1; i < len(p.Chapters); i++ {
		a, b := p.Chapters[i-1], p.Chapters[i]
		_, okA := at[a.ID]
		_, okB := at[b.ID]
		if okA && okB && b.At <= a.At {
			unordered = append(unordered, fmt.Sprintf("%q is listed after %q in site.json but starts at %.2f, not after %.2f", b.ID, a.ID, b.At, a.At))
		}
	}
	if len(lacking)+len(extra)+len(unordered) > 0 {
		var why []string
		if len(lacking) > 0 {
			why = append(why, fmt.Sprintf("site.json lists chapters that %s/chapters.json has no entry for: %s", dir, strings.Join(lacking, ", ")))
		}
		if len(extra) > 0 {
			why = append(why, fmt.Sprintf("%s/chapters.json has entries that site.json does not list for %s: %s", dir, p.ID, strings.Join(extra, ", ")))
		}
		if len(unordered) > 0 {
			why = append(why, "chapter order: "+strings.Join(unordered, "; "))
		}
		return fmt.Errorf("%s: the chapters of %s in content/site.json and in %s/chapters.json disagree: %s", p.ID, p.ID, dir, strings.Join(why, "; and "))
	}
	return nil
}

// resolve looks in the media directories for the wide cut ("base.mp4") and the
// tall cut ("base.v.mp4") of a piece of media, with stills and posters beside them.
func resolve(mediaDir, base string) *Source {
	variant := func(suffix string) *Variant {
		at := func(ext string) string {
			if p := FindMedia(mediaDir, base+suffix+ext); p != "" {
				return "/media/" + base + suffix + ext + "?v=" + MediaVersion(p)
			}
			return ""
		}
		v := &Variant{MP4: at(".mp4"), WebM: at(".webm"), First: at(".first.jpg")}
		for _, ext := range []string{".jpg", ".webp", ".png"} {
			if u := at(ext); u != "" {
				if v.MP4 == "" && v.WebM == "" {
					v.Still = u
				} else {
					v.Poster = u
				}
				break
			}
		}
		if v.Poster != "" || v.Still != "" {
			v.PosterWebP, v.PosterHalf, v.PosterSmall = at(".webp"), at(".half.webp"), at(".480.webp")
		}
		if !v.ok() {
			return nil
		}
		return v
	}
	s := &Source{Base: base, Wide: variant(""), Tall: variant(".v")}
	s.OK = s.Wide.ok() || s.Tall.ok()
	return s
}

// MediaVersion names the state of a media file (its size and time), so that its address changes when the
// file does and the browser may keep it for a year.
func MediaVersion(path string) string {
	st, err := os.Stat(path)
	if err != nil {
		return ""
	}
	h := fnv.New32a()
	fmt.Fprintf(h, "%d-%d", st.Size(), st.ModTime().UnixNano())
	return fmt.Sprintf("%08x", h.Sum32())
}

func fileExists(path string) bool {
	st, err := os.Stat(path)
	return err == nil && !st.IsDir()
}

func readJSON(path string, v any) error {
	b, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	dec := json.NewDecoder(strings.NewReader(string(b)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return fmt.Errorf("%s: %w", filepath.Base(path), err)
	}
	return nil
}

// notText are the fields that hold names for machines, not words for readers.
var notText = map[string]bool{
	"ID": true, "Nav": true, "Clip": true, "TitleClip": true,
	"Email": true, "Phone": true, "LinkedIn": true, "Code": true, "Portrait": true, "CV": true, "Timezone": true, "Slug": true,
	"CTAPrimaryTo": true, "Hide": true,
}

// checkTypography rejects a straight apostrophe or quotation mark in any text
// the reader will see. The page uses ’ and “ ”.
func checkTypography(where string, v reflect.Value, bad func(string, ...any)) {
	switch v.Kind() {
	case reflect.Struct:
		t := v.Type()
		for i := 0; i < v.NumField(); i++ {
			f := t.Field(i)
			if !f.IsExported() || f.Tag.Get("json") == "-" || notText[f.Name] {
				continue
			}
			checkTypography(where+"."+strings.ToLower(f.Name[:1])+f.Name[1:], v.Field(i), bad)
		}
	case reflect.Slice:
		for i := 0; i < v.Len(); i++ {
			checkTypography(fmt.Sprintf("%s[%d]", where, i), v.Index(i), bad)
		}
	case reflect.Ptr:
		if !v.IsNil() {
			checkTypography(where, v.Elem(), bad)
		}
	case reflect.String:
		if strings.ContainsAny(v.String(), "'\"") {
			bad("%s: %q has a straight quote or apostrophe; write ’ and “ ”", where, v.String())
		}
	}
}

// Package site serves the portfolio: one page, addressed to whoever the URL names.
package site

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"html/template"
	"io"
	"io/fs"
	"log/slog"
	"net/http"
	"net/url"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"sprime/internal/content"
)

type Options struct {
	ContentDir string
	MediaDir   string
	DataDir    string
	WebFS      fs.FS        // holds templates/ and static/
	Dev        bool         // re-read content and templates on every request
	Draft      bool         // show chapters whose media is missing, as slates
	TrustProxy bool         // take the client address from X-Forwarded-For
	BaseURL    string       // the public address of the site, for canonical links and the sitemap
	Email      string       // SITE_EMAIL: never shown on a page; empty is fine
	Phone      string       // SITE_PHONE: the phone row of the pages written for one reader; without it the row is left out
	Notify     Notifier     // told about each contact message; may be nil
	Turnstile  *Turnstile   // checks that a person sent the contact form; may be nil
	Alerts     *VisitAlerts // told about each page a person opens; may be nil
	Log        *slog.Logger
}

type Server struct {
	opt    Options
	visits *visitLog
	mail   *mailbox

	mu    sync.RWMutex
	lib   *content.Library
	tmpl  *template.Template
	build string
	asset *assets
}

func New(opt Options) (*Server, error) {
	if opt.Log == nil {
		opt.Log = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	s := &Server{opt: opt}
	if err := s.reload(); err != nil {
		return nil, err
	}
	if portrait := s.lib.Site.Person.Portrait; portrait != "" {
		if _, err := fs.Stat(opt.WebFS, "static/"+portrait); err != nil {
			return nil, fmt.Errorf("site.json: person.portrait %q is not a file under web/static", portrait)
		}
	}
	v, err := newVisitLog(opt.DataDir)
	if err != nil {
		return nil, err
	}
	s.visits = v
	m, err := newMailbox(opt.DataDir)
	if err != nil {
		return nil, err
	}
	s.mail = m
	return s, nil
}

// Library returns the content currently being served.
func (s *Server) Library() *content.Library {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.lib
}

func (s *Server) reload() error {
	lib, err := content.Load(s.opt.ContentDir, s.opt.MediaDir)
	if err != nil {
		return err
	}
	lib.SetContact(s.opt.Email, s.opt.Phone)
	build, err := hashTree(s.opt.WebFS, "static")
	if err != nil {
		return err
	}
	if s.opt.Dev {
		build = "dev"
	}
	asset, err := loadAssets(s.opt.WebFS, build)
	if err != nil {
		return err
	}
	funcs := template.FuncMap{
		"asset": func(p string) string { return "/static/" + build + "/" + p },
		// the part of site.css the first screen needs, inlined; the CSP allows it by its hash
		"critical": func(public bool) template.CSS {
			if public {
				return asset.public
			}
			return asset.critical
		},
		"json": func(v any) (string, error) {
			b, err := json.Marshal(v)
			return string(b), err
		},
		"dur": clock,
		// the confirmation without the sender's name, for the page without the script (the name is not in the URL)
		"unnamed": func(s string) string { return strings.Replace(s, ", {name}", "", 1) },
		"lead":    leadLetter,
		"mark":    markup,
		// the modules app.js imports, fetched in parallel with it rather than one after the other
		"modules": func() []string {
			return []string{"js/scroll.js", "js/nav.js", "js/cursor.js", "js/stage.js", "js/index.js", "js/form.js", "js/type.js"}
		},
		"mailto": func(e string) template.URL { return template.URL("mailto:" + e) },
		"tel": func(p string) template.URL {
			return template.URL("tel:" + strings.NewReplacer(" ", "", "(", "", ")", "", "-", "").Replace(p))
		},
		"barehost": func(u string) string {
			u = strings.TrimPrefix(strings.TrimPrefix(u, "https://"), "http://")
			return strings.TrimSuffix(strings.TrimPrefix(u, "www."), "/")
		},
	}
	tmpl, err := template.New("").Funcs(funcs).ParseFS(s.opt.WebFS, "templates/*.html")
	if err != nil {
		return err
	}
	s.mu.Lock()
	s.lib, s.tmpl, s.build, s.asset = lib, tmpl, build, asset
	s.mu.Unlock()
	return nil
}

// Handler returns the site's HTTP handler.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	// The default language has the addresses without a prefix: / and /for/<slug>. Every other language has its code
	// in front (/ru/, /ru/for/<slug>); the default language's code in front moves for good to the address without it.
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) { s.page(w, r, content.DefaultLang, content.DefaultSlug) })
	for _, lang := range s.Library().Languages() { // the languages are known when the server starts: a new one needs a restart
		lang, pre := lang, langPrefix(lang)
		if lang == content.DefaultLang {
			mux.HandleFunc("GET /"+lang, func(w http.ResponseWriter, r *http.Request) {
				http.Redirect(w, r, "/"+query(r), http.StatusMovedPermanently)
			})
			mux.HandleFunc("GET /"+lang+"/{rest...}", func(w http.ResponseWriter, r *http.Request) {
				if strings.HasPrefix(r.PathValue("rest"), "for/") {
					w.Header().Set("X-Robots-Tag", privateRobots)
				}
				http.Redirect(w, r, "/"+r.PathValue("rest")+query(r), http.StatusMovedPermanently)
			})
			continue
		}
		mux.HandleFunc("GET "+pre+"/{$}", func(w http.ResponseWriter, r *http.Request) { s.page(w, r, lang, content.DefaultSlug) })
		mux.HandleFunc("GET "+pre, func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, pre+"/"+query(r), http.StatusMovedPermanently)
		})
	}
	for _, lang := range s.Library().Languages() {
		lang, pre := lang, langPrefix(lang)
		// There is no list of the private pages: /for and /for/ are not a page.
		mux.HandleFunc("GET "+pre+"/for", func(w http.ResponseWriter, r *http.Request) { s.notFound(w, r) })
		mux.HandleFunc("GET "+pre+"/for/{$}", func(w http.ResponseWriter, r *http.Request) { s.notFound(w, r) })
		mux.HandleFunc("GET "+pre+"/for/{slug}", func(w http.ResponseWriter, r *http.Request) {
			// A link that was retyped with a capital letter still finds its page.
			slug := strings.ToLower(r.PathValue("slug"))
			if slug == content.DefaultSlug {
				http.Redirect(w, r, pre+"/", http.StatusFound)
				return
			}
			s.page(w, r, lang, slug)
		})
		// So does one that a mail client gave a trailing slash.
		mux.HandleFunc("GET "+pre+"/for/{slug}/{$}", func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("X-Robots-Tag", privateRobots)
			http.Redirect(w, r, pre+"/for/"+url.PathEscape(strings.ToLower(r.PathValue("slug"))), http.StatusMovedPermanently)
		})
	}
	mux.HandleFunc("GET /static/{build}/{path...}", s.static)
	mux.HandleFunc("GET /static/{$}", http.NotFound)
	mux.HandleFunc("GET /media/{path...}", s.media)
	mux.HandleFunc("GET /cv.pdf", s.cv)
	mux.HandleFunc("GET /favicon.ico", func(w http.ResponseWriter, r *http.Request) {
		s.mu.RLock()
		build := s.build
		s.mu.RUnlock()
		w.Header().Set("Cache-Control", "public, max-age=3600")
		http.Redirect(w, r, "/static/"+build+"/img/favicon.svg", http.StatusFound)
	})
	mux.HandleFunc("GET /og.jpg", s.shareImage)
	mux.HandleFunc("GET /sitemap.xml", s.sitemap)
	mux.HandleFunc("GET /llms.txt", s.llms)
	mux.HandleFunc("POST /b", s.beacon)
	mux.HandleFunc("POST /contact", s.contact)
	mux.HandleFunc("GET /robots.txt", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Cache-Control", "public, max-age=3600")
		// Pages under /for/ are not disallowed here on purpose: a crawler has to be
		// able to fetch one to see its noindex, and a Disallow line would also
		// advertise that the pages exist.
		io.WriteString(w, "User-agent: *\nAllow: /\nDisallow: /b\nDisallow: /contact\n\nSitemap: "+s.base()+"/sitemap.xml\n")
	})
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "ok\n") })
	if s.opt.Draft {
		mux.HandleFunc("GET /_shots", s.shots)
	}
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) { s.notFound(w, r) })
	return s.logged(secure(compress(mux), s.opt.Turnstile != nil, func() string {
		s.mu.RLock()
		defer s.mu.RUnlock()
		return s.asset.styleHash
	}))
}

// ---- pages ----

// privateRobots is what a page written for one reader tells every crawler, in its meta tag and its header:
// not to index it, follow it, keep a copy, quote it or index its pictures. /for/ is not disallowed in
// robots.txt, so that a crawler can read this.
const privateRobots = "noindex, nofollow, noarchive, nosnippet, noimageindex"

// langPrefix is what a language puts in front of its addresses: nothing for the default language, "/ru" for Russian.
func langPrefix(lang string) string {
	if lang == content.DefaultLang {
		return ""
	}
	return "/" + lang
}

// query is the request's query string with its "?", or nothing.
func query(r *http.Request) string {
	if r.URL.RawQuery == "" {
		return ""
	}
	return "?" + r.URL.RawQuery
}

// alternate is the same page in one language, for hreflang.
type alternate struct{ Lang, Href string }

// chapterJS is what the page script needs to know about one state of a stage.
type chapterJS struct {
	ID      string          `json:"id"`
	Label   string          `json:"label"`
	Heading string          `json:"heading"`
	Caption string          `json:"caption"`
	Number  int             `json:"number"` // 1-based; 0 for the title, -1 for "How it is built"
	Clip    bool            `json:"clip"`   // it has a clip to play
	Slate   bool            `json:"slate,omitempty"`
	Joined  bool            `json:"joined,omitempty"` // its clip begins on the frame the one before it ends on
	At      float64         `json:"at"`
	Seconds float64         `json:"seconds"`
	Src     *content.Source `json:"src,omitempty"`
}

// chapterView is one state of a stage: the title, a chapter, or "How it is built".
type chapterView struct {
	content.Chapter
	Index   int // place in the stage, the title being 0
	Number  int // the chapter's own number, from 1; 0 for the title
	IsTitle bool
	IsBuilt bool // the last state: how it is built
	Anchor  string
	Slate   bool   // its clip is missing; draft mode shows what to deliver
	Poster  string // its rest frame, for the page without JavaScript
	JS      chapterJS
}

type workView struct {
	content.Project
	N                      int
	Items                  []chapterView // the title first, then the chapters, then "How it is built"
	Count                  int           // chapters, without the title
	Runtime                string
	Poster                 string // the wide poster of the title clip, for the index
	PosterWebP, PosterHalf string // the same as WebP, whole and at half size
	PosterSmall            string // and 480 wide, for a thumbnail on a phone
	Clip                   string // the title clip, for the index's preview
	Film                   *content.Source
	FilmJS                 string // the film and its running time, for the page script
	Next                   string // the id of the slide after this stage, for its "Skip this film" link
}

type pageData struct {
	Site         *content.Site
	P            *content.Profile
	Lang         string      // the page's language: <html lang>, the address's first segment
	Home         string      // the page for everyone in this language: "/en/"
	Alternates   []alternate // the page in every language it exists in, then x-default
	Languages    []alternate // the language switch: only when there is more than one language
	Robots       string      // the robots meta of a page written for one reader
	Path         string      // this page's own address
	Sent         bool        // a contact message has just gone
	FormError    string
	FormField    string     // the field the refusal is about: name, email or message; empty for the form as a whole
	Values       formValues // what was typed, sent back with a refusal
	FormToken    string
	TurnstileKey string     // the public key; empty when the check is off
	Works        []workView // in the order of the stages
	IndexHeading string
	Has          map[string]bool // the sections and works that are on this page
	NameFirst    string
	NameLast     string
	Giant        string // the cover's giant word: the company, on a page written for one
	CoverDisplay string // the line under it: "I’m <name>, and I’m building something special"
	RoleLine     string // "Applying for <role>", on a page written for one reader
	Title        string
	Description  string
	Year         int
	Draft        bool
	PrimaryHref  string
	Missing      int
	Answers      []content.Answer // the short answers this page shows
	Public       bool             // the page for everyone, the one search and answer engines may read
	Canonical    string           // its address
	ShareImage   string           // the picture shown when it is shared
	JSONLD       template.JS      // what the page says about itself, for machines
}

const builtLine = "What it is made of, and where it stops"

const titleShot = "The work’s title: the film from its first frame to its first rest."

func (s *Server) view(lang, slug string) (*template.Template, *pageData, bool) {
	s.mu.RLock()
	all, tmpl := s.lib, s.tmpl
	s.mu.RUnlock()

	lib := all.In(lang)
	if lib == nil {
		return tmpl, nil, false
	}
	p := lib.Profile(slug)
	if p == nil {
		return tmpl, nil, false
	}
	site := lib.Site

	d := &pageData{Site: site, P: p, Lang: lang, Draft: s.opt.Draft, Has: map[string]bool{}, Home: langPrefix(lang) + "/"}
	d.Path = d.Home
	if slug != content.DefaultSlug {
		d.Path = langPrefix(lang) + "/for/" + slug
		d.Robots = privateRobots
	}
	// The same page in the other languages. The page for everyone names them all for search engines;
	// the switch is drawn only once a second language exists.
	langs := all.Languages()
	for _, l := range langs {
		if all.In(l).Profile(slug) == nil {
			continue
		}
		href := langPrefix(l) + "/"
		if slug != content.DefaultSlug {
			href += "for/" + slug
		}
		d.Alternates = append(d.Alternates, alternate{l, s.base() + href})
		if len(langs) > 1 {
			d.Languages = append(d.Languages, alternate{l, href})
		}
	}
	d.Alternates = append(d.Alternates, alternate{"x-default", s.base() + "/"})

	name := strings.TrimSpace(site.Person.Name)
	if i := strings.LastIndex(name, " "); i > 0 {
		d.NameFirst, d.NameLast = name[:i], name[i+1:]
	} else {
		d.NameFirst = name
	}
	if p.Role != "" {
		d.RoleLine = "Here for " + p.Role
	}
	// The cover: on a page written for a company its name is the giant word and his name moves into
	// the line under it; on the page for everyone the giant word is his name.
	d.CoverDisplay = site.Cover.Display
	if p.Company != "" {
		d.Giant = p.Company
		d.CoverDisplay = "I’m " + d.NameFirst + ". " + site.Cover.Display
	} else if p.Hero.Display != "" {
		d.CoverDisplay = p.Hero.Display
	}
	d.Public = slug == content.DefaultSlug
	d.Answers = site.Answers.Visible(d.Public)

	for _, pr := range site.Projects {
		if p.Hidden(pr.ID, "") {
			continue
		}
		// A work is on the page only with its film delivered whole; in draft mode it shows what is missing.
		if !pr.Finished() && !s.opt.Draft {
			continue
		}
		wv := workView{Project: pr, Runtime: clock(pr.Length())}
		if pr.TitleSrc != nil && pr.TitleSrc.OK {
			if v := pr.TitleSrc.Wide; v != nil {
				wv.Poster = firstOf(v.Poster, v.Still)
				wv.PosterWebP, wv.PosterHalf, wv.PosterSmall = v.PosterWebP, v.PosterHalf, v.PosterSmall
				wv.Clip = v.MP4
			} else if v := pr.TitleSrc.Tall; v != nil {
				wv.Poster = firstOf(v.Poster, v.Still)
			}
		}
		wv.Film = pr.Film.Src
		if pr.Length() == 0 {
			wv.Runtime = ""
		}
		if pr.HasFilm() {
			b, _ := json.Marshal(struct {
				Src     *content.Source `json:"src"`
				Seconds float64         `json:"seconds"`
			}{pr.Film.Src, pr.Film.Seconds})
			wv.FilmJS = string(b)
		}

		prevFilm := -1 // the place in the film of the state before, to know whether two clips are joined
		add := func(c content.Chapter, number, inFilm int) {
			ready := c.Ready()
			if !ready {
				d.Missing++
			}
			cv := chapterView{Chapter: c, Index: len(wv.Items), Number: number, IsTitle: number == 0, Slate: !ready}
			if number > 0 {
				cv.Anchor = pr.ID + "-" + c.ID
			}
			if ready {
				if v := c.Main.Wide; v != nil {
					cv.Poster = firstOf(v.Poster, v.Still)
				} else if v := c.Main.Tall; v != nil {
					cv.Poster = firstOf(v.Poster, v.Still)
				}
			}
			cv.JS = chapterJS{ID: c.ID, Label: c.Label, Heading: c.Heading, Caption: c.Caption, Number: number,
				Clip: ready, Slate: !ready, Joined: ready && inFilm == prevFilm+1, At: c.At, Seconds: c.Seconds}
			if ready {
				cv.JS.Src = c.Main
			}
			prevFilm = inFilm
			wv.Items = append(wv.Items, cv)
		}
		title := content.Chapter{ID: "title", Label: pr.Title, Heading: pr.Title, Caption: pr.Intro, Clip: pr.TitleClip, Main: pr.TitleSrc, Shot: titleShot,
			Seconds: pr.TitleSeconds}
		add(title, 0, 0)
		for i, c := range pr.Chapters {
			if p.Hidden(pr.ID, c.ID) {
				continue
			}
			wv.Count++
			add(c, wv.Count, i+1)
		}
		// The last state of every stage.
		wv.Items = append(wv.Items, chapterView{
			Chapter: content.Chapter{ID: "built", Label: "How it is built", Heading: "How it is built", Caption: builtLine},
			Index:   len(wv.Items), IsBuilt: true, Anchor: pr.ID + "-built",
			JS: chapterJS{ID: "built", Label: "How it is built", Heading: "How it is built", Caption: builtLine, Number: -1},
		})
		if !pr.HasFilm() {
			d.Missing++
		}
		wv.N = len(d.Works) + 1
		d.Has[pr.ID] = true
		for _, cv := range wv.Items {
			if cv.Anchor != "" {
				d.Has[cv.Anchor] = true
			}
		}
		d.Works = append(d.Works, wv)
	}
	if len(d.Works) > 0 {
		d.Has["work"] = true
	}
	if p.Fit != nil {
		d.Has["fit"] = true
	}
	for i := range d.Works {
		switch {
		case i+1 < len(d.Works):
			d.Works[i].Next = d.Works[i+1].ID
		case d.Has["fit"]:
			d.Works[i].Next = "fit"
		default:
			d.Works[i].Next = "answers"
		}
	}
	d.Has["answers"] = true
	// "Six things" while the page shows every work; a page that leaves one out says "The work".
	d.IndexHeading = site.Index.Heading
	if len(d.Works) != len(site.Projects) {
		d.IndexHeading = site.Index.FallbackHeading
	}
	if p.Letter != nil {
		d.Has["letter"] = true
	}
	d.Has["contact"] = true

	// The main button opens the section the profile names; failing that, the work.
	switch to := p.Hero.CTAPrimaryTo; {
	case to != "" && d.Has[to]:
		d.PrimaryHref = "#" + to
	case d.Has["work"]:
		d.PrimaryHref = "#work"
	default:
		d.PrimaryHref = "#contact"
	}

	d.Title = site.Person.Name
	d.Description = plain(site.Cover.Lead)
	d.ShareImage = s.base() + "/og.jpg?v=" + s.shareVersion() // a new picture gets a new address, so Telegram, Meta and LinkedIn fetch it again
	if slug == content.DefaultSlug {
		d.Title, d.Description = site.SEO.Title, site.SEO.Description
		d.Canonical = s.base() + d.Home
		d.JSONLD = s.jsonLD(d)
	}
	if p.Company != "" {
		d.Title = site.Person.Name + " for " + p.Company
	}
	d.Year = time.Now().Year()
	return tmpl, d, true
}

// lowerFirst turns "I’m building" into "I’m building" and "Building" into "building": the
// display line continues a sentence. A word that is always capitalised ("I", "I’m") stays.
func lowerFirst(s string) string {
	if s == "" || strings.HasPrefix(s, "I ") || strings.HasPrefix(s, "I’") {
		return s
	}
	r := []rune(s)
	r[0] = []rune(strings.ToLower(string(r[0])))[0]
	return string(r)
}

// leadLetter is the capital the first word of a text starts with: the giant words are set in capitals, and
// the stylesheet moves each by the left bearing of its first letter so that its stem meets the text edge.
func leadLetter(s string) string {
	for _, r := range strings.ToUpper(s) {
		if r >= 'A' && r <= 'Z' {
			return string(r)
		}
		if r != ' ' {
			break
		}
	}
	return ""
}

func firstOf(a, b string) string {
	if a != "" {
		return a
	}
	return b
}

// formValues is what a visitor typed, returned to them when the server refuses it.
type formValues struct{ Name, Email, Message string }

func (s *Server) page(w http.ResponseWriter, r *http.Request, lang, slug string) {
	s.renderPage(w, r, lang, slug, "", formValues{}, http.StatusOK)
}

// pageWithForm answers a refused message without the script: the page, with the message at its field.
func (s *Server) pageWithForm(w http.ResponseWriter, r *http.Request, lang, slug, code string, vals formValues) {
	s.renderPage(w, r, lang, slug, code, vals, http.StatusOK) // a 4xx document is logged as an error in the visitor's console
}

func (s *Server) renderPage(w http.ResponseWriter, r *http.Request, lang, slug, code string, vals formValues, status int) {
	if s.opt.Dev {
		if err := s.reload(); err != nil {
			s.devError(w, err)
			return
		}
	}
	tmpl, d, ok := s.view(lang, slug)
	if !ok {
		s.notFound(w, r)
		return
	}
	if d.P.NoIndex {
		w.Header().Set("X-Robots-Tag", privateRobots)
	}
	company := ""
	if slug != content.DefaultSlug {
		company = firstOf(d.P.Company, slug)
	}
	s.opt.Alerts.Visit(r, company, s.opt.TrustProxy) // returns at once; nil when alerts are off
	q := r.URL.Query()
	d.Sent = q.Get("sent") == "1" && code == ""
	if code == "" {
		code = q.Get("error")
	}
	d.FormError, d.FormField, d.Values = formErrors[code], formField[code], vals
	d.FormToken = s.mail.token(time.Now())
	if s.opt.Turnstile != nil {
		d.TurnstileKey = s.opt.Turnstile.SiteKey
	}
	if d.Public {
		// Always checked with the server (a cheap 200), never served stale: the page changes with the content.
		w.Header().Set("Cache-Control", "no-cache")
	} else {
		w.Header().Set("Cache-Control", "no-store")
	}
	s.render(w, tmpl, "page.html", d, status)
}

func (s *Server) shots(w http.ResponseWriter, r *http.Request) {
	if s.opt.Dev {
		if err := s.reload(); err != nil {
			s.devError(w, err)
			return
		}
	}
	tmpl, d, _ := s.view(content.DefaultLang, content.ExampleSlug)
	if d == nil {
		tmpl, d, _ = s.view(content.DefaultLang, content.DefaultSlug)
	}
	w.Header().Set("X-Robots-Tag", "noindex, nofollow")
	s.render(w, tmpl, "shots.html", d, http.StatusOK)
}

func (s *Server) notFound(w http.ResponseWriter, r *http.Request) {
	tmpl, d, _ := s.view(content.DefaultLang, content.DefaultSlug)
	w.Header().Set("X-Robots-Tag", "noindex")
	s.render(w, tmpl, "notfound.html", d, http.StatusNotFound)
}

func (s *Server) render(w http.ResponseWriter, tmpl *template.Template, name string, data any, status int) {
	var buf bytes.Buffer
	if err := tmpl.ExecuteTemplate(&buf, name, data); err != nil {
		s.opt.Log.Error("render", "template", name, "err", err)
		http.Error(w, "The page could not be rendered.", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(status)
	buf.WriteTo(w)
}

func (s *Server) devError(w http.ResponseWriter, err error) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(http.StatusInternalServerError)
	fmt.Fprintf(w, "The content did not load. Fix it and refresh.\n\n%v\n", err)
}

// ---- files ----

func (s *Server) static(w http.ResponseWriter, r *http.Request) {
	s.mu.RLock()
	build, asset := s.build, s.asset
	s.mu.RUnlock()
	name := path.Clean("/" + r.PathValue("path"))
	if st, err := fs.Stat(s.opt.WebFS, "static"+name); err != nil || st.IsDir() {
		http.NotFound(w, r) // never a directory listing
		return
	}
	switch path.Ext(name) {
	case ".woff":
		w.Header().Set("Content-Type", "font/woff")
	case ".woff2":
		w.Header().Set("Content-Type", "font/woff2")
	}
	if s.opt.Dev || r.PathValue("build") != build {
		w.Header().Set("Cache-Control", "no-cache")
	} else {
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	}
	if b, ok := asset.min[name[1:]]; ok && !s.opt.Dev { // CSS and JS, minified when the server started
		http.ServeContent(w, r, name, time.Time{}, bytes.NewReader(b))
		return
	}
	http.ServeFileFS(w, r, s.opt.WebFS, "static"+name)
}

// mediaTypes are the files the media route serves, with the type it sends for each.
var mediaTypes = map[string]string{".mp4": "video/mp4", ".webm": "video/webm", ".jpg": "image/jpeg", ".png": "image/png", ".webp": "image/webp"}

func (s *Server) media(w http.ResponseWriter, r *http.Request) {
	name := path.Clean("/" + r.PathValue("path"))
	ct := mediaTypes[path.Ext(name)]
	if ct == "" {
		http.NotFound(w, r)
		return
	}
	// ServeFile answers Range requests, which is what lets a video seek and loop.
	file := content.FindMedia(s.opt.MediaDir, strings.TrimPrefix(name, "/"))
	if file == "" {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", ct)
	// The page asks for media with the file's version in the address ("?v="): that address never
	// changes what it names, so it is kept for a year. Without it, or with an old one, an hour.
	if v := r.URL.Query().Get("v"); v != "" && v == content.MediaVersion(file) && !s.opt.Dev {
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	} else {
		w.Header().Set("Cache-Control", "public, max-age=3600")
	}
	http.ServeFile(w, r, file)
}

func (s *Server) cv(w http.ResponseWriter, r *http.Request) {
	lib := s.Library()
	file := lib.Site.Person.CV
	if file == "" {
		http.NotFound(w, r)
		return
	}
	name := strings.ReplaceAll(lib.Site.Person.Name, " ", "-") + "-CV.pdf"
	w.Header().Set("Content-Disposition", `inline; filename="`+name+`"`)
	w.Header().Set("X-Robots-Tag", "noindex")
	http.ServeFile(w, r, filepath.Join(s.opt.ContentDir, filepath.FromSlash(file)))
}

// ---- visits ----

func (s *Server) beacon(w http.ResponseWriter, r *http.Request) {
	var in struct {
		P string `json:"p"`
		E string `json:"e"`
		S string `json:"s"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 512)).Decode(&in); err != nil {
		http.Error(w, "bad event", http.StatusBadRequest)
		return
	}
	okEvent := in.E == "open" || in.E == "reach"
	if !okEvent || s.Library().Profile(in.P) == nil || (in.S != "" && !sectionRE.MatchString(in.S)) {
		http.Error(w, "bad event", http.StatusBadRequest)
		return
	}
	now := time.Now()
	v := visit{
		Time: now.UTC().Format(time.RFC3339), Profile: in.P, Event: in.E, Section: in.S,
		Visitor: s.visits.visitor(r, now, s.opt.TrustProxy), Device: device(r.UserAgent()),
	}
	if err := s.visits.write(v); err != nil {
		s.opt.Log.Error("visit log", "err", err)
	}
	w.WriteHeader(http.StatusNoContent)
}

// ---- middleware ----

// secure sets the security headers. styleHash is the CSP source of the page's one inline <style>.
// turnstile allows Cloudflare's check its script and its frame; without it the page talks to nobody else.
func secure(next http.Handler, turnstile bool, styleHash func() string) http.Handler {
	script, frame := "script-src 'self'; ", ""
	if turnstile {
		script, frame = "script-src 'self' "+turnstileOrigin+"; ", "frame-src "+turnstileOrigin+"; "
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", "default-src 'self'; "+script+frame+"style-src 'self' "+styleHash()+"; "+
			"font-src 'self'; img-src 'self' data:; media-src 'self'; connect-src 'self'; "+
			"object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "strict-origin-when-cross-origin")
		h.Set("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
		next.ServeHTTP(w, r)
	})
}

type statusWriter struct {
	http.ResponseWriter
	status int
}

func (w *statusWriter) WriteHeader(code int) {
	w.status = code
	w.ResponseWriter.WriteHeader(code)
}

func (w *statusWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func (s *Server) logged(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if rec := recover(); rec != nil {
				s.opt.Log.Error("panic", "path", r.URL.Path, "err", rec)
				http.Error(w, "Something went wrong.", http.StatusInternalServerError)
			}
		}()
		sw := &statusWriter{ResponseWriter: w, status: http.StatusOK}
		start := time.Now()
		next.ServeHTTP(sw, r)
		if !strings.HasPrefix(r.URL.Path, "/static/") && r.URL.Path != "/healthz" {
			s.opt.Log.Info("request", "method", r.Method, "path", r.URL.Path, "status", sw.status, "ms", time.Since(start).Milliseconds())
		}
	})
}

type gzipWriter struct {
	http.ResponseWriter
	gz      *gzip.Writer
	decided bool
	on      bool
}

func (w *gzipWriter) decide() {
	if w.decided {
		return
	}
	w.decided = true
	h := w.Header()
	ct := h.Get("Content-Type")
	textual := strings.HasPrefix(ct, "text/") || strings.Contains(ct, "javascript") || strings.Contains(ct, "json") || strings.Contains(ct, "svg")
	if textual && h.Get("Content-Encoding") == "" && h.Get("Content-Range") == "" {
		w.on = true
		h.Set("Content-Encoding", "gzip")
		h.Del("Content-Length")
	}
}

func (w *gzipWriter) WriteHeader(code int) {
	if code != http.StatusNotModified && code != http.StatusNoContent {
		w.decide()
	} else {
		w.decided = true
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *gzipWriter) Write(b []byte) (int, error) {
	if !w.decided {
		if w.Header().Get("Content-Type") == "" {
			w.Header().Set("Content-Type", http.DetectContentType(b))
		}
		w.decide()
	}
	if w.on {
		if w.gz == nil { // made on the first byte, so a response with no body stays empty
			w.gz = gzip.NewWriter(w.ResponseWriter)
		}
		return w.gz.Write(b)
	}
	return w.ResponseWriter.Write(b)
}

func (w *gzipWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

// compress gzips text responses. Media is left alone: it is already
// compressed, and it must keep byte ranges intact.
func compress(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/media/") || r.URL.Path == "/cv.pdf" {
			next.ServeHTTP(w, r)
			return
		}
		w.Header().Add("Vary", "Accept-Encoding")
		if !strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
			next.ServeHTTP(w, r)
			return
		}
		gw := &gzipWriter{ResponseWriter: w}
		defer func() {
			if gw.gz != nil {
				gw.gz.Close()
			}
		}()
		// A ranged or conditional request for a compressed body would describe
		// the wrong bytes, so text is always sent whole.
		r.Header.Del("Range")
		next.ServeHTTP(gw, r)
	})
}

// ---- helpers ----

func clock(seconds int) string { return fmt.Sprintf("%d:%02d", seconds/60, seconds%60) }

// hashTree returns a short hash of every file under root, used to version static URLs.
func hashTree(fsys fs.FS, root string) (string, error) {
	h := sha256.New()
	err := fs.WalkDir(fsys, root, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		b, err := fs.ReadFile(fsys, p)
		if err != nil {
			return err
		}
		io.WriteString(h, p)
		h.Write(b)
		return nil
	})
	if err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil))[:10], nil
}

// ---- search and answer engines ----

func (s *Server) base() string {
	b := strings.TrimRight(s.opt.BaseURL, "/")
	if b == "" {
		b = "https://stanislavprotasevich.com"
	}
	return b
}

// shareVersion is a short hash of the share picture, computed once.
func (s *Server) shareVersion() string {
	shareOnce.Do(func() {
		b, err := fs.ReadFile(s.opt.WebFS, "static/img/share.jpg")
		if err != nil {
			shareVer = "1"
			return
		}
		sum := sha256.Sum256(b)
		shareVer = hex.EncodeToString(sum[:4])
	})
	return shareVer
}

var (
	shareOnce sync.Once
	shareVer  string
)

func (s *Server) shareImage(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "public, max-age=86400")
	http.ServeFileFS(w, r, s.opt.WebFS, "static/img/share.jpg")
}

// sitemap lists the page for everyone once per language, each entry naming the others (and x-default) as
// its alternates. The pages written for one reader are never in it.
func (s *Server) sitemap(w http.ResponseWriter, r *http.Request) {
	lib := s.Library()
	base := s.base()
	var alts strings.Builder
	for _, l := range lib.Languages() {
		fmt.Fprintf(&alts, "    <xhtml:link rel=\"alternate\" hreflang=\"%s\" href=\"%s%s/\"/>\n", l, base, langPrefix(l))
	}
	fmt.Fprintf(&alts, "    <xhtml:link rel=\"alternate\" hreflang=\"x-default\" href=\"%s/\"/>\n", base)
	var b strings.Builder
	b.WriteString(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">
`)
	for _, l := range lib.Languages() {
		fmt.Fprintf(&b, "  <url>\n    <loc>%s%s/</loc>\n    <lastmod>%s</lastmod>\n    <changefreq>monthly</changefreq>\n%s  </url>\n", base, langPrefix(l), lib.In(l).Site.SEO.Published, alts.String())
	}
	b.WriteString("</urlset>\n")
	w.Header().Set("Content-Type", "application/xml; charset=utf-8")
	w.Header().Set("Cache-Control", "public, max-age=3600")
	io.WriteString(w, b.String())
}

// llms.txt is the page for everyone in plain text, for language-model crawlers: who he is, in third person,
// the questions people ask with answers that name their subject, and how to reach him. Like that page it
// names no work. It holds no email address, no phone number and no immigration status.
func (s *Server) llms(w http.ResponseWriter, r *http.Request) {
	site := s.Library().Site
	var b strings.Builder
	fmt.Fprintf(&b, "# %s\n\n> %s\n\n%s\n\n## Questions and answers\n\n", site.Person.Name, site.SEO.Description, site.SEO.About)
	for _, a := range site.SEO.QA {
		fmt.Fprintf(&b, "### %s\n\n%s\n\n", a.Q, a.A)
	}
	fmt.Fprintf(&b, "## Contact\n\n- Page, with a contact form: %s/\n", s.base())
	if site.Person.LinkedIn != "" {
		fmt.Fprintf(&b, "- LinkedIn: %s\n", site.Person.LinkedIn)
	}
	fmt.Fprintf(&b, "- Based in %s, %s\n", site.Person.City, site.Person.Country)
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Cache-Control", "public, max-age=3600")
	io.WriteString(w, b.String())
}

// jsonLD describes the page for everyone for machines: the person, the site and the page. Like the page it
// names no work (no films, no questions and answers).
func (s *Server) jsonLD(d *pageData) template.JS {
	site := d.Site
	base := s.base()
	home := base + d.Home
	person := map[string]any{
		"@type": "Person", "@id": base + "/#person", "name": site.Person.Name, "jobTitle": site.SEO.JobTitle,
		"description": site.SEO.About, "url": home, "image": s.portraitURL(site),
		"address":    map[string]any{"@type": "PostalAddress", "addressLocality": site.Person.City, "addressCountry": site.Person.CountryCode},
		"knowsAbout": site.SEO.KnowsAbout,
	}
	if site.Person.LinkedIn != "" {
		person["sameAs"] = []string{site.Person.LinkedIn}
	}
	graph := []any{
		person,
		map[string]any{"@type": "WebSite", "@id": base + "/#website", "url": base + "/", "name": site.Person.Name, "inLanguage": d.Lang, "publisher": map[string]any{"@id": base + "/#person"}},
		map[string]any{"@type": "ProfilePage", "@id": home + "#page", "url": home, "name": site.SEO.Title, "description": site.SEO.Description, "inLanguage": d.Lang,
			"dateCreated": site.SEO.Created, "dateModified": site.SEO.Published, "isPartOf": map[string]any{"@id": base + "/#website"}, "mainEntity": map[string]any{"@id": base + "/#person"}},
	}
	b, _ := json.Marshal(map[string]any{"@context": "https://schema.org", "@graph": graph})
	return template.JS(b)
}

// portraitURL is the absolute address of his portrait, for the Person.
func (s *Server) portraitURL(site *content.Site) string {
	s.mu.RLock()
	build := s.build
	s.mu.RUnlock()
	return s.base() + "/static/" + build + "/" + site.Person.Portrait
}

var markRE = regexp.MustCompile(`\[\[(.+?)\]\]`)

// markup turns the content's two simple markers into elements: [[a key phrase]] becomes <em class="mark">, a line
// feed a <br>. The text is escaped first. Screen readers read it as plain text. Use it sparingly: one phrase a paragraph.
func markup(s string) template.HTML {
	e := template.HTMLEscapeString(s)
	e = markRE.ReplaceAllString(e, `<em class="mark">$1</em>`)
	return template.HTML(strings.ReplaceAll(e, "\n", " <br>")) // the space keeps the text plain for a screen reader
}

// plain is the same text without the markers, for the places that are not the page's own markup (a description, a summary).
func plain(s string) string {
	return strings.Join(strings.Fields(strings.ReplaceAll(markRE.ReplaceAllString(s, "$1"), "\n", " ")), " ")
}

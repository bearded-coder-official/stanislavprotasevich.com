// Command site serves the portfolio.
//
//	site                      serve on :8080
//	site -dev -draft          edit mode: files are re-read on every request, missing clips show as slates
//	site -check               validate the content and list media that is still missing
//	site -visits              summarise who opened which page
//	site -messages            print what came through the contact form
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"time"

	_ "time/tzdata" // the clock in the bar must know the time zone on any host

	"sprime/internal/content"
	"sprime/internal/site"
	"sprime/web"
)

func main() {
	var (
		addr       = flag.String("addr", ":8080", "address to listen on")
		contentDir = flag.String("content", "content", "directory with a folder per language (en/site.json, en/profiles/) and files/")
		mediaDir   = flag.String("media", "media", "directory with clips, stills and posters")
		baseURL    = flag.String("base-url", "https://stanislavprotasevich.com", "public address of the site, for canonical links, the sitemap and structured data")
		dataDir    = flag.String("data", "data", "directory for the visit log")
		webDir     = flag.String("web", "web", "templates and static files, read from disk in -dev mode")
		dev        = flag.Bool("dev", false, "re-read content, templates and static files on every request")
		draft      = flag.Bool("draft", false, "show chapters whose media is missing, as slates, and serve /_shots")
		trustProxy = flag.Bool("trust-proxy", false, "take the client address from X-Forwarded-For")
		check      = flag.Bool("check", false, "validate content, list missing media, and exit")
		visits     = flag.Bool("visits", false, "summarise the visit log and exit")
		messages   = flag.Bool("messages", false, "print the contact messages and exit")
		topics     = flag.Bool("telegram-topics", false, "create the Telegram group's topics Visits and Messages if they do not exist, print their ids and exit")
	)
	flag.Parse()
	log := slog.New(slog.NewTextHandler(os.Stderr, nil))

	if *visits {
		if err := summarise(filepath.Join(*dataDir, "visits.jsonl")); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}

	if *messages {
		b, err := os.ReadFile(filepath.Join(*dataDir, "messages.jsonl"))
		if errors.Is(err, os.ErrNotExist) || len(b) == 0 {
			fmt.Println("No messages yet.")
			return
		}
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		sc := bufio.NewScanner(strings.NewReader(string(b)))
		sc.Buffer(make([]byte, 0, 64<<10), 1<<20)
		for sc.Scan() {
			var m struct{ T, P, Name, Email, Text string }
			if json.Unmarshal(sc.Bytes(), &m) != nil {
				continue
			}
			fmt.Printf("%s  page: %s\n%s <%s>\n%s\n\n", m.T, m.P, m.Name, m.Email, m.Text)
		}
		return
	}

	if *topics {
		token, chat := os.Getenv("TELEGRAM_BOT_TOKEN"), os.Getenv("TELEGRAM_CHAT_ID")
		if token == "" || chat == "" {
			fmt.Fprintln(os.Stderr, "set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID first")
			os.Exit(1)
		}
		have := map[string]string{}
		for _, t := range site.TopicNames {
			have[t.Env] = os.Getenv(t.Env)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if err := site.EnsureTopics(ctx, &http.Client{Timeout: 15 * time.Second}, "", token, chat, *dataDir, have, os.Stdout); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		fmt.Println("Put these in .env and restart the server.")
		return
	}

	if *check {
		lib, err := content.Load(*contentDir, *mediaDir)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		missing := lib.Missing()
		fmt.Printf("content ok: %d projects, profiles: %v\n", len(lib.Site.Projects), lib.Slugs())
		if len(missing) == 0 {
			fmt.Println("media ok: every chapter is ready")
			return
		}
		fmt.Printf("%d still to record; they stay off the page outside -draft:\n", len(missing))
		for _, m := range missing {
			fmt.Println("  " + m)
		}
		os.Exit(2)
	}

	var webFS fs.FS = web.FS
	if *dev {
		webFS = os.DirFS(*webDir)
	}
	// Contact messages are always written to data/messages.jsonl. With a bot
	// token and a chat id in the environment, each one is also sent to Telegram.
	var notify site.Notifier
	if token, chat := os.Getenv("TELEGRAM_BOT_TOKEN"), os.Getenv("TELEGRAM_CHAT_ID"); token != "" && chat != "" {
		notify = &site.Telegram{Token: token, ChatID: chat, Topic: strings.TrimSpace(os.Getenv("TELEGRAM_MESSAGES_TOPIC")), Client: &http.Client{Timeout: 15 * time.Second}}
	}
	var turnstile *site.Turnstile
	if key, secret := strings.TrimSpace(os.Getenv("TURNSTILE_SITE_KEY")), strings.TrimSpace(os.Getenv("TURNSTILE_SECRET")); key != "" && secret != "" {
		turnstile = &site.Turnstile{SiteKey: key, Secret: secret, Client: &http.Client{Timeout: 8 * time.Second}}
	}
	log.Info("contact form", "turnstile", turnstile != nil)
	// With the same two variables, each page a person opens is announced too (see README, Visit alerts).
	alerts, status := site.VisitAlertsFromEnv(log)
	log.Info("visit alerts: " + status)
	srv, err := site.New(site.Options{
		// The email address and the phone number are not in the content, which is public: SITE_EMAIL and SITE_PHONE.
		Email: strings.TrimSpace(os.Getenv("SITE_EMAIL")), Phone: strings.TrimSpace(os.Getenv("SITE_PHONE")),
		BaseURL: *baseURL, ContentDir: *contentDir, MediaDir: *mediaDir, DataDir: *dataDir, WebFS: webFS,
		Dev: *dev, Draft: *draft, TrustProxy: *trustProxy, Notify: notify, Turnstile: turnstile, Alerts: alerts, Log: log,
	})
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}

	httpSrv := &http.Server{
		Addr:              *addr,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       2 * time.Minute,
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	drained := make(chan struct{})
	go func() {
		<-ctx.Done()
		// Let responses in flight finish: someone may be half way through a clip.
		shut, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		httpSrv.Shutdown(shut)
		close(drained)
	}()

	lib := srv.Library()
	log.Info("serving", "addr", *addr, "profiles", lib.Slugs(), "dev", *dev, "draft", *draft, "waiting_for_media", len(lib.Missing()))
	if missing := lib.Missing(); len(missing) > 0 && !*draft {
		log.Warn("some media is not in place; those chapters are left out", "missing", missing)
	}
	if err := httpSrv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	<-drained
}

// summarise prints, per profile, when it was opened and how far each reader got.
func summarise(path string) error {
	f, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		fmt.Println("No visits recorded yet.")
		return nil
	}
	if err != nil {
		return err
	}
	defer f.Close()

	type reader struct {
		first, last string
		device      string
		reached     []string
		seen        map[string]bool
	}
	profiles := map[string]map[string]*reader{}
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 64<<10), 1<<20)
	for sc.Scan() {
		var v struct{ T, P, E, S, V, D string }
		if json.Unmarshal(sc.Bytes(), &v) != nil || v.P == "" {
			continue
		}
		if profiles[v.P] == nil {
			profiles[v.P] = map[string]*reader{}
		}
		key := v.V
		if key == "" {
			key = "(not tracked)"
		}
		rd := profiles[v.P][key]
		if rd == nil {
			rd = &reader{first: v.T, device: v.D, seen: map[string]bool{}}
			profiles[v.P][key] = rd
		}
		rd.last = v.T
		if v.E == "reach" && !rd.seen[v.S] {
			rd.seen[v.S] = true
			rd.reached = append(rd.reached, v.S)
		}
	}
	if err := sc.Err(); err != nil {
		return err
	}

	names := make([]string, 0, len(profiles))
	for p := range profiles {
		names = append(names, p)
	}
	sort.Strings(names)
	for _, p := range names {
		fmt.Printf("%s: %d reader(s)\n", p, len(profiles[p]))
		keys := make([]string, 0, len(profiles[p]))
		for k := range profiles[p] {
			keys = append(keys, k)
		}
		sort.Slice(keys, func(i, j int) bool { return profiles[p][keys[i]].first < profiles[p][keys[j]].first })
		for _, k := range keys {
			rd := profiles[p][k]
			fmt.Printf("  %s  %-7s  %s to %s  reached: %v\n", k, rd.device, rd.first, rd.last, rd.reached)
		}
	}
	return nil
}

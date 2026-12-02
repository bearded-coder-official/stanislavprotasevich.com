package site

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"log/slog"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Visit alerts: when a person opens a page, a short message goes to the owner's
// Telegram chat with the page, the address and what the MaxMind databases say
// about it. Nothing is stored on disk. The page never waits for it: messages go
// through a small queue and are dropped when it is full.

const (
	alertQueue   = 32
	alertTimeout = 5 * time.Second
	alertEvery   = 30 * time.Minute // per address and page
	alertZone    = "America/Vancouver"
)

// VisitAlerts announces page visits in a Telegram chat.
type VisitAlerts struct {
	token, chat string
	topic       string // TELEGRAM_VISITS_TOPIC: the forum topic ("Visits") the alerts go to; the chat itself when empty
	base        string // the Bot API address; a test server in tests
	client      *http.Client
	city, asn   *mmdb
	ignore      []netip.Prefix
	loc         *time.Location
	log         *slog.Logger
	now         func() time.Time

	mu     sync.Mutex
	seen   map[string]time.Time  // address and page -> last alert
	visits map[string]visitCount // address -> visits in this run of the server
	queue  chan pageVisit
}

type visitCount struct {
	n     int
	first time.Time
}

type pageVisit struct {
	Time               time.Time
	Path, Company, IP  string
	Referrer, UA, Lang string
	Count              int       // this address's visits in this run, this one included
	First              time.Time // the first of them
	Earlier            int       // for a contact message: the address's visits before it
}

// VisitAlertsFromEnv configures the alerts from TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID,
// GEOIP_CITY_DB, GEOIP_ASN_DB (GeoLite2-ASN or GeoIP2-ISP) and NOTIFY_IGNORE_IPS. It returns nil when the token or
// chat id is missing, and a one-line status for the log that holds no secret.
func VisitAlertsFromEnv(log *slog.Logger) (*VisitAlerts, string) {
	token, chat := os.Getenv("TELEGRAM_BOT_TOKEN"), os.Getenv("TELEGRAM_CHAT_ID")
	if token == "" || chat == "" {
		return nil, "off (TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID not set)"
	}
	status := []string{"on"}
	open := func(env, name string) *mmdb {
		p := os.Getenv(env)
		if p == "" {
			status = append(status, name+" db not set")
			return nil
		}
		db, err := openMMDB(p)
		if err != nil {
			status = append(status, name+" db not loaded: "+err.Error())
			return nil
		}
		status = append(status, name+" db loaded")
		return db
	}
	city, asn := open("GEOIP_CITY_DB", "city"), open("GEOIP_ASN_DB", "asn")
	a := newVisitAlerts(token, chat, "https://api.telegram.org", city, asn, os.Getenv("NOTIFY_IGNORE_IPS"), log)
	if t := strings.TrimSpace(os.Getenv("TELEGRAM_VISITS_TOPIC")); t != "" {
		a.topic = t
		status = append(status, "to topic "+t)
	}
	go a.run()
	if n := len(a.ignore); n > 0 {
		status = append(status, strconv.Itoa(n)+" ignored address(es)")
	}
	return a, strings.Join(status, ", ")
}

func newVisitAlerts(token, chat, base string, city, asn *mmdb, ignore string, log *slog.Logger) *VisitAlerts {
	if log == nil {
		log = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	loc, err := time.LoadLocation(alertZone)
	if err != nil {
		loc = time.UTC
	}
	a := &VisitAlerts{token: token, chat: chat, base: base, client: &http.Client{Timeout: alertTimeout},
		city: city, asn: asn, loc: loc, log: log, now: time.Now,
		seen: map[string]time.Time{}, visits: map[string]visitCount{}, queue: make(chan pageVisit, alertQueue)}
	for _, s := range strings.Split(ignore, ",") {
		s = strings.TrimSpace(s)
		if p, err := netip.ParsePrefix(s); err == nil {
			a.ignore = append(a.ignore, p.Masked())
		} else if ip, err := netip.ParseAddr(s); err == nil {
			ip = ip.Unmap()
			a.ignore = append(a.ignore, netip.PrefixFrom(ip, ip.BitLen()))
		}
	}
	return a
}

// Visit is called for a page that is being served. It returns at once.
func (a *VisitAlerts) Visit(r *http.Request, company string, trustProxy bool) {
	if a == nil || r.Method != http.MethodGet || !isPagePath(r.URL.Path) || isBot(r.UserAgent()) {
		return
	}
	ip := clientIP(r, trustProxy)
	if a.ignored(ip) {
		return
	}
	now := a.now()
	count := a.count(ip, now)
	if !a.allow(ip+" "+r.URL.Path, now) {
		return
	}
	v := pageVisit{Time: now, Path: r.URL.Path, Company: company, IP: ip,
		Referrer: r.Referer(), UA: r.UserAgent(), Lang: r.Header.Get("Accept-Language"), Count: count.n, First: count.first}
	select {
	case a.queue <- v:
	default: // full: this one is not announced
	}
}

// isPagePath: only the pages written for one company are announced; the home page is not (owner, 2026-12-01).
func isPagePath(p string) bool {
	slug, ok := strings.CutPrefix(p, "/for/")
	return ok && slug != "" && !strings.Contains(slug, "/")
}

var botWords = []string{"bot", "crawl", "spider", "slurp", "scrap", "preview", "fetch", "curl", "wget", "python",
	"go-http-client", "java/", "okhttp", "axios", "headless", "phantomjs", "lighthouse", "pingdom", "uptime",
	"monitor", "facebookexternalhit", "embedly", "whatsapp", "skype", "vkshare", "httpclient", "libwww", "feed"}

func isBot(ua string) bool {
	ua = strings.ToLower(ua)
	if !strings.HasPrefix(ua, "mozilla/") && !strings.HasPrefix(ua, "opera/") {
		return true // every browser people use says Mozilla/
	}
	for _, w := range botWords {
		if strings.Contains(ua, w) {
			return true
		}
	}
	return false
}

func (a *VisitAlerts) ignored(ip string) bool {
	addr, err := netip.ParseAddr(ip)
	if err != nil {
		return false
	}
	addr = addr.Unmap()
	for _, p := range a.ignore {
		if p.Contains(addr) {
			return true
		}
	}
	return false
}

// count notes one more visit from an address, alerted or not. The memory is small and
// starts over when it fills.
func (a *VisitAlerts) count(ip string, now time.Time) visitCount {
	a.mu.Lock()
	defer a.mu.Unlock()
	c, ok := a.visits[ip]
	if !ok {
		if len(a.visits) >= 4096 {
			clear(a.visits)
		}
		c.first = now
	}
	c.n++
	a.visits[ip] = c
	return c
}

func (a *VisitAlerts) allow(key string, now time.Time) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	if t, ok := a.seen[key]; ok && now.Sub(t) < alertEvery {
		return false
	}
	if len(a.seen) > 4096 {
		for k, t := range a.seen {
			if now.Sub(t) >= alertEvery {
				delete(a.seen, k)
			}
		}
	}
	a.seen[key] = now
	return true
}

func (a *VisitAlerts) run() {
	for v := range a.queue {
		text := formatVisit(v, a.geo(v.IP), a.loc)
		ctx, cancel := context.WithTimeout(context.Background(), alertTimeout)
		if err := a.send(ctx, text); err != nil {
			a.log.Warn("visit alert not sent", "err", err)
		}
		cancel()
	}
}

// ---- what the databases say ----

type geoInfo struct {
	// From the City database (GeoLite2 or GeoIP2).
	CountryCode, Country, City, Postal, TimeZone string
	Regions                                      []string // largest first; GeoIP2 may have two
	Lat, Lon                                     float64
	HasLoc                                       bool
	Radius, Metro                                uint // accuracy in km; US metro (DMA) code
	// From the ASN database (GeoLite2-ASN), or the ISP one (GeoIP2-ISP) with the rest.
	ASN               uint
	ASOrg             string
	ISP, Org          string
	MobileCC, MobileN string
}

func (a *VisitAlerts) geo(ip string) geoInfo {
	var g geoInfo
	addr, err := netip.ParseAddr(ip)
	if err != nil {
		return g
	}
	str := func(v any) string { s, _ := v.(string); return s }
	if a.city != nil {
		if r, err := a.city.lookup(addr); err == nil && r != nil {
			c := mmGet(r, "country")
			if c == nil {
				c = mmGet(r, "registered_country")
			}
			g.CountryCode, g.Country = str(mmGet(c, "iso_code")), str(mmGet(c, "names", "en"))
			subs, _ := mmGet(r, "subdivisions").([]any)
			for i := range subs {
				if s := str(mmGet(subs, i, "names", "en")); s != "" {
					g.Regions = append(g.Regions, s)
				}
			}
			g.City = str(mmGet(r, "city", "names", "en"))
			g.Postal = str(mmGet(r, "postal", "code"))
			lat, ok1 := mmGet(r, "location", "latitude").(float64)
			lon, ok2 := mmGet(r, "location", "longitude").(float64)
			g.Lat, g.Lon, g.HasLoc = lat, lon, ok1 && ok2
			g.Radius = mmUint(mmGet(r, "location", "accuracy_radius"))
			g.Metro = mmUint(mmGet(r, "location", "metro_code"))
			g.TimeZone = str(mmGet(r, "location", "time_zone"))
		}
	}
	if a.asn != nil {
		if r, err := a.asn.lookup(addr); err == nil && r != nil {
			g.ASN = mmUint(r["autonomous_system_number"])
			g.ASOrg = str(r["autonomous_system_organization"])
			g.ISP, g.Org = str(r["isp"]), str(r["organization"])
			g.MobileCC, g.MobileN = str(r["mobile_country_code"]), str(r["mobile_network_code"])
		}
	}
	return g
}

// company is the organization behind the address when it looks like a company rather
// than a consumer, mobile or hosting network; "" otherwise. Only the ISP edition has it.
func (g geoInfo) company() string {
	if g.Org == "" || g.MobileCC != "" || looksLikeNetwork(g.Org) {
		return ""
	}
	return g.Org
}

// Words and names that mark an access, mobile or hosting network. A whole word must match.
var networkWords = map[string]bool{
	"communications": true, "communication": true, "telecom": true, "telekom": true, "telecommunications": true,
	"telecommunication": true, "cable": true, "cablevision": true, "broadband": true, "wireless": true, "mobile": true,
	"mobility": true, "cellular": true, "internet": true, "isp": true, "fiber": true, "fibre": true, "dsl": true,
	"telephone": true, "telephony": true, "satellite": true, "hosting": true, "datacenter": true, "vpn": true,
	"cloud": true, "servers": true, "colocation": true,
	"comcast": true, "xfinity": true, "verizon": true, "at&t": true, "spectrum": true, "charter": true, "cox": true,
	"centurylink": true, "lumen": true, "frontier": true, "optimum": true, "altice": true, "t-mobile": true,
	"shaw": true, "telus": true, "rogers": true, "bell": true, "videotron": true, "cogeco": true, "eastlink": true,
	"sasktel": true, "starlink": true, "vodafone": true, "orange": true, "o2": true, "telefonica": true, "movistar": true,
	"bt": true, "sky": true, "virgin": true, "telstra": true, "optus": true, "kddi": true, "ntt": true, "softbank": true,
	"rostelecom": true, "beeline": true, "megafon": true, "mts": true, "amazon": true, "aws": true, "digitalocean": true,
	"ovh": true, "hetzner": true, "linode": true, "akamai": true, "cloudflare": true, "vultr": true, "leaseweb": true,
	"m247": true, "choopa": true, "fastly": true,
}

func looksLikeNetwork(org string) bool {
	for _, w := range strings.FieldsFunc(strings.ToLower(org), func(r rune) bool {
		return r == ' ' || r == ',' || r == '.' || r == '(' || r == ')' || r == '/'
	}) {
		if networkWords[w] {
			return true
		}
	}
	return false
}

// ---- the message ----

// alertEsc escapes a value for Telegram's HTML and keeps it short.
func alertEsc(s string) string {
	if r := []rune(s); len(r) > 200 {
		s = string(r[:200]) + "…"
	}
	return html.EscapeString(s)
}

// visitorTag is the same tag for every visit and message from one address (an IPv6 household, its /64), so a tap on it
// in Telegram lists them all.
func visitorTag(ip string) string {
	key := ip
	if a, err := netip.ParseAddr(ip); err == nil {
		a = a.Unmap().WithZone("")
		key = a.String()
		if a.Is6() {
			if p, err := a.Prefix(64); err == nil {
				key = p.String()
			}
		}
	}
	sum := sha256.Sum256([]byte(key))
	return "#v_" + hex.EncodeToString(sum[:4])
}

// Sender is who is posting the contact form, as a visit alert would describe them. An address that opened a company
// page since the server started brings the number and the time of those visits.
func (a *VisitAlerts) Sender(r *http.Request, path string, trustProxy bool, now time.Time) (pageVisit, geoInfo, *time.Location) {
	ip := clientIP(r, trustProxy)
	v := pageVisit{Time: now, Path: path, IP: ip, UA: r.UserAgent(), Lang: r.Header.Get("Accept-Language")}
	if a == nil {
		loc, err := time.LoadLocation(alertZone)
		if err != nil {
			loc = time.UTC
		}
		return v, geoInfo{}, loc
	}
	a.mu.Lock()
	c := a.visits[ip]
	a.mu.Unlock()
	v.Earlier, v.First = c.n, c.first
	return v, a.geo(ip), a.loc
}

// formatVisit writes the alert as a Telegram HTML card: who and which page in bold, then
// where and when, the network, the device, a note for a returning address, and the raw
// details folded away. Every value is escaped; a part is left out when it is unknown.
func formatVisit(v pageVisit, g geoInfo, loc *time.Location) string {
	esc := alertEsc
	var lines []string

	// Who, and which page: "Someone on the Eyeline page", with the page as a tag to search by.
	page, tag := "the home page", "home"
	if v.Path != "/" {
		slug := strings.Trim(strings.TrimPrefix(v.Path, "/for/"), "/")
		name := v.Company
		if name == "" {
			name = slug
		}
		page = "the " + esc(name) + " page"
		tag = hashtag(slug)
	}
	who := g.company()
	if who != "" {
		lines = append(lines, "🏢 <b>"+esc(who)+" on "+page+"</b>")
	} else {
		lines = append(lines, "👀 <b>Someone on "+page+"</b>")
	}
	tags := []string{"#" + tag}
	if who != "" {
		tags = append(tags, "#"+hashtag(who))
	}
	if v.Count > 1 {
		tags = append(tags, "#returning")
	}
	tags = append(tags, visitorTag(v.IP))
	lines = append(lines, strings.Join(tags, " "), "")
	return strings.Join(lines, "\n") + "\n" + formatVisitor(v, g, loc)
}

// formatVisitor is the part a visit and a contact message share, so the two can be matched: where the person is, the
// times, the network, the device, earlier visits, and the raw details folded away.
func formatVisitor(v pageVisit, g geoInfo, loc *time.Location) string {
	esc := alertEsc
	var lines []string
	add := func(icon string, parts ...string) {
		if p := nonEmpty(parts...); len(p) > 0 {
			lines = append(lines, icon+" "+strings.Join(p, " · "))
		}
	}
	gap := func() {
		if len(lines) > 0 && lines[len(lines)-1] != "" {
			lines = append(lines, "")
		}
	}

	// Where they are and what time it is there and here.
	here := v.Time.In(loc)
	hereName := loc.String()
	if i := strings.LastIndex(hereName, "/"); i >= 0 {
		hereName = strings.ReplaceAll(hereName[i+1:], "_", " ")
	}
	when := here.Format("15:04") + " in " + hereName
	if tz, err := time.LoadLocation(g.TimeZone); g.TimeZone != "" && err == nil {
		there := v.Time.In(tz)
		switch {
		case there.Format("2006-01-02 15:04") == here.Format("2006-01-02 15:04"):
			when = here.Format("15:04") + " there and in " + hereName
		case there.YearDay() != here.YearDay():
			when = there.Format("Mon 15:04") + " there, " + when
		default:
			when = there.Format("15:04") + " there, " + when
		}
	}
	place := strings.Join(nonEmpty(g.City, first(g.Regions), g.Country), ", ")
	if f := flag(g.CountryCode); f != "🏳" && place != "" {
		place += " " + f
	}
	add("📍", esc(place))
	add("🕒", when)
	gap()

	// The network and the device.
	network := firstOf(g.ISP, firstOf(g.Org, g.ASOrg))
	asn := ""
	if g.ASN != 0 {
		asn = "AS" + strconv.FormatUint(uint64(g.ASN), 10)
	}
	mobile := ""
	if g.MobileCC != "" {
		mobile = "mobile"
	}
	add("🛰", esc(network), asn, mobile)
	br, sys, dev := parseUA(v.UA)
	add("💻", esc(strings.Join(nonEmpty(noVersion(br), strings.Join(nonEmpty(noVersion(sys), dev), ", ")), " on ")))
	add("🗣", esc(languages(v.Lang)))
	if h := refHost(v.Referrer); h != "" {
		add("↪️", "from "+esc(h))
	}

	// A returning address.
	if v.Count > 1 {
		n := ordinal(v.Count) + " visit"
		if f := v.First.In(loc); f.Format("2006-01-02") == here.Format("2006-01-02") {
			n += " today"
		} else {
			n += ", first on " + f.Format("Mon 2 Jan")
		}
		gap()
		add("🔁", n)
	}
	if v.Earlier > 0 { // a message from an address that has opened a company page
		n := "opened a company page before"
		if v.Earlier > 1 {
			n = "opened a company page " + strconv.Itoa(v.Earlier) + " times before"
		}
		gap()
		add("🔁", n+", first on "+v.First.In(loc).Format("Mon 2 Jan, 15:04"))
	}
	gap()

	// The raw details, folded.
	var raw []string
	rawLine := func(label string, parts ...string) {
		if p := nonEmpty(parts...); len(p) > 0 {
			raw = append(raw, "<i>"+label+"</i> "+strings.Join(p, " · "))
		}
	}
	rawLine("IP", "<code>"+esc(v.IP)+"</code>")
	rawLine("ASN", strings.TrimPrefix(asn, "AS"), esc(g.ASOrg))
	if g.Org != "" && g.Org != g.ISP {
		rawLine("Org", esc(g.Org))
	}
	if g.MobileCC != "" {
		rawLine("Mobile", esc(g.MobileCC+"/"+g.MobileN))
	}
	if g.HasLoc {
		u := fmt.Sprintf("https://www.openstreetmap.org/?mlat=%.4f&mlon=%.4f#map=11/%.4f/%.4f", g.Lat, g.Lon, g.Lat, g.Lon)
		radius := ""
		if g.Radius > 0 {
			radius = fmt.Sprintf("±%d km", g.Radius)
		}
		rawLine("Near", fmt.Sprintf(`<a href="%s">%.4f, %.4f</a>`, esc(u), g.Lat, g.Lon), radius)
	}
	area := ""
	if len(g.Regions) > 1 {
		area = esc(strings.Join(g.Regions, " › "))
	}
	metro := ""
	if g.Metro != 0 {
		metro = "metro " + strconv.FormatUint(uint64(g.Metro), 10)
	}
	rawLine("Postal", esc(g.Postal), area, metro)
	rawLine("Page", "<code>"+esc(v.Path)+"</code>", here.Format("Mon 2 Jan, 15:04"))
	return strings.Join(lines, "\n") + "<blockquote expandable>" + strings.Join(raw, "\n") + "</blockquote>"
}

// hashtag makes a Telegram tag from a name: lower case letters, digits and underscores only.
func hashtag(s string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(s) {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9':
			b.WriteRune(r)
		case r == ' ' || r == '-' || r == '_' || r == '.':
			if b.Len() > 0 && !strings.HasSuffix(b.String(), "_") {
				b.WriteByte('_')
			}
		}
	}
	t := strings.Trim(b.String(), "_")
	if t == "" {
		return "page"
	}
	return t
}

func first(s []string) string {
	if len(s) == 0 {
		return ""
	}
	return s[0]
}

// noVersion drops a trailing version number: "Chrome 131" -> "Chrome".
func noVersion(s string) string {
	if i := strings.LastIndex(s, " "); i > 0 && strings.Trim(s[i+1:], "0123456789.") == "" {
		return s[:i]
	}
	return s
}

func ordinal(n int) string {
	suffix := "th"
	if n%100 < 11 || n%100 > 13 {
		switch n % 10 {
		case 1:
			suffix = "st"
		case 2:
			suffix = "nd"
		case 3:
			suffix = "rd"
		}
	}
	return strconv.Itoa(n) + suffix
}

// flag turns a two-letter country code into its flag emoji.
func flag(code string) string {
	if len(code) != 2 {
		return "🏳"
	}
	code = strings.ToUpper(code)
	if code[0] < 'A' || code[0] > 'Z' || code[1] < 'A' || code[1] > 'Z' {
		return "🏳"
	}
	return string([]rune{rune(code[0]) - 'A' + 0x1F1E6, rune(code[1]) - 'A' + 0x1F1E6})
}

func refHost(ref string) string {
	u, err := url.Parse(ref)
	if err != nil || u.Host == "" {
		return ""
	}
	return strings.TrimPrefix(u.Hostname(), "www.")
}

// languages keeps the first two languages of Accept-Language, without weights and
// without a second tag for a language already named ("en-US, en" is "en-US").
func languages(h string) string {
	var out []string
	seen := map[string]bool{}
	for _, part := range strings.Split(h, ",") {
		tag, _, _ := strings.Cut(part, ";")
		tag = strings.TrimSpace(tag)
		base, _, _ := strings.Cut(strings.ToLower(tag), "-")
		if tag != "" && tag != "*" && !seen[base] {
			seen[base] = true
			out = append(out, tag)
		}
		if len(out) == 2 {
			break
		}
	}
	return strings.Join(out, ", ")
}

func nonEmpty(s ...string) []string {
	out := s[:0]
	for _, x := range s {
		if x != "" {
			out = append(out, x)
		}
	}
	return out
}

// parseUA names the browser, the system and the kind of device with a few rules.
func parseUA(ua string) (browser, system, device string) {
	has := func(s string) bool { return strings.Contains(ua, s) }
	ver := func(key string) string {
		i := strings.Index(ua, key)
		if i < 0 {
			return ""
		}
		v := ua[i+len(key):]
		if j := strings.IndexAny(v, ". ;)"); j >= 0 {
			v = v[:j]
		}
		return v
	}
	named := func(name, key string) string { return strings.TrimSpace(name + " " + ver(key)) }
	switch {
	case has("Edg/"):
		browser = named("Edge", "Edg/")
	case has("EdgiOS/"):
		browser = named("Edge", "EdgiOS/")
	case has("OPR/"):
		browser = named("Opera", "OPR/")
	case has("SamsungBrowser/"):
		browser = named("Samsung Internet", "SamsungBrowser/")
	case has("YaBrowser/"):
		browser = named("Yandex", "YaBrowser/")
	case has("Firefox/"):
		browser = named("Firefox", "Firefox/")
	case has("FxiOS/"):
		browser = named("Firefox", "FxiOS/")
	case has("CriOS/"):
		browser = named("Chrome", "CriOS/")
	case has("Chrome/"):
		browser = named("Chrome", "Chrome/")
	case has("Safari/") && has("Version/"):
		browser = named("Safari", "Version/")
	}
	switch {
	case has("iPhone"):
		system = "iOS"
	case has("iPad"):
		system = "iPadOS"
	case has("Android"):
		system = named("Android", "Android ")
	case has("Windows"):
		system = "Windows"
	case has("CrOS"):
		system = "ChromeOS"
	case has("Mac OS X"), has("Macintosh"):
		system = "macOS"
	case has("Linux"):
		system = "Linux"
	}
	switch {
	case has("iPad"), has("Tablet"), has("Android") && !has("Mobile"):
		device = "tablet"
	case has("Mobi"), has("iPhone"), has("Android"):
		device = "phone"
	case ua != "":
		device = "desktop"
	}
	return
}

// ---- Telegram ----

func (a *VisitAlerts) send(ctx context.Context, text string) error {
	form := url.Values{"chat_id": {a.chat}, "text": {text}, "parse_mode": {"HTML"}, "disable_web_page_preview": {"true"}}
	if a.topic != "" {
		form.Set("message_thread_id", a.topic)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, a.base+"/bot"+a.token+"/sendMessage", strings.NewReader(form.Encode()))
	if err != nil {
		return errors.New("telegram: could not build the request")
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	res, err := a.client.Do(req)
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
		var body struct {
			Description string `json:"description"`
		}
		json.NewDecoder(io.LimitReader(res.Body, 4096)).Decode(&body)
		d := strings.ReplaceAll(body.Description, a.token, "…")
		return fmt.Errorf("telegram: status %d %s", res.StatusCode, strings.TrimSpace(d))
	}
	return nil
}

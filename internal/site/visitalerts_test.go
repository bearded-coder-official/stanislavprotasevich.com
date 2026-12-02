package site

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

const (
	chromeMac   = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
	safariPhone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1"
)

func testAlerts(t *testing.T, base string, ignore string) *VisitAlerts {
	t.Helper()
	return newVisitAlerts("123:SECRET", "-100042", base, testCityDB(t, 24), nil, ignore, nil)
}

func visitReq(method, path, ua, remote string) *http.Request {
	r := httptest.NewRequest(method, path, nil)
	r.Header.Set("User-Agent", ua)
	r.RemoteAddr = remote
	return r
}

// Three alerts as the owner sees them. It is 15:05 in Vancouver.
var (
	goldenAt = time.Date(2026, 7, 14, 22, 5, 0, 0, time.UTC) // a summer date: zone rules settled everywhere

	goldenCompany = struct {
		v    pageVisit
		g    geoInfo
		want string
	}{
		pageVisit{Time: goldenAt, Path: "/for/eyeline", Company: "Eyeline", IP: "69.53.224.10", Count: 1, First: goldenAt,
			Referrer: "https://www.linkedin.com/in/someone/", UA: chromeMac, Lang: "en-US,en;q=0.9"},
		geoInfo{CountryCode: "US", Country: "United States", City: "Los Gatos", Regions: []string{"California"}, Postal: "95032",
			TimeZone: "America/Los_Angeles", Lat: 37.2266, Lon: -121.9746, HasLoc: true, Radius: 10, Metro: 807,
			ASN: 7922, ASOrg: "COMCAST-7922", ISP: "Comcast Business", Org: "Netflix"},
		`🏢 <b>Netflix on the Eyeline page</b>
#eyeline #netflix #v_358324d9

📍 Los Gatos, California, United States 🇺🇸
🕒 15:05 there and in Vancouver

🛰 Comcast Business · AS7922
💻 Chrome on macOS, desktop
🗣 en-US
↪️ from linkedin.com
<blockquote expandable><i>IP</i> <code>69.53.224.10</code>
<i>ASN</i> 7922 · COMCAST-7922
<i>Org</i> Netflix
<i>Near</i> <a href="https://www.openstreetmap.org/?mlat=37.2266&amp;mlon=-121.9746#map=11/37.2266/-121.9746">37.2266, -121.9746</a> · ±10 km
<i>Postal</i> 95032 · metro 807
<i>Page</i> <code>/for/eyeline</code> · Tue 14 Jul, 15:05</blockquote>`,
	}

	goldenConsumer = struct {
		v    pageVisit
		g    geoInfo
		want string
	}{
		pageVisit{Time: goldenAt, Path: "/for/eyeline", Company: "Eyeline", IP: "86.128.4.20", Count: 2, First: goldenAt.Add(-3 * time.Hour),
			UA: safariPhone, Lang: "en-GB,en;q=0.9"},
		geoInfo{CountryCode: "GB", Country: "United Kingdom", City: "London", Regions: []string{"England", "Greater London"}, Postal: "EC1A",
			TimeZone: "Europe/London", Lat: 51.5164, Lon: -0.093, HasLoc: true, Radius: 20,
			ASN: 2856, ASOrg: "British Telecommunications PLC", ISP: "BT", Org: "BT"},
		`👀 <b>Someone on the Eyeline page</b>
#eyeline #returning #v_3a6f8bb9

📍 London, England, United Kingdom 🇬🇧
🕒 23:05 there, 15:05 in Vancouver

🛰 BT · AS2856
💻 Safari on iOS, phone
🗣 en-GB

🔁 2nd visit today
<blockquote expandable><i>IP</i> <code>86.128.4.20</code>
<i>ASN</i> 2856 · British Telecommunications PLC
<i>Near</i> <a href="https://www.openstreetmap.org/?mlat=51.5164&amp;mlon=-0.0930#map=11/51.5164/-0.0930">51.5164, -0.0930</a> · ±20 km
<i>Postal</i> EC1A · England › Greater London
<i>Page</i> <code>/for/eyeline</code> · Tue 14 Jul, 15:05</blockquote>`,
	}

	goldenPublic = struct {
		v    pageVisit
		g    geoInfo
		want string
	}{
		pageVisit{Time: goldenAt, Path: "/", IP: "24.80.0.1", Count: 3, First: goldenAt.Add(-26 * time.Hour),
			Referrer: "https://www.google.com/", UA: firefoxWindows, Lang: "ru-RU,ru;q=0.9,en;q=0.8"},
		geoInfo{CountryCode: "CA", Country: "Canada", City: "Vancouver", Regions: []string{"British Columbia"}, Postal: "V5T",
			TimeZone: "America/Vancouver", Lat: 49.2643, Lon: -123.0961, HasLoc: true, Radius: 5,
			ASN: 6327, ASOrg: "SHAW", ISP: "Shaw Communications", Org: "Shaw Communications"},
		`👀 <b>Someone on the home page</b>
#home #returning #v_0c0e6262

📍 Vancouver, British Columbia, Canada 🇨🇦
🕒 15:05 there and in Vancouver

🛰 Shaw Communications · AS6327
💻 Firefox on Windows, desktop
🗣 ru-RU, en
↪️ from google.com

🔁 3rd visit, first on Mon 13 Jul
<blockquote expandable><i>IP</i> <code>24.80.0.1</code>
<i>ASN</i> 6327 · SHAW
<i>Near</i> <a href="https://www.openstreetmap.org/?mlat=49.2643&amp;mlon=-123.0961#map=11/49.2643/-123.0961">49.2643, -123.0961</a> · ±5 km
<i>Postal</i> V5T
<i>Page</i> <code>/</code> · Tue 14 Jul, 15:05</blockquote>`,
	}
)

const firefoxWindows = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0"

func TestFormatVisitGolden(t *testing.T) {
	loc, err := time.LoadLocation(alertZone)
	if err != nil {
		t.Skip("no time zone data")
	}
	for name, c := range map[string]struct {
		v    pageVisit
		g    geoInfo
		want string
	}{"company": goldenCompany, "consumer": goldenConsumer, "public": goldenPublic} {
		if got := formatVisit(c.v, c.g, loc); got != c.want {
			t.Errorf("%s:\n%s\n--- want ---\n%s", name, got, c.want)
		}
	}
}

func TestFormatVisitEscapes(t *testing.T) {
	v := pageVisit{Time: goldenAt, Path: "/for/<x>", Company: "<AT&T> \"Labs\"", IP: "81.2.69.142", Count: 1,
		Referrer: "https://www.a&b.com/?x=<b>", UA: chromeMac, Lang: "<script>"}
	g := geoInfo{CountryCode: "CA", City: "<Van>", Regions: []string{"B&C"}, Postal: "<V6B>", ISP: "Shaw & Co",
		Org: "<Evil> & Sons", ASOrg: "<AS>", MobileCC: "<1>", MobileN: "&2"}
	got := formatVisit(v, g, time.UTC)
	for _, bad := range []string{"<x>", "<AT", "<Van>", "<V6B>", "<Evil>", "<AS>", "<script>", "<1>", "&2", "a&b", "Shaw & Co"} {
		if strings.Contains(got, bad) {
			t.Errorf("unescaped %q in:\n%s", bad, got)
		}
	}
	g.MobileCC = "" // off a carrier, the organization leads
	got += "\n" + formatVisit(v, g, time.UTC)
	for _, want := range []string{"<b>Someone on the &lt;AT&amp;T&gt; &#34;Labs&#34; page</b>", "&lt;1&gt;/&amp;2",
		"<b>&lt;Evil&gt; &amp; Sons on the &lt;AT&amp;T&gt; &#34;Labs&#34; page</b>", "&lt;Van&gt;, B&amp;C", "from a&amp;b.com"} {
		if !strings.Contains(got, want) {
			t.Errorf("missing %q in:\n%s", want, got)
		}
	}
	if n := strings.Count(got, "<blockquote expandable>"); n != 2 || !strings.HasSuffix(got, "</blockquote>") {
		t.Errorf("details not folded once at the end:\n%s", got)
	}
}

func TestFormatVisitLeavesOutWhatIsUnknown(t *testing.T) {
	got := formatVisit(pageVisit{Time: time.Unix(0, 0), Path: "/", IP: "2001:db8::1", UA: safariPhone}, geoInfo{}, time.UTC)
	want := "👀 <b>Someone on the home page</b>\n#home #v_b22e9121\n\n🕒 00:00 in UTC\n\n💻 Safari on iOS, phone\n" +
		"<blockquote expandable><i>IP</i> <code>2001:db8::1</code>\n<i>Page</i> <code>/</code> · Thu 1 Jan, 00:00</blockquote>"
	if got != want {
		t.Errorf("got:\n%s\nwant:\n%s", got, want)
	}
	// A letter whose company is unknown names the path.
	if got := formatVisit(pageVisit{Time: goldenAt, Path: "/for/acme"}, geoInfo{}, time.UTC); !strings.HasPrefix(got, "👀 <b>Someone on the acme page</b>\n#acme") {
		t.Errorf("got:\n%s", got)
	}
	// One emoji at most per line, and none inside the folded details.
	head, _, _ := strings.Cut(formatVisit(goldenPublic.v, goldenPublic.g, time.UTC), "<blockquote")
	for _, l := range strings.Split(strings.TrimSpace(head), "\n") {
		if _, rest, _ := strings.Cut(l, " "); strings.ContainsAny(rest, "🏢👀🕒📍🛰💻🔁") {
			t.Errorf("more than one emoji: %q", l)
		}
	}
}

func TestCompanyRule(t *testing.T) {
	cases := []struct {
		g    geoInfo
		want string
	}{
		{geoInfo{ISP: "Comcast Business", Org: "Netflix"}, "Netflix"},
		{geoInfo{ISP: "Industrial Light & Magic", Org: "Industrial Light & Magic"}, "Industrial Light & Magic"},
		{geoInfo{ISP: "Shaw Communications", Org: "Shaw Communications"}, ""},
		{geoInfo{ISP: "Telus Mobility", Org: "Acme Films", MobileCC: "302"}, ""}, // a phone on a carrier
		{geoInfo{ISP: "Google Servers", Org: "Google Servers"}, ""},
		{geoInfo{ISP: "DigitalOcean", Org: "DigitalOcean, LLC"}, ""},
		{geoInfo{ISP: "Comcast Cable", Org: "Comcast Cable"}, ""},
		{geoInfo{ASOrg: "NETFLIX-ASN"}, ""}, // the ASN edition has no organization: no guess
	}
	for _, c := range cases {
		if got := c.g.company(); got != c.want {
			t.Errorf("%+v: %q, want %q", c.g, got, c.want)
		}
	}
}

func TestReturningVisitorsAreCounted(t *testing.T) {
	a := testAlerts(t, "", "")
	now := time.Date(2026, 7, 14, 18, 0, 0, 0, time.UTC)
	a.now = func() time.Time { return now }
	r := visitReq("GET", "/for/acme", chromeMac, "81.2.69.142:5000")
	a.Visit(r, "Acme", false)
	a.Visit(r, "Acme", false) // within 30 minutes: counted, not announced
	now = now.Add(time.Hour)
	a.Visit(r, "Acme", false)
	a.Visit(visitReq("GET", "/for/acme", chromeMac, "81.2.69.200:5000"), "", false)
	if len(a.queue) != 3 {
		t.Fatalf("queued %d, want 3", len(a.queue))
	}
	first, third, other := <-a.queue, <-a.queue, <-a.queue
	if first.Count != 1 || third.Count != 3 || !third.First.Equal(first.Time) || other.Count != 1 {
		t.Fatalf("counts %d %d %d", first.Count, third.Count, other.Count)
	}
	loc, _ := time.LoadLocation(alertZone)
	if loc == nil {
		loc = time.UTC
	}
	if got := formatVisit(third, geoInfo{}, loc); !strings.Contains(got, "\n🔁 3rd visit today\n") {
		t.Errorf("got:\n%s", got)
	}
	third.First = third.Time.Add(-48 * time.Hour)
	if got := formatVisit(third, geoInfo{}, loc); !strings.Contains(got, "🔁 3rd visit, first on Sun 12 Jul") {
		t.Errorf("got:\n%s", got)
	}
	for n, want := range map[int]string{1: "1st", 2: "2nd", 3: "3rd", 4: "4th", 11: "11th", 12: "12th", 13: "13th", 21: "21st", 22: "22nd", 101: "101st", 111: "111th"} {
		if got := ordinal(n); got != want {
			t.Errorf("ordinal(%d) = %s", n, got)
		}
	}
}

func TestCityDatabaseFields(t *testing.T) {
	g := testAlerts(t, "", "").geo("81.2.69.142")
	if g.City != "Vancouver" || len(g.Regions) != 1 || g.Regions[0] != "British Columbia" || g.TimeZone != "America/Vancouver" ||
		g.Radius != 20 || g.Postal != "V6B" || !g.HasLoc {
		t.Errorf("%+v", g)
	}
}

func TestVisitFilters(t *testing.T) {
	a := testAlerts(t, "", "203.0.113.7, 10.0.0.0/8")
	cases := []struct {
		name   string
		r      *http.Request
		queued bool
	}{
		{"home page", visitReq("GET", "/", chromeMac, "81.2.69.142:5000"), false},
		{"letter", visitReq("GET", "/for/acme", chromeMac, "81.2.69.142:5000"), true},
		{"head", visitReq("HEAD", "/for/acme", chromeMac, "81.2.69.143:5000"), false},
		{"post", visitReq("POST", "/for/acme", chromeMac, "81.2.69.143:5000"), false},
		{"asset", visitReq("GET", "/static/abc/app.js", chromeMac, "81.2.69.143:5000"), false},
		{"robots", visitReq("GET", "/robots.txt", chromeMac, "81.2.69.143:5000"), false},
		{"deeper", visitReq("GET", "/for/acme/x", chromeMac, "81.2.69.143:5000"), false},
		{"googlebot", visitReq("GET", "/for/acme", "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", "81.2.69.143:5000"), false},
		{"preview", visitReq("GET", "/for/acme", "TelegramBot (like TwitterBot)", "81.2.69.143:5000"), false},
		{"curl", visitReq("GET", "/for/acme", "curl/8.4.0", "81.2.69.143:5000"), false},
		{"no agent", visitReq("GET", "/for/acme", "", "81.2.69.143:5000"), false},
		{"headless", visitReq("GET", "/for/acme", strings.Replace(chromeMac, "Chrome/", "HeadlessChrome/", 1), "81.2.69.143:5000"), false},
		{"ignored", visitReq("GET", "/for/acme", chromeMac, "203.0.113.7:5000"), false},
		{"ignored range", visitReq("GET", "/for/acme", chromeMac, "10.1.2.3:5000"), false},
	}
	for _, c := range cases {
		before := len(a.queue)
		a.Visit(c.r, "", false)
		if got := len(a.queue) > before; got != c.queued {
			t.Errorf("%s: queued %v, want %v", c.name, got, c.queued)
		}
	}
}

func TestVisitTrustsTheProxyOnlyWhenTold(t *testing.T) {
	a := testAlerts(t, "", "203.0.113.7")
	r := visitReq("GET", "/for/acme", chromeMac, "127.0.0.1:5000")
	r.Header.Set("X-Forwarded-For", "203.0.113.7, 127.0.0.1")
	a.Visit(r, "", true)
	if len(a.queue) != 0 {
		t.Fatal("the forwarded address is on the ignore list")
	}
	a.Visit(r, "", false)
	if v := <-a.queue; v.IP != "127.0.0.1" {
		t.Fatalf("without -trust-proxy the connection's address is used, got %s", v.IP)
	}
}

func TestVisitRateLimitAndFullQueue(t *testing.T) {
	a := testAlerts(t, "", "")
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	a.now = func() time.Time { return now }
	r := visitReq("GET", "/for/acme", chromeMac, "81.2.69.142:5000")
	a.Visit(r, "Acme", false)
	a.Visit(r, "Acme", false)
	a.Visit(visitReq("GET", "/for/beta", chromeMac, "81.2.69.142:5000"), "Beta", false) // another page counts apart
	if len(a.queue) != 2 {
		t.Fatalf("queued %d, want 2", len(a.queue))
	}
	now = now.Add(29 * time.Minute)
	a.Visit(r, "Acme", false)
	now = now.Add(2 * time.Minute)
	a.Visit(r, "Acme", false)
	if len(a.queue) != 3 {
		t.Fatalf("after 31 minutes queued %d, want 3", len(a.queue))
	}
	for i := 0; i < alertQueue+10; i++ {
		a.Visit(visitReq("GET", "/for/acme", chromeMac, fmt.Sprintf("198.51.100.%d:1", i)), "", false)
	}
	if len(a.queue) != alertQueue {
		t.Fatalf("queue holds %d, want it capped at %d", len(a.queue), alertQueue)
	}
}

func TestAlertIsSentToTelegram(t *testing.T) {
	got := make(chan url.Values, 1)
	var path string
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path = r.URL.Path
		r.ParseForm()
		got <- r.PostForm
		io.WriteString(w, `{"ok":true}`)
	}))
	defer ts.Close()
	a := testAlerts(t, ts.URL, "")
	go a.run()
	a.Visit(visitReq("GET", "/for/acme", chromeMac, "81.2.69.142:5000"), "Acme", false)
	select {
	case f := <-got:
		if path != "/bot123:SECRET/sendMessage" || f.Get("chat_id") != "-100042" || f.Get("parse_mode") != "HTML" {
			t.Fatalf("request: %s %v", path, f)
		}
		for _, want := range []string{"Someone on the Acme page</b>", "#acme", "Vancouver, British Columbia, Canada 🇨🇦", "±20 km"} {
			if !strings.Contains(f.Get("text"), want) {
				t.Errorf("missing %q in:\n%s", want, f.Get("text"))
			}
		}
	case <-time.After(3 * time.Second):
		t.Fatal("nothing was sent")
	}
}

func TestTelegramErrorsHideTheToken(t *testing.T) {
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusBadRequest)
		io.WriteString(w, `{"ok":false,"description":"Bad Request: chat not found for bot123:SECRET"}`)
	}))
	a := testAlerts(t, ts.URL, "")
	err := a.send(context.Background(), "hi")
	if err == nil || strings.Contains(err.Error(), "SECRET") || !strings.Contains(err.Error(), "chat not found") {
		t.Fatalf("error: %v", err)
	}
	ts.Close() // now the connection fails: the URL with the token must not reach the log either
	if err := a.send(context.Background(), "hi"); err == nil || strings.Contains(err.Error(), "SECRET") {
		t.Fatalf("error: %v", err)
	}
}

func TestPagesAnnounceVisitsAndNothingElseDoes(t *testing.T) {
	f := newTestServer(t, false)
	a := testAlerts(t, "", "")
	f.srv.opt.Alerts = a
	for _, p := range []string{"/for/acme", "/robots.txt", "/for/nobody", "/sitemap.xml", "/cv.pdf"} {
		get(t, f.URL+p, "User-Agent", chromeMac)
	}
	if len(a.queue) != 1 {
		t.Fatalf("queued %d, want 1", len(a.queue))
	}
	if v := <-a.queue; v.Path != "/for/acme" || v.Company != "Acme" {
		t.Fatalf("queued %+v", v)
	}
}

// With TELEGRAM_VISITS_TOPIC set, the alerts go to that topic of the group (message_thread_id); without it, to the chat.
func TestAlertGoesToItsTopic(t *testing.T) {
	got := make(chan url.Values, 2)
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.ParseForm()
		got <- r.PostForm
		io.WriteString(w, `{"ok":true}`)
	}))
	defer ts.Close()
	a := testAlerts(t, ts.URL, "")
	if err := a.send(context.Background(), "x"); err != nil {
		t.Fatal(err)
	}
	if f := <-got; f.Has("message_thread_id") {
		t.Errorf("without a topic: %v", f)
	}
	a.topic = "7"
	if err := a.send(context.Background(), "x"); err != nil {
		t.Fatal(err)
	}
	if f := <-got; f.Get("message_thread_id") != "7" || f.Get("chat_id") != "-100042" {
		t.Errorf("with a topic: %v", f)
	}
}

func TestVisitorTagGroupsAnAddress(t *testing.T) {
	if visitorTag("81.2.69.142") != visitorTag("::ffff:81.2.69.142") || visitorTag("81.2.69.142") == visitorTag("81.2.69.143") {
		t.Error("one IPv4 address, one tag")
	}
	if visitorTag("2001:db8:1:2::1") != visitorTag("2001:db8:1:2:ffff::9") || visitorTag("2001:db8:1:2::1") == visitorTag("2001:db8:1:3::1") {
		t.Error("one IPv6 /64, one tag")
	}
}

func TestMessageCarriesTheSendersDetails(t *testing.T) {
	a := testAlerts(t, "", "")
	now := time.Date(2026, 12, 1, 18, 0, 0, 0, time.UTC)
	a.now = func() time.Time { return now }
	a.Visit(visitReq("GET", "/for/acme", chromeMac, "81.2.69.142:5000"), "Acme", false)
	post := visitReq("POST", "/contact", chromeMac, "81.2.69.142:5000")
	v, g, loc := a.Sender(post, "/for/acme", false, now.Add(time.Hour))
	v.Company = "Acme"
	got := formatMessage(message{Name: "Dana <b>", Email: "dana@studio.example", Text: "Thursday & ten?"}, v, g, loc, true)
	for _, want := range []string{"✉️ <b>Dana &lt;b&gt; wrote from the Acme page</b>", "#message #acme", visitorTag("81.2.69.142"), "#unchecked",
		"<blockquote>Thursday &amp; ten?</blockquote>", "Chrome on macOS", "<code>81.2.69.142</code>", "opened a company page before"} {
		if !strings.Contains(got, want) {
			t.Errorf("missing %q in:\n%s", want, got)
		}
	}
	long := formatMessage(message{Name: "D", Email: "d@e.example", Text: strings.Repeat("<&>", 1333)}, v, g, loc, false)
	if n := len([]rune(long)); n > maxCard || !strings.HasSuffix(long, "</blockquote>") || strings.Count(long, "<blockquote") != 2 {
		t.Errorf("a long message must be shortened, not cut: %d characters", n)
	}
}

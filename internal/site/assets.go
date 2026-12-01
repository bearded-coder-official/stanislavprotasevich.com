package site

import (
	"crypto/sha256"
	"encoding/base64"
	"html/template"
	"io/fs"
	"path"
	"regexp"
	"strings"
)

// assets is what the server makes of web/static when it starts: the stylesheet and scripts minified (the files in
// the repository stay readable), and the part of the stylesheet the first screen needs, to be inlined in the head
// so that the first paint waits for no request.
type assets struct {
	min       map[string][]byte // "css/site.css" -> minified bytes
	critical  template.CSS      // inlined in <style> on the pages written for one reader
	public    template.CSS      // the same for the page for everyone, whose first screen is its greeting and form
	styleHash string            // the CSP sources that allow exactly those two <style>s
}

func loadAssets(fsys fs.FS, build string) (*assets, error) {
	a := &assets{min: map[string][]byte{}}
	err := fs.WalkDir(fsys, "static", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		var min func(string) string
		switch path.Ext(p) {
		case ".css":
			min = minifyCSS
		case ".js":
			min = minifyJS
		default:
			return nil
		}
		b, err := fs.ReadFile(fsys, p)
		if err != nil {
			return err
		}
		a.min[strings.TrimPrefix(p, "static/")] = []byte(min(string(b)))
		return nil
	})
	if err != nil {
		return nil, err
	}
	css, err := fs.ReadFile(fsys, "static/css/site.css")
	if err != nil {
		return nil, err
	}
	page, err := fs.ReadFile(fsys, "templates/page.html")
	if err != nil {
		return nil, err
	}
	cut := func(marker string) (string, string) {
		crit := criticalCSS(stripCSSComments(string(css)), firstScreenClasses(string(page), marker))
		// url()s in the stylesheet are relative to css/; inline they would be relative to the page.
		crit = cssURL.ReplaceAllStringFunc(crit, func(m string) string {
			q := cssURL.FindStringSubmatch(m)
			if strings.HasPrefix(q[2], "/") || strings.Contains(q[2], ":") {
				return m
			}
			return "url(" + q[1] + path.Join("/static/"+build+"/css", q[2]) + q[1] + ")"
		})
		crit = minifyCSS(crit)
		sum := sha256.Sum256([]byte(crit))
		return crit, "'sha256-" + base64.StdEncoding.EncodeToString(sum[:]) + "'"
	}
	crit, h1 := cut("first screen")
	pub, h2 := cut("public first screen")
	a.critical, a.public = template.CSS(crit), template.CSS(pub)
	a.styleHash = h1
	if h2 != h1 {
		a.styleHash += " " + h2
	}
	return a, nil
}

var (
	cssURL    = regexp.MustCompile(`url\((["']?)([^"')]+)["']?\)`)
	classAttr = regexp.MustCompile(`class="([^"]*)"`)
	tmplAct   = regexp.MustCompile(`\{\{.*?\}\}`)
	tmplCall  = regexp.MustCompile(`\{\{template "([^"]+)"`)
	cssClass  = regexp.MustCompile(`\.(-?[_a-zA-Z][\w-]*)`)
)

// firstScreenClasses lists every class a first screen can carry when it is first painted: the classes written in
// page.html between the template comments {{/* <marker> */}} and {{/* <marker> ends */}} ("first screen": the bar
// and the cover of a page written for one reader; "public first screen": the greeting and the form of the page for
// everyone), and the ones app.js puts on <html> before it turns the rest of the stylesheet on.
func firstScreenClasses(page, marker string) map[string]bool {
	have := map[string]bool{"js": true, "no-js": true, "reduced": true}
	whole := page
	if i := strings.Index(page, "{{/* "+marker+" */}}"); i >= 0 {
		page = page[i:]
		if j := strings.Index(page, "{{/* "+marker+" ends */}}"); j >= 0 {
			page = page[:j]
		}
	}
	// a {{template "name" .}} in it brings the markup of its {{define "name"}} (up to the next define or the doctype)
	for _, m := range tmplCall.FindAllStringSubmatch(page, -1) {
		if i := strings.Index(whole, `{{define "`+m[1]+`"}}`); i >= 0 {
			def := whole[i+1:]
			for _, stop := range []string{"{{define ", "<!doctype"} {
				if j := strings.Index(def, stop); j >= 0 {
					def = def[:j]
				}
			}
			page += def
		}
	}
	// what the template functions write is markup too: {{mark}} puts in <em class="mark">
	page = tmplAct.ReplaceAllString(page, " ") + string(markup("[[a]]"))
	for _, m := range classAttr.FindAllStringSubmatch(page, -1) {
		for _, c := range strings.Fields(m[1]) {
			have[c] = true
		}
	}
	return have
}

// criticalCSS keeps the rules that can match the first screen: a rule stays when one of its selectors names only
// classes in have (what a selector asks for inside :not(), :is() and the like, and in attribute selectors, is not
// counted, so a doubtful rule stays). @font-face stays, @media keeps what it holds that stays, and @keyframes stays
// when a kept rule names it.
func criticalCSS(css string, have map[string]bool) string {
	var keyframes []string
	out := criticalRules(css, have, &keyframes)
	for _, k := range keyframes {
		name := strings.Fields(k[:strings.IndexByte(k, '{')])[1]
		if regexp.MustCompile(`\b` + regexp.QuoteMeta(name) + `\b`).MatchString(out) {
			out += k
		}
	}
	return out
}

func criticalRules(css string, have map[string]bool, keyframes *[]string) string {
	var b strings.Builder
	for i := 0; i < len(css); {
		open := scanCSS(css, i, "{;")
		if open >= len(css) {
			break
		}
		prelude := strings.TrimSpace(css[i:open])
		if css[open] == ';' { // @charset, @import
			b.WriteString(prelude + ";")
			i = open + 1
			continue
		}
		end := matchBrace(css, open)
		body := css[open+1 : end]
		i = end + 1
		switch {
		case strings.HasPrefix(prelude, "@media"), strings.HasPrefix(prelude, "@supports"):
			if inner := criticalRules(body, have, keyframes); inner != "" {
				b.WriteString(prelude + "{" + inner + "}")
			}
		case strings.HasPrefix(prelude, "@keyframes"):
			*keyframes = append(*keyframes, prelude+"{"+body+"}")
		case strings.HasPrefix(prelude, "@"):
			b.WriteString(prelude + "{" + body + "}")
		default:
			for _, sel := range splitTop(prelude, ',') {
				if selectorMayMatch(sel, have) {
					b.WriteString(prelude + "{" + body + "}")
					break
				}
			}
		}
	}
	return b.String()
}

func selectorMayMatch(sel string, have map[string]bool) bool {
	var b strings.Builder
	depth := 0
	for _, r := range sel { // drop what lies inside () and []
		switch r {
		case '(', '[':
			depth++
		case ')', ']':
			depth--
		default:
			if depth == 0 {
				b.WriteRune(r)
			}
		}
	}
	for _, m := range cssClass.FindAllStringSubmatch(b.String(), -1) {
		if !have[m[1]] {
			return false
		}
	}
	return true
}

// scanCSS returns the index of the first byte of stop at or after i that is outside a string.
func scanCSS(s string, i int, stop string) int {
	for ; i < len(s); i++ {
		switch c := s[i]; {
		case c == '"' || c == '\'':
			i = endOfString(s, i)
		case strings.IndexByte(stop, c) >= 0:
			return i
		}
	}
	return len(s)
}

func matchBrace(s string, open int) int {
	depth := 0
	for i := open; i < len(s); i++ {
		switch s[i] {
		case '"', '\'':
			i = endOfString(s, i)
		case '{':
			depth++
		case '}':
			depth--
			if depth == 0 {
				return i
			}
		}
	}
	return len(s) - 1
}

// endOfString returns the index of the quote that closes the string opening at i.
func endOfString(s string, i int) int {
	q := s[i]
	for i++; i < len(s); i++ {
		if s[i] == '\\' {
			i++
		} else if s[i] == q {
			return i
		}
	}
	return len(s) - 1
}

func splitTop(s string, sep byte) []string {
	var parts []string
	depth, last := 0, 0
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '(', '[':
			depth++
		case ')', ']':
			depth--
		case '"', '\'':
			i = endOfString(s, i)
		case sep:
			if depth == 0 {
				parts = append(parts, s[last:i])
				last = i + 1
			}
		}
	}
	return append(parts, s[last:])
}

func stripCSSComments(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c == '"' || c == '\'':
			j := endOfString(s, i)
			b.WriteString(s[i : j+1])
			i = j
		case c == '/' && i+1 < len(s) && s[i+1] == '*':
			j := strings.Index(s[i+2:], "*/")
			if j < 0 {
				return b.String()
			}
			i += j + 3
		default:
			b.WriteByte(c)
		}
	}
	return b.String()
}

// minifyCSS strips comments and the whitespace no token needs. Nothing is renamed or reordered.
func minifyCSS(src string) string {
	s := stripCSSComments(src)
	b := make([]byte, 0, len(s))
	space := false
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f' {
			space = true
			continue
		}
		if c == '}' && len(b) > 0 && b[len(b)-1] == ';' {
			b = b[:len(b)-1]
		}
		if space && len(b) > 0 && strings.IndexByte("{};,:>", b[len(b)-1]) < 0 && strings.IndexByte("{};,>", c) < 0 {
			b = append(b, ' ')
		}
		space = false
		if c == '"' || c == '\'' {
			j := endOfString(s, i)
			b = append(b, s[i:j+1]...)
			i = j
			continue
		}
		b = append(b, c)
	}
	return string(b)
}

func isIdentByte(c byte) bool {
	return c == '_' || c == '$' || c == '\\' || c >= 0x80 ||
		('a' <= c && c <= 'z') || ('A' <= c && c <= 'Z') || ('0' <= c && c <= '9')
}

// After these words a slash begins a regular expression, not a division.
var regexAfterWord = map[string]bool{
	"return": true, "typeof": true, "instanceof": true, "in": true, "of": true, "new": true, "delete": true,
	"void": true, "throw": true, "case": true, "do": true, "else": true, "yield": true, "await": true,
}

// minifyJS strips comments, indentation and the whitespace no token needs. It renames nothing and keeps a line
// break wherever dropping it could change how the line ends (automatic semicolons), so it cannot change what the
// script does. Strings, template literals and regular expressions are copied as they are.
func minifyJS(s string) string {
	out := make([]byte, 0, len(s))
	var last byte  // the last byte written
	lastWord := "" // the last identifier or keyword written, if it is the last token
	space, newline := false, false
	emit := func(tok string) {
		c := tok[0]
		if newline && len(out) > 0 {
			// The break can go when the line before cannot end a statement, or the next line continues it.
			if strings.IndexByte("{([,;=&|?:*%<>~^!", last) >= 0 || strings.IndexByte(")]}.?:,", c) >= 0 && !(c == '.' && isIdentByte(last) && '0' <= last && last <= '9') {
				space = true
			} else {
				out = append(out, '\n')
				space = false
			}
		}
		if space && len(out) > 0 {
			if isIdentByte(last) && isIdentByte(c) || (last == '+' || last == '-') && (c == '+' || c == '-') ||
				last == '/' && (c == '/' || c == '*') || isIdentByte(last) && '0' <= last && last <= '9' && c == '.' {
				out = append(out, ' ')
			}
		}
		space, newline = false, false
		out = append(out, tok...)
		last = tok[len(tok)-1]
		lastWord = ""
		if isIdentByte(c) {
			lastWord = tok
		}
	}
	for i := 0; i < len(s); {
		c := s[i]
		switch {
		case c == '\n' || c == '\r':
			newline = true
			i++
		case c == ' ' || c == '\t':
			space = true
			i++
		case c == '/' && i+1 < len(s) && s[i+1] == '/':
			for i < len(s) && s[i] != '\n' {
				i++
			}
		case c == '/' && i+1 < len(s) && s[i+1] == '*':
			j := strings.Index(s[i+2:], "*/")
			if j < 0 {
				i = len(s)
				break
			}
			if strings.ContainsAny(s[i:i+j+4], "\n\r") {
				newline = true
			} else {
				space = true
			}
			i += j + 4
		case c == '"' || c == '\'':
			j := endOfString(s, i)
			emit(s[i : j+1])
			i = j + 1
		case c == '`':
			j := endOfTemplate(s, i)
			emit(s[i : j+1])
			i = j + 1
		case c == '/' && (len(out) == 0 || strings.IndexByte("(,=:[!&|?{};+-*%<>~^", last) >= 0 || regexAfterWord[lastWord]):
			j := endOfRegex(s, i)
			emit(s[i : j+1])
			i = j + 1
		case isIdentByte(c):
			j := i
			for j < len(s) && isIdentByte(s[j]) {
				if s[j] == '\\' {
					j++
				}
				j++
			}
			emit(s[i:j])
			i = j
		default:
			emit(s[i : i+1])
			i++
		}
	}
	return string(out)
}

func endOfRegex(s string, i int) int {
	class := false
	for i++; i < len(s); i++ {
		switch s[i] {
		case '\\':
			i++
		case '[':
			class = true
		case ']':
			class = false
		case '/':
			if !class {
				return i
			}
		}
	}
	return len(s) - 1
}

// endOfTemplate returns the index of the backquote that closes the template literal opening at i, stepping over
// the strings, templates and braces inside its ${} parts.
func endOfTemplate(s string, i int) int {
	for i++; i < len(s); i++ {
		switch s[i] {
		case '\\':
			i++
		case '`':
			return i
		case '$':
			if i+1 < len(s) && s[i+1] == '{' {
				depth := 0
			expr:
				for i++; i < len(s); i++ {
					switch s[i] {
					case '"', '\'':
						i = endOfString(s, i)
					case '`':
						i = endOfTemplate(s, i)
					case '{':
						depth++
					case '}':
						depth--
						if depth == 0 {
							break expr
						}
					}
				}
			}
		}
	}
	return len(s) - 1
}

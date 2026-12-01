package site

import (
	"bytes"
	"encoding/binary"
	"math"
	"net/netip"
	"sort"
	"strings"
	"testing"
)

// A minimal MaxMind DB writer, enough to build a database in a test.

type mmPtr uint // a pointer into the data section

func mmCtrl(typ, size int) []byte {
	var out []byte
	first := byte(0)
	if typ <= 7 {
		first = byte(typ) << 5
	}
	var ext []byte
	switch {
	case size < 29:
		first |= byte(size)
	case size < 285:
		first |= 29
		ext = []byte{byte(size - 29)}
	case size < 65821:
		first |= 30
		ext = binary.BigEndian.AppendUint16(nil, uint16(size-285))
	default:
		first |= 31
		v := size - 65821
		ext = []byte{byte(v >> 16), byte(v >> 8), byte(v)}
	}
	out = append(out, first)
	if typ > 7 {
		out = append(out, byte(typ-7))
	}
	return append(out, ext...)
}

func mmEnc(v any) []byte {
	switch x := v.(type) {
	case mmPtr:
		return []byte{1<<5 | byte(x>>8&7), byte(x)}
	case string:
		return append(mmCtrl(2, len(x)), x...)
	case float64:
		return binary.BigEndian.AppendUint64(mmCtrl(3, 8), math.Float64bits(x))
	case int: // as uint32
		b := binary.BigEndian.AppendUint32(nil, uint32(x))
		b = bytes.TrimLeft(b, "\x00")
		return append(mmCtrl(6, len(b)), b...)
	case bool:
		if x {
			return mmCtrl(14, 1)
		}
		return mmCtrl(14, 0)
	case []any:
		out := mmCtrl(11, len(x))
		for _, e := range x {
			out = append(out, mmEnc(e)...)
		}
		return out
	case map[string]any:
		keys := make([]string, 0, len(x))
		for k := range x {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		out := mmCtrl(7, len(x))
		for _, k := range keys {
			out = append(out, mmEnc(k)...)
			out = append(out, mmEnc(x[k])...)
		}
		return out
	}
	panic("mmEnc: unsupported type")
}

type mmNet struct {
	prefix string
	data   int // index into the records
}

type tnode struct {
	kid  [2]*tnode
	data [2]int // record index + 1; 0 when empty
	id   int
}

// buildMMDB writes an IPv6 database of the given type. prelude is data placed before
// the records, so records can point into it.
func buildMMDB(t *testing.T, dbType string, recordSize int, prelude []byte, records []any, nets []mmNet) []byte {
	t.Helper()
	root := &tnode{}
	for _, n := range nets {
		p := netip.MustParsePrefix(n.prefix)
		a, bits := p.Addr().As16(), p.Bits()
		if p.Addr().Is4() { // IPv4 lives under ::/96
			a = [16]byte{}
			v4 := p.Addr().As4()
			copy(a[12:], v4[:])
			bits += 96
		}
		node := root
		for i := 0; i < bits; i++ {
			bit := a[i/8] >> (7 - i%8) & 1
			if i == bits-1 {
				node.data[bit] = n.data + 1
				break
			}
			if node.kid[bit] == nil {
				node.kid[bit] = &tnode{}
			}
			node = node.kid[bit]
		}
	}
	var order []*tnode
	for q := []*tnode{root}; len(q) > 0; q = q[1:] {
		q[0].id = len(order)
		order = append(order, q[0])
		for _, k := range q[0].kid {
			if k != nil {
				q = append(q, k)
			}
		}
	}
	data := append([]byte(nil), prelude...)
	offsets := make([]int, len(records))
	for i, r := range records {
		offsets[i] = len(data)
		data = append(data, mmEnc(r)...)
	}
	n := len(order)
	var tree []byte
	for _, node := range order {
		var rec [2]uint32
		for b := 0; b < 2; b++ {
			switch {
			case node.kid[b] != nil:
				rec[b] = uint32(node.kid[b].id)
			case node.data[b] != 0:
				rec[b] = uint32(n + 16 + offsets[node.data[b]-1])
			default:
				rec[b] = uint32(n)
			}
		}
		switch recordSize {
		case 24:
			tree = append(tree, byte(rec[0]>>16), byte(rec[0]>>8), byte(rec[0]), byte(rec[1]>>16), byte(rec[1]>>8), byte(rec[1]))
		case 28:
			tree = append(tree, byte(rec[0]>>16), byte(rec[0]>>8), byte(rec[0]), byte(rec[0]>>24<<4)|byte(rec[1]>>24), byte(rec[1]>>16), byte(rec[1]>>8), byte(rec[1]))
		case 32:
			tree = binary.BigEndian.AppendUint32(tree, rec[0])
			tree = binary.BigEndian.AppendUint32(tree, rec[1])
		}
	}
	out := append(tree, make([]byte, 16)...)
	out = append(out, data...)
	out = append(out, mmdbMarker...)
	return append(out, mmEnc(map[string]any{"node_count": n, "record_size": recordSize, "ip_version": 6,
		"database_type": dbType, "binary_format_major_version": 2, "languages": []any{"en"}})...)
}

// testCityDB holds a Vancouver record for 81.2.69.0/24 and a Berlin record for 2001:db8::/32.
// The Berlin record reaches the country name through a pointer.
func testCityDB(t *testing.T, recordSize int) *mmdb {
	t.Helper()
	prelude := mmEnc("Germany") // offset 0
	van := map[string]any{
		"country":      map[string]any{"iso_code": "CA", "names": map[string]any{"en": "Canada"}},
		"subdivisions": []any{map[string]any{"iso_code": "BC", "names": map[string]any{"en": "British Columbia"}}},
		"city":         map[string]any{"names": map[string]any{"en": "Vancouver", "ru": "Ванкувер"}},
		"postal":       map[string]any{"code": "V6B"},
		"location":     map[string]any{"latitude": 49.2827, "longitude": -123.1207, "accuracy_radius": 20, "time_zone": "America/Vancouver"},
		"traits":       map[string]any{"is_anycast": false, "note": strings.Repeat("x", 300)},
	}
	ber := map[string]any{
		"country": map[string]any{"iso_code": "DE", "names": map[string]any{"en": mmPtr(0)}},
		"city":    map[string]any{"names": map[string]any{"en": "Berlin"}},
	}
	b := buildMMDB(t, "Test-City", recordSize, prelude, []any{van, ber}, []mmNet{{"81.2.69.0/24", 0}, {"2001:db8::/32", 1}})
	db, err := parseMMDB(b)
	if err != nil {
		t.Fatal(err)
	}
	return db
}

func TestMMDBLookups(t *testing.T) {
	for _, rs := range []int{24, 28, 32} {
		db := testCityDB(t, rs)
		if db.dbType != "Test-City" || db.ipVersion != 6 {
			t.Fatalf("record size %d: metadata %+v", rs, db)
		}
		cases := []struct{ ip, city, country string }{
			{"81.2.69.142", "Vancouver", "Canada"},
			{"::ffff:81.2.69.1", "Vancouver", "Canada"},
			{"2001:db8:1::5", "Berlin", "Germany"},
			{"81.2.70.1", "", ""},
			{"2001:db9::1", "", ""},
		}
		for _, c := range cases {
			r, err := db.lookup(netip.MustParseAddr(c.ip))
			if err != nil {
				t.Fatalf("record size %d, %s: %v", rs, c.ip, err)
			}
			city, _ := mmGet(r, "city", "names", "en").(string)
			country, _ := mmGet(r, "country", "names", "en").(string)
			if city != c.city || country != c.country {
				t.Errorf("record size %d, %s: got %q, %q; want %q, %q", rs, c.ip, city, country, c.city, c.country)
			}
		}
		r, _ := db.lookup(netip.MustParseAddr("81.2.69.142"))
		if mmGet(r, "location", "latitude") != 49.2827 || mmUint(mmGet(r, "location", "accuracy_radius")) != 20 ||
			mmGet(r, "traits", "is_anycast") != false || len(mmGet(r, "traits", "note").(string)) != 300 {
			t.Errorf("record size %d: values decoded wrong: %v", rs, r)
		}
	}
}

func TestMMDBRejectsGarbage(t *testing.T) {
	for _, b := range [][]byte{nil, []byte("not a database"), append([]byte("x"), mmdbMarker...), append(mmdbMarker, 0xe1, 0x42)} {
		if _, err := parseMMDB(b); err == nil {
			t.Errorf("%q: no error", b)
		}
	}
	// A database cut short in its data section answers with an error, not a panic.
	db := testCityDB(t, 24)
	db.data = db.data[:20]
	if _, err := db.lookup(netip.MustParseAddr("81.2.69.142")); err == nil {
		t.Error("truncated data: no error")
	}
}

// testNetDB holds 81.2.69.0/24 the way GeoIP2-ISP or GeoLite2-ASN describes it, and a
// mobile network at 198.51.100.0/24 (ISP edition only).
func testNetDB(t *testing.T, isp bool) *mmdb {
	t.Helper()
	rec := map[string]any{"autonomous_system_number": 6327, "autonomous_system_organization": "SHAW"}
	typ, recs, nets := "GeoLite2-ASN", []any{rec}, []mmNet{{"81.2.69.0/24", 0}}
	if isp {
		rec["isp"], rec["organization"] = "Shaw Communications", "Shaw Communications"
		mob := map[string]any{"autonomous_system_number": 220, "autonomous_system_organization": "TELUS",
			"isp": "Telus Mobility", "organization": "Telus Mobility", "mobile_country_code": "302", "mobile_network_code": "220"}
		typ, recs, nets = "GeoIP2-ISP", append(recs, mob), append(nets, mmNet{"198.51.100.0/24", 1})
	}
	db, err := parseMMDB(buildMMDB(t, typ, 28, nil, recs, nets))
	if err != nil {
		t.Fatal(err)
	}
	return db
}

func TestNetworkDatabasesDecode(t *testing.T) {
	for _, isp := range []bool{false, true} {
		a := newVisitAlerts("t", "c", "", nil, testNetDB(t, isp), "", nil)
		g := a.geo("81.2.69.142")
		if g.ASN != 6327 || g.ASOrg != "SHAW" {
			t.Errorf("isp %v: %+v", isp, g)
		}
		if isp && (g.ISP != "Shaw Communications" || g.Org != "Shaw Communications" || g.MobileCC != "") {
			t.Errorf("isp edition: %+v", g)
		}
		if !isp && (g.ISP != "" || g.Org != "") {
			t.Errorf("asn edition has isp fields: %+v", g)
		}
	}
	a := newVisitAlerts("t", "c", "", nil, testNetDB(t, true), "", nil)
	if g := a.geo("198.51.100.9"); g.ISP != "Telus Mobility" || g.MobileCC != "302" || g.MobileN != "220" || g.ASN != 220 {
		t.Errorf("mobile: %+v", g)
	}
	if a.asn.dbType != "GeoIP2-ISP" {
		t.Errorf("type %q", a.asn.dbType)
	}
}

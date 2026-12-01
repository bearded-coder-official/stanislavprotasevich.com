package site

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"net/netip"
	"os"
)

// A reader for MaxMind DB files (GeoLite2 or GeoIP2 City, GeoLite2-ASN, GeoIP2-ISP), written from the
// published format so the site keeps to the standard library. The file is a
// binary search tree over the bits of an address, then a data section of typed
// values, then a metadata map after a fixed marker.
// https://maxmind.github.io/MaxMind-DB/

var mmdbMarker = []byte("\xab\xcd\xefMaxMind.com")

type mmdb struct {
	tree       []byte
	data       []byte
	nodeCount  uint
	recordSize uint
	ipVersion  uint
	ipv4Start  uint
	dbType     string
}

func openMMDB(path string) (*mmdb, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	return parseMMDB(b)
}

func parseMMDB(b []byte) (*mmdb, error) {
	i := bytes.LastIndex(b, mmdbMarker)
	if i < 0 {
		return nil, errors.New("mmdb: not a MaxMind DB file")
	}
	v, _, err := mmDecode(b[i+len(mmdbMarker):], 0, 0)
	if err != nil {
		return nil, fmt.Errorf("mmdb: metadata: %w", err)
	}
	meta, ok := v.(map[string]any)
	if !ok {
		return nil, errors.New("mmdb: metadata is not a map")
	}
	db := &mmdb{nodeCount: mmUint(meta["node_count"]), recordSize: mmUint(meta["record_size"]), ipVersion: mmUint(meta["ip_version"])}
	db.dbType, _ = meta["database_type"].(string)
	if db.recordSize != 24 && db.recordSize != 28 && db.recordSize != 32 {
		return nil, fmt.Errorf("mmdb: record size %d is not supported", db.recordSize)
	}
	treeSize := db.recordSize / 4 * db.nodeCount
	if treeSize+16 > uint(i) {
		return nil, errors.New("mmdb: file is truncated")
	}
	db.tree, db.data = b[:treeSize], b[treeSize+16:i]
	// IPv4 addresses live under ::/96 in an IPv6 tree.
	if db.ipVersion == 6 {
		for k := 0; k < 96 && db.ipv4Start < db.nodeCount; k++ {
			db.ipv4Start = db.record(db.ipv4Start, 0)
		}
	}
	return db, nil
}

func (db *mmdb) record(node, bit uint) uint {
	t := db.tree
	switch db.recordSize {
	case 24:
		o := node*6 + bit*3
		return uint(t[o])<<16 | uint(t[o+1])<<8 | uint(t[o+2])
	case 28:
		o := node * 7
		if bit == 0 {
			return (uint(t[o+3])&0xf0)<<20 | uint(t[o])<<16 | uint(t[o+1])<<8 | uint(t[o+2])
		}
		return (uint(t[o+3])&0x0f)<<24 | uint(t[o+4])<<16 | uint(t[o+5])<<8 | uint(t[o+6])
	default:
		o := node*8 + bit*4
		return uint(binary.BigEndian.Uint32(t[o:]))
	}
}

// lookup returns the record for an address, or nil when the database has none.
func (db *mmdb) lookup(ip netip.Addr) (map[string]any, error) {
	ip = ip.Unmap()
	var bits []byte
	node := uint(0)
	switch {
	case ip.Is4():
		a := ip.As4()
		bits, node = a[:], db.ipv4Start
	case ip.Is6() && db.ipVersion == 6:
		a := ip.As16()
		bits = a[:]
	default:
		return nil, nil
	}
	for i := 0; i < len(bits)*8 && node < db.nodeCount; i++ {
		node = db.record(node, uint(bits[i/8]>>(7-i%8)&1))
	}
	if node <= db.nodeCount {
		return nil, nil
	}
	off := node - db.nodeCount - 16
	if off >= uint(len(db.data)) {
		return nil, errors.New("mmdb: record points outside the data section")
	}
	v, _, err := mmDecode(db.data, off, 0)
	if err != nil {
		return nil, err
	}
	m, _ := v.(map[string]any)
	return m, nil
}

var errMMTrunc = errors.New("mmdb: data is truncated")

// mmDecode reads one value at off in a section (pointers are relative to its start)
// and returns it with the offset just after it.
func mmDecode(b []byte, off uint, depth int) (any, uint, error) {
	if depth > 32 {
		return nil, 0, errors.New("mmdb: data is nested too deep")
	}
	n := uint(len(b))
	if off >= n {
		return nil, 0, errMMTrunc
	}
	ctrl := b[off]
	off++
	typ := uint(ctrl >> 5)
	if typ == 1 { // pointer
		ss, vvv := uint(ctrl>>3&3), uint(ctrl&7)
		if off+ss+1 > n {
			return nil, 0, errMMTrunc
		}
		p := be(b[off : off+ss+1])
		switch ss {
		case 0:
			p |= vvv << 8
		case 1:
			p = (p | vvv<<16) + 2048
		case 2:
			p = (p | vvv<<24) + 526336
		}
		v, _, err := mmDecode(b, p, depth+1)
		return v, off + ss + 1, err
	}
	if typ == 0 {
		if off >= n {
			return nil, 0, errMMTrunc
		}
		typ = 7 + uint(b[off])
		off++
	}
	size := uint(ctrl & 0x1f)
	if size >= 29 {
		k := size - 28
		if off+k > n {
			return nil, 0, errMMTrunc
		}
		size = []uint{0, 29, 285, 65821}[k] + be(b[off:off+k])
		off += k
	}
	if typ != 7 && typ != 11 && typ != 14 && off+size > n {
		return nil, 0, errMMTrunc
	}
	switch typ {
	case 2: // UTF-8 string
		return string(b[off : off+size]), off + size, nil
	case 3: // double
		if size != 8 {
			return nil, 0, errors.New("mmdb: bad double")
		}
		return math.Float64frombits(binary.BigEndian.Uint64(b[off:])), off + 8, nil
	case 4: // bytes
		return append([]byte(nil), b[off:off+size]...), off + size, nil
	case 5, 6, 9, 10: // unsigned integers; a uint128 keeps its low 64 bits
		s := b[off : off+size]
		if len(s) > 8 {
			s = s[len(s)-8:]
		}
		return uint64(be(s)), off + size, nil
	case 8: // int32
		if size > 4 {
			return nil, 0, errors.New("mmdb: bad int32")
		}
		var buf [4]byte
		copy(buf[4-size:], b[off:off+size])
		return int64(int32(binary.BigEndian.Uint32(buf[:]))), off + size, nil
	case 7: // map
		m := make(map[string]any, size)
		for i := uint(0); i < size; i++ {
			k, next, err := mmDecode(b, off, depth+1)
			if err != nil {
				return nil, 0, err
			}
			key, ok := k.(string)
			if !ok {
				return nil, 0, errors.New("mmdb: map key is not a string")
			}
			v, next, err := mmDecode(b, next, depth+1)
			if err != nil {
				return nil, 0, err
			}
			m[key], off = v, next
		}
		return m, off, nil
	case 11: // array
		a := make([]any, 0, min(size, 64))
		for i := uint(0); i < size; i++ {
			v, next, err := mmDecode(b, off, depth+1)
			if err != nil {
				return nil, 0, err
			}
			a, off = append(a, v), next
		}
		return a, off, nil
	case 14: // boolean: the value is the size
		return size != 0, off, nil
	case 15: // float
		if size != 4 {
			return nil, 0, errors.New("mmdb: bad float")
		}
		return float64(math.Float32frombits(binary.BigEndian.Uint32(b[off:]))), off + 4, nil
	}
	return nil, 0, fmt.Errorf("mmdb: unknown data type %d", typ)
}

func be(b []byte) uint {
	var v uint
	for _, c := range b {
		v = v<<8 | uint(c)
	}
	return v
}

func mmUint(v any) uint {
	switch x := v.(type) {
	case uint64:
		return uint(x)
	case int64:
		if x > 0 {
			return uint(x)
		}
	}
	return 0
}

// mmGet walks a record by map keys and array indexes: mmGet(r, "city", "names", "en").
func mmGet(v any, path ...any) any {
	for _, p := range path {
		switch k := p.(type) {
		case string:
			m, ok := v.(map[string]any)
			if !ok {
				return nil
			}
			v = m[k]
		case int:
			a, ok := v.([]any)
			if !ok || k >= len(a) {
				return nil
			}
			v = a[k]
		}
	}
	return v
}

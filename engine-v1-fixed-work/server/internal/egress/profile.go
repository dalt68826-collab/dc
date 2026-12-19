package egress

// Profile is one coherent browser identity. UA, client hints, Accept-Language,
// the uTLS ClientHello id, the header order and the HTTP/2 settings all live
// here together, because mixing them is worse than not spoofing at all.
//
// This table mirrors src/profiles/index.js. tools/test-profiles.js asserts the
// two agree field for field; change both or the test fails.
type Profile struct {
	ID             string
	Family         string
	UA             string
	ChUA           string
	ChUAMobile     string
	ChUAPlatform   string
	Accept         string
	AcceptLanguage string
	AcceptEncoding string
	SecFetchSite   string
	SecFetchMode   string
	SecFetchDest   string
	SecFetchUser   string
	TLSProfile     string
	H2             H2Settings
	Order          []string
}

// H2Settings are the HTTP/2 values pushed into the connection preface. They are
// part of the fingerprint: window sizes and header table size differ per
// browser and a default set is unmistakably Go.
type H2Settings struct {
	HeaderTableSize   uint32
	EnablePush        uint32
	InitialWindowSize uint32
	MaxHeaderListSize uint32
	ConnectionWindow  uint32
}

var Profiles = map[string]Profile{
	"chrome_131": {
		ID:             "chrome_131",
		Family:         "chrome",
		UA:             "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
		ChUA:           "\"Chromium\";v=\"131\", \"Not_A Brand\";v=\"24\"",
		ChUAMobile:     "?0",
		ChUAPlatform:   "\"macOS\"",
		Accept:         "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
		AcceptLanguage: "en-US,en;q=0.9",
		AcceptEncoding: "gzip, deflate, br, zstd",
		SecFetchSite:   "none",
		SecFetchMode:   "navigate",
		SecFetchDest:   "document",
		SecFetchUser:   "?1",
		TLSProfile:     "HelloChrome_131",
		H2: H2Settings{
			HeaderTableSize:   65536,
			EnablePush:        0,
			InitialWindowSize: 6291456,
			MaxHeaderListSize: 262144,
			ConnectionWindow:  15663105,
		},
		Order: []string{"host", "connection", "content-length", "cache-control", "sec-ch-ua", "sec-ch-ua-mobile", "sec-ch-ua-platform", "upgrade-insecure-requests", "user-agent", "accept", "sec-fetch-site", "sec-fetch-mode", "sec-fetch-user", "sec-fetch-dest", "referer", "accept-encoding", "accept-language", "cookie", "priority"},
	},
	"safari_18_2": {
		ID:             "safari_18_2",
		Family:         "safari",
		UA:             "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15",
		ChUA:           "",
		ChUAMobile:     "",
		ChUAPlatform:   "",
		Accept:         "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
		AcceptLanguage: "en-US,en;q=0.9",
		AcceptEncoding: "gzip, deflate, br",
		SecFetchSite:   "none",
		SecFetchMode:   "navigate",
		SecFetchDest:   "document",
		SecFetchUser:   "?1",
		TLSProfile:     "HelloSafari_18_2",
		H2: H2Settings{
			HeaderTableSize:   4096,
			EnablePush:        0,
			InitialWindowSize: 2097152,
			MaxHeaderListSize: 262144,
			ConnectionWindow:  10485760,
		},
		Order: []string{"host", "accept", "sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest", "sec-fetch-user", "user-agent", "accept-language", "accept-encoding", "referer", "cookie", "priority"},
	},
	"firefox_133": {
		ID:             "firefox_133",
		Family:         "firefox",
		UA:             "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:133.0) Gecko/20100101 Firefox/133.0",
		ChUA:           "",
		ChUAMobile:     "",
		ChUAPlatform:   "",
		Accept:         "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/png,image/svg+xml,*/*;q=0.8",
		AcceptLanguage: "en-US,en;q=0.5",
		AcceptEncoding: "gzip, deflate, br, zstd",
		SecFetchSite:   "none",
		SecFetchMode:   "navigate",
		SecFetchDest:   "document",
		SecFetchUser:   "?1",
		TLSProfile:     "HelloFirefox_133",
		H2: H2Settings{
			HeaderTableSize:   65536,
			EnablePush:        0,
			InitialWindowSize: 131072,
			MaxHeaderListSize: 262144,
			ConnectionWindow:  12517377,
		},
		Order: []string{"host", "user-agent", "accept", "accept-language", "accept-encoding", "sec-fetch-dest", "sec-fetch-mode", "sec-fetch-site", "sec-fetch-user", "upgrade-insecure-requests", "referer", "cookie", "priority"},
	},
}

const DefaultProfile = "safari_18_2"

// Lookup returns a profile by id, falling back to the default rather than
// failing a request over a typo.
func Lookup(id string) Profile {
	if profile, ok := Profiles[id]; ok {
		return profile
	}
	return Profiles[DefaultProfile]
}

// IdentityHeaders are the headers the profile insists on, as an ordered slice.
// Anything the caller already set wins.
func (p Profile) IdentityHeaders(referer string) [][2]string {
	headers := [][2]string{
		{"user-agent", p.UA},
		{"accept", p.Accept},
		{"accept-language", p.AcceptLanguage},
		{"accept-encoding", p.AcceptEncoding},
		{"sec-fetch-site", p.SecFetchSite},
		{"sec-fetch-mode", p.SecFetchMode},
		{"sec-fetch-dest", p.SecFetchDest},
		{"sec-fetch-user", p.SecFetchUser},
		{"upgrade-insecure-requests", "1"},
	}
	if p.ChUA != "" {
		headers = append(headers,
			[2]string{"sec-ch-ua", p.ChUA},
			[2]string{"sec-ch-ua-mobile", p.ChUAMobile},
			[2]string{"sec-ch-ua-platform", p.ChUAPlatform},
		)
	}
	if referer != "" {
		headers = append(headers, [2]string{"referer", referer})
	}
	return headers
}

// Order carries the emission order for the profile. Unknown headers land at the
// end so nothing is dropped.
func (p Profile) Sort(headers [][2]string) [][2]string {
	position := make(map[string]int, len(p.Order))
	for index, name := range p.Order {
		position[name] = index
	}
	out := make([][2]string, len(headers))
	copy(out, headers)
	for i := 1; i < len(out); i++ {
		for j := i; j > 0; j-- {
			left, okLeft := position[lower(out[j-1][0])]
			right, okRight := position[lower(out[j][0])]
			if !okLeft {
				left = len(p.Order) + 1
			}
			if !okRight {
				right = len(p.Order) + 1
			}
			if left <= right {
				break
			}
			out[j-1], out[j] = out[j], out[j-1]
		}
	}
	return out
}

func lower(value string) string {
	out := []byte(value)
	for i, c := range out {
		if c >= 'A' && c <= 'Z' {
			out[i] = c + 32
		}
	}
	return string(out)
}

package egress

import "testing"

// Each profile has to be internally consistent: a Chrome UA with no client
// hints, or hints with an empty UA, is a mismatch a real site will spot.
func TestProfilesAreCoherent(t *testing.T) {
	for id, profile := range Profiles {
		if profile.UA == "" {
			t.Fatalf("%s: empty user agent", id)
		}
		if profile.TLSProfile == "" {
			t.Fatalf("%s: empty TLS profile", id)
		}
		if profile.AcceptLanguage == "" {
			t.Fatalf("%s: empty accept-language", id)
		}
		if profile.Family == "chrome" && profile.ChUA == "" {
			t.Fatalf("%s: chrome profile without client hints", id)
		}
		if profile.Family != "chrome" && profile.ChUA != "" {
			t.Fatalf("%s: non-chrome profile sending client hints", id)
		}
		if len(profile.Order) == 0 {
			t.Fatalf("%s: empty header order", id)
		}
	}
}

func TestIdentityHeadersFollowProfile(t *testing.T) {
	profile := Lookup("chrome_131")
	headers := profile.IdentityHeaders("https://example.com/")
	seen := map[string]string{}
	for _, header := range headers {
		seen[header[0]] = header[1]
	}
	if seen["sec-ch-ua"] != profile.ChUA {
		t.Fatal("sec-ch-ua does not come from the profile")
	}
	if seen["user-agent"] != profile.UA {
		t.Fatal("user-agent does not come from the profile")
	}
	if seen["referer"] != "https://example.com/" {
		t.Fatal("referer was dropped")
	}
}

func TestLookupFallsBack(t *testing.T) {
	if Lookup("nope").ID != DefaultProfile {
		t.Fatal("unknown profile should fall back to the default")
	}
}

func TestSortPutsKnownHeadersFirst(t *testing.T) {
	profile := Lookup("chrome_131")
	sorted := profile.Sort([][2]string{
		{"x-custom", "1"},
		{"user-agent", "ua"},
		{"accept", "a"},
	})
	if sorted[0][0] != "user-agent" {
		t.Fatalf("expected user-agent first, got %s", sorted[0][0])
	}
	if sorted[len(sorted)-1][0] != "x-custom" {
		t.Fatalf("expected unknown header last, got %s", sorted[len(sorted)-1][0])
	}
}

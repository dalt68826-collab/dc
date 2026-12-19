package rewrite

import (
	"bytes"
	"net/url"
	"strings"
	"testing"
)

func base(t *testing.T) *url.URL {
	t.Helper()
	parsed, err := url.Parse("https://example.com/dir/page.html")
	if err != nil {
		t.Fatal(err)
	}
	return parsed
}

// Every URL-bearing surface has a row. A missing row here is how a page half
// works, so this table is the contract.
func TestEverySurfaceIsRewritten(t *testing.T) {
	cases := []struct {
		name  string
		input string
		want  string
	}{
		{"href", `<a href="/x">`, `/e/https/example.com/x`},
		{"src", `<img src="pic.png">`, `/e/https/example.com/dir/pic.png`},
		{"action", `<form action="/go">`, `/e/https/example.com/go`},
		{"formaction", `<button formaction="/go2">`, `/e/https/example.com/go2`},
		{"poster", `<video poster="/p.jpg">`, `/e/https/example.com/p.jpg`},
		{"manifest", `<link rel=manifest href="/m.json">`, `/e/https/example.com/m.json`},
		{"xlink", `<use xlink:href="/s.svg">`, `/e/https/example.com/s.svg`},
		{"protocol relative", `<img src="//cdn.example/a.png">`, `/e/https/cdn.example/a.png`},
		{"absolute", `<a href="http://other.test/z">`, `/e/http/other.test/z`},
		{"srcset", `<img srcset="/a.png 1x, /b.png 2x">`, `/e/https/example.com/a.png 1x`},
		{"ping", `<a ping="/p1 /p2">`, `/e/https/example.com/p1`},
		{"inline style", `<div style="background:url(/bg.png)">`, `/e/https/example.com/bg.png`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var out bytes.Buffer
			if err := Document(&out, strings.NewReader(tc.input), base(t)); err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(out.String(), tc.want) {
				t.Fatalf("missing %q in %q", tc.want, out.String())
			}
		})
	}
}

func TestOpaqueSchemesUntouched(t *testing.T) {
	for _, value := range []string{"data:image/png;base64,AA", "blob:https://x/y", "javascript:void(0)", "mailto:a@b.c", "#frag"} {
		if next, ok := Resolve(value, base(t)); ok {
			t.Fatalf("%s should not rewrite, got %q", value, next)
		}
	}
}

func TestAlreadyPrefixedIsNoOp(t *testing.T) {
	if next, ok := Resolve("/e/https/example.com/x", base(t)); ok {
		t.Fatalf("double prefix %q", next)
	}
}

func TestIntegrityAndCrossoriginAreStripped(t *testing.T) {
	input := `<script src="/a.js" integrity="sha384-x" crossorigin="anonymous"></script>`
	var out bytes.Buffer
	if err := Document(&out, strings.NewReader(input), base(t)); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(out.String(), "integrity") || strings.Contains(out.String(), "crossorigin") {
		t.Fatalf("not stripped: %s", out.String())
	}
}

func TestCSPMetaIsDroppedAndRefreshIsRewritten(t *testing.T) {
	csp := `<meta http-equiv="content-security-policy" content="default-src 'none'">`
	var out bytes.Buffer
	_ = Document(&out, strings.NewReader(csp), base(t))
	if strings.Contains(out.String(), "default-src") {
		t.Fatalf("csp survived: %s", out.String())
	}

	refresh := `<meta http-equiv="refresh" content="0; url=/next">`
	out.Reset()
	_ = Document(&out, strings.NewReader(refresh), base(t))
	if !strings.Contains(out.String(), "/e/https/example.com/next") {
		t.Fatalf("refresh not rewritten: %s", out.String())
	}
}

func TestCSSScanner(t *testing.T) {
	var out bytes.Buffer
	_ = RewriteCSS(&out, []byte(`a{background:url("/i.png")} @import "/s.css";`), base(t))
	if !strings.Contains(out.String(), "/e/https/example.com/i.png") {
		t.Fatalf("url() missed: %s", out.String())
	}
	if !strings.Contains(out.String(), "/e/https/example.com/s.css") {
		t.Fatalf("import missed: %s", out.String())
	}
}

func TestJSScannerSkipsCommentsAndLeavesRelativeAlone(t *testing.T) {
	var out bytes.Buffer
	_ = RewriteJS(&out, []byte("// /comment\nvar a='/x',b='rel.png';"), base(t))
	body := out.String()
	if !strings.Contains(body, "/e/https/example.com/x") {
		t.Fatalf("absolute literal missed: %s", body)
	}
	if !strings.Contains(body, "'rel.png'") {
		t.Fatalf("relative literal was touched: %s", body)
	}
	if strings.Contains(body, "/e/https/example.com/comment") {
		t.Fatalf("comment rewritten: %s", body)
	}
}

func TestBaseElementInjectedOnce(t *testing.T) {
	var out bytes.Buffer
	_ = Document(&out, strings.NewReader(`<html><head></head><body></body></html>`), base(t))
	if count := strings.Count(out.String(), "<base "); count != 1 {
		t.Fatalf("base injected %d times", count)
	}
	if !strings.Contains(out.String(), `/e/https/example.com/dir/`) {
		t.Fatalf("base href wrong: %s", out.String())
	}
}

func TestDecodeRoundTrip(t *testing.T) {
	parsed, ok := Decode("/e/https/example.com/a/b?q=1")
	if !ok {
		t.Fatal("decode failed")
	}
	if parsed.String() != "https://example.com/a/b?q=1" {
		t.Fatalf("round trip broke: %s", parsed)
	}
	if _, ok := Decode("/not/proxy"); ok {
		t.Fatal("foreign path accepted")
	}
}

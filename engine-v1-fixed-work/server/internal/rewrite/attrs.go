package rewrite

import "strings"

// attrKind says how an attribute carries URLs, which decides whether the
// tokeniser rewrites it in place, splits it first, or drops it.
type attrKind uint8

const (
	plain   attrKind = iota // not URL bearing
	urlOne                  // exactly one URL
	urlList                 // whitespace separated list of URLs
	urlSet                  // comma separated candidates with descriptors
	cssText                 // inline CSS
	drop                    // removed on the way out
)

// attrKinds is the whole URL surface. A missing entry here is how a page half
// works, so every entry has a row in rewrite_test.go.
var attrKinds = map[string]attrKind{
	"href":        urlOne,
	"src":         urlOne,
	"action":      urlOne,
	"formaction":  urlOne,
	"poster":      urlOne,
	"manifest":    urlOne,
	"data-src":    urlOne,
	"data-href":   urlOne,
	"xlink:href":  urlOne,
	"ping":        urlList,
	"srcset":      urlSet,
	"imagesrcset": urlSet,
	"style":       cssText,

	// A proxied body is not the body the hash was computed over, and the
	// credentials mode no longer matches once a third party is in the middle.
	"integrity":      drop,
	"crossorigin":    drop,
	"crossorigin:":   drop,
	"data-integrity": drop,
}

// kindOf classifies an attribute name. Names are matched lower case; the
// tokeniser already hands them over that way.
func kindOf(name string) attrKind {
	if k, ok := attrKinds[name]; ok {
		return k
	}
	return plain
}

// rewriteList rewrites a whitespace separated list, preserving the separators so
// the attribute keeps its original shape.
func rewriteList(value string, base func(string) (string, bool)) string {
	fields := strings.Fields(value)
	if len(fields) == 0 {
		return value
	}
	for i, field := range fields {
		if next, ok := base(field); ok {
			fields[i] = next
		}
	}
	return strings.Join(fields, " ")
}

// rewriteSet rewrites a comma separated candidate list. Each candidate may carry
// a width or density descriptor after the URL, which is kept verbatim.
func rewriteSet(value string, base func(string) (string, bool)) string {
	parts := strings.Split(value, ",")
	for i, part := range parts {
		trimmed := strings.TrimSpace(part)
		if trimmed == "" {
			continue
		}
		candidate, descriptor := trimmed, ""
		if cut := strings.IndexAny(trimmed, " \t"); cut >= 0 {
			candidate = trimmed[:cut]
			descriptor = trimmed[cut:]
		}
		if next, ok := base(candidate); ok {
			parts[i] = next + descriptor
		}
	}
	return strings.Join(parts, ", ")
}

// isCSP reports whether a meta element carries a content security policy, which
// is dropped rather than rewritten.
func isCSP(attrs [][2]string) bool {
	for _, attr := range attrs {
		if attr[0] == "http-equiv" && strings.EqualFold(strings.TrimSpace(attr[1]), "content-security-policy") {
			return true
		}
	}
	return false
}

// isRefresh reports whether a meta element is a redirect, whose target sits
// inside the content attribute behind a delay.
func isRefresh(attrs [][2]string) bool {
	for _, attr := range attrs {
		if attr[0] == "http-equiv" && strings.EqualFold(strings.TrimSpace(attr[1]), "refresh") {
			return true
		}
	}
	return false
}

// rewriteRefresh rewrites the URL inside a refresh delay, leaving the delay.
func rewriteRefresh(content string, base func(string) (string, bool)) string {
	cut := strings.IndexAny(content, "uU")
	if cut < 0 {
		return content
	}
	head := content[:cut]
	tail := content[cut:]
	equals := strings.IndexByte(tail, '=')
	if equals < 0 {
		return content
	}
	target := strings.Trim(strings.TrimSpace(tail[equals+1:]), `"'`)
	if next, ok := base(target); ok {
		return head + tail[:equals+1] + next
	}
	return content
}

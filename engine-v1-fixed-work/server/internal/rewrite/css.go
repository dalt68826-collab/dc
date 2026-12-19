package rewrite

import (
	"bytes"
	"io"
	"net/url"
	"strings"
)

// RewriteCSS writes css with every url() target and every quoted @import mapped
// through the proxy.
//
// This is a byte scanner, not a CSS parser. The two forms that carry URLs are
// unambiguous and a full parse would cost more than the rewrite saves.
func RewriteCSS(w io.Writer, css []byte, base *url.URL) error {
	emit := func(raw string) {
		if next, ok := Resolve(raw, base); ok {
			_, _ = w.Write([]byte(next))
			return
		}
		_, _ = w.Write([]byte(raw))
	}

	for i := 0; i < len(css); {
		if matchesIgnoreCase(css[i:], "url(") && !isIdentByte(byteAt(css, i-1)) {
			if _, err := w.Write(css[i : i+4]); err != nil {
				return err
			}
			i += 4
			for i < len(css) && isSpace(css[i]) {
				i++
			}
			quote := byte(0)
			if i < len(css) && (css[i] == '"' || css[i] == '\'') {
				quote = css[i]
				i++
			}
			start := i
			for i < len(css) {
				if quote != 0 {
					if css[i] == quote {
						break
					}
				} else if css[i] == ')' {
					break
				}
				i++
			}
			emit(string(css[start:i]))
			continue
		}

		if css[i] == '@' && matchesIgnoreCase(css[i:], "@import") {
			if _, err := w.Write(css[i : i+7]); err != nil {
				return err
			}
			i += 7
			for i < len(css) && isSpace(css[i]) {
				i++
			}
			if i < len(css) && (css[i] == '"' || css[i] == '\'') {
				if _, err := w.Write(css[i : i+1]); err != nil {
					return err
				}
				quote := css[i]
				i++
				start := i
				for i < len(css) && css[i] != quote {
					i++
				}
				emit(string(css[start:i]))
				if i < len(css) {
					if _, err := w.Write(css[i : i+1]); err != nil {
						return err
					}
					i++
				}
			}
			continue
		}

		if _, err := w.Write(css[i : i+1]); err != nil {
			return err
		}
		i++
	}
	return nil
}

// RewriteInlineCSS rewrites a style attribute and returns the new text.
func RewriteInlineCSS(value string, base *url.URL) string {
	var buffer bytes.Buffer
	if err := RewriteCSS(&buffer, []byte(value), base); err != nil {
		return value
	}
	return buffer.String()
}

// RewriteJS maps URL string literals inside an inline script.
//
// Only literals that already look absolute are touched: a leading slash, or an
// http(s) scheme. A relative literal keeps working because the document it
// resolves against is the proxy path, so rewriting it would be guesswork with no
// reward.
func RewriteJS(w io.Writer, script []byte, base *url.URL) error {
	for i := 0; i < len(script); {
		// Comments and regex bodies are skipped so a slash inside them is not
		// mistaken for a literal.
		if script[i] == '/' && i+1 < len(script) {
			switch script[i+1] {
			case '/':
				end := bytes.IndexByte(script[i:], '\n')
				if end < 0 {
					_, err := w.Write(script[i:])
					return err
				}
				if _, err := w.Write(script[i : i+end+1]); err != nil {
					return err
				}
				i += end + 1
				continue
			case '*':
				end := bytes.Index(script[i+2:], []byte("*/"))
				if end < 0 {
					_, err := w.Write(script[i:])
					return err
				}
				if _, err := w.Write(script[i : i+end+4]); err != nil {
					return err
				}
				i += end + 4
				continue
			}
		}

		if script[i] == '"' || script[i] == '\'' || script[i] == '`' {
			quote := script[i]
			if _, err := w.Write(script[i : i+1]); err != nil {
				return err
			}
			start := i + 1
			j := start
			for j < len(script) && script[j] != quote {
				if script[j] == '\\' {
					j++
				}
				j++
			}
			if j > len(script) {
				j = len(script)
			}
			literal := string(script[start:min(j, len(script))])
			if looksAbsolute(literal) {
				if next, ok := Resolve(literal, base); ok {
					if _, err := w.Write([]byte(next)); err != nil {
						return err
					}
				} else if _, err := w.Write([]byte(literal)); err != nil {
					return err
				}
			} else if _, err := w.Write([]byte(literal)); err != nil {
				return err
			}
			i = j
			continue
		}

		if _, err := w.Write(script[i : i+1]); err != nil {
			return err
		}
		i++
	}
	return nil
}

func looksAbsolute(literal string) bool {
	if strings.HasPrefix(literal, "https://") || strings.HasPrefix(literal, "http://") {
		return true
	}
	return strings.HasPrefix(literal, "/") && !strings.HasPrefix(literal, "//") && !strings.HasPrefix(literal, Prefix)
}

func matchesIgnoreCase(have []byte, want string) bool {
	if len(have) < len(want) {
		return false
	}
	for i := 0; i < len(want); i++ {
		c := have[i]
		if c >= 'A' && c <= 'Z' {
			c += 'a' - 'A'
		}
		if c != want[i] {
			return false
		}
	}
	return true
}

func byteAt(data []byte, index int) byte {
	if index < 0 || index >= len(data) {
		return 0
	}
	return data[index]
}

func isSpace(c byte) bool {
	return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f'
}

func isIdentByte(c byte) bool {
	return c == '-' || c == '_' || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
}

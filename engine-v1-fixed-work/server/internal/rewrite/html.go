package rewrite

import (
	"errors"
	"io"
	"net/url"
	"strings"

	"golang.org/x/net/html"
)

// Document streams r into w with every URL mapped through the proxy.
//
// The tokeniser hands over one token at a time and the token is written straight
// out, so a 400 KB article starts arriving at the browser after the first tag
// instead of after the last one.
func Document(w io.Writer, r io.Reader, base *url.URL) error {
	z := html.NewTokenizer(r)
	// One huge inline script should not abort the stream.
	z.SetMaxBuf(16 << 20)

	rawText := ""
	injected := false

	for {
		// The type is captured before the switch because TagAttr reads from the
		// *current* token: calling Next() again inside a case would move the
		// tokeniser on and the attributes would come from the wrong element.
		kind := z.Next()
		switch kind {
		case html.ErrorToken:
			if err := z.Err(); err != nil && !errors.Is(err, io.EOF) {
				return err
			}
			return nil

		case html.TextToken:
			raw := z.Raw()
			var err error
			switch rawText {
			case "style":
				err = RewriteCSS(w, raw, base)
			case "script":
				err = RewriteJS(w, raw, base)
			default:
				_, err = w.Write(raw)
			}
			if err != nil {
				return err
			}

		case html.StartTagToken, html.SelfClosingTagToken:
			name, _ := z.TagName()
			tag := string(name)
			rawText = rawKind(tag)
			if err := writeTag(w, z, tag, base, kind == html.SelfClosingTagToken, nil); err != nil {
				return err
			}
			if tag == "head" && !injected {
				injected = true
				if _, err := io.WriteString(w, `<base href="`+directoryOf(base)+`">`); err != nil {
					return err
				}
			}

		case html.EndTagToken:
			name, _ := z.TagName()
			if rawKind(string(name)) != "" {
				rawText = ""
			}
			if _, err := w.Write(z.Raw()); err != nil {
				return err
			}

		default:
			if _, err := w.Write(z.Raw()); err != nil {
				return err
			}
		}
	}
}

// rawKind names the elements whose text content is code rather than markup.
func rawKind(tag string) string {
	switch tag {
	case "script":
		return "script"
	case "style":
		return "style"
	}
	return ""
}

// directoryOf is the base href: the encoded document URL cut back to its
// directory, so runtime-built relative URLs still land inside the host.
func directoryOf(base *url.URL) string {
	encoded := Encode(base)
	cut := strings.LastIndexByte(encoded, '/')
	if cut < 0 || cut < len(Prefix) {
		return encoded + "/"
	}
	if cut == len(encoded)-1 {
		return encoded
	}
	return encoded[:cut+1]
}

// writeTag rebuilds one start tag with its attributes rewritten, dropped, or
// left alone. Collecting the attributes first is what makes meta refresh
// possible: the target sits in `content`, but whether to touch it depends on an
// `http-equiv` that may arrive after it.
func writeTag(w io.Writer, z *html.Tokenizer, name string, base *url.URL, selfClosing bool, extra func(*[][2]string)) error {
	attrs := make([][2]string, 0, 8)
	for {
		key, value, more := z.TagAttr()
		attrs = append(attrs, [2]string{strings.ToLower(string(key)), string(value)})
		if !more {
			break
		}
	}

	refresh := isRefresh(attrs)
	csp := isCSP(attrs)

	resolve := func(raw string) (string, bool) { return Resolve(raw, base) }
	out := attrs[:0]
	for _, attr := range attrs {
		switch kindOf(attr[0]) {
		case drop:
			continue
		case urlOne:
			if next, ok := resolve(attr[1]); ok {
				attr[1] = next
			}
		case urlList:
			attr[1] = rewriteList(attr[1], resolve)
		case urlSet:
			attr[1] = rewriteSet(attr[1], resolve)
		case cssText:
			attr[1] = RewriteInlineCSS(attr[1], base)
		case plain:
			if refresh && attr[0] == "content" {
				attr[1] = rewriteRefresh(attr[1], resolve)
			}
		}
		out = append(out, attr)
	}
	if extra != nil {
		extra(&out)
	}

	if csp {
		return nil
	}

	var b strings.Builder
	b.WriteByte('<')
	b.WriteString(name)
	for _, attr := range out {
		if attr[1] == "" {
			b.WriteByte(' ')
			b.WriteString(attr[0])
			continue
		}
		b.WriteByte(' ')
		b.WriteString(attr[0])
		b.WriteString(`="`)
		b.WriteString(html.EscapeString(attr[1]))
		b.WriteByte('"')
	}
	if selfClosing {
		b.WriteString("/>")
	} else {
		b.WriteByte('>')
	}
	_, err := io.WriteString(w, b.String())
	return err
}

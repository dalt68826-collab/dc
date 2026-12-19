package engine

import (
	"mime"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
)

// Origin serves the operator's own site — the catalogue, the game files, the
// assets — straight off disk with no rewriter in the path.
//
// This is deliberate on two counts. Games stay single self-contained HTML files
// as shipped, and nothing about a rewrite can break them. And the shell is served
// from here too, so the same listener that answers /e/ answers the page that
// drives it: one origin, so the service worker registers and the vault socket is
// not cross-origin.
type Origin struct {
	root  string
	index string
}

// NewOrigin roots static serving at dir.
func NewOrigin(dir string) *Origin {
	if dir == "" {
		dir = "."
	}
	if absolute, err := filepath.Abs(dir); err == nil {
		dir = absolute
	}
	return &Origin{root: dir, index: "index.html"}
}

// resolve maps a URL path onto a file inside the root, refusing anything that
// escapes it.
func (o *Origin) resolve(urlPath string) (string, bool) {
	cleaned := path.Clean("/" + strings.TrimPrefix(urlPath, "/"))
	full := filepath.Join(o.root, filepath.FromSlash(cleaned))
	if !strings.HasPrefix(full, o.root) {
		return "", false
	}
	info, err := os.Stat(full)
	if err == nil && info.IsDir() {
		full = filepath.Join(full, o.index)
		info, err = os.Stat(full)
	}
	if err != nil || info.IsDir() {
		return "", false
	}
	return full, true
}

// Exists reports whether urlPath is a real file under the root, which is what
// decides passthrough before the rewriter is ever consulted.
func (o *Origin) Exists(urlPath string) bool {
	_, ok := o.resolve(urlPath)
	return ok
}

// Serve writes the file. Content is byte-identical: no transformation of any
// kind happens here, which is the property the tests assert.
func (o *Origin) Serve(w http.ResponseWriter, req *http.Request) bool {
	full, ok := o.resolve(req.URL.Path)
	if !ok {
		return false
	}
	file, err := os.Open(full)
	if err != nil {
		return false
	}
	defer file.Close()

	info, err := file.Stat()
	if err != nil {
		return false
	}

	if contentType := mime.TypeByExtension(filepath.Ext(full)); contentType != "" {
		w.Header().Set("Content-Type", contentType)
	}
	if strings.HasSuffix(full, ".html") {
		// The shell needs to be a secure context for the worker and the socket.
		w.Header().Set("Cross-Origin-Opener-Policy", "same-origin")
		w.Header().Set("Cross-Origin-Embedder-Policy", "require-corp")
	}
	http.ServeContent(w, req, filepath.Base(full), info.ModTime(), file)
	return true
}

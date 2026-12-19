// Package web carries the engine's browser assets in the binary.
//
// Embedding rather than serving from disk means the shell, the worker and the
// detector are present in the container whatever the working directory is, and
// there is no second volume to mount.
package web

import (
	"embed"
	"io/fs"
	"net/http"
)

//go:embed static
var files embed.FS

// FS is the asset tree rooted so that "shell.html" resolves directly.
var FS = mustSub()

func mustSub() fs.FS {
	sub, err := fs.Sub(files, "static")
	if err != nil {
		panic(err)
	}
	return sub
}

// Handler serves the assets with the MIME types a module needs.
func Handler() http.Handler {
	return http.FileServer(http.FS(FS))
}

// Read returns one asset by name.
func Read(name string) ([]byte, error) { return fs.ReadFile(FS, name) }

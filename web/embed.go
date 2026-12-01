// Package web carries the templates and static files inside the binary.
package web

import "embed"

//go:embed templates static
var FS embed.FS

# Go 1.22 with a recent macOS needs the system linker and an ad-hoc signature,
# otherwise the binary is refused at launch ("missing LC_UUID load command").
# Go 1.23 and later do not need either.
ifeq ($(shell uname),Darwin)
LDFLAGS := -ldflags=-linkmode=external
SIGN := codesign --force -s - bin/site 2>/dev/null || true
else
LDFLAGS :=
SIGN := true
endif

.PHONY: dev build test check visits qa qa-media

# The interaction suite: headless Chrome drives the page with real input against the
# synthetic films in media-qa/ (made on first run). One scenario name filter: make qa ONLY=cursor
qa: build
	node tools/qa/run.mjs $(ONLY)

# Remake the synthetic films.
qa-media:
	node tools/qa/media.mjs

# Edit mode: files are re-read on every request; chapters without media show as slates.
dev: build
	./bin/site -dev -draft

build:
	go build $(LDFLAGS) -o bin/site ./cmd/site
	@$(SIGN)

test:
	go vet ./...
	go test $(LDFLAGS) ./...

# Validate the content and list the media that is still missing.
check: build
	./bin/site -check

# Who opened which page, and how far they got.
visits: build
	./bin/site -visits

# Runs the site with the keys from .env (not in git) and the GeoIP databases in geoip/.
serve: build
	set -a; [ -f .env ] && . ./.env; set +a; ./bin/site -media media

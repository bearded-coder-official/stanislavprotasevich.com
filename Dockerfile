# Builds the site into one static binary. Content, media, data and GeoIP databases are mounted at run time.
FROM golang:1.22-alpine AS build
WORKDIR /src
COPY go.mod ./
COPY cmd ./cmd
COPY internal ./internal
COPY web ./web
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /site ./cmd/site

FROM alpine:3.20
RUN apk add --no-cache ca-certificates tzdata && adduser -D -u 10001 site
COPY --from=build /site /usr/local/bin/site
WORKDIR /app
USER site
EXPOSE 8080
ENTRYPOINT ["site", "-addr", ":8080", "-content", "/app/content", "-media", "/app/media", "-data", "/app/data", "-trust-proxy"]

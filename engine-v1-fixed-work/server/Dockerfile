# Build stage: static binary, no libc.
FROM golang:1.22-alpine AS build
WORKDIR /src
COPY go.mod go.sum* ./
RUN go mod download || true
COPY . .
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags "-s -w" -o /out/relay .

FROM alpine:3.20
RUN adduser -D -H -u 10001 relay
USER relay
WORKDIR /app
COPY --from=build /out/relay /app/relay
ENV VAULT_ADDR=:8080 VAULT_ENGINE=1 VAULT_SITE_ROOT=/site
EXPOSE 8080
ENTRYPOINT ["/app/relay"]

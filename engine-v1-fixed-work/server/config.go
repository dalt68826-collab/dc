package main

import (
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"
)

// Config is everything the relay reads from the environment. Defaults are
// chosen to work unconfigured on a single small host; every tuning knob is an
// override, not a requirement.
type Config struct {
	Addr            string
	CertFile        string
	KeyFile         string
	Profile         string
	MaxConns        int
	MaxStreams      int
	IdleTimeout     time.Duration
	DialTimeout     time.Duration
	UpstreamProxy   []string
	AgentSocket     string
	AllowOrigins    []string
	MaxHeaderBytes  int
	BodyBufferBytes int
	Verbose         bool
}

func loadConfig() (*Config, error) {
	cfg := &Config{
		Addr:            env("VAULT_ADDR", ":8080"),
		CertFile:        os.Getenv("VAULT_CERT"),
		KeyFile:         os.Getenv("VAULT_KEY"),
		Profile:         env("VAULT_PROFILE", "safari_18_2"),
		MaxConns:        envInt("VAULT_MAX_CONNS", 512),
		MaxStreams:      envInt("VAULT_MAX_STREAMS", 256),
		IdleTimeout:     envDuration("VAULT_IDLE_TIMEOUT", 90*time.Second),
		DialTimeout:     envDuration("VAULT_DIAL_TIMEOUT", 15*time.Second),
		AgentSocket:     os.Getenv("VAULT_AGENT"),
		MaxHeaderBytes:  envInt("VAULT_MAX_HEADER_BYTES", 64*1024),
		BodyBufferBytes: envInt("VAULT_BODY_BUFFER", 256*1024),
		Verbose:         os.Getenv("VAULT_VERBOSE") != "",
	}
	if raw := os.Getenv("VAULT_UPSTREAM"); raw != "" {
		for _, entry := range strings.FieldsFunc(raw, func(r rune) bool { return r == ',' || r == '\n' }) {
			if trimmed := strings.TrimSpace(entry); trimmed != "" {
				cfg.UpstreamProxy = append(cfg.UpstreamProxy, trimmed)
			}
		}
	}
	if raw := os.Getenv("VAULT_ALLOW_ORIGINS"); raw != "" {
		for _, entry := range strings.Split(raw, ",") {
			if trimmed := strings.TrimSpace(entry); trimmed != "" {
				cfg.AllowOrigins = append(cfg.AllowOrigins, trimmed)
			}
		}
	}
	if (cfg.CertFile == "") != (cfg.KeyFile == "") {
		return nil, fmt.Errorf("VAULT_CERT and VAULT_KEY must be set together")
	}
	return cfg, nil
}

func (c *Config) TLS() bool { return c.CertFile != "" && c.KeyFile != "" }

func env(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}

func envInt(key string, fallback int) int {
	if value, err := strconv.Atoi(os.Getenv(key)); err == nil {
		return value
	}
	return fallback
}

func envDuration(key string, fallback time.Duration) time.Duration {
	if value, err := time.ParseDuration(os.Getenv(key)); err == nil {
		return value
	}
	return fallback
}

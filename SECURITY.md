# Security

## Reporting a vulnerability

Report privately via [GitHub Security Advisories](https://github.com/spencrr/claudia/security/advisories/new). Please do not open a public issue for token exposure or quota abuse bugs.

Single-maintainer project; expect an acknowledgement within a week and fixes on a best-effort basis.

## Security boundaries

- **Copilot token**: read from `GITHUB_TOKEN` or `gh auth token`, kept in memory, and sent only to `https:` destinations (`http:` allowed on loopback only). Invalid header tokens are rejected before use; log lines are sanitized so tokens are not leaked to logs or error responses.
- **Inbound HTTP**: binds `127.0.0.1` by default. Without `CLAUDIA_API_KEY`, requests with an `Origin` header or non-loopback `Host` return 403. Non-loopback binds require `CLAUDIA_API_KEY`. Request bodies are capped at 64 MiB and malformed request targets return 400.
- **Outbound `web_fetch`**: resolves DNS once, rejects non-public ranges (loopback, RFC1918, link-local/metadata, CGNAT, ULA, NAT64/6to4, multicast, and IPv4-mapped IPv6), pins the socket to the checked IP, and re-checks every redirect hop. Capped at 1 MB / 100K chars / 30 s with control chars stripped; tool-definition domain filters are enforced.

## Supported versions

Latest release and `main`.

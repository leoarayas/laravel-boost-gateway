# Changelog

## 0.3.0

- Restarted backends now receive a full MCP `initialize` handshake before the
  next request is forwarded, with a single shared restart for concurrent calls.
- `notifications/cancelled` is translated to the backend request id, and
  request timeouts cancel the backend work.
- Unique internal request ids; numeric `1` and string `"1"` no longer collide.
- Server-initiated MCP requests (roots, sampling, elicitation) are relayed to
  the client and their responses routed back to Boost.
- Protocol version negotiation, stable gateway identity, merged capabilities
  and a rejected second `initialize`.
- Safer SSH parsing: ports, bracketed IPv6 and paths with spaces; configured
  PATH/PHP values are shell-quoted.
- Portable PHP/SSH detection with a PATH fallback; dynamic Herd versions.
- Shared project resolver for the proxy and the CLI, with global ambiguity
  detection, blank-input rejection and no relative traversal.
- Atomic state writes, remote probe cache, line-size limits, EPIPE handling
  and SIGKILL escalation.
- Added `package.json`, metadata, CI matrix, `SECURITY.md`, `CONTRIBUTING.md`
  and unit/gateway regression tests.

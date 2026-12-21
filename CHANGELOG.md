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
- `ssh://user@host` now uses the configured user for probes and the backend.
- The backend's negotiated MCP protocol version is validated and exposed to
  the client, and reused for restarts and switches.
- Cancellation is translated in both directions, including server-initiated
  requests.
- Capabilities are no longer invented when the backend only advertises tools.
- `boost-gateway use` exits non-zero when the pointer cannot be written.
- Ambiguous projects report full paths; malformed IPv6 and encoded control
  characters are rejected; Laragon versioned PHP directories are detected.
- Requests pipelined before `initialize` replies wait for the backend instead
  of returning a control-only tool list.
- `BOOST_ROOTS`, when set, replaces the default roots (so it can restrict
  them); local backends use `BOOST_INITIALIZE_TIMEOUT_MS` (30 s) for switches.
- Server-initiated requests and remote probe caches are bounded.
- Cancellation during a restart or an in-flight `use_project` now prevents the
  work from landing late; control switches are cancellable too.
- Relayed server-initiated requests time out and report a terminal error back
  to Boost; cancellation is routed strictly per MCP direction.
- `tools/list` falls back to the control tools when Boost cannot answer, so
  `use_project`/`status` remain discoverable during recovery.
- Notifications pipelined during `initialize` are queued instead of dropped.
- A restarted backend must negotiate the same protocol version as the session.
- Added `BOOST_SSH_PROBE_TIMEOUT_MS` and documented the SSH startup budget.
- A supported requested MCP version can no longer be silently downgraded by
  the backend; an unsupported request may still negotiate down.
- Cancelling `use_project` or a remote `status` aborts the SSH probe, and
  cancelled control calls no longer send a late response.
- Backend death now cancels relayed server-initiated requests instead of
  leaving the client waiting forever.
- `tools/list` falls back to the control tools on timeout, crash, write failure
  and invalid backend responses, not only explicit errors.
- Cancelling a request that is still waiting for the initial `initialize`
  handshake prevents it from being forwarded or answered late.
- Malformed asynchronous `tools/list` entries are filtered/caught instead of
  crashing the gateway.
- Added cross-direction ID collision, pre-ready cancellation, malformed-tools
  and probe-cancellation regression tests.
- `tools/list` fallbacks log the backend failure to stderr instead of silently
  masquerading as an unattached gateway.
- Shutdown aborts project operations and `spawnChild`, so a queued switch can
  no longer start a backend after the gateway is stopping.
- `BOOST_ROOTS=""` now means no roots (absolute paths and `ssh://` only).
- Added a tag-driven release workflow that checks version/tag consistency,
  runs the suite, packs the tarball and publishes a GitHub release.
- `stdin` errors shut down cleanly instead of crashing the process.
- `initialize` without a params object still pins the session protocol version
  for later switches, and the release action is pinned to a commit SHA.
- `initialize` sent as a notification (no `id`) is ignored instead of emitting
  a JSON-RPC response without an `id`.
- Failed SSH probes are not cached, the tarball ships the test suite, and
  internal example names were removed from code comments.
- Backend cancellation of a forwarded request now returns a terminal error
  instead of leaving the client waiting for the request timeout.
- Tool-list filtering drops arrays and non-object results; work queued after
  shutdown no longer runs or replies; docs and action pins are consistent.
- Added `package.json`, metadata, CI matrix, `SECURITY.md`, `CONTRIBUTING.md`
  and unit/gateway regression tests.

# Laravel Boost Gateway

An MCP stdio proxy that keeps **one** `laravel-boost` entry in your MCP client
(or hub) while you work across many Laravel apps, worktrees and remote hosts.

`php artisan boost:mcp` is bound to a single application: it resolves
`base_path()` from the `artisan` it was started with. A central MCP hub such as
[McpMux](https://mcpmux.com) has no per-server `cwd`, so a single hub entry can
only ever follow one project. This proxy owns the Boost child process, resolves
the active project from a pointer file, and exposes `use_project` so an agent
can retarget Boost **mid-session** without the client reconnecting.

```
MCP client  ──stdio──▶  laravel-boost-gateway  ──stdio──▶  php <project>/artisan boost:mcp
                        │
                        ├─ tools: boost's own + use_project + status
                        └─ control tool names never change; the app behind them does
```

## Why not one entry per project?

It works, but every project adds its own process and its own copy of ~10 tools
(`laravel-boost-acme_*`, `laravel-boost-other_*`, …). With a handful of
repositories and worktrees that is dozens of tools competing for context. The
gateway keeps the control surface fixed at `boost_use_project` /
`boost_status` regardless of how many projects you have.

## Requirements

- Node.js **20.6+** (the CI matrix covers Node 20, 22 and 24 on Linux, macOS
  and Windows).
- PHP with `laravel/boost` installed **in each target project**:
  `composer require laravel/boost --dev && php artisan boost:install`.
- On Windows: point at `php.exe`, not the `.bat` shim (Herd installs
  `%USERPROFILE%\.config\herd\bin\phpXX\php.exe`; Laragon uses
  `C:\laragon\bin\php\php-*\php.exe`). The gateway auto-detects Herd/Laragon/
  XAMPP and uses the `require.php` line in `composer.json` as a lower-bound
  version hint (it does not solve arbitrary Composer constraints);
  `BOOST_PHP` overrides it. Otherwise it falls back to `php` on `PATH`.
- For `ssh://` projects: SSH key or agent authentication. The gateway uses
  `BatchMode=yes`, so a password prompt is not possible.

## Install

```bash
git clone https://github.com/leoarayas/laravel-boost-gateway.git
cd laravel-boost-gateway
```

You can run it directly with `node`, or install the two commands locally:

```bash
npm install -g .
laravel-boost-gateway        # the MCP server (stdio)
boost-gateway list           # pointer CLI
```

The package has no dependencies. `npx` from the npm registry is not available
until the package is published there; installing from the clone works today.

### McpMux

```powershell
# space id, from `mcpmux-cli spaces list`
mcpmux-cli servers create laravel-boost --space <space-uuid> `
  --name "Laravel Boost" --alias boost `
  --command laravel-boost-gateway `
  --env "BOOST_ALIASES=acme=acme-app;remote=ssh://builder/srv/acme" `
  --enable
```

Without a global install, use `--command node --arg "C:\path\to\laravel-boost-gateway\index.mjs"`.

The hub prefixes the tools with the alias, so they show up as
`boost_application-info`, `boost_use_project`, etc.

### Any MCP client (Claude Code, opencode, Codex…)

```json
{
  "mcpServers": {
    "laravel-boost": {
      "command": "node",
      "args": ["/path/to/laravel-boost-gateway/index.mjs"],
      "env": {
        "BOOST_ALIASES": "acme=acme-app"
      }
    }
  }
}
```

## Use

```bash
boost-gateway list            # Laravel projects under the roots (+ boost installed)
boost-gateway use acme        # write the pointer (~/.mcpmux-boost/state.json)
boost-gateway status          # show the effective initial project
```

From the agent side, no restart is needed:

```
boost_status()                             -> which project is attached
boost_use_project({ project: "acme" })     -> switch; the next tool call hits the new app
```

`use_project` accepts an absolute path, a folder name, a worktree name
(`_wt-<name>`), a configured alias, or a unique prefix. Lookup order: alias →
absolute path → exact folder name → `<root>/_wt-<name>` → `<root>/wt-<name>` →
unique prefix across **all** roots. Anything without `artisan` is rejected, and
ambiguous prefixes return the list of matches instead of picking one silently.

The active project is reported in the server `instructions` returned by
`initialize` and by `status` (the instructions are a snapshot from initialize;
`status` is always current).

## Remote projects over SSH

A project on another machine is written `ssh://[user@]host[:port]/<absolute-path>`:

```text
boost_use_project({ project: "ssh://builder/srv/acme" })
```

or through an alias, which is what the hub entry normally uses:

```text
BOOST_ALIASES=acme=acme-app;remote=ssh://builder:2222/srv/acme
```

Paths with spaces and `%20` escapes are accepted. IPv6 hosts can be written
`ssh://[2001:db8::1]/srv/app`; use brackets when a port is present. The remote
host needs a POSIX-like shell.

The gateway spawns
`ssh -o BatchMode=yes … -- <host> "cd '<path>' && [PATH prepend] && <php> artisan boost:mcp"`
and checks `artisan`/`vendor/laravel/boost` on the remote host the same way.

Use it whenever the code lives on another machine **or on a network share**: on
Windows, a PHP process reading a Laravel app over SMB takes about **60 s just to
answer `initialize`** (and ~70 s more for `application-info`), because every
`stat` crosses the network. Over SSH to the host that owns the disk the same
calls take 2-4 s. `ssh://` avoids the share entirely; the local path still works
for projects on local disk.

If non-interactive SSH cannot find `php`, set `BOOST_SSH_PATH` (for example
`$HOME/.local/share/lerd/bin` on a Lerd host, or an asdf/mise shim directory).
A leading `$HOME` in that value is expanded on the remote host; the rest is
shell-quoted.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `BOOST_STATE_DIR` | `~/.mcpmux-boost` | Where `state.json` lives |
| `BOOST_PROJECT` | — | Forces the initial project (wins over the state file); accepts a local path or `ssh://host/path` |
| `BOOST_PHP` | auto-detected | PHP binary to run `artisan` with (local projects) |
| `BOOST_ROOTS` | `~/Sites` + `~/repos` | Roots to search, separated by the OS path delimiter; when set it **replaces** the defaults (and can restrict them); an empty value means no roots |
| `BOOST_ALIASES` | — | `name=folder`, `name=ssh://host/path` pairs separated by `;` or newlines |
| `BOOST_SSH` | OpenSSH on Windows, else `ssh` | `ssh` binary used for `ssh://` projects |
| `BOOST_SSH_PHP` | `php` | PHP executable on the remote host |
| `BOOST_SSH_PATH` | — | Directory prepended to the remote `PATH`; a leading `$HOME` expands remotely |
| `BOOST_INITIALIZE_TIMEOUT_MS` | `30000` | Maximum time in milliseconds to initialize a local backend |
| `BOOST_SSH_INITIALIZE_TIMEOUT_MS` | `BOOST_INITIALIZE_TIMEOUT_MS` (`30000`) | Maximum time in milliseconds to initialize an SSH backend |
| `BOOST_SSH_PROBE_TIMEOUT_MS` | `15000` | Maximum time for the `artisan`/`boost` probe before spawn (counts toward SSH startup) |
| `BOOST_REQUEST_TIMEOUT_MS` | `180000` | Timeout for a forwarded Boost request; timed-out work is cancelled |
| `BOOST_REMOTE_CACHE_MS` | `5000` | How long a remote `artisan`/`boost` probe is cached (`0` disables) |

`BOOST_PROJECT` wins over `state.json` on **every** connect. If you set it in
the MCP configuration, `use_project` switches still work during the session but
the next reconnect starts from `BOOST_PROJECT` again. Use one or the other.

## Behaviour notes

- Wait for `use_project` to reply before calling a Boost tool for the new
  project. The gateway keeps the current backend available while it initializes
  the replacement.
- **Stable control names.** Switching projects swaps the backend, not
  `use_project`/`status`. Boost's own tool set can differ if two projects run
  different Boost versions.
- **Self-healing.** If the Boost child dies (a known flakiness when Boost runs
  behind MCP hubs, [laravel/boost#795](https://github.com/laravel/boost/issues/795)),
  the next request restarts it, sends a full `initialize` handshake and then
  forwards the request. Concurrent requests share one restart.
- **Cancellation.** `notifications/cancelled` is translated to the backend
  request id; request timeouts also cancel the backend work.
- **One target per connection.** The pointer is global per user; concurrent
  sessions that need different projects should each run their own gateway
  (`BOOST_STATE_DIR` isolates them).
- **stdio only.** The proxy speaks JSON-RPC over stdio; wrap it with any
  stdio↔HTTP bridge if a client needs HTTP.
- Boost's `resources/*` and `prompts/*` are forwarded when the attached backend
  advertises them at `initialize`; a cold start without a backend can only
  advertise `tools`, so reconnect after attaching if you need those
  capabilities. Capabilities are a snapshot of the backend used at
  `initialize`: switching to a backend with different capabilities needs a
  reconnect too. Server notifications (for example `tools/list_changed`) are
  passed through, and server-initiated requests (roots, sampling) are relayed
  both ways, including cancellation.
- Switching to the project that is already attached is a no-op.

## Security

The gateway executes project code: `use_project` runs `php artisan boost:mcp`
in a directory an agent chooses, and Boost exposes database/Tinker tools. Keep
the roots small, use `ssh://` only with hosts you control, and read
[SECURITY.md](SECURITY.md) before exposing the server through any bridge.

## Updating

```bash
git -C ~/Sites/laravel-boost-gateway pull
# McpMux: bounce the server so the daemon spawns the new code
mcpmux-cli servers disable laravel-boost --space <space-uuid> --yes
mcpmux-cli servers enable  laravel-boost --space <space-uuid>
```

Other clients pick it up when they restart. There is no cache to clear:
`state.json` only stores the project path.

## Testing

```bash
npm run check   # syntax check
npm test        # mocked unit + gateway tests; no Laravel project needed

node test/smoke.mjs ~/Sites/my-app                      # basic: initialize, tools, status, application-info
node test/smoke.mjs ~/Sites/my-app ~/Sites/other-app    # also switches with use_project and re-checks status
node test/smoke.mjs ssh://builder/srv/my-app            # a remote project over SSH
```

The smoke test spawns the gateway with a throwaway state dir, cleans it up, and
exits non-zero on the first failed check. It needs a real Laravel project with
`laravel/boost` installed. The mocked suite covers restart handshakes,
cancellation, id collisions, server-initiated requests, project resolution,
SSH quoting and the CLI on Linux, macOS and Windows in CI.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `tools/list` only returns `use_project` and `status` | No project attached yet, or the attached backend failed `tools/list`. Call `use_project`; if a project is attached, check the gateway stderr for `tools/list failed`. |
| `status` shows `boostInstalled: false` | That project has no `vendor/laravel/boost`: `composer require laravel/boost --dev && php artisan boost:install`. |
| `No Laravel project found` | No `artisan` in the resolved path. Pass an absolute path, or add the root to `BOOST_ROOTS`. |
| `Ambiguous project "x"` | Several folders share the prefix or name. Use a full folder name or an absolute path; the error lists the matches. |
| `Invalid SSH project` | Expected `ssh://[user@]host[:port]/absolute/path`. Ports and bracketed IPv6 are supported. |
| `Could not spawn php` | Set `BOOST_PHP` (on Windows: `...\herd\bin\php84\php.exe`, not the `.bat` shim). For `ssh://` projects set `BOOST_SSH_PHP` and, if needed, `BOOST_SSH_PATH`. |
| Every call times out when the project is on `R:\` (an SMB share) | PHP over SMB takes ~60 s to boot `artisan`. Use `ssh://<host>/<path>` to run Boost on the machine that owns the disk. |
| The child dies repeatedly | Run `php <project>/artisan boost:mcp` by hand and check its stderr; the gateway logs child output to its own stderr. |
| Tools show up only after restarting the client | The client caches the tool list. The gateway emits `notifications/tools/list_changed` after a switch; clients that ignore it need a reconnect. |
| `BOOST_PROJECT` reverts a switch after reconnect | That variable always wins over `state.json`; unset it in the MCP config if you want `use_project` to persist. |

## Development

```bash
npm run check
npm test
node test/smoke.mjs <project|ssh://host/path> [other-project]
```

There is no build step and no dependency: three files of plain Node ESM
(`lib.mjs` holds SSH parsing and local project discovery). See
[CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT. See [LICENSE](LICENSE).

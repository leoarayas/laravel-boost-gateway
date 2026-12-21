# Laravel Boost Gateway

An MCP stdio proxy that keeps **one** `laravel-boost` entry in your MCP client (or hub) while you work across many Laravel apps and git worktrees.

`php artisan boost:mcp` is bound to a single application: it resolves `base_path()` from the `artisan` it was started with. A central MCP hub such as [McpMux](https://mcpmux.com) has no per-server `cwd`, so a single hub entry can only ever follow one project. This proxy owns the Boost child process, resolves the active project from a pointer file, and exposes `use_project` so an agent can retarget Boost **mid-session** without the client reconnecting.

```
MCP client  ──stdio──▶  laravel-boost-gateway  ──stdio──▶  php <project>/artisan boost:mcp
                        │
                        ├─ tools: boost's own + use_project + status
                        └─ tools never change name; only the app behind them does
```

## Why not one entry per project?

It works, but every project adds its own process and its own copy of ~10 tools (`laravel-boost-folvia_*`, `laravel-boost-arven_*`, …). With a handful of repositories and worktrees that is dozens of tools competing for context. The gateway keeps the surface fixed at `boost_*` regardless of how many projects you have.

## Requirements

- Node.js 20+ (tested on 24).
- PHP with `laravel/boost` installed **in each target project** (`composer require laravel/boost --dev && php artisan boost:install`).
- On Windows: point at `php.exe`, not the `.bat` shim (Herd installs `%USERPROFILE%\.config\herd\bin\phpXX\php.exe`). The gateway auto-detects Herd/Laragon/XAMPP and picks the version each project's `composer.json` asks for; `BOOST_PHP` overrides it.

## Install

### McpMux

```powershell
# space id, from `mcpmux-cli spaces list`
mcpmux-cli servers create laravel-boost --space <space-uuid> `
  --name "Laravel Boost" --alias boost `
  --command node --arg "C:\path\to\laravel-boost-gateway\index.mjs" `
  --env "BOOST_ALIASES=folvia=sii-facturacion;arven=arven-app" `
  --enable
```

The hub prefixes the tools with the alias, so they show up as `boost_application-info`, `boost_use_project`, etc.

### Any MCP client (Claude Code, opencode, Codex…)

```json
{
  "mcpServers": {
    "laravel-boost": {
      "command": "node",
      "args": ["/path/to/laravel-boost-gateway/index.mjs"],
      "env": {
        "BOOST_ALIASES": "folvia=sii-facturacion"
      }
    }
  }
}
```

## Use

```bash
node boost.mjs list            # Laravel projects under ~/Sites and ~/repos (+ boost installed)
node boost.mjs use folvia      # write the pointer (~/.mcpmux-boost/state.json)
node boost.mjs status
```

From the agent side, no restart is needed:

```
boost_status()                             -> which project is attached
boost_use_project({ project: "folvia" })   -> switch; the next tool call hits the new app
```

`use_project` accepts an absolute path, a folder name, a worktree name (`_wt-folvia-pr36-review`), a configured alias, or a unique prefix. The active project is also reported in the server `instructions` returned by `initialize`.

Lookup order for a name: alias → absolute path → `~/Sites`/`~/repos` → `<root>/<name>`, `<root>/_wt-<name>`, `<root>/wt-<name>` → unique prefix. Anything without `artisan` is rejected.

## Remote projects over SSH

A project on another machine is written `ssh://<host>/<absolute-path>`:

```text
boost_use_project({ project: "ssh://alfred/repos/arven-app" })
```

or through an alias, which is what the hub entry normally uses:

```text
BOOST_ALIASES=folvia=sii-facturacion;arven=ssh://alfred/repos/arven-app
```

The gateway then spawns `ssh -o BatchMode=yes -o ConnectTimeout=10 -T -- <host> "cd '<path>' && export PATH=\"$HOME/.local/share/lerd/bin:$PATH\" && php artisan boost:mcp"` instead of a local `php`, and checks `artisan`/`vendor/laravel/boost` on the remote host the same way.

Use it whenever the code lives on another machine **or on a network share**: on Windows, a PHP process reading a Laravel app over SMB takes about **60 s just to answer `initialize`** (and ~70 s more for `application-info`), because every `stat` crosses the network. Over SSH to the host that owns the disk the same calls take 2-4 s. `ssh://` avoids the share entirely; the local path still works for projects on `C:\`.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `BOOST_STATE_DIR` | `~/.mcpmux-boost` | Where `state.json` lives |
| `BOOST_PROJECT` | — | Forces the initial project (wins over the state file); accepts a local path or `ssh://host/path` |
| `BOOST_PHP` | auto-detected | PHP binary to run `artisan` with (local projects) |
| `BOOST_ROOTS` | `~/Sites` + `~/repos` | Extra roots to search, separated by the OS path delimiter |
| `BOOST_ALIASES` | — | `name=folder`, `name=ssh://host/path` pairs separated by `;` or newlines |
| `BOOST_SSH` | OpenSSH on Windows, else `ssh` | `ssh` binary used for `ssh://` projects |
| `BOOST_SSH_PHP` | `php` | PHP command on the remote host |
| `BOOST_SSH_INITIALIZE_TIMEOUT_MS` | `30000` | Maximum time in milliseconds to initialize an SSH backend during a switch |
| `BOOST_SSH_PATH` | `$HOME/.local/share/lerd/bin` | Directory prepended to the remote `PATH` so `php` is found without a login shell (empty string disables it) |

## Behaviour notes

- Wait for `use_project` to reply before calling a Boost tool for the new project. The gateway keeps the current backend available while it initializes the replacement. SSH backends have 30 seconds to answer initialization during a switch.

- **Stable tool names.** Switching projects swaps the backend, not the tool list, so prompts and permissions keep working.
- **Self-healing.** If the Boost child dies (a known flakiness when Boost runs behind MCP hubs, [laravel/boost#795](https://github.com/laravel/boost/issues/795)), the next call restarts it instead of leaving the client with a dead server.
- **One target per connection.** The pointer is global per user; concurrent sessions that need different projects should each run their own gateway (`BOOST_STATE_DIR` isolates them).
- **stdio only.** The proxy speaks JSON-RPC over stdio; wrap it with any stdio↔HTTP bridge if a client needs HTTP.
- Boost's `resources/*` and `prompts/*` are forwarded untouched; server notifications (for example `tools/list_changed`) are passed through.

## Updating

```bash
git -C ~/Sites/laravel-boost-gateway pull
# McpMux: bounce the server so the daemon spawns the new code
mcpmux-cli servers disable laravel-boost --space <space-uuid> --yes
mcpmux-cli servers enable  laravel-boost --space <space-uuid>
```

Other clients pick it up when they restart. There is no cache to clear: `state.json` only stores the project path.

## Testing

```bash
node test/smoke.mjs ~/Sites/my-app                      # basic: initialize, tools, status, application-info
node test/smoke.mjs ~/Sites/my-app ~/Sites/other-app    # also switches with use_project and re-checks status
node test/smoke.mjs ssh://alfred/repos/arven-app        # a remote project over SSH
```

The smoke test spawns the gateway with a throwaway state dir, so it never touches your real pointer. It exits non-zero on the first failure. Requirements: a Laravel project with `laravel/boost` installed.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `tools/list` only returns `use_project` and `status` | No project attached yet. Call `use_project` (or `boost.mjs use`). If a hub cached the short list after a cold start, bounce the server once. |
| `status` shows `boostInstalled: false` | That project has no `vendor/laravel/boost`: `composer require laravel/boost --dev && php artisan boost:install`. |
| `No Laravel project found` | No `artisan` in the resolved path. Pass an absolute path, or add the root to `BOOST_ROOTS`. |
| `ambiguous project "x"` | Several folders share the prefix. Use the full folder name. |
| `Could not spawn php` / `no php binary found` | Set `BOOST_PHP` (on Windows: `...\herd\bin\php84\php.exe`, not the `.bat` shim). For `ssh://` projects set `BOOST_SSH_PHP`. |
| Every call times out when the project is on `R:\` (an SMB share) | PHP over SMB takes ~60 s to boot `artisan`. Use `ssh://<host>/<path>` to run Boost on the machine that owns the disk. |
| The child dies repeatedly | Run `php <project>/artisan boost:mcp` by hand and check its stderr; the gateway logs child output to its own stderr. |
| Tools show up only after restarting the client | The client caches the tool list. The gateway emits `notifications/tools/list_changed` after a switch; clients that ignore it need a reconnect. |

## Development

```bash
node --check lib.mjs
node --check index.mjs
node --check boost.mjs
node --test test/ssh.mjs
node test/smoke.mjs <project|ssh://host/path> [other-project]
```

There is no build step and no dependency: three files of plain Node ESM (`lib.mjs` holds the SSH helpers).

## License

MIT. See [LICENSE](LICENSE).

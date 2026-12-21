# Security

## Trust boundary

The gateway is a local development tool. It listens on stdio only and never
opens a network port. Its trust boundary is **whoever controls the MCP client
that starts it**.

`use_project` is intentionally powerful: it runs `php artisan boost:mcp` in
any local directory (or over SSH on any reachable host) that contains an
`artisan` file. Bootstrap executes project code, and Boost exposes tools such
as database queries and Tinker. Treat a project path chosen by an agent as
code execution on your machine.

Practical rules:

- Use `ssh://` only with hosts you control; SSH uses `BatchMode=yes`, so key
  or agent authentication is required (a password prompt is not possible).
- Keep the configured roots (`BOOST_ROOTS`) small. When `BOOST_ROOTS` is set
  it replaces the defaults (`~/Sites`, `~/repos`), so it can restrict lookup.
  `use_project` rejects relative traversal such as `../other`, but an absolute
  path is intentionally accepted and can point outside the roots.
- `BOOST_SSH_PATH` and `BOOST_SSH_PHP` are operator configuration, not
  secrets. They are shell-quoted before being sent to the remote host.
- `state.json` stores only the active project path. It contains no secrets.
- Do not expose the gateway through an HTTP bridge without adding
  authentication and an allow-list of projects.

## Reporting a vulnerability

Open a private security advisory in
<https://github.com/leoarayas/laravel-boost-gateway/security/advisories/new>
or email the maintainer. Please do not open a public issue for an
unfixed vulnerability.

/**
 * Shared helpers: remote projects over SSH and local project discovery.
 *
 * A remote project is written `ssh://<host>/<absolute-path>` — for example
 * `ssh://builder/srv/acme`. It is meant for code that lives on a
 * machine where PHP reads it from local disk: on Windows, a PHP process over
 * an SMB share takes ~60 s just to boot `artisan`, which blows past every MCP
 * client timeout.
 *
 * Shared by index.mjs (the MCP proxy) and boost.mjs (the pointer CLI).
 */
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { isIPv6 } from 'node:net';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';

// Directories may contain spaces: they are POSIX-shell quoted before use.
// NUL, CR and LF are rejected because they cannot be represented safely in
// the line-oriented remote command.
const REMOTE_PATTERN = /^ssh:\/\/([^/\s]+)(\/[^\0\r\n]*)$/i;
const HOSTNAME_PATTERN = /^(?!-)[\w.-]+$/;

function validIpv6(value) {
  const [address] = value.split('%');
  return isIPv6(address);
}

/** RFC 3986 authority: `[user@]host[:port]`, with bracketed IPv6. */
function parseAuthority(authority) {
  let user = null;
  const at = authority.lastIndexOf('@');
  if (at !== -1) {
    user = authority.slice(0, at);
    authority = authority.slice(at + 1);
    if (!HOSTNAME_PATTERN.test(user)) return null;
  }

  let host;
  let port = null;
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']');
    if (end === -1) return null;
    host = authority.slice(1, end);
    if (!validIpv6(host)) return null;
    const rest = authority.slice(end + 1);
    if (rest) {
      if (!/^:\d{1,5}$/.test(rest)) return null;
      port = Number(rest.slice(1));
    }
  } else {
    const colon = authority.lastIndexOf(':');
    const maybePort = colon === -1 ? '' : authority.slice(colon + 1);
    if (colon !== -1 && /^\d{1,5}$/.test(maybePort) && !authority.slice(0, colon).includes(':')) {
      host = authority.slice(0, colon);
      port = Number(maybePort);
    } else {
      // Unbracketed IPv6 has no port (RFC 3986 requires brackets for that).
      host = authority;
    }
    if (host.includes(':')) {
      if (!validIpv6(host)) return null;
    } else if (!HOSTNAME_PATTERN.test(host)) {
      return null;
    }
  }

  if (port !== null && (port < 1 || port > 65535)) return null;
  return { user, host, port };
}

/** `ssh://builder/srv/acme/` -> `{ host, port, user, destination, dir, shorthand }`, or null. */
export function parseRemote(spec) {
  if (typeof spec !== 'string') return null;
  const match = spec.trim().match(REMOTE_PATTERN);
  if (!match) return null;
  const authority = parseAuthority(match[1]);
  if (!authority) return null;

  let dir = match[2];
  try {
    if (/%[\da-f]{2}/i.test(dir)) dir = decodeURIComponent(dir);
  } catch {
    /* keep the literal path when it is not valid percent-encoding */
  }
  if (/[\0\r\n]/.test(dir)) return null;
  dir = dir.replace(/\/+$/, '') || '/';

  const hostPart = authority.host.includes(':') ? `[${authority.host}]` : authority.host;
  const userPart = authority.user ? `${authority.user}@` : '';
  const portPart = authority.port ? `:${authority.port}` : '';
  return {
    host: authority.host,
    port: authority.port,
    user: authority.user,
    destination: userPart ? `${userPart}${authority.host}` : authority.host,
    dir,
    shorthand: `ssh://${userPart}${hostPart}${portPart}${dir}`,
  };
}

export function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

export function sshBinary() {
  // An explicit value is a PATH-resolved executable name or a full path;
  // do not require it to exist here (WSL wrappers, aliases, wrappers...).
  if (process.env.BOOST_SSH) return process.env.BOOST_SSH;
  if (process.platform === 'win32') {
    const systemSsh = 'C:\\Windows\\System32\\OpenSSH\\ssh.exe';
    if (existsSync(systemSsh)) return systemSsh;
  }
  return 'ssh';
}

export function sshArgs(host, remoteCommand, port = null) {
  const args = [
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=10',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ForwardAgent=no',
  ];
  if (port) args.push('-p', String(port));
  args.push('-T', '--', host, remoteCommand);
  return args;
}

function sshProbeTimeout() {
  const value = Number(process.env.BOOST_SSH_PROBE_TIMEOUT_MS);
  return Number.isInteger(value) && value > 0 && value <= 2_147_483_647 ? value : 15_000;
}

/** Runs a shell snippet on the remote host without blocking the gateway. */
function runRemote(host, remoteCommand, signal, port = null) {
  return new Promise((resolve) => {
    execFile(sshBinary(), sshArgs(host, remoteCommand, port), {
      encoding: 'utf8',
      timeout: sshProbeTimeout(),
      signal,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      resolve({ ok: !error, stdout, stderr: stderr.trim() || error?.message || '' });
    });
  });
}

/** Ask the remote host whether the folder is a Laravel app and has Boost. */
export async function remoteProjectInfo(remote, { signal } = {}) {
  const artisan = shellQuote(`${remote.dir}/artisan`);
  const boost = shellQuote(`${remote.dir}/vendor/laravel/boost`);
  const command = `test -f ${artisan} && echo artisan; test -d ${boost} && echo boost; true`;
  const result = await runRemote(remote.destination, command, signal, remote.port);
  const lines = result.ok ? result.stdout.split(/\r?\n/) : [];
  return {
    reachable: result.ok,
    artisan: lines.includes('artisan'),
    boost: lines.includes('boost'),
    stderr: result.stderr,
  };
}

/**
 * Remote command line that runs `artisan boost:mcp` for a remote project.
 * `BOOST_SSH_PATH` is prepended to PATH when set (useful when non-interactive
 * SSH does not source the login profile, e.g. asdf, mise, Herd or Lerd);
 * `BOOST_SSH_PHP` picks the binary (default: `php`).
 *
 * Configured values are shell-quoted: they are trusted operator input, but
 * quoting keeps spaces, quotes and `$` from changing the remote command.
 */
function quoteRemotePath(value) {
  // A leading $HOME is the one variable operators legitimately want expanded
  // on the remote host; quote everything after it.
  if (value === '$HOME' || value === '${HOME}') return '"$HOME"';
  for (const prefix of ['$HOME/', '${HOME}/']) {
    if (value.startsWith(prefix)) return `"$HOME/"${shellQuote(value.slice(prefix.length))}`;
  }
  return shellQuote(value);
}

export function remoteBoostCommand(dir) {
  const prepend = process.env.BOOST_SSH_PATH;
  const php = process.env.BOOST_SSH_PHP || 'php';
  const pathLine = prepend ? `export PATH=${quoteRemotePath(prepend)}:"$PATH" && ` : '';
  return `cd ${shellQuote(dir)} && ${pathLine}${shellQuote(php)} artisan boost:mcp`;
}

/** `BOOST_ALIASES="acme=acme-app;builder=ssh://builder/srv/acme"` -> map. */
export function projectAliases(env = process.env) {
  const pairs = (env.BOOST_ALIASES ?? '')
    .split(/[;\n]/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const index = line.indexOf('=');
      return index === -1 ? ['', ''] : [line.slice(0, index).trim().toLowerCase(), line.slice(index + 1).trim()];
    })
    .filter(([name, value]) => name && value);
  // Null prototype: a project named `constructor` or `__proto__` must not
  // resolve to something inherited from Object.prototype.
  return Object.assign(Object.create(null), Object.fromEntries(pairs));
}

/**
 * Directories searched for Laravel projects, de-duplicated and existing.
 * `BOOST_ROOTS` replaces the default roots (so it can also restrict them).
 */
export function projectRoots(env = process.env) {
  const configured = env.BOOST_ROOTS;
  const roots = (configured === undefined
    ? [join(homedir(), 'Sites'), join(homedir(), 'repos')]
    : configured.split(delimiter).filter(Boolean)
  ).filter((root) => {
    try {
      return statSync(root).isDirectory();
    } catch {
      return false;
    }
  });
  return [...new Set(roots.map((root) => resolve(root)))];
}

export function isLaravelProject(dir) {
  try {
    return statSync(dir).isDirectory() && existsSync(join(dir, 'artisan'));
  } catch {
    return false;
  }
}

/** Laravel apps directly under the configured roots. */
export function listLocalProjects(roots = projectRoots()) {
  const found = [];
  const seen = new Set();
  for (const root of roots) {
    let names;
    try {
      names = readdirSync(root);
    } catch {
      continue;
    }
    for (const name of names) {
      const dir = join(root, name);
      if (!isLaravelProject(dir)) continue;
      const key = resolve(dir);
      if (seen.has(key)) continue;
      seen.add(key);
      found.push({ name, dir: key });
    }
  }
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Resolve an absolute path, folder name, worktree name, or unique prefix.
 * Returns `{ dir }`, `{ ambiguous: [names] }`, or null. Ambiguity is decided
 * across every root, so two roots with a matching project never silently pick
 * the first one.
 */
/** On Windows, `/repos/app` is drive-relative; only drive/UNC paths count. */
function isAbsoluteLocal(value) {
  if (process.platform === 'win32') {
    return /^[a-z]:[\\/]/i.test(value) || value.startsWith('\\\\');
  }
  return isAbsolute(value);
}

export function findLocalProject(input, roots = projectRoots()) {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim().replace(/^"|"$/g, '');
  if (!trimmed) return null;

  const expanded = trimmed.startsWith('~') ? join(homedir(), trimmed.slice(1)) : trimmed;
  if (isAbsoluteLocal(expanded) && isLaravelProject(expanded)) return { dir: resolve(expanded) };

  // Relative names are folder names under a root, never paths: reject `..`
  // and separators so use_project cannot escape the configured roots.
  if (!isAbsoluteLocal(expanded) && /[\\/]/.test(expanded)) return null;

  const all = listLocalProjects(roots);
  for (const name of [expanded, `_wt-${expanded}`, `wt-${expanded}`]) {
    const matches = all.filter((project) => project.name === name);
    if (matches.length === 1) return { dir: matches[0].dir };
    if (matches.length > 1) return { ambiguous: matches.map((project) => project.dir) };
  }

  const partial = all.filter((project) => project.name.startsWith(expanded));
  if (partial.length === 1) return { dir: partial[0].dir };
  if (partial.length > 1) return { ambiguous: partial.map((project) => project.dir) };
  return null;
}

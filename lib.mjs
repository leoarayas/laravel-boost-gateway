/**
 * Remote projects over SSH.
 *
 * A remote project is written `ssh://<host>/<absolute-path>` — for example
 * `ssh://alfred/repos/arven-app`. It is meant for code that lives on a
 * machine where PHP reads it from local disk: on Windows, a PHP process over
 * an SMB share takes ~60 s just to boot `artisan`, which blows past every MCP
 * client timeout.
 *
 * Shared by index.mjs (the MCP proxy) and boost.mjs (the pointer CLI).
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

const REMOTE_PATTERN = /^ssh:\/\/([^/\s]+)(\/\S*)$/;

/** `ssh://alfred/repos/arven-app/` -> `{ host, dir, shorthand }`, or null. */
export function parseRemote(spec) {
  if (typeof spec !== 'string') return null;
  const match = spec.trim().match(REMOTE_PATTERN);
  if (!match) return null;
  const host = match[1];
  const dir = match[2].replace(/\/+$/, '') || '/';
  return { host, dir, shorthand: `ssh://${host}${dir}` };
}

export function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

export function sshBinary() {
  if (process.env.BOOST_SSH && existsSync(process.env.BOOST_SSH)) return process.env.BOOST_SSH;
  if (process.platform === 'win32') {
    const systemSsh = 'C:\\Windows\\System32\\OpenSSH\\ssh.exe';
    if (existsSync(systemSsh)) return systemSsh;
  }
  return 'ssh';
}

export function sshArgs(host, remoteCommand) {
  return ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-T', host, remoteCommand];
}

/** Runs a shell snippet on the remote host. Never throws; reports the exit status. */
export function runRemote(host, remoteCommand, timeout = 15_000) {
  const result = spawnSync(sshBinary(), sshArgs(host, remoteCommand), {
    encoding: 'utf8',
    timeout,
    windowsHide: true,
  });
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: (result.stdout ?? '').trim(),
    stderr: (result.stderr ?? '').trim(),
  };
}

/** Ask the remote host whether the folder is a Laravel app (and has Boost). */
export function remoteProjectInfo(remote, { withBoost = false } = {}) {
  const checks = [`test -f ${shellQuote(`${remote.dir}/artisan`)} && echo artisan`];
  if (withBoost) checks.push(`test -d ${shellQuote(`${remote.dir}/vendor/laravel/boost`)} && echo boost`);
  const result = runRemote(remote.host, `${checks.join('; ')}; true`);
  const lines = result.stdout.split(/\s+/).filter(Boolean);
  return {
    reachable: result.status === 0,
    artisan: lines.includes('artisan'),
    boost: lines.includes('boost'),
    stderr: result.stderr,
  };
}

/**
 * Remote command line that runs `artisan boost:mcp` for a remote project.
 * `BOOST_SSH_PATH` is prepended to PATH (default: Lerd's bin on alfred, because
 * non-interactive SSH does not source the login profile); `BOOST_SSH_PHP`
 * picks the binary (default: `php`).
 */
export function remoteBoostCommand(dir) {
  const prepend = process.env.BOOST_SSH_PATH ?? '$HOME/.local/share/lerd/bin';
  const php = process.env.BOOST_SSH_PHP || 'php';
  const pathLine = prepend ? `export PATH="${prepend}:$PATH" && ` : '';
  return `cd ${shellQuote(dir)} && ${pathLine}${php} artisan boost:mcp`;
}

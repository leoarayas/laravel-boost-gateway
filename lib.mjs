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
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';

const REMOTE_PATTERN = /^ssh:\/\/([^/\s]+)(\/\S*)$/;
const HOST_PATTERN = /^(?:\w[\w.-]*@)?(?:\w[\w.-]*|[\da-f:]+:[\da-f:.]*(?:%[\w.-]+)?)$/i;

/** `ssh://alfred/repos/arven-app/` -> `{ host, dir, shorthand }`, or null. */
export function parseRemote(spec) {
  if (typeof spec !== 'string') return null;
  const match = spec.trim().match(REMOTE_PATTERN);
  if (!match) return null;
  const host = match[1];
  if (!HOST_PATTERN.test(host)) return null;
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
  return ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-T', '--', host, remoteCommand];
}

/** Runs a shell snippet on the remote host without blocking the gateway. */
function runRemote(host, remoteCommand, signal) {
  return new Promise((resolve) => {
    execFile(sshBinary(), sshArgs(host, remoteCommand), {
      encoding: 'utf8',
      timeout: 15_000,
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
  const result = await runRemote(remote.host, command, signal);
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

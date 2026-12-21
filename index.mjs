#!/usr/bin/env node
/**
 * Laravel Boost Gateway — MCP stdio proxy for laravel/boost.
 *
 * Why this exists: `php artisan boost:mcp` is bound to one Laravel app
 * (`base_path()`), and McpMux has no per-server `cwd`, so a hub entry can only
 * follow a project that is known when the process starts. This proxy owns the
 * child process, resolves the target from a pointer file, and exposes
 * `use_project` so an agent can switch projects mid-session without the client
 * reconnecting (control tool names stay stable: `use_project` and `status`).
 *
 * stdout is JSON-RPC only; everything human goes to stderr.
 *
 * Env:
 *   BOOST_PROJECT     absolute project path or `ssh://host/path` (wins over the state file)
 *   BOOST_STATE_DIR   where state.json lives (default ~/.mcpmux-boost)
 *   BOOST_PHP         php binary for local projects (default: auto-detect Herd/Laragon/XAMPP, then `php` on PATH)
 *   BOOST_ROOTS       project roots separated by the OS path delimiter; replaces ~/Sites and ~/repos
 *   BOOST_ALIASES     `name=folder`, `name=ssh://host/path` pairs separated by `;` or newlines
 *   BOOST_SSH         ssh binary (default: OpenSSH on Windows, else `ssh`)
 *   BOOST_SSH_PHP     remote php command for `ssh://` projects (default: `php`)
 *   BOOST_SSH_PATH    remote PATH prepend for that php (default: none)
 *   BOOST_SSH_PROBE_TIMEOUT_MS       timeout for the remote artisan/boost probe (default: 15000)
 *   BOOST_INITIALIZE_TIMEOUT_MS      time to initialize a local backend (default: 30000)
 *   BOOST_SSH_INITIALIZE_TIMEOUT_MS  time to initialize an SSH backend (default: BOOST_INITIALIZE_TIMEOUT_MS, 30000)
 *   BOOST_REQUEST_TIMEOUT_MS         forwarded request timeout (default: 180000)
 *   BOOST_REMOTE_CACHE_MS            remote probe cache (default: 5000, 0 disables)
 */
import { spawn } from 'node:child_process';
import {
  existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  findLocalProject, parseRemote, projectAliases, projectRoots, remoteBoostCommand,
  remoteProjectInfo, sshArgs, sshBinary,
} from './lib.mjs';

const VERSION = '0.3.0';
const SERVER_NAME = 'laravel-boost-gateway';
const STATE_DIR = process.env.BOOST_STATE_DIR || join(homedir(), '.mcpmux-boost');
const STATE_FILE = join(STATE_DIR, 'state.json');
const MAX_MESSAGE_BYTES = 32 * 1024 * 1024;
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

function envInt(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 && value <= 2_147_483_647 ? value : fallback;
}

const REQUEST_TIMEOUT_MS = envInt('BOOST_REQUEST_TIMEOUT_MS', 180_000);
const INITIALIZE_TIMEOUT_MS = envInt('BOOST_INITIALIZE_TIMEOUT_MS', 30_000);
const SSH_INITIALIZE_TIMEOUT_MS = envInt('BOOST_SSH_INITIALIZE_TIMEOUT_MS', INITIALIZE_TIMEOUT_MS);
const REMOTE_CACHE_MS = Number.isFinite(Number(process.env.BOOST_REMOTE_CACHE_MS))
  ? Math.max(0, Number(process.env.BOOST_REMOTE_CACHE_MS))
  : 5_000;
const shutdown = new AbortController();

const CONTROL_TOOLS = [
  {
    name: 'use_project',
    description:
      'Point Laravel Boost at another project and restart its backend. Call this before working on a project other than the current one (the active project is returned by `status`). Accepts an absolute path, a folder name under the roots configured by BOOST_ROOTS (defaults: ~/Sites and ~/repos), a worktree name such as `_wt-<name>`, or a remote project as `ssh://[user@]host[:port]/<absolute-path>`.',
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description: 'Absolute path, folder name, worktree name, or ssh://host/path of the Laravel project.',
        },
      },
      required: ['project'],
    },
  },
  {
    name: 'status',
    description:
      'Report which Laravel project Boost is currently attached to (local or ssh://), whether artisan/vendor/laravel/boost are present, and whether the backend process is alive.',
    inputSchema: { type: 'object', properties: {} },
  },
];

// ---------------------------------------------------------------------------
// plumbing
// ---------------------------------------------------------------------------

const log = (...parts) => {
  try {
    process.stderr.write(`[${SERVER_NAME}] ${parts.join(' ')}\n`);
  } catch {
    /* stderr may be gone; never crash the proxy for a log line */
  }
};

function send(msg) {
  try {
    process.stdout.write(`${JSON.stringify(msg)}\n`);
  } catch (err) {
    log(`could not write to stdout: ${err.message}`);
  }
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function replyError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

function readState() {
  try {
    const raw = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
    return typeof raw.project === 'string' ? raw.project : null;
  } catch {
    return null;
  }
}

/** Atomic write: a crash never leaves a half-written state.json. */
function writeState(project) {
  const temp = `${STATE_FILE}.${process.pid}.tmp`;
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    writeFileSync(temp, `${JSON.stringify({ project, updatedAt: new Date().toISOString() }, null, 2)}\n`);
    renameSync(temp, STATE_FILE);
    return null;
  } catch (err) {
    log(`could not persist state: ${err.message}`);
    try {
      unlinkSync(temp);
    } catch {
      /* best effort */
    }
    return err.message;
  }
}

/** "8.5" from composer.json's `require.php`, when it names one. */
function phpVersionHint(dir) {
  try {
    const composer = JSON.parse(readFileSync(join(dir, 'composer.json'), 'utf8'));
    const raw = composer?.require?.php;
    const match = typeof raw === 'string' ? raw.match(/(\d+)\.(\d+)/) : null;
    return match ? `${match[1]}.${match[2]}` : null;
  } catch {
    return null;
  }
}

function versionScore(name) {
  const dotted = name.match(/(\d+)\.(\d+)/);
  if (dotted) return Number(dotted[1]) * 1000 + Number(dotted[2]);
  const digits = name.match(/(\d+)/)?.[1];
  if (!digits) return 0;
  // php84 -> 8.4, php10 -> 10.0
  return digits.length === 1
    ? Number(digits) * 1000
    : Number(digits.slice(0, -1)) * 1000 + Number(digits.slice(-1));
}

/** Herd/Laragon keep one folder per PHP version; pick a compatible one. */
function versionedPhp(base, executableName = 'php.exe') {
  let entries;
  try {
    entries = readdirSync(base, { withFileTypes: true });
  } catch {
    return null;
  }
  const installed = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({
      name: entry.name,
      version: versionScore(entry.name),
      executable: join(base, entry.name, executableName),
    }))
    .filter((entry) => entry.version > 0 && existsSync(entry.executable))
    .sort((a, b) => a.version - b.version);
  if (installed.length === 0) return null;
  return installed;
}

function choosePhp(dir, base) {
  const installed = versionedPhp(base);
  if (!installed) return null;
  const hint = phpVersionHint(dir);
  if (hint) {
    const [major, minor] = hint.split('.').map(Number);
    const wanted = major * 1000 + minor;
    const compatible = installed.find((entry) => entry.version >= wanted);
    if (compatible) return compatible.executable;
  }
  return installed[installed.length - 1].executable;
}

function herdPhp(dir) {
  return choosePhp(dir, join(homedir(), '.config', 'herd', 'bin'));
}

function laragonPhp(dir) {
  return choosePhp(dir, 'C:\\laragon\\bin\\php');
}

function detectPhp(dir) {
  if (process.env.BOOST_PHP) return process.env.BOOST_PHP;
  if (process.platform === 'win32') {
    return (
      herdPhp(dir) ??
      laragonPhp(dir) ??
      ['C:\\laragon\\bin\\php\\php.exe', 'C:\\xampp\\php\\php.exe'].find((path) => existsSync(path)) ??
      'php'
    );
  }
  return ['/opt/homebrew/bin/php', '/usr/local/bin/php', '/usr/bin/php'].find((path) => existsSync(path)) ?? 'php';
}

function normalizeInput(input) {
  return typeof input === 'string' ? input.trim().replace(/^"|"$/g, '') : '';
}

/**
 * Resolve a project. Returns `{ dir, boostInstalled? }` or `{ error }`:
 * the reason is shown to the agent instead of only being logged on stderr.
 */
async function resolveProject(input, { signal } = {}) {
  const trimmed = normalizeInput(input);
  if (!trimmed) return { error: 'Project is required.' };

  const aliases = projectAliases();
  const raw = Object.hasOwn(aliases, trimmed.toLowerCase()) ? aliases[trimmed.toLowerCase()] : trimmed;
  if (typeof raw !== 'string' || !raw.trim()) return { error: `No Laravel project found for "${trimmed}".` };

  if (/^ssh:\/\//i.test(raw) && !parseRemote(raw)) {
    return { error: `Invalid SSH project "${raw}". Expected ssh://[user@]host[:port]/absolute/path.` };
  }

  const remote = parseRemote(raw);
  if (remote) {
    const info = await cachedRemoteInfo(remote, signal);
    if (!info.reachable) {
      return { error: `SSH project ${remote.shorthand} is not reachable${info.stderr ? `: ${info.stderr}` : '.'}` };
    }
    if (!info.artisan) return { error: `SSH project ${remote.shorthand} has no artisan file.` };
    return { dir: remote.shorthand, boostInstalled: info.boost };
  }

  const found = findLocalProject(raw);
  if (!found) {
    const roots = projectRoots().join(', ') || '(none)';
    return {
      error: `No Laravel project found for "${trimmed}". Tried absolute paths, ${roots}, and ssh://host/path.`,
    };
  }
  if (found.ambiguous) {
    return { error: `Ambiguous project "${trimmed}": ${found.ambiguous.join(', ')}. Use an absolute path.` };
  }
  return { dir: found.dir };
}

const remoteInfoCache = new Map();

/** Short cache so `status` and a switch probe do not pay two SSH round trips. */
async function cachedRemoteInfo(remote, signal = null) {
  const cached = remoteInfoCache.get(remote.shorthand);
  if (cached && REMOTE_CACHE_MS > 0 && Date.now() - cached.at < REMOTE_CACHE_MS) return cached.info;
  const effective = signal && typeof AbortSignal.any === 'function'
    ? AbortSignal.any([shutdown.signal, signal])
    : (signal ?? shutdown.signal);
  const info = await remoteProjectInfo(remote, { signal: effective });
  if (effective.aborted || !info.reachable) return info;
  if (remoteInfoCache.size >= 100) {
    remoteInfoCache.delete(remoteInfoCache.keys().next().value);
  }
  remoteInfoCache.set(remote.shorthand, { at: Date.now(), info });
  return info;
}

// ---------------------------------------------------------------------------
// child process
// ---------------------------------------------------------------------------

let child = null;
let target = null;
let phpPath = null;
let childReady = false;
let childInfo = null;
let clientInitParams = null;
let initializeStarted = false;
let initializeComplete = false;
let resolveClientReady = () => {};
const clientReadyPromise = new Promise((resolve) => { resolveClientReady = resolve; });
let childInitPromise = null;
let switchingChild = null;
let nextMessageId = 0;
let nextServerRequestId = 0;

const pending = new Map();
const clientRequests = new Map();
const serverRequests = new Map();
const controlRequests = new Map();
const queuedMessages = new Map();

function newMessageId(kind) {
  nextMessageId += 1;
  return `boost-gw-${kind}-${process.pid}-${nextMessageId}`;
}

function childAlive(proc = child) {
  return Boolean(proc && proc.exitCode === null && proc.signalCode === null && !proc.killed);
}

function writeChild(payload, proc = child) {
  if (!childAlive(proc)) return false;
  try {
    proc.stdin.write(`${JSON.stringify(payload)}\n`);
    return true;
  } catch (err) {
    log(`could not write to boost: ${err.message}`);
    return false;
  }
}

function stopChild(proc = child) {
  if (!proc) return;
  if (proc === child) {
    child = null;
    childReady = false;
    childInfo = null;
  }
  failAllPending(proc, 'Laravel Boost backend was stopped.');
  try {
    proc.kill();
  } catch {
    /* already gone */
  }
  const timer = setTimeout(() => {
    try {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  }, 2_000);
  timer.unref?.();
}

function attachChild(dir, { proc, php }, info = null) {
  stopChild();
  target = dir;
  child = proc;
  phpPath = php;
  childInfo = info;
  childReady = info !== null;
}

function spawnChild(dir) {
  if (shutdown.signal.aborted) return null;
  const remote = parseRemote(dir);
  let spawned;
  let php;

  try {
    if (remote) {
      php = process.env.BOOST_SSH_PHP || 'php';
      log(`spawning boost over ssh for ${remote.shorthand} using ${php}`);
      spawned = spawn(sshBinary(), sshArgs(remote.destination, remoteBoostCommand(remote.dir), remote.port), {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } else {
      php = detectPhp(dir);
      log(`spawning boost for ${dir} using ${php}`);
      spawned = spawn(php, [join(dir, 'artisan'), 'boost:mcp'], {
        cwd: dir,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    }
  } catch (err) {
    log(`could not spawn ${remote ? 'ssh' : php}: ${err.message}`);
    return null;
  }

  let stdoutBuffer = '';
  spawned.stdout.setEncoding('utf8');
  spawned.stdout.on('data', (chunk) => {
    stdoutBuffer = onChildData(chunk, stdoutBuffer, spawned);
  });
  spawned.stderr.setEncoding('utf8');
  spawned.stderr.on('data', (chunk) => {
    try {
      process.stderr.write(chunk);
    } catch {
      /* stderr may be gone */
    }
  });

  spawned.stdin.on('error', (err) => {
    failAllPending(spawned, `Could not write to Laravel Boost: ${err.message}`);
  });
  spawned.on('error', (err) => {
    log(`child error: ${err.message}`);
    if (child === spawned) {
      child = null;
      childReady = false;
    }
    failAllPending(spawned, `Laravel Boost failed to start: ${err.message}`);
  });

  spawned.on('exit', (code, signal) => {
    log(`boost child exited (code=${code}, signal=${signal})`);
    if (child === spawned) {
      child = null;
      childReady = false;
    }
    failAllPending(spawned, 'Laravel Boost backend exited.');
  });

  return { proc: spawned, php };
}

function onChildData(chunk, buffer, proc) {
  let pendingBuffer = buffer + chunk;
  if (Buffer.byteLength(pendingBuffer) > MAX_MESSAGE_BYTES && pendingBuffer.indexOf('\n') === -1) {
    log(`backend sent more than ${MAX_MESSAGE_BYTES} bytes without a newline; stopping it`);
    stopChild(proc);
    return '';
  }

  let index;
  while ((index = pendingBuffer.indexOf('\n')) !== -1) {
    const line = pendingBuffer.slice(0, index).trim();
    pendingBuffer = pendingBuffer.slice(index + 1);
    if (!line) continue;
    if (Buffer.byteLength(line) > MAX_MESSAGE_BYTES) {
      log(`backend sent an oversized JSON-RPC message (${Buffer.byteLength(line)} bytes); stopping it`);
      stopChild(proc);
      return '';
    }
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      log(`non-JSON line from boost: ${line.slice(0, 200)}`);
      continue;
    }
    onChildMessage(msg, proc);
  }
  return pendingBuffer;
}

function onChildMessage(msg, proc) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;

  // A response has no method; checking that first avoids confusing a
  // server-initiated request with a reply that happens to reuse its id.
  const entry = msg.method === undefined ? pending.get(msg.id) : undefined;

  if (entry?.proc === proc) {
    pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (entry.internal) {
      entry.resolve(msg);
      return;
    }
    clientRequests.delete(entry.clientId);
    if (msg.error) {
      if (entry.onError) entry.onError(msg.error);
      else send({ jsonrpc: '2.0', id: entry.clientId, error: msg.error });
      return;
    }
    if (!Object.hasOwn(msg, 'result')) {
      if (entry.onError) entry.onError({ code: -32603, message: 'Laravel Boost returned an invalid response.' });
      else replyError(entry.clientId, -32603, 'Laravel Boost returned an invalid response.');
      return;
    }
    let result;
    try {
      result = entry.transform ? entry.transform(msg.result) : msg.result;
    } catch (err) {
      log(`could not transform backend response: ${err.message}`);
      if (entry.onError) entry.onError({ code: -32603, message: 'Laravel Boost returned an invalid response.' });
      else replyError(entry.clientId, -32603, 'Laravel Boost returned an invalid response.');
      return;
    }
    send({ jsonrpc: '2.0', id: entry.clientId, result });
    return;
  }

  if (msg.id === undefined) {
    if (msg.method === 'notifications/cancelled') {
      const translated = translateBackendCancellation(msg, proc);
      if (translated && child === proc) send(translated);
      return;
    }
    // Server-initiated notification (tools/list_changed, progress, logs...).
    if (typeof msg.method === 'string' && child === proc) send(msg);
    return;
  }

  if (typeof msg.method === 'string') {
    // Server-initiated request (roots/list, sampling/createMessage...).
    // Relay it with a gateway-owned id and route the client's response back.
    if (child !== proc) return;
    if (serverRequests.size >= 1_000) {
      writeChild({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32000, message: 'Too many pending server-initiated requests.' },
      }, proc);
      return;
    }
    nextServerRequestId += 1;
    const proxyId = `boost-gw-srv-${process.pid}-${nextServerRequestId}`;
    const entry = { proc, originalId: msg.id, timer: null };
    entry.timer = setTimeout(() => {
      if (serverRequests.get(proxyId) !== entry) return;
      serverRequests.delete(proxyId);
      send({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: proxyId, reason: 'The client did not answer in time.' },
      });
      writeChild({
        jsonrpc: '2.0',
        id: entry.originalId,
        error: { code: -32000, message: 'Client did not answer the server-initiated request in time.' },
      }, entry.proc);
    }, REQUEST_TIMEOUT_MS);
    entry.timer.unref?.();
    serverRequests.set(proxyId, entry);
    send({ ...msg, id: proxyId });
    return;
  }

  log(`ignoring response with unknown id ${JSON.stringify(msg.id)}`);
}

function failAllPending(proc, message) {
  for (const [id, entry] of pending) {
    if (entry.proc !== proc) continue;
    clearTimeout(entry.timer);
    pending.delete(id);
    if (entry.internal) {
      entry.reject(new Error(message));
      continue;
    }
    clientRequests.delete(entry.clientId);
    if (shutdown.signal.aborted) continue;
    if (entry.onError) entry.onError({ code: -32000, message });
    else replyError(entry.clientId, -32000, message);
  }
  for (const [id, entry] of serverRequests) {
    if (entry.proc !== proc) continue;
    clearTimeout(entry.timer);
    serverRequests.delete(id);
    if (!shutdown.signal.aborted) {
      // Do not leave the client waiting on roots/sampling after the backend
      // that asked for it died.
      send({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: id, reason: message },
      });
    }
  }
}

function initializeTimeout(dir) {
  return parseRemote(dir) ? SSH_INITIALIZE_TIMEOUT_MS : INITIALIZE_TIMEOUT_MS;
}

async function initializeChild(proc, timeout) {
  const params = clientInitParams ?? {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: SERVER_NAME, version: VERSION },
  };
  const initId = newMessageId('init');
  const response = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(initId);
      reject(new Error(`initialize timed out after ${timeout}ms`));
    }, timeout);
    pending.set(initId, { proc, internal: true, timer, resolve, reject });
    if (!writeChild({ jsonrpc: '2.0', id: initId, method: 'initialize', params }, proc)) {
      failAllPending(proc, 'Could not send initialize to Laravel Boost.');
    }
  });
  if (response.error || !response.result?.serverInfo) {
    throw new Error(response.error?.message ?? 'Invalid initialize response from Laravel Boost.');
  }
  writeChild({ jsonrpc: '2.0', method: 'notifications/initialized' }, proc);
  return response.result;
}

/**
 * Make sure there is a ready backend, restarting and re-initializing it when
 * the Boost child died. Concurrent callers share one restart.
 */
async function ensureReadyChild() {
  if (shutdown.signal.aborted || !target) return false;
  if (childAlive() && childReady) return true;
  if (childInitPromise) return childInitPromise;

  childInitPromise = (async () => {
    if (!childAlive()) {
      const backend = spawnChild(target);
      if (!backend) return false;
      attachChild(target, backend);
    }
    const proc = child;
    if (!proc) return false;
    try {
      const result = await initializeChild(proc, initializeTimeout(target));
      const version = backendProtocolVersion(result);
      if (clientInitParams?.protocolVersion && version !== clientInitParams.protocolVersion) {
        throw new Error(
          `it speaks MCP ${version}, the session negotiated ${clientInitParams.protocolVersion}`,
        );
      }
      if (child !== proc) {
        stopChild(proc);
        return false;
      }
      rememberProtocolVersion(version);
      childInfo = result.serverInfo ?? null;
      childReady = true;
      return true;
    } catch (err) {
      log(`could not restart Laravel Boost backend: ${err.message}`);
      stopChild(proc);
      return false;
    }
  })().finally(() => {
    childInitPromise = null;
  });

  return childInitPromise;
}

async function forward(id, method, params, transform, { fallback, onError } = {}) {
  const internalId = newMessageId('req');
  const entry = {
    proc: null,
    internal: false,
    clientId: id,
    transform,
    onError,
    timer: null,
  };
  // Register before awaiting a restart so a cancellation that arrives during
  // the handshake prevents the request from ever reaching the new backend.
  pending.set(internalId, entry);
  clientRequests.set(id, internalId);

  if (!(await ensureReadyChild())) {
    if (pending.get(internalId) === entry) {
      pending.delete(internalId);
      clientRequests.delete(id);
      if (fallback) fallback();
      else replyError(id, -32002, 'Laravel Boost has no ready project. Call use_project with a project path first.');
    }
    return;
  }

  if (pending.get(internalId) !== entry) return; // cancelled while initializing

  const proc = child;
  entry.proc = proc;
  entry.timer = setTimeout(() => {
    if (pending.get(internalId) !== entry) return;
    pending.delete(internalId);
    clientRequests.delete(id);
    writeChild({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: internalId, reason: `${method} timed out in the gateway` },
    }, proc);
    if (entry.onError) entry.onError({ code: -32000, message: `${method} timed out` });
    else replyError(id, -32000, `${method} timed out`);
  }, REQUEST_TIMEOUT_MS);

  if (!writeChild({ jsonrpc: '2.0', id: internalId, method, params }, proc)) {
    pending.delete(internalId);
    clientRequests.delete(id);
    clearTimeout(entry.timer);
    if (entry.onError) entry.onError({ code: -32000, message: 'Could not write to Laravel Boost.' });
    else replyError(id, -32000, 'Could not write to Laravel Boost.');
  }
}

function cancelForward(params) {
  const clientId = params?.requestId;
  if (clientId === undefined) return;

  const internalId = clientRequests.get(clientId);
  if (internalId) {
    const entry = pending.get(internalId);
    clientRequests.delete(clientId);
    pending.delete(internalId);
    if (!entry) return;
    clearTimeout(entry.timer);
    if (entry.proc) {
      writeChild({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { ...(params ?? {}), requestId: internalId },
      }, entry.proc);
    }
    return;
  }

  // Control operations (use_project) are queued too; cancellation must stop
  // the switch instead of letting it land after the client gave up.
  const control = controlRequests.get(clientId);
  if (control) {
    control.cancelled = true;
    controlRequests.delete(clientId);
    control.controller?.abort();
    control.cleanup?.();
    return;
  }

  // A request that arrived while initialize was still running is waiting in
  // the pre-ready queue; mark it so it is never forwarded later.
  const queued = queuedMessages.get(clientId);
  if (queued) {
    queued.cancelled = true;
    queuedMessages.delete(clientId);
  }
}

/**
 * Translate a backend cancellation. A backend cancelling one of its own
 * server-initiated requests maps to the gateway proxy id; a backend that
 * (non-standardly) cancels an in-flight forwarded request gets a terminal
 * error to the client instead of leaving it hanging for the full timeout.
 * Server-request ids win on collision, since their ids are chosen by Boost.
 */
function translateBackendCancellation(msg, proc) {
  const requestId = msg.params?.requestId;
  if (requestId === undefined) return null;

  for (const [proxyId, serverRequest] of serverRequests) {
    if (serverRequest.proc === proc && serverRequest.originalId === requestId) {
      clearTimeout(serverRequest.timer);
      serverRequests.delete(proxyId);
      return {
        ...msg,
        params: { ...(msg.params ?? {}), requestId: proxyId },
      };
    }
  }

  const forwarded = pending.get(requestId);
  if (forwarded?.proc === proc && !forwarded.internal) {
    pending.delete(requestId);
    clientRequests.delete(forwarded.clientId);
    clearTimeout(forwarded.timer);
    if (!shutdown.signal.aborted) {
      const error = { code: -32000, message: 'Laravel Boost cancelled the request.' };
      if (forwarded.onError) forwarded.onError(error);
      else replyError(forwarded.clientId, error.code, error.message);
    }
    return null;
  }

  log(`ignoring cancellation for unknown backend request ${JSON.stringify(requestId)}`);
  return null;
}

// ---------------------------------------------------------------------------
// control tools
// ---------------------------------------------------------------------------

function textResult(text, isError = false) {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}

async function statusPayload(signal = null) {
  const project = target;
  const remote = parseRemote(project);
  const status = {
    project,
    php: phpPath ?? (remote ? process.env.BOOST_SSH_PHP || 'php' : detectPhp(project)),
    backendAlive: childAlive(),
    backendReady: childReady,
    switching: pendingProjectOperations > 0,
    server: childInfo,
  };
  if (remote) {
    const info = await cachedRemoteInfo(remote, signal);
    return {
      ...status,
      remote: remote.host,
      php: `${status.php} over ssh ${remote.host}`,
      artisan: info.artisan,
      boostInstalled: info.boost,
    };
  }
  return {
    ...status,
    artisan: Boolean(project && existsSync(join(project, 'artisan'))),
    boostInstalled: Boolean(project && existsSync(join(project, 'vendor', 'laravel', 'boost'))),
  };
}

async function handleStatus(token = null) {
  return textResult(JSON.stringify(await statusPayload(token?.controller?.signal ?? null), null, 2));
}

let projectOperation = Promise.resolve();
let pendingProjectOperations = 0;

function queueProjectOperation(operation) {
  // Keep project changes in request order without blocking other MCP requests.
  pendingProjectOperations += 1;
  const result = projectOperation.then(operation).finally(() => { pendingProjectOperations -= 1; });
  projectOperation = result.catch(() => {});
  return result;
}

async function handleUseProject(args, token = { cancelled: false, cleanup: null, controller: new AbortController() }) {
  if (token.cancelled) return textResult('use_project cancelled.', true);
  const project = await resolveProject(args?.project, { signal: token.controller?.signal });
  if (token.cancelled) return textResult('use_project cancelled.', true);
  if (!project?.dir) return textResult(project?.error ?? 'Project is required.', true);

  const { dir } = project;
  if (dir === target && childAlive() && childReady) {
    return textResult(`Laravel Boost is already attached to ${dir}.`);
  }

  const previous = target;
  const backend = spawnChild(dir);
  if (!backend) {
    return textResult('Could not spawn php. Set BOOST_PHP (local) or BOOST_SSH_PHP (ssh://) to the php binary.', true);
  }
  token.cleanup = () => stopChild(backend.proc);

  switchingChild = backend.proc;
  try {
    const result = await initializeChild(backend.proc, initializeTimeout(dir));
    if (token.cancelled) {
      stopChild(backend.proc);
      return textResult('use_project cancelled.', true);
    }
    const backendVersion = backendProtocolVersion(result);
    if (clientInitParams?.protocolVersion && backendVersion !== clientInitParams.protocolVersion) {
      throw new Error(`it speaks MCP ${backendVersion}, the session negotiated ${clientInitParams.protocolVersion}`);
    }
    rememberProtocolVersion(backendVersion);
    attachChild(dir, backend, result.serverInfo ?? null);
  } catch (err) {
    stopChild(backend.proc);
    if (token.cancelled) return textResult('use_project cancelled.', true);
    return textResult(`Could not switch to ${dir}: ${err.message}`, true);
  } finally {
    token.cleanup = null;
    switchingChild = null;
  }

  const stateError = writeState(dir);
  // The next tools/list request should go to the newly initialized backend.
  send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
  const boostInstalled = project.boostInstalled ?? existsSync(join(dir, 'vendor', 'laravel', 'boost'));
  const notes = [
    `Laravel Boost now targets ${dir}`,
    previous && previous !== dir ? `(was ${previous})` : '',
    boostInstalled ? '' : 'warning: vendor/laravel/boost is not installed in that project',
    stateError ? `warning: could not persist the project pointer (${stateError}); it will not survive a reconnect` : '',
  ].filter(Boolean);
  return textResult(notes.join(' '));
}

// ---------------------------------------------------------------------------
// client messages
// ---------------------------------------------------------------------------

async function resolveInitialTarget() {
  for (const candidate of [process.env.BOOST_PROJECT, readState()]) {
    if (!candidate) continue;
    const project = await resolveProject(candidate);
    if (project.dir) return project;
    if (project.error) log(`ignoring initial project "${candidate}": ${project.error}`);
  }
  return null;
}

function gatewayCapabilities(backend = {}) {
  // Only augment what the backend actually offered: empty resources/prompts
  // objects would advertise capabilities the backend never claimed.
  return {
    ...backend,
    tools: { ...(backend.tools ?? {}), listChanged: true },
  };
}

function withControlTools(result) {
  const source = result && typeof result === 'object' && !Array.isArray(result) ? result : {};
  const reserved = new Set(CONTROL_TOOLS.map((tool) => tool.name));
  const tools = (Array.isArray(source.tools) ? source.tools : [])
    .filter((tool) => tool && typeof tool === 'object' && !Array.isArray(tool) && !reserved.has(tool.name));
  return {
    ...source,
    // Control tools belong to the gateway: reserve their names and append them
    // only on the last page so paginated clients never see duplicates.
    tools: source.nextCursor ? tools : [...tools, ...CONTROL_TOOLS],
  };
}

function instructionsFor(result) {
  const base = result?.instructions ? `${result.instructions}\n\n` : '';
  const where = target ? `attached to ${target}` : 'not attached to any project yet';
  return `${base}This Laravel Boost gateway is ${where}. Before inspecting a different project, call use_project with its path, folder name, or ssh://host/path; the control tool names stay the same, only the app behind them changes.`;
}

function negotiateProtocolVersion(requested) {
  return SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0];
}

function backendProtocolVersion(result) {
  const version = result?.protocolVersion;
  if (!SUPPORTED_PROTOCOL_VERSIONS.includes(version)) {
    throw new Error(`Laravel Boost negotiated unsupported protocol version ${JSON.stringify(version)}.`);
  }
  return version;
}

function rememberProtocolVersion(version) {
  clientInitParams = clientInitParams
    ? { ...clientInitParams, protocolVersion: version }
    : {
      protocolVersion: version,
      capabilities: {},
      clientInfo: { name: SERVER_NAME, version: VERSION },
    };
}

function controlOnly(version, note = '') {
  return {
    protocolVersion: version,
    capabilities: gatewayCapabilities(),
    serverInfo: { name: SERVER_NAME, version: VERSION },
    instructions: `${instructionsFor(null)}${note ? `\n\n${note}` : ''}`,
  };
}

function markClientReady() {
  if (initializeComplete) return;
  initializeComplete = true;
  resolveClientReady();
}

async function handleInitialize(id, params) {
  if (shutdown.signal.aborted) return;
  const version = negotiateProtocolVersion(params?.protocolVersion);
  try {
    clientInitParams = params && typeof params === 'object' && !Array.isArray(params)
      ? { ...params, protocolVersion: version }
      : {
        protocolVersion: version,
        capabilities: {},
        clientInfo: { name: SERVER_NAME, version: VERSION },
      };
    const resolvedProject = await resolveInitialTarget();
    if (shutdown.signal.aborted) return;

    if (!resolvedProject) {
      stopChild();
      target = null;
      log('no project attached; serving control tools only');
      return reply(id, controlOnly(version));
    }

    const backend = spawnChild(resolvedProject.dir);
    if (!backend) {
      target = null;
      if (shutdown.signal.aborted) return;
      return reply(id, controlOnly(version, 'Could not spawn php; set BOOST_PHP or BOOST_SSH_PHP.'));
    }

    switchingChild = backend.proc;
    try {
      const result = await initializeChild(backend.proc, initializeTimeout(resolvedProject.dir));
      const backendVersion = backendProtocolVersion(result);
      const requestedVersion = params?.protocolVersion;
      if (SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion) && backendVersion !== version) {
        throw new Error(
          `it speaks MCP ${backendVersion}, the client requested ${requestedVersion}`,
        );
      }
      rememberProtocolVersion(backendVersion);
      attachChild(resolvedProject.dir, backend, result.serverInfo ?? null);
      return reply(id, {
        ...result,
        protocolVersion: backendVersion,
        capabilities: gatewayCapabilities(result.capabilities),
        serverInfo: { name: SERVER_NAME, version: VERSION },
        instructions: instructionsFor(result),
      });
    } catch (err) {
      stopChild(backend.proc);
      target = null;
      log(`could not start Laravel Boost for ${resolvedProject.dir}: ${err.message}`);
      if (shutdown.signal.aborted) return;
      return reply(id, controlOnly(
        version,
        `Could not start Laravel Boost for ${resolvedProject.dir}: ${err.message}. Fix the backend or call use_project with another project.`,
      ));
    } finally {
      switchingChild = null;
    }
  } finally {
    markClientReady();
  }
}

function onClientMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (Array.isArray(msg)) {
    replyError(null, -32600, 'Batch requests are not supported.');
    return;
  }
  if (msg.jsonrpc !== '2.0') {
    if (msg.id !== undefined) replyError(msg.id, -32600, 'Invalid Request.');
    return;
  }

  const { id, method, params } = msg;

  if (method === 'notifications/cancelled') {
    cancelForward(params);
    return;
  }

  if (method === 'initialize') {
    if (id === undefined) return; // a notification is not a request
    if (initializeStarted) {
      return replyError(id, -32600, 'Already initialized.');
    }
    initializeStarted = true;
    queueProjectOperation(() => handleInitialize(id, params)).catch((err) => replyError(id, -32603, err.message));
    return;
  }

  if (method === 'notifications/initialized') {
    // initializeChild() already sent it to the backend.
    return;
  }

  if (method === 'ping') {
    if (id !== undefined) reply(id, {});
    return;
  }

  if (!initializeComplete) {
    if (!initializeStarted) {
      if (id !== undefined) replyError(id, -32002, 'Server not initialized.');
      return;
    }
    // Initialize is still running: queue this request instead of answering
    // with the control-only tool list or a spurious "no project" error.
    if (id !== undefined) {
      const record = { msg, cancelled: false };
      queuedMessages.set(id, record);
      clientReadyPromise
        .then(() => {
          queuedMessages.delete(id);
          if (!record.cancelled) handleReadyMessage(msg);
        })
        .catch((err) => replyError(id, -32603, err.message));
    } else {
      clientReadyPromise
        .then(() => handleReadyMessage(msg))
        .catch((err) => log(`could not process queued notification: ${err.message}`));
    }
    return;
  }

  handleReadyMessage(msg);
}

function handleReadyMessage(msg) {
  if (shutdown.signal.aborted) return;
  const { id, method, params } = msg;

  if (method === 'tools/list') {
    if (!target) {
      if (id !== undefined) reply(id, withControlTools({ tools: [] }));
      return;
    }
    if (id === undefined) return;
    const fallback = () => reply(id, withControlTools({ tools: [] }));
    forward(id, method, params, withControlTools, {
      fallback,
      onError: (error) => {
        log(`tools/list failed: ${error?.message ?? 'unknown error'}`);
        fallback();
      },
    }).catch((err) => {
      log(`tools/list failed: ${err.message}`);
      fallback();
    });
    return;
  }

  if (method === 'tools/call') {
    if (id === undefined) return;
    const name = params?.name;
    if (name === 'use_project') {
      const token = { cancelled: false, cleanup: null, controller: new AbortController() };
      controlRequests.set(id, token);
      queueProjectOperation(() => handleUseProject(params?.arguments ?? {}, token))
        .then((result) => {
          if (!token.cancelled && !shutdown.signal.aborted) reply(id, result);
        })
        .catch((err) => {
          if (!token.cancelled && !shutdown.signal.aborted) reply(id, textResult(`use_project failed: ${err.message}`, true));
        })
        .finally(() => controlRequests.delete(id));
      return;
    }
    if (name === 'status') {
      const token = { cancelled: false, cleanup: null, controller: new AbortController() };
      controlRequests.set(id, token);
      handleStatus(token)
        .then((result) => {
          if (!token.cancelled && !shutdown.signal.aborted) reply(id, result);
        })
        .catch((err) => {
          if (!token.cancelled && !shutdown.signal.aborted) reply(id, textResult(`status failed: ${err.message}`, true));
        })
        .finally(() => controlRequests.delete(id));
      return;
    }
  }

  if (id === undefined) {
    // Client notification (roots/list_changed, progress...).
    writeChild(msg);
    return;
  }

  if (method === undefined) {
    // Response to a server-initiated request (roots/list, sampling...).
    const entry = serverRequests.get(id);
    if (!entry) {
      log(`ignoring client response with unknown id ${JSON.stringify(id)}`);
      return;
    }
    clearTimeout(entry.timer);
    serverRequests.delete(id);
    writeChild({ ...msg, id: entry.originalId }, entry.proc);
    return;
  }

  // Any other request goes to boost (resources, prompts, completion...).
  forward(id, method, params).catch((err) => replyError(id, -32603, err.message));
}

// ---------------------------------------------------------------------------
// stdin loop
// ---------------------------------------------------------------------------

let stdinBuffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  stdinBuffer += chunk;
  let index;
  while ((index = stdinBuffer.indexOf('\n')) !== -1) {
    const line = stdinBuffer.slice(0, index).trim();
    stdinBuffer = stdinBuffer.slice(index + 1);
    if (!line) continue;
    if (Buffer.byteLength(line) > MAX_MESSAGE_BYTES) {
      log(`client sent an oversized message (${Buffer.byteLength(line)} bytes); ignoring it`);
      replyError(null, -32600, 'Message too large.');
      continue;
    }
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      log(`ignoring non-JSON input: ${line.slice(0, 200)}`);
      replyError(null, -32700, 'Parse error.');
      continue;
    }
    try {
      onClientMessage(msg);
    } catch (err) {
      log(`handler error: ${err.stack ?? err.message}`);
      if (msg?.id !== undefined) replyError(msg.id, -32603, `internal error: ${err.message}`);
    }
  }
  if (Buffer.byteLength(stdinBuffer) > MAX_MESSAGE_BYTES) {
    log(`client sent more than ${MAX_MESSAGE_BYTES} bytes without a newline; dropping it`);
    stdinBuffer = '';
    replyError(null, -32600, 'Message too large.');
  }
});

function stopGateway() {
  if (!shutdown.signal.aborted) shutdown.abort();
  stopChild(switchingChild);
  stopChild();
}

function exitGateway() {
  stopGateway();
  // Let queued stdout writes drain instead of truncating the last response.
  process.exitCode = 0;
  const timer = setTimeout(() => process.exit(0), 1_000);
  timer.unref();
}

process.stdout.on('error', (err) => {
  if (err.code === 'EPIPE') exitGateway();
  else log(`stdout error: ${err.message}`);
});
process.stderr.on('error', () => {
  /* nothing sensible left to report to */
});
process.stdin.on('error', (err) => {
  log(`stdin error: ${err.message}`);
  exitGateway();
});

process.stdin.on('end', exitGateway);
process.on('SIGTERM', exitGateway);
process.on('SIGINT', exitGateway);
process.on('SIGHUP', exitGateway);
process.on('exit', stopGateway);

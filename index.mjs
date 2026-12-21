#!/usr/bin/env node
/**
 * Laravel Boost Gateway — MCP stdio proxy for laravel/boost.
 *
 * Why this exists: `php artisan boost:mcp` is bound to one Laravel app
 * (`base_path()`), and McpMux has no per-server `cwd`, so a hub entry can only
 * follow a project that is known when the process starts. This proxy owns the
 * child process, resolves the target from a pointer file, and exposes
 * `use_project` so an agent can switch projects mid-session without the client
 * reconnecting (tool names stay stable: `boost_*`).
 *
 * stdout is JSON-RPC only; everything human goes to stderr.
 *
 * Env:
 *   BOOST_PROJECT     absolute project path or `ssh://host/path` (overrides the state file)
 *   BOOST_STATE_DIR   where state.json lives (default ~/.mcpmux-boost)
 *   BOOST_PHP         php binary for local projects (default: auto-detect Herd/Homebrew/usr)
 *   BOOST_ROOTS       extra project roots, separated by the OS path delimiter
 *   BOOST_SSH         ssh binary (default: OpenSSH on Windows, else `ssh`)
 *   BOOST_SSH_PHP     remote php command for `ssh://` projects (default: `php`)
 *   BOOST_SSH_PATH    remote PATH prepend for that php (default: `$HOME/.local/share/lerd/bin`)
 *   BOOST_SSH_INITIALIZE_TIMEOUT_MS  time to initialize an SSH backend during a switch
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { parseRemote, remoteBoostCommand, remoteProjectInfo, sshArgs, sshBinary } from './lib.mjs';

const VERSION = '0.2.0';
const SERVER_NAME = 'laravel-boost-gateway';
const STATE_DIR = process.env.BOOST_STATE_DIR || join(homedir(), '.mcpmux-boost');
const STATE_FILE = join(STATE_DIR, 'state.json');
const INIT_ID = 'boost-gateway-initialize';
const REQUEST_TIMEOUT_MS = 180_000;
const configuredSshTimeout = Number(process.env.BOOST_SSH_INITIALIZE_TIMEOUT_MS);
const SSH_INITIALIZE_TIMEOUT_MS = Number.isInteger(configuredSshTimeout) && configuredSshTimeout > 0
  && configuredSshTimeout <= 2_147_483_647 ? configuredSshTimeout : 30_000;
const shutdown = new AbortController();

const CONTROL_TOOLS = [
  {
    name: 'use_project',
    description:
      'Point Laravel Boost at another project and restart its backend. Call this before working on a project other than the current one (the active project is returned by `status`). Accepts an absolute path, a folder name under ~/Sites or ~/repos, a worktree name such as `_wt-folvia-pr36-review`, or a remote project as `ssh://<host>/<absolute-path>` (for example `ssh://alfred/repos/arven-app`).',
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

const log = (...parts) => process.stderr.write(`[${SERVER_NAME}] ${parts.join(' ')}\n`);

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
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

function writeState(project) {
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    writeFileSync(STATE_FILE, `${JSON.stringify({ project, updatedAt: new Date().toISOString() }, null, 2)}\n`);
  } catch (err) {
    log(`could not persist state: ${err.message}`);
  }
}

/** "8.5" from composer.json's `require.php`, when it names one. */
function phpVersionHint(dir) {
  try {
    const composer = JSON.parse(readFileSync(join(dir, 'composer.json'), 'utf8'));
    const raw = composer?.require?.php;
    const match = typeof raw === 'string' ? raw.match(/8\.(\d{1,2})/) : null;
    return match ? `8.${match[1]}` : null;
  } catch {
    return null;
  }
}

/** Laravel Herd keeps one folder per PHP version; pick the one the app asks for. */
function herdPhp(dir) {
  const bin = join(homedir(), '.config', 'herd', 'bin');
  const installed = ['php83', 'php84', 'php85', 'php86', 'php87']
    .map((name) => ({ name, executable: join(bin, name, 'php.exe') }))
    .filter((entry) => existsSync(entry.executable));
  if (installed.length === 0) return null;
  const hint = phpVersionHint(dir);
  const wanted = hint ? installed.find((entry) => entry.name === `php${hint.replace('.', '')}`) : null;
  return (wanted ?? installed[installed.length - 1]).executable;
}

function detectPhp(dir) {
  if (process.env.BOOST_PHP && existsSync(process.env.BOOST_PHP)) return process.env.BOOST_PHP;
  if (process.platform === 'win32') {
    return (
      herdPhp(dir) ??
      ['C:\\laragon\\bin\\php\\php.exe', 'C:\\xampp\\php\\php.exe'].find((p) => existsSync(p)) ??
      null
    );
  }
  return ['/opt/homebrew/bin/php', '/usr/local/bin/php', '/usr/bin/php'].find((p) => existsSync(p)) ?? null;
}

/** Optional friendly names: BOOST_ALIASES="folvia=sii-facturacion;arven=arven-app". */
function projectAliases() {
  const pairs = (process.env.BOOST_ALIASES ?? '')
    .split(/[;\n]/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const index = line.indexOf('=');
      return index === -1 ? ['', ''] : [line.slice(0, index).trim().toLowerCase(), line.slice(index + 1).trim()];
    })
    .filter(([name, value]) => name && value);
  return Object.fromEntries(pairs);
}

function projectRoots() {
  const roots = [
    ...(process.env.BOOST_ROOTS ? process.env.BOOST_ROOTS.split(delimiter) : []),
    join(homedir(), 'Sites'),
    join(homedir(), 'repos'),
  ].filter((root) => {
    try {
      return statSync(root).isDirectory();
    } catch {
      return false;
    }
  });
  return [...new Set(roots)];
}

function isProject(dir) {
  try {
    return existsSync(join(dir, 'artisan')) && statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** Resolve an absolute path, folder name, worktree name, alias, unique prefix, or ssh://host/path. */
async function resolveProject(input) {
  if (!input || typeof input !== 'string') return null;
  const trimmed = input.trim().replace(/^"|"$/g, '');
  const raw = projectAliases()[trimmed.toLowerCase()] ?? trimmed;

  const remote = parseRemote(raw);
  if (remote) {
    const info = await remoteProjectInfo(remote, { signal: shutdown.signal });
    if (info.artisan) return { dir: remote.shorthand, boostInstalled: info.boost };
    log(
      `ssh project ${remote.shorthand} is not usable: ${info.reachable ? 'no artisan there' : `ssh failed${info.stderr ? ` (${info.stderr})` : ''}`}`,
    );
    return null;
  }

  const expanded = raw.startsWith('~') ? join(homedir(), raw.slice(1)) : raw;

  if (isAbsolute(expanded) && isProject(expanded)) return { dir: resolve(expanded) };

  for (const root of projectRoots()) {
    const direct = [expanded, `_wt-${expanded}`, `wt-${expanded}`];
    for (const name of direct) {
      const candidate = join(root, name);
      if (isProject(candidate)) return { dir: resolve(candidate) };
    }
    try {
      const matches = readdirSync(root)
        .filter((name) => name.startsWith(expanded))
        .map((name) => join(root, name))
        .filter(isProject);
      if (matches.length === 1) return { dir: resolve(matches[0]) };
      if (matches.length > 1) {
        log(`ambiguous project "${expanded}": ${matches.map((m) => m.split(/[\\/]/).pop()).join(', ')}`);
        return null;
      }
    } catch {
      /* unreadable root: ignore */
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// child process
// ---------------------------------------------------------------------------

let child = null;
let target = null;
let phpPath = null;
let childReady = false;
let clientInitParams = null;
let childInfo = null;
const pending = new Map();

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
  }
  failAllPending(proc, 'Laravel Boost backend was stopped.');
  proc.kill();
}

function attachChild(dir, { proc, php }, info = null) {
  stopChild();
  target = dir;
  child = proc;
  phpPath = php;
  childInfo = info;
  childReady = info !== null;
}

function startChild(dir) {
  const backend = spawnChild(dir);
  if (!backend) return false;
  attachChild(dir, backend);
  return true;
}

function spawnChild(dir) {
  const remote = parseRemote(dir);
  let spawned;
  let php;

  if (remote) {
    php = process.env.BOOST_SSH_PHP || 'php';
    log(`spawning boost over ssh for ${remote.shorthand} using ${php}`);
    spawned = spawn(sshBinary(), sshArgs(remote.host, remoteBoostCommand(remote.dir)), {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } else {
    php = detectPhp(dir);
    if (!php) {
      log('no php binary found; set BOOST_PHP');
      return false;
    }
    log(`spawning boost for ${dir} using ${php}`);
    spawned = spawn(php, [join(dir, 'artisan'), 'boost:mcp'], {
      cwd: dir,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  }

  let stdoutBuffer = '';
  spawned.stdout.setEncoding('utf8');
  spawned.stdout.on('data', (chunk) => {
    stdoutBuffer = onChildData(chunk, stdoutBuffer, spawned);
  });
  spawned.stderr.setEncoding('utf8');
  spawned.stderr.on('data', (chunk) => process.stderr.write(chunk));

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
  let index;
  while ((index = pendingBuffer.indexOf('\n')) !== -1) {
    const line = pendingBuffer.slice(0, index).trim();
    pendingBuffer = pendingBuffer.slice(index + 1);
    if (!line) continue;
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
  if (!msg || typeof msg !== 'object') return;
  const entry = pending.get(msg.id);
  if (entry?.proc === proc) {
    pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (entry.internal) {
      entry.resolve(msg);
      return;
    }
    if (msg.error) {
      send({ jsonrpc: '2.0', id: entry.clientId, error: msg.error });
      return;
    }
    send({ jsonrpc: '2.0', id: entry.clientId, result: entry.transform ? entry.transform(msg.result) : msg.result });
    return;
  }

  // Server-initiated notification (tools/list_changed, progress, logs...).
  if (msg.id === undefined && child === proc) {
    send(msg);
  }
}

function failAllPending(proc, message) {
  for (const [id, entry] of pending) {
    if (entry.proc !== proc) continue;
    clearTimeout(entry.timer);
    pending.delete(id);
    if (entry.internal) {
      entry.reject(new Error(message));
    } else if (!shutdown.signal.aborted) {
      replyError(entry.clientId, -32000, message);
    }
  }
}

function forward(id, method, params, transform) {
  if (!childAlive() && !(target && startChild(target))) {
    replyError(id, -32002, `Laravel Boost has no project attached. Call use_project with a project path first.`);
    return;
  }
  const internalId = `boost-gateway-fwd-${id}`;
  pending.set(internalId, {
    proc: child,
    internal: false,
    clientId: id,
    transform,
    timer: setTimeout(() => {
      pending.delete(internalId);
      replyError(id, -32000, `${method} timed out`);
    }, REQUEST_TIMEOUT_MS),
  });
  writeChild({ jsonrpc: '2.0', id: internalId, method, params });
}

async function initializeChild(proc, timeout) {
  const params = clientInitParams ?? {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: SERVER_NAME, version: VERSION },
  };
  const response = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(INIT_ID);
      reject(new Error(`initialize timed out after ${timeout}ms`));
    }, timeout);
    pending.set(INIT_ID, { proc, internal: true, timer, resolve, reject });
    if (!writeChild({ jsonrpc: '2.0', id: INIT_ID, method: 'initialize', params }, proc)) {
      failAllPending(proc, 'Could not send initialize to Laravel Boost.');
    }
  });
  if (response.error || !response.result?.serverInfo) {
    throw new Error(response.error?.message ?? 'Invalid initialize response from Laravel Boost.');
  }
  writeChild({ jsonrpc: '2.0', method: 'notifications/initialized' }, proc);
  return response.result.serverInfo;
}

// ---------------------------------------------------------------------------
// control tools
// ---------------------------------------------------------------------------

function textResult(text, isError = false) {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}

async function statusPayload() {
  const project = target;
  const remote = parseRemote(project);
  const status = {
    project,
    php: phpPath ?? (remote ? process.env.BOOST_SSH_PHP || 'php' : detectPhp(project)),
    backendAlive: childAlive(),
    backendReady: childReady,
    server: childInfo,
  };
  if (remote) {
    const info = await remoteProjectInfo(remote, { signal: shutdown.signal });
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

async function handleStatus() {
  return textResult(JSON.stringify(await statusPayload(), null, 2));
}

let projectOperation = Promise.resolve();
let pendingProjectOperations = 0;
let switchingChild = null;

function queueProjectOperation(operation) {
  // Keep project changes in request order without blocking other MCP requests.
  pendingProjectOperations += 1;
  const result = projectOperation.then(operation).finally(() => { pendingProjectOperations -= 1; });
  projectOperation = result.catch(() => {});
  return result;
}

async function handleUseProject(args) {
  const project = await resolveProject(args?.project);
  if (!project) {
    return textResult(
      `No Laravel project found for "${args?.project ?? ''}". Tried absolute paths, ~/Sites, ~/repos, ssh://host/path, and _wt-/wt- prefixes.`,
      true,
    );
  }

  const { dir } = project;
  const previous = target;
  const backend = spawnChild(dir);
  if (!backend) {
    return textResult('Could not spawn php. Set BOOST_PHP (local) or BOOST_SSH_PHP (ssh://) to the php binary.', true);
  }

  let serverInfo;
  switchingChild = backend.proc;
  try {
    const timeout = parseRemote(dir) ? SSH_INITIALIZE_TIMEOUT_MS : REQUEST_TIMEOUT_MS;
    serverInfo = await initializeChild(backend.proc, timeout);
  } catch (err) {
    stopChild(backend.proc);
    return textResult(`Could not switch to ${dir}: ${err.message}`, true);
  } finally {
    switchingChild = null;
  }

  attachChild(dir, backend, serverInfo);
  writeState(dir);
  // The next tools/list request should go to the newly initialized backend.
  send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
  const boostInstalled = project.boostInstalled ?? existsSync(join(dir, 'vendor', 'laravel', 'boost'));
  const notes = [
    `Laravel Boost now targets ${dir}`,
    previous && previous !== dir ? `(was ${previous})` : '',
    boostInstalled ? '' : 'warning: vendor/laravel/boost is not installed in that project',
  ].filter(Boolean);
  return textResult(notes.join(' '));
}

// ---------------------------------------------------------------------------
// client messages
// ---------------------------------------------------------------------------

async function resolveInitialTarget() {
  const envProject = process.env.BOOST_PROJECT;
  const stored = readState();
  for (const candidate of [envProject, stored]) {
    const project = await resolveProject(candidate);
    if (project) return project.dir;
  }
  return null;
}

function withControlTools(result) {
  const tools = Array.isArray(result?.tools) ? result.tools : [];
  const existing = new Set(tools.map((tool) => tool.name));
  return {
    ...result,
    tools: [...tools, ...CONTROL_TOOLS.filter((tool) => !existing.has(tool.name))],
  };
}

function instructionsFor(result) {
  const base = result?.instructions ? `${result.instructions}\n\n` : '';
  const where = target ? `attached to ${target}` : 'not attached to any project yet';
  return `${base}This Laravel Boost gateway is ${where}. Before inspecting a different project, call use_project with its path, folder name, or ssh://host/path; the tool set stays the same, only the app behind it changes.`;
}

async function handleInitialize(id, params) {
  clientInitParams = params ?? null;
  const resolvedProject = await resolveInitialTarget();
  if (!resolvedProject) {
    log('no project attached; serving control tools only');
    target = null;
    return reply(id, {
      protocolVersion: params?.protocolVersion ?? '2025-06-18',
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name: 'Laravel Boost', version: VERSION },
      instructions: instructionsFor(null),
    });
  }
  if (!startChild(resolvedProject)) {
    return reply(id, {
      protocolVersion: params?.protocolVersion ?? '2025-06-18',
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name: 'Laravel Boost', version: VERSION },
      instructions: instructionsFor(null),
    });
  }
  return forward(id, 'initialize', params, (result) => {
    childInfo = result?.serverInfo ?? childInfo;
    childReady = true;
    return {
      ...result,
      instructions: instructionsFor(result),
    };
  });
}

function onClientMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;

  if (method === 'initialize') {
    if (pendingProjectOperations > 0) {
      return replyError(id, -32000, 'Laravel Boost is changing projects. Retry initialize after the change completes.');
    }
    queueProjectOperation(() => handleInitialize(id, params)).catch((err) => replyError(id, -32603, err.message));
    return undefined;
  }

  if (method === 'notifications/initialized') {
    writeChild(msg);
    return undefined;
  }

  if (method === 'ping') {
    return reply(id, {});
  }

  if (method === 'tools/list') {
    if (!target) {
      return reply(id, withControlTools({ tools: [] }));
    }
    return forward(id, method, params, withControlTools);
  }

  if (method === 'tools/call') {
    const name = params?.name;
    if (name === 'use_project') {
      queueProjectOperation(() => handleUseProject(params?.arguments ?? {}))
        .then((result) => reply(id, result))
        .catch((err) => reply(id, textResult(`use_project failed: ${err.message}`, true)));
      return undefined;
    }
    if (name === 'status') {
      handleStatus()
        .then((result) => reply(id, result))
        .catch((err) => reply(id, textResult(`status failed: ${err.message}`, true)));
      return undefined;
    }
  }

  if (id !== undefined) {
    // Any other request goes to boost (resources, prompts, completion...).
    return forward(id, method, params);
  }

  // Client notification (cancelled, roots/list_changed...).
  writeChild(msg);
  return undefined;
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
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      log(`ignoring non-JSON input: ${line.slice(0, 200)}`);
      continue;
    }
    try {
      onClientMessage(msg);
    } catch (err) {
      log(`handler error: ${err.stack ?? err.message}`);
      if (msg.id !== undefined) replyError(msg.id, -32603, `internal error: ${err.message}`);
    }
  }
});

function stopGateway() {
  if (shutdown.signal.aborted) return;
  shutdown.abort();
  stopChild(switchingChild);
  stopChild();
}

function exitGateway() {
  stopGateway();
  process.exit(0);
}

process.stdin.on('end', exitGateway);
process.on('SIGTERM', exitGateway);
process.on('SIGINT', exitGateway);
process.on('exit', stopGateway);

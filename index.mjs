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
function resolveProject(input) {
  if (!input || typeof input !== 'string') return null;
  const trimmed = input.trim().replace(/^"|"$/g, '');
  const raw = projectAliases()[trimmed.toLowerCase()] ?? trimmed;

  const remote = parseRemote(raw);
  if (remote) {
    const info = remoteProjectInfo(remote);
    if (info.artisan) return remote.shorthand;
    log(
      `ssh project ${remote.shorthand} is not usable: ${info.reachable ? 'no artisan there' : `ssh failed${info.stderr ? ` (${info.stderr})` : ''}`}`,
    );
    return null;
  }

  const expanded = raw.startsWith('~') ? join(homedir(), raw.slice(1)) : raw;

  if (isAbsolute(expanded) && isProject(expanded)) return resolve(expanded);

  for (const root of projectRoots()) {
    const direct = [expanded, `_wt-${expanded}`, `wt-${expanded}`];
    for (const name of direct) {
      const candidate = join(root, name);
      if (isProject(candidate)) return resolve(candidate);
    }
    try {
      const matches = readdirSync(root)
        .filter((name) => name.startsWith(expanded))
        .map((name) => join(root, name))
        .filter(isProject);
      if (matches.length === 1) return resolve(matches[0]);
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

function childAlive() {
  return Boolean(child && child.exitCode === null && !child.killed);
}

function writeChild(payload) {
  if (!childAlive()) return false;
  try {
    child.stdin.write(`${JSON.stringify(payload)}\n`);
    return true;
  } catch (err) {
    log(`could not write to boost: ${err.message}`);
    return false;
  }
}

function stopChild() {
  if (!child) return;
  const dying = child;
  child = null;
  childReady = false;
  for (const [id, entry] of pending) {
    if (entry.internal) {
      clearTimeout(entry.timer);
      pending.delete(id);
    }
  }
  try {
    dying.kill();
  } catch {
    /* already gone */
  }
}

function startChild(dir) {
  stopChild();
  target = dir;
  childInfo = null;

  const remote = parseRemote(dir);
  let spawned;

  if (remote) {
    phpPath = process.env.BOOST_SSH_PHP || 'php';
    log(`spawning boost over ssh for ${remote.shorthand} using ${phpPath}`);
    spawned = spawn(sshBinary(), sshArgs(remote.host, remoteBoostCommand(remote.dir)), {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } else {
    phpPath = detectPhp(dir);
    if (!phpPath) {
      log('no php binary found; set BOOST_PHP');
      return false;
    }
    log(`spawning boost for ${dir} using ${phpPath}`);
    spawned = spawn(phpPath, [join(dir, 'artisan'), 'boost:mcp'], {
      cwd: dir,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  }

  child = spawned;

  let stdoutBuffer = '';
  spawned.stdout.setEncoding('utf8');
  spawned.stdout.on('data', (chunk) => {
    stdoutBuffer = onChildData(chunk, stdoutBuffer, spawned);
  });
  spawned.stderr.setEncoding('utf8');
  spawned.stderr.on('data', (chunk) => process.stderr.write(chunk));

  // These handlers fire asynchronously: by the time an old child reports its
  // exit, `child` may already point at the replacement. Only the current child
  // may clear state or fail pending requests.
  spawned.on('error', (err) => {
    log(`child error: ${err.message}`);
    if (child !== spawned) return;
    failAllPending(`Laravel Boost failed to start: ${err.message}`);
  });

  spawned.on('exit', (code, signal) => {
    log(`boost child exited (code=${code}, signal=${signal})`);
    if (child !== spawned) return;
    childReady = false;
    child = null;
    failAllPending('Laravel Boost backend exited; the next call restarts it.');
  });

  return true;
}

function onChildData(chunk, buffer, proc) {
  // Data from a replaced child must not mix with the current one's buffer.
  if (child !== proc) return '';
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
    onChildMessage(msg);
  }
  return pendingBuffer;
}

function onChildMessage(msg) {
  if (msg.id !== undefined && pending.has(msg.id)) {
    const entry = pending.get(msg.id);
    pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (entry.internal) {
      if (entry.resolve) entry.resolve(msg);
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
  if (msg.id === undefined) {
    send(msg);
  }
}

function failAllPending(message) {
  for (const [, entry] of pending) {
    clearTimeout(entry.timer);
    if (!entry.internal) replyError(entry.clientId, -32000, message);
  }
  pending.clear();
}

function requestChild(method, params, { transform, internalId } = {}) {
  if (!childAlive()) {
    if (!target || !startChild(target)) return null;
  }
  const id = internalId ?? `boost-gateway-${Math.random().toString(36).slice(2, 10)}`;
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      rejectPromise(new Error(`${method} timed out after ${REQUEST_TIMEOUT_MS}ms`));
    }, REQUEST_TIMEOUT_MS);
    pending.set(id, {
      internal: Boolean(internalId),
      clientId: id,
      transform,
      timer,
      resolve: resolvePromise,
      reject: rejectPromise,
    });
    writeChild({ jsonrpc: '2.0', id, method, params });
  });
}

function forward(id, method, params, transform) {
  if (!childAlive() && !(target && startChild(target))) {
    replyError(id, -32002, `Laravel Boost has no project attached. Call use_project with a project path first.`);
    return;
  }
  const internalId = `boost-gateway-fwd-${id}`;
  pending.set(internalId, {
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

async function initializeChild() {
  const params = clientInitParams ?? {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: SERVER_NAME, version: VERSION },
  };
  const response = await requestChild('initialize', params, { internalId: INIT_ID });
  if (response?.error) throw new Error(response.error.message ?? 'initialize failed');
  childInfo = response?.result?.serverInfo ?? null;
  childReady = true;
  writeChild({ jsonrpc: '2.0', method: 'notifications/initialized' });
  return response?.result;
}

// ---------------------------------------------------------------------------
// control tools
// ---------------------------------------------------------------------------

function textResult(text, isError = false) {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}

function boostInstalledAt(spec) {
  if (!spec) return false;
  const remote = parseRemote(spec);
  if (remote) return remoteProjectInfo(remote, { withBoost: true }).boost;
  return existsSync(join(spec, 'vendor', 'laravel', 'boost'));
}

async function statusPayload() {
  const remote = parseRemote(target);
  if (remote) {
    const info = remoteProjectInfo(remote, { withBoost: true });
    return {
      project: target,
      remote: remote.host,
      artisan: info.artisan,
      boostInstalled: info.boost,
      php: `${phpPath ?? process.env.BOOST_SSH_PHP ?? 'php'} over ssh ${remote.host}`,
      backendAlive: childAlive(),
      backendReady: childReady,
      server: childInfo,
    };
  }

  return {
    project: target,
    artisan: target ? existsSync(join(target, 'artisan')) : false,
    boostInstalled: boostInstalledAt(target),
    php: phpPath ?? detectPhp(target),
    backendAlive: childAlive(),
    backendReady: childReady,
    server: childInfo,
  };
}

async function handleStatus() {
  return textResult(JSON.stringify(await statusPayload(), null, 2));
}

async function handleUseProject(args) {
  const resolvedProject = resolveProject(args?.project);
  if (!resolvedProject) {
    return textResult(
      `No Laravel project found for "${args?.project ?? ''}". Tried absolute paths, ~/Sites, ~/repos, ssh://host/path, and _wt-/wt- prefixes.`,
      true,
    );
  }

  const previous = target;
  if (!startChild(resolvedProject)) {
    return textResult('Could not spawn php. Set BOOST_PHP (local) or BOOST_SSH_PHP (ssh://) to the php binary.', true);
  }

  try {
    await initializeChild();
  } catch (err) {
    return textResult(
      `Switched to ${resolvedProject} but the Boost backend did not answer: ${err.message}`,
      true,
    );
  }

  writeState(resolvedProject);
  // Lets the client (and any hub in between) re-list: on a cold start the
  // child's tools only exist once a project has been attached.
  send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
  const boostInstalled = boostInstalledAt(resolvedProject);
  const notes = [
    `Laravel Boost now targets ${resolvedProject}`,
    previous && previous !== resolvedProject ? `(was ${previous})` : '',
    boostInstalled ? '' : 'warning: vendor/laravel/boost is not installed in that project',
  ].filter(Boolean);
  return textResult(notes.join(' '));
}

// ---------------------------------------------------------------------------
// client messages
// ---------------------------------------------------------------------------

function resolveInitialTarget() {
  const envProject = process.env.BOOST_PROJECT;
  const stored = readState();
  for (const candidate of [envProject, stored]) {
    const resolvedProject = resolveProject(candidate);
    if (resolvedProject) return resolvedProject;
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

function onClientMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;

  if (method === 'initialize') {
    clientInitParams = params ?? null;
    const resolvedProject = resolveInitialTarget();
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
    return forward(id, method, params, (result) => {
      childInfo = result?.serverInfo ?? childInfo;
      childReady = true;
      return {
        ...result,
        instructions: instructionsFor(result),
      };
    });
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
      handleUseProject(params?.arguments ?? {})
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

process.stdin.on('end', () => {
  stopChild();
  process.exit(0);
});
process.on('SIGTERM', () => {
  stopChild();
  process.exit(0);
});
process.on('SIGINT', () => {
  stopChild();
  process.exit(0);
});
process.on('exit', stopChild);

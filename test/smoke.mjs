#!/usr/bin/env node
/**
 * Smoke test: drives the gateway over stdio like a real MCP client would.
 *
 *   node test/smoke.mjs [projectPath] [otherProjectPath]
 *
 * A project can be a local path or an `ssh://host/absolute/path` remote.
 *
 * The first project is used as the initial target; when a second Laravel
 * project is given, the test also switches to it with `use_project` and checks
 * that the backend really changed. It exits non-zero on the first failure.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const gateway = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'index.mjs');
const [project, otherProject] = process.argv.slice(2);
const asProject = (value) => (value && value.startsWith('ssh://') ? value.replace(/\/+$/, '') : resolve(value));

if (!project) {
  console.error('usage: node test/smoke.mjs <projectPath|ssh://host/path> [otherProjectPath]');
  process.exit(2);
}

const stateDir = mkdtempSync(join(tmpdir(), 'boost-gateway-smoke-'));
const child = spawn(process.execPath, [gateway], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...process.env, BOOST_STATE_DIR: stateDir, BOOST_PROJECT: asProject(project) },
});

let buffer = '';
const waiters = new Map();
let nextId = 1;
let failures = 0;

child.stderr.on('data', () => {});

child.stdout.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    if (message.id !== undefined && waiters.has(message.id)) {
      waiters.get(message.id)(message);
      waiters.delete(message.id);
    }
  }
});

function request(method, params) {
  const id = nextId++;
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => rejectPromise(new Error(`${method} timed out`)), 60_000);
    waiters.set(id, (message) => {
      clearTimeout(timer);
      resolvePromise(message);
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
}

const call = (name, args) => request('tools/call', { name, arguments: args });
const text = (message) => message.result?.content?.[0]?.text ?? JSON.stringify(message.error ?? message);

function check(label, condition, detail = '') {
  if (condition) {
    console.log(`ok   ${label}`);
    return;
  }
  throw new Error(`${label}${detail ? ` — ${detail}` : ''}`);
}

async function stopChild() {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolveExit) => child.once('exit', resolveExit));
  child.kill();
  await Promise.race([exited, new Promise((resolveTimeout) => setTimeout(resolveTimeout, 3_000))]);
}

try {
  const init = await request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'laravel-boost-gateway-smoke', version: '0.0.1' },
  });
  check('initialize', Boolean(init.result?.serverInfo), JSON.stringify(init.error));
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

  const list = await request('tools/list', {});
  const names = (list.result?.tools ?? []).map((tool) => tool.name);
  check('tools/list includes use_project and status', names.includes('use_project') && names.includes('status'), names.join(','));
  check('tools/list exposes boost tools', names.includes('application-info'), names.join(','));

  const status = await call('status', {});
  const statusPayload = JSON.parse(text(status));
  check('status has the initial project', statusPayload.project === asProject(project), statusPayload.project);
  check('status: artisan present', statusPayload.artisan === true);

  const info = await call('application-info', {});
  check('application-info answers', Boolean(info.result) && !info.result.isError, text(info).slice(0, 120));

  if (otherProject) {
    const switched = await call('use_project', { project: asProject(otherProject) });
    check('use_project', !switched.result?.isError, text(switched));
    const after = JSON.parse(text(await call('status', {})));
    check('status follows the switch', after.project === asProject(otherProject), after.project);
    const switchedInfo = await call('application-info', {});
    check('application-info answers after switch', Boolean(switchedInfo.result) && !switchedInfo.result.isError, text(switchedInfo).slice(0, 120));
  }

  const bad = await call('use_project', { project: '__definitely_not_a_project__' });
  check('use_project rejects junk', bad.result?.isError === true);
} catch (err) {
  failures += 1;
  console.log(`FAIL ${err.message}`);
} finally {
  await stopChild();
  rmSync(stateDir, { recursive: true, force: true });
  console.log(failures === 0 ? '\nPASS' : `\n${failures} failure(s)`);
  process.exit(failures === 0 ? 0 : 1);
}

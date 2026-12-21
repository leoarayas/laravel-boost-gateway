#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { parseRemote, sshArgs } from '../lib.mjs';

test('SSH destinations cannot be parsed as command-line options', () => {
  assert.equal(parseRemote('ssh://-invalid/repos/app'), null);
  assert.equal(parseRemote('ssh://user@builder/repos/app/').shorthand, 'ssh://user@builder/repos/app');
  assert.equal(parseRemote('ssh://2001:db8::1/repos/app').host, '2001:db8::1');
  assert.deepEqual(sshArgs('builder', 'test').slice(-3), ['--', 'builder', 'test']);
});

async function mockSsh() {
  const { default: childProcess } = await import('node:child_process');
  const { syncBuiltinESMExports } = await import('node:module');
  const { EventEmitter } = await import('node:events');
  const { PassThrough, Writable } = await import('node:stream');
  childProcess.execFile = (_file, args, options, callback) => {
    const name = args.at(-2);
    const respond = () => callback(null, 'artisan\nboost\n', '');
    if (name === 'slow') {
      process.stderr.write('probe started\n');
      const onAbort = () => process.stderr.write('probe aborted\n');
      options.signal?.addEventListener('abort', onAbort, { once: true });
      process.once('message', () => {
        options.signal?.removeEventListener('abort', onAbort);
        respond();
      });
    } else {
      setImmediate(respond);
    }
  };
  childProcess.spawn = (_file, args) => {
    const host = args.at(-2);
    const rpc = new EventEmitter();
    rpc.stdout = new PassThrough();
    rpc.stderr = new PassThrough();
    rpc.exitCode = null;
    rpc.signalCode = null;
    rpc.kill = () => { rpc.killed = true; };
    rpc.stdin = new Writable({
      write(chunk, _encoding, callback) {
        const request = JSON.parse(chunk);
        if (request.method === 'initialize' && host === 'broken') {
          setImmediate(() => {
            rpc.exitCode = 1;
            rpc.emit('exit', 1, null);
          });
        } else if (request.id !== undefined && host !== 'hung') {
          const result = request.method === 'initialize'
            ? { protocolVersion: '2025-06-18', serverInfo: { name: host, version: '1' } }
            : { tools: [{ name: host }] };
          rpc.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n');
        }
        callback();
      },
    });
    return rpc;
  };
  syncBuiltinESMExports();
}

test('SSH project switches stay responsive and preserve the backend on failure', { timeout: 8_000 }, async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'boost-ssh-test-'));
  const loader = 'data:text/javascript,' + encodeURIComponent('await (' + mockSsh + ')()');
  const gateway = fileURLToPath(new URL('../index.mjs', import.meta.url));
  const child = spawn(process.execPath, ['--import', loader, gateway], {
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    env: {
      ...process.env,
      BOOST_PROJECT: 'ssh://active/repos/app',
      BOOST_STATE_DIR: stateDir,
      BOOST_ROOTS: '',
      BOOST_ALIASES: '',
      BOOST_SSH_INITIALIZE_TIMEOUT_MS: '100',
      BOOST_REMOTE_CACHE_MS: '0',
    },
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const finished = once(child, 'exit');
      child.stdin.end();
      await finished;
    }
    await rm(stateDir, { recursive: true, force: true });
  });

  let probeStarted;
  let probeAborted;
  createInterface({ input: child.stderr }).on('line', (line) => {
    if (line === 'probe started') probeStarted?.();
    if (line === 'probe aborted') probeAborted?.();
  });
  const waiting = new Map();
  const replyOrder = [];
  let id = 0;
  createInterface({ input: child.stdout }).on('line', (line) => {
    const response = JSON.parse(line);
    if (!waiting.has(response.id)) return;
    replyOrder.push(response.id);
    waiting.get(response.id)(response);
    waiting.delete(response.id);
  });
  function request(method, params) {
    const seq = ++id;
    const reply = new Promise((resolve) => waiting.set(seq, resolve));
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: seq, method, params }) + '\n');
    return { id: seq, reply };
  }
  const select = (host) => request('tools/call', {
    name: 'use_project', arguments: { project: 'ssh://' + host + '/repos/app' },
  });
  const toolsContain = async (name) => {
    const { result } = await request('tools/list').reply;
    return result.tools.some((tool) => tool.name === name);
  };
  assert.equal((await request('initialize', {}).reply).result.serverInfo.name, 'laravel-boost-gateway');

  const started = new Promise((resolve) => { probeStarted = resolve; });
  const switching = select('slow');
  await started;
  const ping = request('ping');
  const statusDuringSwitch = request('tools/call', { name: 'status' });
  assert.deepEqual((await ping.reply).result, {});
  assert.equal(await toolsContain('active'), true);
  child.send('finish probe');
  assert.equal((await switching.reply).result.isError, undefined);
  assert.equal(JSON.parse((await statusDuringSwitch.reply).result.content[0].text).switching, true);
  assert.ok(replyOrder.indexOf(ping.id) < replyOrder.indexOf(switching.id));

  const statusStarted = new Promise((resolve) => { probeStarted = resolve; });
  const status = request('tools/call', { name: 'status' });
  await statusStarted;
  const statusPing = request('ping');
  assert.deepEqual((await statusPing.reply).result, {});
  child.send('finish probe');
  const payload = JSON.parse((await status.reply).result.content[0].text);
  assert.equal(payload.boostInstalled, true);
  assert.equal(payload.switching, false);
  assert.equal(payload.project, 'ssh://slow/repos/app');
  assert.ok(replyOrder.indexOf(statusPing.id) < replyOrder.indexOf(status.id));

  const failed = await select('broken').reply;
  assert.equal(failed.result.isError, true);
  assert.match(failed.result.content[0].text, /backend exited/);
  assert.equal(await toolsContain('slow'), true);
  const state = JSON.parse(await readFile(join(stateDir, 'state.json'), 'utf8'));
  assert.equal(state.project, 'ssh://slow/repos/app');

  const hung = select('hung');
  const queued = select('next');
  const timeout = await hung.reply;
  assert.equal(timeout.result.isError, true);
  assert.match(timeout.result.content[0].text, /initialize timed out/);
  assert.equal((await queued.reply).result.isError, undefined);
  assert.ok(replyOrder.indexOf(hung.id) < replyOrder.indexOf(queued.id));
  assert.equal(await toolsContain('next'), true);

  const reinitProbe = new Promise((resolve) => { probeStarted = resolve; });
  const beforeReinit = select('slow');
  await reinitProbe;
  const reinit = request('initialize', {});
  assert.match((await reinit.reply).error.message, /Already initialized/);
  child.send('finish probe');
  assert.equal((await beforeReinit.reply).result.isError, undefined);
  assert.equal(await toolsContain('slow'), true);

  const finalProbe = new Promise((resolve) => { probeStarted = resolve; });
  const aborted = new Promise((resolve) => { probeAborted = resolve; });
  request('tools/call', { name: 'status' });
  await finalProbe;
  const exited = once(child, 'exit');
  child.stdin.end();
  await aborted;
  assert.deepEqual(await exited, [0, null]);
});

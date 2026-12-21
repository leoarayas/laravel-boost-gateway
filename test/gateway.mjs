#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

/**
 * Strict fake Boost backend installed into the gateway process with --import.
 * It rejects every request until it receives `initialize`, exactly like a
 * spec-compliant MCP server, and reports what it sees over IPC.
 */
async function installMock() {
  const { default: childProcess } = await import('node:child_process');
  const { syncBuiltinESMExports } = await import('node:module');
  const { EventEmitter } = await import('node:events');
  const { PassThrough, Writable } = await import('node:stream');

  const held = new Map();
  let current = null;
  const report = (event) => {
    try {
      process.send?.({ mock: event });
    } catch {
      /* parent may be gone */
    }
  };

  childProcess.execFile = (_file, _args, _options, callback) => {
    setImmediate(() => callback(null, 'artisan\nboost\n', ''));
  };

  childProcess.spawn = () => {
    const rpc = new EventEmitter();
    rpc.stdout = new PassThrough();
    rpc.stderr = new PassThrough();
    rpc.exitCode = null;
    rpc.signalCode = null;
    rpc.killed = false;
    rpc.kill = () => {
      if (rpc.exitCode !== null) return;
      rpc.killed = true;
      rpc.exitCode = 0;
      rpc.emit('exit', 0, null);
    };

    let initialized = false;
    const reply = (id, result) => rpc.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
    const replyError = (id, code, message) => rpc.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id, error: { code, message },
    }) + '\n');

    rpc.stdin = new Writable({
      write(chunk, _encoding, callback) {
        for (const line of String(chunk).split('\n').filter(Boolean)) {
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            callback();
            continue;
          }
          const isResponse = msg.method === undefined && (Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error'));
          report({ type: isResponse ? 'response' : 'request', id: msg.id, method: msg.method, params: msg.params });

          if (isResponse) {
            /* response to a server-initiated request */
          } else if (msg.method === 'initialize') {
            initialized = true;
            reply(msg.id, {
              protocolVersion: process.env.MOCK_PROTOCOL_VERSION || msg.params?.protocolVersion || '2025-06-18',
              serverInfo: { name: 'mock-boost', version: '9.9.9' },
              // Only tools: the gateway must not invent resources/prompts.
              capabilities: { tools: { listChanged: false } },
            });
          } else if (msg.method === 'notifications/initialized') {
            /* expected after initialize */
          } else if (msg.id === undefined) {
            /* notifications, including notifications/cancelled */
          } else if (!initialized) {
            replyError(msg.id, -32002, 'Server not initialized');
          } else if (msg.method === 'tools/list') {
            reply(msg.id, { tools: [{ name: 'application-info', inputSchema: { type: 'object' } }] });
          } else if (msg.method === 'resources/read') {
            held.set(msg.id, { rpc, msg });
            report({ type: 'held', id: msg.id, method: msg.method });
          } else {
            reply(msg.id, { ok: true, method: msg.method });
          }
        }
        callback();
      },
    });

    current = {
      rpc,
      kill: () => {
        if (rpc.exitCode !== null) return;
        rpc.exitCode = 3;
        rpc.emit('exit', 3, null);
      },
    };
    report({ type: 'spawn' });
    return rpc;
  };

  process.on('message', (message) => {
    if (message?.type === 'kill' && current) current.kill();
    if (message?.type === 'serverRequest' && current) {
      current.rpc.stdout.write(JSON.stringify({
        jsonrpc: '2.0', id: message.id, method: message.method, params: message.params ?? {},
      }) + '\n');
    }
    if (message?.type === 'backendCancel' && current) {
      current.rpc.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: message.id, reason: 'backend cancelled' },
      }) + '\n');
    }
    if (message?.type === 'finishHeld') {
      const entry = held.get(message.id);
      if (entry) {
        entry.rpc.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: entry.msg.id, result: { ok: true } }) + '\n');
        held.delete(message.id);
      }
    }
  });

  syncBuiltinESMExports();
}

const gateway = fileURLToPath(new URL('../index.mjs', import.meta.url));

function makeProject(t) {
  const base = mkdtempSync(join(tmpdir(), 'boost-gateway-test-'));
  const project = join(base, 'app');
  const stateDir = join(base, 'state');
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, 'artisan'), '');
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return { project, stateDir };
}

async function startGateway(t, { protocolVersion, requestTimeout } = {}) {
  const { project, stateDir } = makeProject(t);
  const loader = 'data:text/javascript,' + encodeURIComponent('await (' + installMock.toString() + ')()');
  const child = spawn(process.execPath, ['--import', loader, gateway], {
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    env: {
      ...process.env,
      BOOST_PROJECT: project,
      BOOST_STATE_DIR: stateDir,
      BOOST_ROOTS: '',
      BOOST_ALIASES: '',
      BOOST_PHP: 'node',
      BOOST_REQUEST_TIMEOUT_MS: String(requestTimeout ?? 5_000),
      ...(protocolVersion ? { MOCK_PROTOCOL_VERSION: protocolVersion } : {}),
    },
  });

  const events = [];
  const inbox = [];
  const waiters = new Map();
  let nextId = 100;

  child.on('message', (message) => {
    if (message?.mock) events.push(message.mock);
  });
  child.stderr.on('data', (chunk) => process.stderr.write(chunk));
  createInterface({ input: child.stdout }).on('line', (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    inbox.push(message);
    if (message.id !== undefined && waiters.has(message.id)) {
      waiters.get(message.id)(message);
      waiters.delete(message.id);
    }
  });

  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const finished = once(child, 'exit');
      child.stdin.end();
      await finished;
    }
  });

  function request(id, method, params) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(id);
        reject(new Error(`${method} timed out`));
      }, 5_000);
      waiters.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  const call = (method, params) => request(nextId++, method, params);

  function notify(method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  function waitForMessage(filter, timeout = 2_000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        clearInterval(poll);
        reject(new Error('client message timed out'));
      }, timeout);
      const poll = setInterval(() => {
        const found = inbox.find(filter);
        if (!found) return;
        clearTimeout(timer);
        clearInterval(poll);
        resolve(found);
      }, 10);
    });
  }

  function waitForEvent(filter, timeout = 3_000) {
    const existing = events.find(filter);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.off('message', listener);
        reject(new Error('mock event timed out'));
      }, timeout);
      const listener = (message) => {
        if (!message?.mock || !filter(message.mock)) return;
        clearTimeout(timer);
        child.off('message', listener);
        resolve(message.mock);
      };
      child.on('message', listener);
    });
  }

  return { child, events, inbox, request, call, notify, waitForEvent, waitForMessage, project };
}

async function initialize(gateway, protocolVersion = '2025-06-18') {
  const init = await gateway.call('initialize', {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: 'gateway-test', version: '1' },
  });
  assert.equal(init.result.serverInfo.name, 'laravel-boost-gateway');
  return init;
}

test('restart after a child crash re-initializes the backend before forwarding', async (t) => {
  const gateway = await startGateway(t);
  await initialize(gateway);

  const list = await gateway.call('tools/list', {});
  assert.ok(list.result.tools.some((tool) => tool.name === 'use_project'));
  assert.ok(list.result.tools.some((tool) => tool.name === 'application-info'));

  const before = gateway.events.length;
  gateway.child.send({ type: 'kill' });
  const restarted = await gateway.call('tools/list', {});
  assert.ok(restarted.result.tools.some((tool) => tool.name === 'application-info'));
  const afterKill = gateway.events.slice(before);
  assert.ok(afterKill.some((event) => event.type === 'request' && event.method === 'initialize'));
  assert.ok(afterKill.some((event) => event.type === 'request' && event.method === 'tools/list'));
  assert.ok(
    afterKill.findIndex((event) => event.method === 'initialize')
      < afterKill.findIndex((event) => event.method === 'tools/list'),
  );
});

test('concurrent requests after a crash share one restart handshake', async (t) => {
  const gateway = await startGateway(t);
  await initialize(gateway);

  const before = gateway.events.length;
  gateway.child.send({ type: 'kill' });
  const [first, second] = await Promise.all([
    gateway.call('tools/list', {}),
    gateway.call('tools/list', {}),
  ]);
  assert.ok(first.result.tools.some((tool) => tool.name === 'application-info'));
  assert.ok(second.result.tools.some((tool) => tool.name === 'application-info'));
  const initializes = gateway.events.slice(before).filter((event) => event.method === 'initialize');
  assert.equal(initializes.length, 1);
});

test('numeric and string JSON-RPC ids do not collide', async (t) => {
  const gateway = await startGateway(t);
  await initialize(gateway);

  const numeric = gateway.request(1, 'tools/list', {});
  const string = gateway.request('1', 'tools/list', {});
  const [a, b] = await Promise.all([numeric, string]);
  assert.ok(a.result);
  assert.ok(b.result);
  assert.equal(a.id, 1);
  assert.equal(b.id, '1');
});

test('notifications/cancelled is translated to the backend request id', async (t) => {
  const gateway = await startGateway(t);
  await initialize(gateway);

  const held = gateway.waitForEvent((event) => event.type === 'held');
  gateway.request(42, 'resources/read', { uri: 'boost://x' }).catch(() => {});
  const request = await held;
  assert.notEqual(request.id, 42);

  gateway.notify('notifications/cancelled', { requestId: 42, reason: 'test' });
  const cancelled = await gateway.waitForEvent((event) => event.method === 'notifications/cancelled');
  assert.equal(cancelled.params.requestId, request.id);
});

test('server-initiated requests reach the client and responses reach the backend', async (t) => {
  const gateway = await startGateway(t);
  await initialize(gateway);

  gateway.child.send({ type: 'serverRequest', id: 99, method: 'roots/list' });
  const request = await gateway.waitForMessage((message) => message.method === 'roots/list');
  assert.ok(String(request.id).startsWith('boost-gw-srv-'));

  gateway.child.stdin.write(JSON.stringify({
    jsonrpc: '2.0', id: request.id, result: { roots: [] },
  }) + '\n');
  const response = await gateway.waitForEvent((event) => event.type === 'response' && event.id === 99);
  assert.equal(response.id, 99);
});

test('cancellation is translated in both directions', async (t) => {
  const gateway = await startGateway(t);
  await initialize(gateway);

  // Client cancels a server-initiated request: the backend sees its own id.
  gateway.child.send({ type: 'serverRequest', id: 99, method: 'roots/list' });
  const serverRequest = await gateway.waitForMessage((message) => message.method === 'roots/list');
  gateway.notify('notifications/cancelled', { requestId: serverRequest.id });
  const serverCancelled = await gateway.waitForEvent((event) => (
    event.type === 'request'
    && event.method === 'notifications/cancelled'
    && event.params.requestId === 99
  ));
  assert.equal(serverCancelled.params.requestId, 99);

  // Backend cancels a forwarded request: the client sees its own id.
  const held = gateway.waitForEvent((event) => event.type === 'held');
  gateway.request(77, 'resources/read', { uri: 'boost://x' }).catch(() => {});
  const request = await held;
  gateway.child.send({ type: 'backendCancel', id: request.id });
  const clientCancelled = await gateway.waitForMessage((message) => (
    message.method === 'notifications/cancelled' && message.params.requestId === 77
  ));
  assert.equal(clientCancelled.params.requestId, 77);
});

test('initialize is negotiated, capabilities are honest and a second initialize is rejected', async (t) => {
  const gateway = await startGateway(t);
  const init = await initialize(gateway, '1999-01-01');
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal(init.result.capabilities.tools.listChanged, true);
  assert.equal(init.result.capabilities.resources, undefined);
  assert.equal(init.result.capabilities.prompts, undefined);

  const second = await gateway.call('initialize', { protocolVersion: '2025-06-18' });
  assert.equal(second.error.code, -32600);
});

test('the backend version chosen at initialize is what the client sees', async (t) => {
  const gateway = await startGateway(t, { protocolVersion: '2024-11-05' });
  const init = await gateway.call('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'gateway-test', version: '1' },
  });
  assert.equal(init.result.protocolVersion, '2024-11-05');
});

test('invalid JSON gets a parse error and use_project on the current project is a no-op', async (t) => {
  const gateway = await startGateway(t);
  await initialize(gateway);

  const before = gateway.events.length;
  const same = await gateway.call('tools/call', {
    name: 'use_project',
    arguments: { project: gateway.project },
  });
  assert.match(same.result.content[0].text, /already attached/);
  assert.equal(gateway.events.slice(before).filter((event) => event.type === 'spawn').length, 0);

  gateway.child.stdin.write('{not json}\n');
  const parseError = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('parse error not reported')), 2_000);
    const poll = setInterval(() => {
      const found = gateway.inbox.find((message) => message.id === null && message.error?.code === -32700);
      if (!found) return;
      clearTimeout(timer);
      clearInterval(poll);
      resolve(found);
    }, 10);
  });
  assert.equal(parseError.error.code, -32700);
});

test('requests pipelined during initialize wait for the backend tool list', async (t) => {
  const gateway = await startGateway(t);
  const initPromise = gateway.request(700, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'gateway-test', version: '1' },
  });
  const listPromise = gateway.request(701, 'tools/list', {});
  const [init, list] = await Promise.all([initPromise, listPromise]);
  assert.ok(init.result.serverInfo);
  assert.ok(list.result.tools.some((tool) => tool.name === 'application-info'));
  const order = gateway.inbox
    .filter((message) => message.id === 700 || message.id === 701)
    .map((message) => message.id);
  assert.deepEqual(order, [700, 701]);
});

test('a timed-out forwarded request cancels the backend request', async (t) => {
  const gateway = await startGateway(t, { requestTimeout: 100 });
  await initialize(gateway);

  const held = gateway.waitForEvent((event) => event.type === 'held');
  const response = await gateway.request(88, 'resources/read', { uri: 'boost://x' });
  assert.equal(response.error.code, -32000);
  const request = await held;
  const cancelled = await gateway.waitForEvent((event) => (
    event.type === 'request'
    && event.method === 'notifications/cancelled'
    && event.params.requestId === request.id
  ));
  assert.equal(cancelled.params.requestId, request.id);
});

test('status reports the attached project and switching state', async (t) => {
  const gateway = await startGateway(t);
  await initialize(gateway);

  const status = await gateway.call('tools/call', { name: 'status', arguments: {} });
  const payload = JSON.parse(status.result.content[0].text);
  assert.equal(payload.project, gateway.project);
  assert.equal(payload.backendAlive, true);
  assert.equal(payload.backendReady, true);
  assert.equal(payload.switching, false);
});

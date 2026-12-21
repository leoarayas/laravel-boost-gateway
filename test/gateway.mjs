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
  let initializeCount = 0;
  let heldInitialize = null;
  const report = (event) => {
    try {
      process.send?.({ mock: event });
    } catch {
      /* parent may be gone */
    }
  };

  childProcess.execFile = (_file, _args, options, callback) => {
    if (!process.env.MOCK_HOLD_PROBE) {
      setImmediate(() => callback(null, 'artisan\nboost\n', ''));
      return;
    }
    report({ type: 'probeHeld' });
    options.signal?.addEventListener('abort', () => {
      report({ type: 'probeAborted' });
      const error = Object.assign(new Error('aborted'), { name: 'AbortError' });
      callback(error, '', '');
    }, { once: true });
  };

  childProcess.spawn = (_file, args) => {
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
      report({ type: 'kill' });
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
          report({
            type: isResponse ? 'response' : 'request',
            id: msg.id,
            method: msg.method,
            params: msg.params,
            result: msg.result,
            error: msg.error,
          });

          if (isResponse) {
            /* response to a server-initiated request */
          } else if (msg.method === 'initialize') {
            initializeCount += 1;
            const version = (initializeCount > 1 && process.env.MOCK_RESTART_PROTOCOL)
              || process.env.MOCK_PROTOCOL_VERSION
              || msg.params?.protocolVersion
              || '2025-06-18';
            const respondInitialize = () => {
              initialized = true;
              reply(msg.id, {
                protocolVersion: version,
                serverInfo: { name: 'mock-boost', version: '9.9.9' },
                // Only tools: the gateway must not invent resources/prompts.
                capabilities: { tools: { listChanged: false } },
              });
            };
            if (process.env.MOCK_HUNG_INITIALIZE && initializeCount === 1) {
              report({ type: 'initializeHung', id: msg.id });
            } else if (process.env.MOCK_HOLD_INITIALIZE && initializeCount === 1) {
              heldInitialize = { rpc, respond: respondInitialize };
              report({ type: 'initializeHeld', id: msg.id });
            } else if (process.env.MOCK_HOLD_RESTART && initializeCount > 1) {
              heldInitialize = { rpc, respond: respondInitialize };
              report({ type: 'initializeHeld', id: msg.id });
            } else {
              respondInitialize();
            }
          } else if (msg.method === 'notifications/initialized') {
            /* expected after initialize */
          } else if (msg.id === undefined) {
            /* notifications, including notifications/cancelled */
          } else if (!initialized) {
            replyError(msg.id, -32002, 'Server not initialized');
          } else if (msg.method === 'tools/list') {
            if (process.env.MOCK_TOOLS_HUNG) {
              held.set(msg.id, { rpc, msg });
              report({ type: 'held', id: msg.id, method: msg.method });
            } else if (process.env.MOCK_TOOLS_MALFORMED) {
              reply(msg.id, { tools: [null, [], 42, 'x'] });
            } else if (process.env.MOCK_TOOLS_PRIMITIVE) {
              reply(msg.id, 'boom');
            } else if (process.env.MOCK_TOOLS_ERROR) {
              replyError(msg.id, -32603, 'tools/list failed');
            } else if (process.env.MOCK_PAGINATED) {
              if (msg.params?.cursor === 'p2') {
                reply(msg.id, { tools: [{ name: 'other', inputSchema: { type: 'object' } }] });
              } else {
                reply(msg.id, {
                  tools: [
                    { name: 'use_project', inputSchema: { type: 'object' } },
                    { name: 'application-info', inputSchema: { type: 'object' } },
                  ],
                  nextCursor: 'p2',
                });
              }
            } else {
              reply(msg.id, { tools: [{ name: 'application-info', inputSchema: { type: 'object' } }] });
            }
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
        report({ type: 'kill' });
        rpc.emit('exit', 3, null);
      },
    };
    report({ type: 'spawn', args });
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
    if (message?.type === 'releaseInitialize' && heldInitialize) {
      heldInitialize.respond();
      heldInitialize = null;
    }
    if (message?.type === 'finishHeld') {
      const entry = held.get(message.id);
      if (entry) {
        entry.rpc.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: entry.msg.id, result: { ok: true } }) + '\n');
        held.delete(message.id);
      }
    }
  });

  if (process.env.MOCK_STDIN_ERROR) {
    setTimeout(() => {
      process.stdin.emit('error', Object.assign(new Error('EIO'), { code: 'EIO' }));
    }, 100);
  }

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

async function startGateway(t, {
  protocolVersion, requestTimeout, projectSpec, paginated, holdRestart, hungInitialize,
  restartProtocol, initTimeout, toolsError, toolsHung, holdProbe, holdInitialize,
  malformedTools, primitiveTools, stdinError,
} = {}) {
  const { project, stateDir } = makeProject(t);
  const loader = 'data:text/javascript,' + encodeURIComponent('await (' + installMock.toString() + ')()');
  const child = spawn(process.execPath, ['--import', loader, gateway], {
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    env: {
      ...process.env,
      BOOST_PROJECT: projectSpec ?? project,
      BOOST_STATE_DIR: stateDir,
      BOOST_ROOTS: '',
      BOOST_ALIASES: '',
      BOOST_PHP: 'node',
      BOOST_REQUEST_TIMEOUT_MS: String(requestTimeout ?? 5_000),
      BOOST_INITIALIZE_TIMEOUT_MS: String(initTimeout ?? 30_000),
      ...(protocolVersion ? { MOCK_PROTOCOL_VERSION: protocolVersion } : {}),
      ...(paginated ? { MOCK_PAGINATED: '1' } : {}),
      ...(holdRestart ? { MOCK_HOLD_RESTART: '1' } : {}),
      ...(hungInitialize ? { MOCK_HUNG_INITIALIZE: '1' } : {}),
      ...(restartProtocol ? { MOCK_RESTART_PROTOCOL: restartProtocol } : {}),
      ...(toolsError ? { MOCK_TOOLS_ERROR: '1' } : {}),
      ...(toolsHung ? { MOCK_TOOLS_HUNG: '1' } : {}),
      ...(holdProbe ? { MOCK_HOLD_PROBE: '1' } : {}),
      ...(holdInitialize ? { MOCK_HOLD_INITIALIZE: '1' } : {}),
      ...(malformedTools ? { MOCK_TOOLS_MALFORMED: '1' } : {}),
      ...(primitiveTools ? { MOCK_TOOLS_PRIMITIVE: '1' } : {}),
      ...(stdinError ? { MOCK_STDIN_ERROR: '1' } : {}),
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
  // IPC reports and stdout replies travel independently. Drain the initial
  // request report before using the event count as the restart boundary.
  await gateway.waitForEvent((event) => event.type === 'request' && event.method === 'tools/list');

  const before = gateway.events.length;
  gateway.child.send({ type: 'kill' });
  await gateway.waitForEvent((event) => event.type === 'kill');
  const restarted = await gateway.call('tools/list', {});
  assert.ok(restarted.result.tools.some((tool) => tool.name === 'application-info'));
  await gateway.waitForEvent((event) => event.type === 'request'
    && event.method === 'tools/list' && gateway.events.indexOf(event) >= before);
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
  await gateway.waitForEvent((event) => event.type === 'kill');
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

test('backend cancellation of its own request is translated to the client id', async (t) => {
  const gateway = await startGateway(t);
  await initialize(gateway);

  gateway.child.send({ type: 'serverRequest', id: 99, method: 'roots/list' });
  const serverRequest = await gateway.waitForMessage((message) => message.method === 'roots/list');
  gateway.child.send({ type: 'backendCancel', id: 99 });
  const clientCancelled = await gateway.waitForMessage((message) => (
    message.method === 'notifications/cancelled' && message.params.requestId === serverRequest.id
  ));
  assert.equal(clientCancelled.params.requestId, serverRequest.id);
});

test('cancelling a request while a backend restarts prevents it from being forwarded', async (t) => {
  const gateway = await startGateway(t, { holdRestart: true });
  await initialize(gateway);

  const before = gateway.events.length;
  gateway.child.send({ type: 'kill' });
  await gateway.waitForEvent((event) => event.type === 'kill');
  gateway.request(555, 'resources/read', { uri: 'boost://x' }).catch(() => {});
  await gateway.waitForEvent((event) => event.type === 'initializeHeld');
  gateway.notify('notifications/cancelled', { requestId: 555 });
  await gateway.call('ping', {}); // stdin barrier: cancellation has been processed
  gateway.child.send({ type: 'releaseInitialize' });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const after = gateway.events.slice(before);
  assert.ok(!after.some((event) => (
    event.type === 'request' && event.method === 'resources/read'
  )), JSON.stringify(after.filter((event) => event.type !== 'spawn')));
});

test('cancelling use_project during its SSH probe aborts the probe', async (t) => {
  const gateway = await startGateway(t, { holdProbe: true });
  await initialize(gateway);

  gateway.child.stdin.write(JSON.stringify({
    jsonrpc: '2.0',
    id: 557,
    method: 'tools/call',
    params: { name: 'use_project', arguments: { project: 'ssh://deploy@example.test/srv/app' } },
  }) + '\n');
  await gateway.waitForEvent((event) => event.type === 'probeHeld');
  gateway.notify('notifications/cancelled', { requestId: 557 });
  await gateway.waitForEvent((event) => event.type === 'probeAborted');
  await gateway.call('ping', {});
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(!gateway.inbox.some((message) => message.id === 557));

  const status = await gateway.call('tools/call', { name: 'status', arguments: {} });
  assert.equal(JSON.parse(status.result.content[0].text).project, gateway.project);
});

test('cancelling use_project preserves the current project', async (t) => {
  const gateway = await startGateway(t, { holdRestart: true });
  await initialize(gateway);

  const base = mkdtempSync(join(tmpdir(), 'boost-gateway-other-'));
  const other = join(base, 'other');
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, 'artisan'), '');
  t.after(() => rmSync(base, { recursive: true, force: true }));

  gateway.child.stdin.write(JSON.stringify({
    jsonrpc: '2.0',
    id: 556,
    method: 'tools/call',
    params: { name: 'use_project', arguments: { project: other } },
  }) + '\n');
  await gateway.waitForEvent((event) => event.type === 'initializeHeld');
  gateway.notify('notifications/cancelled', { requestId: 556 });
  await gateway.call('ping', {}); // stdin barrier: cancellation has been processed
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(!gateway.inbox.some((message) => message.id === 556));

  const status = await gateway.call('tools/call', { name: 'status', arguments: {} });
  assert.equal(JSON.parse(status.result.content[0].text).project, gateway.project);
});

test('an unanswered server-initiated request times out and is cancelled', async (t) => {
  const gateway = await startGateway(t, { requestTimeout: 100 });
  await initialize(gateway);

  gateway.child.send({ type: 'serverRequest', id: 99, method: 'roots/list' });
  const request = await gateway.waitForMessage((message) => message.method === 'roots/list');
  const cancelled = await gateway.waitForMessage((message) => (
    message.method === 'notifications/cancelled' && message.params.requestId === request.id
  ));
  assert.equal(cancelled.params.requestId, request.id);
  const terminal = await gateway.waitForEvent((event) => event.type === 'response' && event.id === 99);
  assert.equal(terminal.id, 99);
  assert.equal(terminal.error.code, -32000);
});

test('backend death cancels relayed server requests instead of abandoning them', async (t) => {
  const gateway = await startGateway(t);
  await initialize(gateway);

  gateway.child.send({ type: 'serverRequest', id: 99, method: 'roots/list' });
  const request = await gateway.waitForMessage((message) => message.method === 'roots/list');
  gateway.child.send({ type: 'kill' });
  const cancelled = await gateway.waitForMessage((message) => (
    message.method === 'notifications/cancelled' && message.params.requestId === request.id
  ));
  assert.equal(cancelled.params.requestId, request.id);
});

test('an ID collision across directions cannot cancel the wrong request', async (t) => {
  const gateway = await startGateway(t);
  await initialize(gateway);

  const held = gateway.waitForEvent((event) => event.type === 'held');
  gateway.request(42, 'resources/read', { uri: 'boost://x' }).catch(() => {});
  const forwarded = await held;

  gateway.child.send({ type: 'serverRequest', id: forwarded.id, method: 'roots/list' });
  const relayed = await gateway.waitForMessage((message) => message.method === 'roots/list');
  gateway.child.send({ type: 'backendCancel', id: forwarded.id });
  const cancelled = await gateway.waitForMessage((message) => (
    message.method === 'notifications/cancelled' && message.params.requestId === relayed.id
  ));
  assert.equal(cancelled.params.requestId, relayed.id);
  assert.notEqual(cancelled.params.requestId, 42);
  assert.ok(!gateway.events.some((event) => (
    event.type === 'request'
    && event.method === 'notifications/cancelled'
    && event.params.requestId === forwarded.id
  )));
});

test('tools/list timeout falls back to the control tools', async (t) => {
  const gateway = await startGateway(t, { toolsHung: true, requestTimeout: 100 });
  await initialize(gateway);
  const response = await gateway.call('tools/list', {});
  const names = response.result.tools.map((tool) => tool.name);
  assert.ok(names.includes('use_project'));
  assert.ok(names.includes('status'));
});

test('a restarted backend must negotiate the same protocol version', async (t) => {
  const gateway = await startGateway(t, { restartProtocol: '2024-11-05' });
  await initialize(gateway);
  gateway.child.send({ type: 'kill' });
  await gateway.waitForEvent((event) => event.type === 'kill');
  const response = await gateway.call('tools/list', {});
  const names = response.result.tools.map((tool) => tool.name);
  assert.ok(names.includes('use_project'));
  assert.ok(names.includes('status'));
  assert.ok(!names.includes('application-info'));
});

test('tools/list pagination appends control tools only on the final page', async (t) => {
  const gateway = await startGateway(t, { paginated: true });
  await initialize(gateway);

  const first = await gateway.call('tools/list', {});
  assert.deepEqual(first.result.tools.map((tool) => tool.name), ['application-info']);
  assert.equal(first.result.nextCursor, 'p2');

  const second = await gateway.call('tools/list', { cursor: 'p2' });
  const names = second.result.tools.map((tool) => tool.name);
  assert.ok(names.includes('other'));
  assert.ok(names.includes('use_project'));
  assert.ok(names.includes('status'));
  assert.equal(new Set(names).size, names.length);
});

test('cancellation while the initial initialize is pending prevents forwarding', async (t) => {
  const gateway = await startGateway(t, { holdInitialize: true });
  const init = gateway.request(800, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'gateway-test', version: '1' },
  });
  await gateway.waitForEvent((event) => event.type === 'initializeHeld');
  gateway.child.stdin.write(JSON.stringify({
    jsonrpc: '2.0', id: 801, method: 'resources/read', params: { uri: 'boost://x' },
  }) + '\n');
  gateway.notify('notifications/cancelled', { requestId: 801 });
  await gateway.call('ping', {}); // stdin barrier: cancellation has been processed
  gateway.child.send({ type: 'releaseInitialize' });
  await init;
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.ok(!gateway.events.some((event) => (
    event.type === 'request' && event.method === 'resources/read'
  )));
  assert.ok(!gateway.inbox.some((message) => message.id === 801));
});

test('malformed tools/list entries do not crash the gateway', async (t) => {
  const gateway = await startGateway(t, { malformedTools: true });
  await initialize(gateway);
  const response = await gateway.call('tools/list', {});
  const names = response.result.tools.map((tool) => tool && tool.name);
  assert.deepEqual(names.sort(), ['status', 'use_project']);
  const ping = await gateway.call('ping', {});
  assert.deepEqual(ping.result, {});
});

test('a primitive tools/list result becomes control-only without junk keys', async (t) => {
  const gateway = await startGateway(t, { primitiveTools: true });
  await initialize(gateway);
  const response = await gateway.call('tools/list', {});
  assert.deepEqual(Object.keys(response.result).sort(), ['tools']);
  assert.deepEqual(response.result.tools.map((tool) => tool.name).sort(), ['status', 'use_project']);
});

test('backend cancellation of a forwarded request returns a terminal error', async (t) => {
  const gateway = await startGateway(t, { requestTimeout: 2_000 });
  await initialize(gateway);
  const held = gateway.waitForEvent((event) => event.type === 'held');
  const responsePromise = gateway.request(78, 'resources/read', { uri: 'boost://x' });
  const request = await held;
  gateway.child.send({ type: 'backendCancel', id: request.id });
  const response = await responsePromise;
  assert.equal(response.error.code, -32000);
  assert.match(response.error.message, /cancelled/);
});

test('shutdown kills a backend that is still in its initial handshake', async (t) => {
  const gateway = await startGateway(t, { hungInitialize: true });
  gateway.request(998, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'gateway-test', version: '1' },
  }).catch(() => {});
  await gateway.waitForEvent((event) => event.type === 'initializeHung');
  const exited = once(gateway.child, 'exit');
  gateway.child.stdin.end();
  await exited;
  assert.ok(gateway.events.some((event) => event.type === 'kill'));
});

test('initialize sent as a notification produces no response frame', async (t) => {
  const gateway = await startGateway(t);
  gateway.notify('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'gateway-test', version: '1' },
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(gateway.inbox.length, 0);
  const init = await initialize(gateway);
  assert.ok(init.result.serverInfo);
});

test('stdin errors shut down cleanly instead of crashing', async (t) => {
  const gateway = await startGateway(t, { stdinError: true });
  const [code, signal] = await once(gateway.child, 'exit');
  assert.equal(code, 0);
  assert.equal(signal, null);
});

test('initialize without params still pins the session protocol version', async (t) => {
  const gateway = await startGateway(t, {
    hungInitialize: true, protocolVersion: '2024-11-05', initTimeout: 100,
  });
  const init = await gateway.call('initialize');
  assert.equal(init.result.protocolVersion, '2025-06-18');
  const switched = await gateway.call('tools/call', {
    name: 'use_project', arguments: { project: gateway.project },
  });
  assert.equal(switched.result.isError, true);
  assert.match(switched.result.content[0].text, /2024-11-05/);
});

test('no backend is spawned after shutdown', async (t) => {
  const gateway = await startGateway(t, { hungInitialize: true });
  gateway.request(900, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'gateway-test', version: '1' },
  }).catch(() => {});
  gateway.child.stdin.write(JSON.stringify({
    jsonrpc: '2.0',
    id: 901,
    method: 'tools/call',
    params: { name: 'use_project', arguments: { project: gateway.project } },
  }) + '\n');
  await gateway.waitForEvent((event) => event.type === 'initializeHung');
  const exited = once(gateway.child, 'exit');
  gateway.child.stdin.end();
  await exited;
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(gateway.events.filter((event) => event.type === 'spawn').length, 1);
  assert.ok(!gateway.inbox.some((message) => message.id === 900 || message.id === 901));
});

test('a hung local initialize returns control-only within its own timeout', async (t) => {
  const gateway = await startGateway(t, { hungInitialize: true, initTimeout: 100 });
  const started = Date.now();
  const init = await gateway.call('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'gateway-test', version: '1' },
  });
  assert.ok(Date.now() - started < 2_000);
  assert.ok(init.result.serverInfo);
  assert.match(init.result.instructions, /Could not start Laravel Boost/);
});

test('ssh://user@host reaches the ssh destination and port', async (t) => {
  const gateway = await startGateway(t, { projectSpec: 'ssh://deploy@example.test:2222/srv/app' });
  await initialize(gateway);
  const spawn = gateway.events.find((event) => event.type === 'spawn');
  assert.ok(spawn.args.includes('deploy@example.test'));
  assert.ok(spawn.args.includes('-p'));
  assert.ok(spawn.args.includes('2222'));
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

test('an unsupported requested version lets the backend pick a supported one', async (t) => {
  const gateway = await startGateway(t, { protocolVersion: '2024-11-05' });
  const init = await gateway.call('initialize', {
    protocolVersion: '1999-01-01',
    capabilities: {},
    clientInfo: { name: 'gateway-test', version: '1' },
  });
  assert.equal(init.result.protocolVersion, '2024-11-05');
});

test('a supported requested version cannot be silently downgraded', async (t) => {
  const gateway = await startGateway(t, { protocolVersion: '2024-11-05' });
  const init = await gateway.call('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'gateway-test', version: '1' },
  });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.match(init.result.instructions, /Could not start Laravel Boost/);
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

test('requests and notifications pipelined during initialize are queued', async (t) => {
  const gateway = await startGateway(t);
  const before = gateway.events.length;
  const initPromise = gateway.request(700, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'gateway-test', version: '1' },
  });
  gateway.notify('notifications/roots/list_changed', {});
  const listPromise = gateway.request(701, 'tools/list', {});
  const [init, list] = await Promise.all([initPromise, listPromise]);
  assert.ok(init.result.serverInfo);
  assert.ok(list.result.tools.some((tool) => tool.name === 'application-info'));
  const order = gateway.inbox
    .filter((message) => message.id === 700 || message.id === 701)
    .map((message) => message.id);
  assert.deepEqual(order, [700, 701]);
  const after = gateway.events.slice(before).map((event) => event.method);
  assert.ok(after.indexOf('notifications/roots/list_changed') > after.indexOf('initialize'));
  assert.ok(after.indexOf('notifications/roots/list_changed') < after.indexOf('tools/list'));
});

test('tools/list falls back to the control tools when the backend errors', async (t) => {
  const gateway = await startGateway(t, { toolsError: true });
  await initialize(gateway);
  const response = await gateway.call('tools/list', {});
  const names = response.result.tools.map((tool) => tool.name);
  assert.ok(names.includes('use_project'));
  assert.ok(names.includes('status'));
  assert.ok(!names.includes('application-info'));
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

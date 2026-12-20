#!/usr/bin/env node
/**
 * Helper CLI for the Laravel Boost gateway.
 *
 *   node boost.mjs list              # Laravel projects with laravel/boost
 *   node boost.mjs use <project>     # set the project the gateway starts with
 *   node boost.mjs status            # show the project the gateway will use
 *
 * `use` only writes the pointer file: the running gateway switches when the
 * agent calls the `use_project` tool, or when McpMux reconnects the server.
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { parseRemote, remoteProjectInfo } from './lib.mjs';

const STATE_DIR = process.env.BOOST_STATE_DIR || join(homedir(), '.mcpmux-boost');
const STATE_FILE = join(STATE_DIR, 'state.json');

const roots = () =>
  [
    ...(process.env.BOOST_ROOTS ? process.env.BOOST_ROOTS.split(delimiter) : []),
    join(homedir(), 'Sites'),
    join(homedir(), 'repos'),
  ].filter((root) => existsSync(root));

const isProject = (dir) => {
  try {
    return statSync(dir).isDirectory() && existsSync(join(dir, 'artisan'));
  } catch {
    return false;
  }
};

const hasBoost = (dir) => existsSync(join(dir, 'vendor', 'laravel', 'boost'));

function projects() {
  const found = [];
  for (const root of roots()) {
    for (const name of readdirSync(root)) {
      const dir = join(root, name);
      if (isProject(dir)) found.push({ name, dir, boost: hasBoost(dir) });
    }
  }
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

const aliases = () =>
  Object.fromEntries(
    (process.env.BOOST_ALIASES ?? '')
      .split(/[;\n]/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const index = line.indexOf('=');
        return index === -1 ? ['', ''] : [line.slice(0, index).trim().toLowerCase(), line.slice(index + 1).trim()];
      })
      .filter(([name, value]) => name && value),
  );

function resolveProject(input) {
  const trimmed = input.trim().replace(/^"|"$/g, '');
  const raw = aliases()[trimmed.toLowerCase()] ?? trimmed;

  const remote = parseRemote(raw);
  if (remote) {
    const info = remoteProjectInfo(remote);
    if (info.artisan) return remote.shorthand;
    console.error(`ssh project ${remote.shorthand} is not usable: ${info.reachable ? 'no artisan there' : 'ssh failed'}`);
    process.exit(1);
  }

  const expanded = raw.startsWith('~') ? join(homedir(), raw.slice(1)) : raw;
  if (isAbsolute(expanded) && isProject(expanded)) return resolve(expanded);

  const all = projects();
  const exact = all.filter((p) => p.name === expanded);
  if (exact.length === 1) return exact[0].dir;

  for (const prefix of [expanded, `_wt-${expanded}`, `wt-${expanded}`]) {
    const match = all.filter((p) => p.name === prefix);
    if (match.length === 1) return match[0].dir;
  }

  const partial = all.filter((p) => p.name.startsWith(expanded));
  if (partial.length === 1) return partial[0].dir;
  if (partial.length > 1) {
    console.error(`ambiguous "${input}": ${partial.map((p) => p.name).join(', ')}`);
    process.exit(1);
  }
  console.error(`no Laravel project matches "${input}"`);
  process.exit(1);
}

function readState() {
  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return null;
  }
}

const [, , command, ...args] = process.argv;

/** `ssh://` aliases (for example `arven=ssh://alfred/repos/arven-app`). */
function remoteAliases() {
  return Object.entries(aliases())
    .map(([name, value]) => ({ name, remote: parseRemote(value) }))
    .filter((entry) => entry.remote);
}

if (command === 'list') {
  const current = readState()?.project;
  for (const project of projects()) {
    const mark = project.dir === current ? '*' : ' ';
    console.log(`${mark} ${project.name.padEnd(34)} ${project.boost ? 'boost' : '     '}  ${project.dir}`);
  }
  for (const { name, remote } of remoteAliases()) {
    const info = remoteProjectInfo(remote, { withBoost: true });
    const mark = remote.shorthand === current ? '*' : ' ';
    const status = info.artisan ? (info.boost ? 'boost' : '     ') : '  ?? ';
    console.log(`${mark} ${name.padEnd(34)} ${status}  ${remote.shorthand}  (ssh ${remote.host})`);
  }
} else if (command === 'use') {
  if (!args[0]) {
    console.error('usage: node boost.mjs use <project>');
    process.exit(1);
  }
  const dir = resolveProject(args[0]);
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(STATE_FILE, `${JSON.stringify({ project: dir, updatedAt: new Date().toISOString() }, null, 2)}\n`);
  const remote = parseRemote(dir);
  console.log(`boost -> ${dir}${remote ? `  (ssh ${remote.host})` : ''}`);
  if (remote) {
    if (!remoteProjectInfo(remote, { withBoost: true }).boost) {
      console.log('  (laravel/boost no está en vendor: el MCP arrancará sin tools)');
    }
  } else if (!hasBoost(dir)) {
    console.log('  (laravel/boost no está en vendor: el MCP arrancará sin tools)');
  }
  console.log('  el gateway en McpMux toma el cambio cuando el agente llame use_project o al reconectar');
} else if (command === 'status') {
  const state = readState();
  const dir = state?.project ?? null;
  console.log(`project: ${dir ?? '(sin asignar)'}`);
  if (dir) {
    const remote = parseRemote(dir);
    if (remote) {
      const info = remoteProjectInfo(remote, { withBoost: true });
      console.log(`ssh:     ${remote.host}${info.reachable ? '' : ' (sin respuesta)'}`);
      console.log(`artisan: ${info.artisan ? 'ok' : 'falta'}`);
      console.log(`boost:   ${info.boost ? 'ok' : 'falta (vendor/laravel/boost)'}`);
    } else {
      console.log(`artisan: ${existsSync(join(dir, 'artisan')) ? 'ok' : 'falta'}`);
      console.log(`boost:   ${hasBoost(dir) ? 'ok' : 'falta (vendor/laravel/boost)'}`);
    }
  }
  console.log(`state:   ${STATE_FILE}`);
} else {
  console.log(`Laravel Boost gateway helper

  node boost.mjs list
  node boost.mjs use <proyecto|ruta|ssh://host/ruta>
  node boost.mjs status

Variables: BOOST_STATE_DIR, BOOST_ROOTS (roots separados por "${delimiter}"), BOOST_PROJECT, BOOST_PHP,
           BOOST_SSH, BOOST_SSH_PHP, BOOST_SSH_PATH`);
  process.exit(command ? 1 : 0);
}

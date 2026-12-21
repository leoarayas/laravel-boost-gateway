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
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import {
  findLocalProject, listLocalProjects, parseRemote, projectAliases, projectRoots, remoteProjectInfo,
} from './lib.mjs';

const STATE_DIR = process.env.BOOST_STATE_DIR || join(homedir(), '.mcpmux-boost');
const STATE_FILE = join(STATE_DIR, 'state.json');

const hasBoost = (dir) => existsSync(join(dir, 'vendor', 'laravel', 'boost'));

function readState() {
  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return null;
  }
}

/** Atomic write: a concurrent reader never sees a half-written pointer. */
function writeState(project) {
  const temp = `${STATE_FILE}.${process.pid}.tmp`;
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    writeFileSync(temp, `${JSON.stringify({ project, updatedAt: new Date().toISOString() }, null, 2)}\n`);
    renameSync(temp, STATE_FILE);
    return null;
  } catch (err) {
    console.error(`warning: could not persist ${STATE_FILE}: ${err.message}`);
    try {
      unlinkSync(temp);
    } catch {
      /* best effort */
    }
    return err.message;
  }
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

const normalize = (input) => (typeof input === 'string' ? input.trim().replace(/^"|"$/g, '') : '');

async function resolveProject(input) {
  const trimmed = normalize(input);
  if (!trimmed) fail('Project is required.');

  const aliases = projectAliases();
  const raw = Object.hasOwn(aliases, trimmed.toLowerCase()) ? aliases[trimmed.toLowerCase()] : trimmed;
  if (typeof raw !== 'string' || !raw.trim()) fail(`no Laravel project matches "${trimmed}"`);

  if (/^ssh:\/\//i.test(raw) && !parseRemote(raw)) {
    fail(`invalid SSH project "${raw}": expected ssh://[user@]host[:port]/absolute/path`);
  }

  const remote = parseRemote(raw);
  if (remote) {
    const info = await remoteProjectInfo(remote);
    if (!info.reachable) fail(`ssh project ${remote.shorthand} is not reachable${info.stderr ? `: ${info.stderr}` : ''}`);
    if (!info.artisan) fail(`ssh project ${remote.shorthand} has no artisan file`);
    return { dir: remote.shorthand, boostInstalled: info.boost };
  }

  const found = findLocalProject(raw);
  if (!found) {
    const roots = projectRoots().join(', ') || '(none)';
    fail(`no Laravel project matches "${trimmed}" under ${roots}`);
  }
  if (found.ambiguous) fail(`ambiguous "${trimmed}": ${found.ambiguous.join(', ')} (use an absolute path)`);
  return { dir: found.dir };
}

const [, , command, ...args] = process.argv;

/** `ssh://` aliases (for example `arven=ssh://alfred/repos/arven-app`). */
function remoteAliases() {
  return Object.entries(projectAliases())
    .map(([name, value]) => ({ name, remote: parseRemote(value) }))
    .filter((entry) => entry.remote);
}

function localAliases() {
  return Object.entries(projectAliases())
    .filter(([, value]) => !parseRemote(value))
    .map(([name, value]) => ({ name, dir: findLocalProject(value)?.dir ?? null }))
    .filter((entry) => entry.dir);
}

function help() {
  console.log(`Laravel Boost gateway helper

  node boost.mjs list
  node boost.mjs use <project|path|ssh://[user@]host[:port]/path>
  node boost.mjs status

Variables: BOOST_STATE_DIR, BOOST_ROOTS (roots separated by "${delimiter}"; replaces defaults), BOOST_PROJECT,
           BOOST_PHP, BOOST_SSH, BOOST_SSH_PHP, BOOST_SSH_PATH, BOOST_ALIASES,
           BOOST_INITIALIZE_TIMEOUT_MS, BOOST_SSH_INITIALIZE_TIMEOUT_MS, BOOST_SSH_PROBE_TIMEOUT_MS,
           BOOST_REQUEST_TIMEOUT_MS, BOOST_REMOTE_CACHE_MS`);
}

if (command === 'list') {
  const stored = readState()?.project;
  const current = process.env.BOOST_PROJECT || stored;
  for (const project of listLocalProjects(projectRoots())) {
    const mark = project.dir === current ? '*' : ' ';
    console.log(`${mark} ${project.name.padEnd(34)} ${hasBoost(project.dir) ? 'boost' : '     '}  ${project.dir}`);
  }
  for (const { name, dir } of localAliases()) {
    console.log(`  ${name.padEnd(34)} ${hasBoost(dir) ? 'boost' : '     '}  ${dir}  (alias)`);
  }
  const remotes = await Promise.all(
    remoteAliases().map(async ({ name, remote }) => ({ name, remote, info: await remoteProjectInfo(remote) })),
  );
  for (const { name, remote, info } of remotes) {
    const mark = remote.shorthand === current ? '*' : ' ';
    const status = info.artisan ? (info.boost ? 'boost' : '     ') : '  ?? ';
    console.log(`${mark} ${name.padEnd(34)} ${status}  ${remote.shorthand}  (ssh ${remote.host})`);
  }
} else if (command === 'use') {
  if (!args[0]) fail('usage: node boost.mjs use <project>');
  const { dir, boostInstalled } = await resolveProject(args[0]);
  if (writeState(dir)) {
    console.error(`could not persist the pointer in ${STATE_FILE}; the project was not switched`);
    process.exit(1);
  }
  const remote = parseRemote(dir);
  console.log(`boost -> ${dir}${remote ? `  (ssh ${remote.host}${remote.port ? `:${remote.port}` : ''})` : ''}`);
  if (!(boostInstalled ?? hasBoost(dir))) {
    console.log('  (laravel/boost is not in vendor: the MCP server will start without Boost tools)');
  }
  console.log('  the running gateway picks this up when the agent calls use_project or reconnects');
} else if (command === 'status') {
  const envProject = process.env.BOOST_PROJECT;
  const stored = readState()?.project ?? null;
  const dir = envProject ?? stored;
  console.log(`project: ${dir ?? '(unassigned)'}`);
  console.log(`source:  ${envProject ? 'BOOST_PROJECT' : stored ? 'state file' : 'none'}`);
  if (envProject && stored && envProject !== stored) {
    console.log(`state:   ${stored} (ignored while BOOST_PROJECT is set)`);
  }
  if (dir) {
    const remote = parseRemote(dir);
    if (remote) {
      const info = await remoteProjectInfo(remote);
      console.log(`ssh:     ${remote.host}${info.reachable ? '' : ' (no response)'}`);
      console.log(`artisan: ${info.artisan ? 'ok' : 'missing'}`);
      console.log(`boost:   ${info.boost ? 'ok' : 'missing (vendor/laravel/boost)'}`);
    } else {
      console.log(`artisan: ${existsSync(join(dir, 'artisan')) ? 'ok' : 'missing'}`);
      console.log(`boost:   ${hasBoost(dir) ? 'ok' : 'missing (vendor/laravel/boost)'}`);
    }
  }
  console.log(`state:   ${STATE_FILE}`);
} else if (!command || command === '--help' || command === '-h' || command === 'help') {
  help();
  process.exit(0);
} else {
  help();
  process.exit(1);
}

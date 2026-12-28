// Install and launch actions for the Freebuff lifecycle plugin.
//
// install-freebuff installs the matching Freebuff variant
// (@mbanucu/freebuff-lifecycle) into a plugin-owned npm prefix under
// HERDR_PLUGIN_STATE_DIR, never into the user's global npm state.
// launch-freebuff makes sure the consumer is running (detached, no pane),
// opens a new pane, and starts the installed binary there with the
// lifecycle socket and pane identity already wired, so no manual
// environment setup remains.

import { execFile, spawn } from 'node:child_process'
import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync,
  writeFileSync,
} from 'node:fs'
import { connect } from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultSocketPath } from './consumer.mjs'

// The Freebuff variant this plugin release is paired with. Bump together
// with the plugin version so the pairing stays explicit. The environment
// overrides exist for testing (local tarball before the package is on npm)
// and for users who deliberately want a different build.
export const FREEBUFF_PACKAGE = '@mbanucu/freebuff-lifecycle'
export const FREEBUFF_VERSION = '0.2.39-lifecycle.15';
export const PLUGIN_ID = 'mbanucu.freebuff-lifecycle'

export function installSpec(env = process.env) {
  if (env.FREEBUFF_LIFECYCLE_TARBALL) return env.FREEBUFF_LIFECYCLE_TARBALL
  const version = env.FREEBUFF_LIFECYCLE_VERSION ?? FREEBUFF_VERSION
  return `${FREEBUFF_PACKAGE}@${version}`
}

export function installPrefix(env = process.env) {
  const stateDir = env.HERDR_PLUGIN_STATE_DIR
  if (!stateDir) {
    throw new Error('HERDR_PLUGIN_STATE_DIR is not set; run this as a herdr plugin action')
  }
  return join(stateDir, 'freebuff')
}

// npm --prefix without a package.json in the prefix installs into
// <prefix>/node_modules with executables in <prefix>/node_modules/.bin
// (verified live); a prefix with a package.json uses lib/node_modules and
// bin. Support both layouts.
export function installedPackageJsonPath(prefix) {
  const flat = join(prefix, 'node_modules', '@mbanucu', 'freebuff-lifecycle', 'package.json')
  if (existsSync(flat)) return flat
  return join(prefix, 'lib', 'node_modules', '@mbanucu', 'freebuff-lifecycle', 'package.json')
}

function binDir(prefix) {
  return existsSync(join(prefix, 'node_modules', '.bin'))
    ? join(prefix, 'node_modules', '.bin')
    : join(prefix, 'bin')
}

export function installedVersion(prefix, readFile = readFileSync) {
  try {
    const pkg = JSON.parse(readFile(installedPackageJsonPath(prefix), 'utf8'))
    return typeof pkg.version === 'string' ? pkg.version : null
  } catch {
    return null
  }
}

// Resolve the executable npm linked into <prefix>/bin from the package's
// own bin declaration, preferring a bin literally named "freebuff".
export function installedBinary(prefix, readFile = readFileSync) {
  try {
    const pkg = JSON.parse(readFile(installedPackageJsonPath(prefix), 'utf8'))
    const bin = pkg.bin
    const name = typeof bin === 'string'
      ? 'freebuff-lifecycle'
      : (bin && typeof bin === 'object'
          ? (Object.hasOwn(bin, 'freebuff') ? 'freebuff' : Object.keys(bin)[0])
          : null)
    if (name) return join(binDir(prefix), name)
  } catch {
    // Fall through to the conventional name.
  }
  return join(binDir(prefix), 'freebuff')
}

export function npmInstallArgs(prefix, spec) {
  return ['install', '--prefix', prefix, '--no-audit', '--no-fund', '--loglevel=error', spec]
}

function defaultRun(bin, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(bin, args, { env: opts.env ?? process.env, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        resolve({
          status: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? (error && error.code === 'ENOENT' ? `${bin}: not found` : '')),
        })
      })
  })
}

// A preinstalled binary (for example the NixOS module's nix-packaged
// lifecycle Freebuff, whose glibc-loader wrapper the raw npm binary
// cannot replace on NixOS) bypasses npm entirely when
// FREEBUFF_LIFECYCLE_BIN names it.
export function binaryOverride(env = process.env) {
  return env.FREEBUFF_LIFECYCLE_BIN || null
}

export async function installFreebuff(options = {}) {
  const env = options.env ?? process.env
  const run = options.run ?? defaultRun
  const log = options.log ?? ((line) => console.log(line))
  const override = binaryOverride(env)
  if (override) {
    log(`using preinstalled freebuff binary ${override} (FREEBUFF_LIFECYCLE_BIN), npm install skipped`)
    return { prefix: null, version: null, skipped: true, binary: override }
  }
  const prefix = installPrefix(env)
  const spec = installSpec(env)
  const wanted = env.FREEBUFF_LIFECYCLE_TARBALL
    ? null
    : (env.FREEBUFF_LIFECYCLE_VERSION ?? FREEBUFF_VERSION)
  const current = installedVersion(prefix, options.readFile)
  if (wanted && current === wanted && existsSync(installedBinary(prefix, options.readFile))) {
    log(`${FREEBUFF_PACKAGE}@${current} already installed in ${prefix}`)
    return { prefix, version: current, skipped: true }
  }
  mkdirSync(prefix, { recursive: true })
  log(`installing ${spec} into ${prefix} (plugin-owned prefix, global npm untouched)`)
  const result = await run(options.npmBin ?? env.NPM_BIN_PATH ?? 'npm',
    npmInstallArgs(prefix, spec), { env })
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim().split('\n').slice(-5).join('\n')
    throw new Error(`npm install of ${spec} failed (exit ${result.status})${detail ? `:\n${detail}` : ''}`)
  }
  const version = installedVersion(prefix, options.readFile)
  log(`installed ${FREEBUFF_PACKAGE}@${version ?? 'unknown'} in ${prefix}`)
  return { prefix, version, skipped: false }
}

export function socketAccepting(socketPath, connectFn = connect) {
  return new Promise((resolve) => {
    const socket = connectFn(socketPath)
    const done = (ok) => { socket.destroy(); resolve(ok) }
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export function consumerPidPath(stateDir) {
  return join(stateDir, 'consumer.pid')
}

export function consumerLogPath(stateDir) {
  return join(stateDir, 'consumer.log')
}

function readPid(pidPath) {
  try {
    const pid = Number.parseInt(readFileSync(pidPath, 'utf8').trim(), 10)
    return Number.isInteger(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

function processAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

// Guard against pid reuse before killing anything: on Linux the recorded
// pid must actually be a consumer.mjs process. Without /proc (macOS) we
// cannot check, so trust the pidfile.
function isConsumerProcess(pid) {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('consumer.mjs')
  } catch {
    return !existsSync('/proc')
  }
}

// Environment for the detached consumer. HERDR_SOCKET_PATH / HERDR_BIN_PATH
// are inherited when present (plain `freebuff` in a pane has them); without
// them the herdr CLI falls back to PATH and its default socket. The pane id
// of whoever happened to start the consumer must not leak into it: the
// consumer reports for the pane each hello names, not its own.
export function consumerEnv(env, stateDir) {
  const out = {
    ...env,
    HERDR_PLUGIN_STATE_DIR: stateDir,
    HERDR_BIN_PATH: env.HERDR_BIN_PATH ?? 'herdr',
  }
  delete out.HERDR_PANE_ID
  delete out.LD_PRELOAD
  return out
}

function defaultSpawnDetached({ nodeBin, consumerPath, socketPath, logPath, env }) {
  const logFd = openSync(logPath, 'a')
  try {
    const child = spawn(nodeBin, [consumerPath, socketPath], {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env,
    })
    child.unref()
    return child
  } finally {
    closeSync(logFd)
  }
}

async function waitForSocket(probe, socketPath, timeoutMs, sleepFn) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await probe(socketPath)) return true
    if (Date.now() >= deadline) return false
    await sleepFn(100)
  }
}

// Make sure a consumer is listening, spawning it detached (no pane) when
// it is not. The manifest consumer pane / start-consumer action remain as
// a manual fallback; nothing opens them automatically anymore. Inspect or
// stop the detached consumer via consumer.pid / consumer.log in the state
// dir: `kill $(cat <state dir>/consumer.pid)`, `tail <state dir>/consumer.log`.
// A later `freebuff` start respawns it.
export async function ensureConsumer(options = {}) {
  const env = options.env ?? process.env
  const log = options.log ?? ((line) => console.log(line))
  const socketPath = options.socketPath ?? defaultSocketPath(env)
  const probe = options.probe ?? ((path) => socketAccepting(path))
  const sleepFn = options.sleep ?? sleep
  const timeoutMs = options.timeoutMs ?? 10000
  if (await probe(socketPath)) {
    log(`consumer already listening on ${socketPath}`)
    return { socketPath, started: false }
  }
  let stateDir = options.stateDir
  if (!stateDir) {
    try {
      stateDir = pluginStateDir(env)
    } catch {
      stateDir = dirname(socketPath)
    }
  }
  mkdirSync(stateDir, { recursive: true })
  const pidPath = consumerPidPath(stateDir)
  const logPath = consumerLogPath(stateDir)
  const alive = options.processAlive ?? processAlive
  const isConsumer = options.isConsumerProcess ?? isConsumerProcess
  const kill = options.kill ?? ((pid, signal) => process.kill(pid, signal))

  // A recorded consumer that is alive but whose socket does not accept is
  // either still starting (give it a grace period) or wedged / orphaned
  // from its socket (replace it). A pidfile naming a dead or reused pid
  // is simply stale.
  const existingPid = readPid(pidPath)
  if (existingPid && alive(existingPid) && isConsumer(existingPid)) {
    if (await waitForSocket(probe, socketPath, options.startupGraceMs ?? 2000, sleepFn)) {
      log(`consumer already listening on ${socketPath} (pid ${existingPid})`)
      return { socketPath, started: false, pid: existingPid }
    }
    log(`consumer pid ${existingPid} is alive but not accepting on ${socketPath}; replacing it`)
    try { kill(existingPid, 'SIGTERM') } catch { /* already gone */ }
    await sleepFn(200)
    if (alive(existingPid)) {
      try { kill(existingPid, 'SIGKILL') } catch { /* already gone */ }
    }
  }
  rmSync(pidPath, { force: true })

  // Spawn lock: mkdir is atomic, so concurrent `freebuff` starts cannot
  // both spawn a consumer (the second would unlink the first's socket).
  // Whoever loses the race waits for the winner's socket instead.
  const lockDir = join(stateDir, 'consumer.spawn.lock')
  let locked = false
  for (let attempt = 0; attempt < 2 && !locked; attempt++) {
    try {
      mkdirSync(lockDir)
      locked = true
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      if (await waitForSocket(probe, socketPath, timeoutMs, sleepFn)) {
        log(`consumer already listening on ${socketPath}`)
        return { socketPath, started: false }
      }
      // No socket appeared: the lock is stale if it outlived the timeout.
      let stale = false
      try {
        stale = Date.now() - statSync(lockDir).mtimeMs > timeoutMs
      } catch {
        stale = true
      }
      if (!stale) break
      rmSync(lockDir, { recursive: true, force: true })
    }
  }
  if (!locked) {
    throw new Error(
      `another consumer spawn seems in progress (lock ${lockDir}) but ${socketPath} is not accepting`)
  }
  try {
    if (await probe(socketPath)) {
      log(`consumer already listening on ${socketPath}`)
      return { socketPath, started: false }
    }
    rmSync(socketPath, { force: true }) // stale socket file, nobody accepts
    const spawnDetached = options.spawnDetached ?? defaultSpawnDetached
    const child = spawnDetached({
      nodeBin: options.nodeBin ?? process.execPath,
      consumerPath: options.consumerPath
        ?? join(dirname(fileURLToPath(import.meta.url)), 'consumer.mjs'),
      socketPath,
      logPath,
      env: consumerEnv(env, stateDir),
    })
    const pid = child?.pid ?? null
    if (pid) writeFileSync(pidPath, `${pid}\n`)
    log(`starting detached consumer (pid ${pid ?? 'unknown'}, log ${logPath})`)
    if (await waitForSocket(probe, socketPath, timeoutMs, sleepFn)) {
      return { socketPath, started: true, pid, detached: true, pidPath, logPath }
    }
    if (pid) {
      try { kill(pid, 'SIGTERM') } catch { /* already gone */ }
      rmSync(pidPath, { force: true })
    }
    throw new Error(
      `consumer did not start listening on ${socketPath} within ${timeoutMs} ms (see ${logPath})`)
  } finally {
    rmSync(lockDir, { recursive: true, force: true })
  }
}

export function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`
}

// The command typed into the new pane. The pane id is only known after the
// split, so it is set here rather than via split --env; the socket path is
// passed both ways so the shell environment is complete for later commands.
export function launchCommand(binary, paneId) {
  return `FREEBUFF_LIFECYCLE_PANE_ID=${shellQuote(paneId)} exec ${shellQuote(binary)}`
}

export function parseSplitPaneId(stdout) {
  try {
    const parsed = JSON.parse(stdout)
    const paneId = parsed?.result?.pane?.pane_id
    return typeof paneId === 'string' && paneId ? paneId : null
  } catch {
    return null
  }
}

export async function launchFreebuff(options = {}) {
  const env = options.env ?? process.env
  const run = options.run ?? defaultRun
  const log = options.log ?? ((line) => console.log(line))
  const herdr = options.herdrBin ?? env.HERDR_BIN_PATH ?? 'herdr'

  const installed = await installFreebuff({ ...options, env, run, log })
  const binary = installed.binary ?? installedBinary(installed.prefix, options.readFile)
  const { socketPath } = await ensureConsumer({ ...options, env, run, log })

  const splitArgs = ['pane', 'split', '--direction', 'right', '--focus',
    '--env', `FREEBUFF_LIFECYCLE_SOCKET=${socketPath}`]
  if (env.HERDR_PANE_ID) splitArgs.push('--pane', env.HERDR_PANE_ID)
  const split = await run(herdr, splitArgs, { env })
  if (split.status !== 0) {
    throw new Error(`pane split failed (exit ${split.status}): ${(split.stderr || split.stdout).trim()}`)
  }
  const paneId = parseSplitPaneId(split.stdout)
  if (!paneId) {
    throw new Error(`could not read new pane id from split response: ${split.stdout.trim()}`)
  }
  const command = launchCommand(binary, paneId)
  const started = await run(herdr, ['pane', 'run', paneId, command], { env })
  if (started.status !== 0) {
    throw new Error(`starting freebuff in pane ${paneId} failed (exit ${started.status}): ${(started.stderr || started.stdout).trim()}`)
  }
  log(`freebuff launched in pane ${paneId} (socket ${socketPath})`)
  return { paneId, socketPath, binary }
}

// Where herdr puts this plugin's state when HERDR_PLUGIN_STATE_DIR is not
// injected (plain shell in a pane, outside plugin actions): the XDG state
// convention herdr follows, $XDG_STATE_HOME/herdr/plugins/<plugin id>.
export function pluginStateDir(env = process.env) {
  if (env.HERDR_PLUGIN_STATE_DIR) return env.HERDR_PLUGIN_STATE_DIR
  const stateHome = env.XDG_STATE_HOME
    || (env.HOME ? join(env.HOME, '.local', 'state') : null)
  if (!stateHome) throw new Error('neither HERDR_PLUGIN_STATE_DIR, XDG_STATE_HOME nor HOME is set')
  return join(stateHome, 'herdr', 'plugins', PLUGIN_ID)
}

export function consumerSocketPath(env = process.env) {
  return env.FREEBUFF_LIFECYCLE_SOCKET ?? join(pluginStateDir(env), 'lifecycle.sock')
}

function defaultSpawn(bin, args, env) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { env, stdio: 'inherit' })
    const forward = (signal) => () => child.kill(signal)
    const handlers = ['SIGINT', 'SIGTERM', 'SIGHUP'].map((signal) => {
      const handler = forward(signal)
      process.on(signal, handler)
      return [signal, handler]
    })
    child.on('error', (error) => {
      for (const [signal, handler] of handlers) process.off(signal, handler)
      console.error(`${bin}: ${error.message}`)
      resolve(1)
    })
    child.on('exit', (code, signal) => {
      for (const [sig, handler] of handlers) process.off(sig, handler)
      resolve(code ?? (signal ? 128 + 1 : 1))
    })
  })
}

// Plain `freebuff` command: run the lifecycle binary in the current pane.
// Inside herdr (HERDR_PANE_ID set) the consumer is ensured first and the
// socket + pane identity are wired into the child environment, giving the
// same reporting as the launch action without splitting a new pane.
// Outside herdr it is a strict passthrough: exec the binary with args.
export async function execFreebuff(args = [], options = {}) {
  const env = options.env ?? process.env
  const log = options.log ?? (() => {})
  const binary = binaryOverride(env)
    ?? installedBinary(join(pluginStateDir(env), 'freebuff'), options.readFile)
  const childEnv = { ...env }
  if (env.HERDR_PANE_ID) {
    const socketPath = consumerSocketPath(env)
    await ensureConsumer({ ...options, env, log, socketPath })
    childEnv.FREEBUFF_LIFECYCLE_SOCKET = socketPath
    childEnv.FREEBUFF_LIFECYCLE_PANE_ID = env.HERDR_PANE_ID
  }
  return (options.spawn ?? defaultSpawn)(binary, args, childEnv)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const action = process.argv[2]
  const run = action === 'install' ? () => installFreebuff()
    : action === 'launch' ? () => launchFreebuff()
    : action === 'exec'
      ? () => execFreebuff(process.argv[3] === '--' ? process.argv.slice(4) : process.argv.slice(3))
          .then((code) => { process.exitCode = code })
      : null
  if (!run) {
    console.error('usage: node actions.mjs install|launch|exec [--] [freebuff args...]')
    process.exit(2)
  }
  run().catch((error) => {
    console.error(error.message)
    process.exit(1)
  })
}

import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  FREEBUFF_PACKAGE,
  FREEBUFF_VERSION,
  consumerSocketPath,
  ensureConsumer,
  execFreebuff,
  installFreebuff,
  installPrefix,
  installSpec,
  installedBinary,
  launchCommand,
  launchFreebuff,
  npmInstallArgs,
  parseSplitPaneId,
} from '../actions.mjs'

function fakeStateDir() {
  return mkdtempSync(join(tmpdir(), 'fbplug-actions-'))
}

function writeInstalled(prefix, version, bin = { freebuff: 'index.js' }) {
  const dir = join(prefix, 'node_modules', '@mbanucu', 'freebuff-lifecycle')
  mkdirSync(dir, { recursive: true })
  mkdirSync(join(prefix, 'node_modules', '.bin'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: FREEBUFF_PACKAGE, version, bin }))
  writeFileSync(join(prefix, 'node_modules', '.bin', 'freebuff'), '#!/bin/sh\n')
}

test('install spec pins the paired version in one place', () => {
  assert.equal(installSpec({}), `${FREEBUFF_PACKAGE}@${FREEBUFF_VERSION}`)
  assert.equal(installSpec({ FREEBUFF_LIFECYCLE_VERSION: '9.9.9' }),
    `${FREEBUFF_PACKAGE}@9.9.9`)
  assert.equal(installSpec({ FREEBUFF_LIFECYCLE_TARBALL: '/tmp/x.tgz' }), '/tmp/x.tgz')
})

test('install uses a plugin-owned prefix and never global npm', async () => {
  const stateDir = fakeStateDir()
  const calls = []
  const run = async (bin, args) => {
    calls.push([bin, args])
    writeInstalled(join(stateDir, 'freebuff'), FREEBUFF_VERSION)
    return { status: 0, stdout: '', stderr: '' }
  }
  const result = await installFreebuff({
    env: { HERDR_PLUGIN_STATE_DIR: stateDir }, run, log: () => {},
  })
  assert.equal(result.skipped, false)
  assert.equal(result.version, FREEBUFF_VERSION)
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], 'npm')
  assert.deepEqual(calls[0][1],
    npmInstallArgs(join(stateDir, 'freebuff'), `${FREEBUFF_PACKAGE}@${FREEBUFF_VERSION}`))
  assert.ok(!calls[0][1].includes('-g') && !calls[0][1].includes('--global'))
})

test('install is idempotent when the pinned version is present', async () => {
  const stateDir = fakeStateDir()
  writeInstalled(join(stateDir, 'freebuff'), FREEBUFF_VERSION)
  let called = false
  const result = await installFreebuff({
    env: { HERDR_PLUGIN_STATE_DIR: stateDir },
    run: async () => { called = true; return { status: 0, stdout: '', stderr: '' } },
    log: () => {},
  })
  assert.equal(result.skipped, true)
  assert.equal(called, false)
})

test('install failure is reported with npm output', async () => {
  const stateDir = fakeStateDir()
  await assert.rejects(
    installFreebuff({
      env: { HERDR_PLUGIN_STATE_DIR: stateDir },
      run: async () => ({ status: 1, stdout: '', stderr: 'npm error 404 not found' }),
      log: () => {},
    }),
    /npm install of .* failed \(exit 1\):\nnpm error 404/,
  )
})

test('install without plugin state dir fails clearly', async () => {
  assert.throws(() => installPrefix({}), /HERDR_PLUGIN_STATE_DIR/)
})

test('installed binary resolves from the package bin declaration', () => {
  const stateDir = fakeStateDir()
  const prefix = join(stateDir, 'freebuff')
  writeInstalled(prefix, FREEBUFF_VERSION, { 'freebuff-lifecycle': 'index.js' })
  assert.equal(installedBinary(prefix), join(prefix, 'node_modules', '.bin', 'freebuff-lifecycle'))
})

test('ensureConsumer does nothing when the socket already accepts', async () => {
  let called = false
  const result = await ensureConsumer({
    env: {}, socketPath: '/tmp/x.sock', probe: async () => true,
    run: async () => { called = true; return { status: 0, stdout: '', stderr: '' } },
    log: () => {},
  })
  assert.deepEqual(result, { socketPath: '/tmp/x.sock', started: false })
  assert.equal(called, false)
})

test('ensureConsumer opens the consumer pane and waits for the socket', async () => {
  const calls = []
  let probes = 0
  const result = await ensureConsumer({
    env: { HERDR_BIN_PATH: '/bin/herdr' }, socketPath: '/tmp/x.sock',
    probe: async () => ++probes >= 3,
    run: async (bin, args) => { calls.push([bin, args]); return { status: 0, stdout: '{}', stderr: '' } },
    sleep: async () => {}, log: () => {},
  })
  assert.equal(result.started, true)
  assert.deepEqual(calls, [['/bin/herdr',
    ['plugin', 'pane', 'open', '--plugin', 'mbanucu.freebuff-lifecycle', '--entrypoint', 'consumer']]])
})

test('launch command wires pane identity and execs the binary', () => {
  assert.equal(launchCommand('/state/freebuff/bin/freebuff', 'w1:p2'),
    "FREEBUFF_LIFECYCLE_PANE_ID='w1:p2' exec '/state/freebuff/bin/freebuff'")
  assert.equal(parseSplitPaneId('{"result":{"pane":{"pane_id":"w1:p2"}}}'), 'w1:p2')
  assert.equal(parseSplitPaneId('not json'), null)
})

test('launch installs, ensures consumer, splits, and runs with env', async () => {
  const stateDir = fakeStateDir()
  writeInstalled(join(stateDir, 'freebuff'), FREEBUFF_VERSION)
  const calls = []
  const run = async (bin, args) => {
    calls.push([bin, args])
    if (args[0] === 'pane' && args[1] === 'split') {
      return { status: 0, stdout: '{"result":{"pane":{"pane_id":"w1:p9"}}}', stderr: '' }
    }
    return { status: 0, stdout: '{}', stderr: '' }
  }
  const result = await launchFreebuff({
    env: { HERDR_PLUGIN_STATE_DIR: stateDir, HERDR_BIN_PATH: '/bin/herdr', HERDR_PANE_ID: 'w1:p1' },
    run, probe: async () => true, log: () => {},
  })
  assert.equal(result.paneId, 'w1:p9')
  const split = calls.find(([, args]) => args[1] === 'split')
  assert.ok(split[1].includes(`FREEBUFF_LIFECYCLE_SOCKET=${join(stateDir, 'lifecycle.sock')}`))
  assert.ok(split[1].includes('--pane') && split[1].includes('w1:p1'))
  const started = calls.find(([, args]) => args[1] === 'run')
  assert.deepEqual(started[1], ['pane', 'run', 'w1:p9',
    `FREEBUFF_LIFECYCLE_PANE_ID='w1:p9' exec '${join(stateDir, 'freebuff', 'node_modules', '.bin', 'freebuff')}'`])
})

test('binary override skips npm install entirely', async () => {
  let called = false
  const result = await installFreebuff({
    env: { FREEBUFF_LIFECYCLE_BIN: '/nix/store/x/bin/freebuff-lifecycle' },
    run: async () => { called = true; return { status: 0, stdout: '', stderr: '' } },
    log: () => {},
  })
  assert.equal(called, false)
  assert.equal(result.skipped, true)
  assert.equal(result.binary, '/nix/store/x/bin/freebuff-lifecycle')
})

test('launch with binary override runs it without npm or state dir install', async () => {
  const stateDir = fakeStateDir()
  const calls = []
  const run = async (bin, args) => {
    calls.push([bin, args])
    if (args[0] === 'pane' && args[1] === 'split') {
      return { status: 0, stdout: '{"result":{"pane":{"pane_id":"w1:p7"}}}', stderr: '' }
    }
    return { status: 0, stdout: '{}', stderr: '' }
  }
  const result = await launchFreebuff({
    env: {
      HERDR_PLUGIN_STATE_DIR: stateDir, HERDR_BIN_PATH: '/bin/herdr',
      FREEBUFF_LIFECYCLE_BIN: '/nix/store/x/bin/freebuff-lifecycle',
    },
    run, probe: async () => true, log: () => {},
  })
  assert.equal(result.binary, '/nix/store/x/bin/freebuff-lifecycle')
  assert.ok(!calls.some(([bin]) => bin === 'npm'))
  const started = calls.find(([, args]) => args[1] === 'run')
  assert.deepEqual(started[1], ['pane', 'run', 'w1:p7',
    "FREEBUFF_LIFECYCLE_PANE_ID='w1:p7' exec '/nix/store/x/bin/freebuff-lifecycle'"])
})

test('consumer socket path follows herdr state conventions', () => {
  assert.equal(consumerSocketPath({ HERDR_PLUGIN_STATE_DIR: '/state' }),
    join('/state', 'lifecycle.sock'))
  assert.equal(consumerSocketPath({ XDG_STATE_HOME: '/xdg' }),
    join('/xdg', 'herdr', 'plugins', 'mbanucu.freebuff-lifecycle', 'lifecycle.sock'))
  assert.equal(consumerSocketPath({ HOME: '/home/michi' }),
    '/home/michi/.local/state/herdr/plugins/mbanucu.freebuff-lifecycle/lifecycle.sock')
  assert.equal(consumerSocketPath({ FREEBUFF_LIFECYCLE_SOCKET: '/tmp/s.sock', HOME: '/h' }),
    '/tmp/s.sock')
})

test('exec outside herdr is a plain passthrough with args', async () => {
  const calls = []
  const code = await execFreebuff(['--version'], {
    env: { HOME: '/home/michi', FREEBUFF_LIFECYCLE_BIN: '/nix/bin/freebuff-lifecycle' },
    spawn: async (bin, args, env) => { calls.push([bin, args, env]); return 0 },
    probe: async () => { throw new Error('must not probe outside herdr') },
  })
  assert.equal(code, 0)
  assert.equal(calls[0][0], '/nix/bin/freebuff-lifecycle')
  assert.deepEqual(calls[0][1], ['--version'])
  assert.equal(calls[0][2].FREEBUFF_LIFECYCLE_SOCKET, undefined)
})

test('exec inside a herdr pane ensures consumer and wires socket + pane id', async () => {
  const calls = []
  const code = await execFreebuff(['--continue', 'abc'], {
    env: {
      HOME: '/home/michi', HERDR_PANE_ID: 'w4:p9', HERDR_BIN_PATH: '/bin/herdr',
      FREEBUFF_LIFECYCLE_BIN: '/nix/bin/freebuff-lifecycle',
    },
    probe: async () => true,
    run: async () => { throw new Error('consumer already up; must not open pane') },
    spawn: async (bin, args, env) => { calls.push([bin, args, env]); return 3 },
  })
  assert.equal(code, 3)
  assert.deepEqual(calls[0][1], ['--continue', 'abc'])
  assert.equal(calls[0][2].FREEBUFF_LIFECYCLE_SOCKET,
    '/home/michi/.local/state/herdr/plugins/mbanucu.freebuff-lifecycle/lifecycle.sock')
  assert.equal(calls[0][2].FREEBUFF_LIFECYCLE_PANE_ID, 'w4:p9')
})

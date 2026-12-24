import { test } from 'node:test'
import assert from 'node:assert/strict'
import { connect } from 'node:net'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTranslator, createConsumerServer } from '../consumer.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function recorder() {
  const calls = []
  return { calls, exec: (bin, args, opts) => calls.push({ bin, args, env: opts.env }) }
}

test('every event maps to the in-process adapter argv', async () => {
  const { calls, exec } = recorder()
  const t = createTranslator({ paneId: 'wG:p1', bin: '/fake/herdr', exec, coalesceMs: 1, seqSeed: 0 })
  const events = [
    { type: 'session_started', seq: 1, ts: 1, sessionId: 'sess-1', cwd: '/tmp' },
    { type: 'session_ready', seq: 2, ts: 2, sessionId: 'sess-1' },
    { type: 'state_changed', seq: 3, ts: 3, state: 'working' },
    { type: 'prompt_accepted', seq: 4, ts: 4, turnId: 't1' },
    { type: 'turn_started', seq: 5, ts: 5, turnId: 't1' },
    { type: 'turn_blocked', seq: 6, ts: 6, turnId: 't1', kind: 'question' },
    { type: 'turn_resumed', seq: 7, ts: 7, turnId: 't1' },
    { type: 'turn_completed', seq: 8, ts: 8, turnId: 't1', outcome: 'done' },
    { type: 'session_ended', seq: 9, ts: 9, sessionId: 'sess-1' },
  ]
  for (const e of events) t.handleEvent(e)
  await sleep(20)
  assert.deepEqual(calls.map((c) => c.args), [
    ['pane', 'report-agent-session', 'wG:p1', '--source', 'freebuff', '--agent', 'freebuff',
      '--seq', '1', '--agent-session-id', 'sess-1', '--', 'freebuff', '--continue', 'sess-1',
      '--cwd', '/tmp'],
    ['pane', 'report-turn-event', 'wG:p1', '--source', 'freebuff', '--agent', 'freebuff',
      '--event', 'session_ready', '--seq', '2'],
    ['pane', 'report-agent', 'wG:p1', '--source', 'freebuff', '--agent', 'freebuff',
      '--state', 'working', '--seq', '3'],
    ['pane', 'report-turn-event', 'wG:p1', '--source', 'freebuff', '--agent', 'freebuff',
      '--event', 'prompt_accepted', '--turn-id', 't1', '--seq', '4'],
    ['pane', 'report-turn-event', 'wG:p1', '--source', 'freebuff', '--agent', 'freebuff',
      '--event', 'turn_started', '--turn-id', 't1', '--seq', '5'],
    ['pane', 'report-turn-event', 'wG:p1', '--source', 'freebuff', '--agent', 'freebuff',
      '--event', 'turn_blocked', '--turn-id', 't1', '--kind', 'question', '--seq', '6'],
    ['pane', 'report-turn-event', 'wG:p1', '--source', 'freebuff', '--agent', 'freebuff',
      '--event', 'turn_resumed', '--turn-id', 't1', '--seq', '7'],
    ['pane', 'report-turn-event', 'wG:p1', '--source', 'freebuff', '--agent', 'freebuff',
      '--event', 'turn_completed', '--turn-id', 't1', '--outcome', 'done', '--seq', '8'],
    ['pane', 'release-agent', 'wG:p1', '--source', 'freebuff', '--agent', 'freebuff', '--seq', '9'],
  ])
  assert.ok(calls.every((c) => c.bin === '/fake/herdr'))
})

test('duplicate turn_completed is suppressed, seq stays monotonic', () => {
  const { calls, exec } = recorder()
  const t = createTranslator({ paneId: 'w1:p1', exec, seqSeed: 0 })
  t.handleEvent({ type: 'turn_completed', seq: 5, turnId: 't1', outcome: 'done' })
  t.handleEvent({ type: 'turn_completed', seq: 6, turnId: 't1', outcome: 'done' })
  t.handleEvent({ type: 'turn_completed', seq: 2, turnId: 't2', outcome: 'error' })
  assert.equal(calls.length, 2)
  assert.equal(calls[1].args.at(-1), '6') // bumped above previous seq 5
})

test('rapid state reports coalesce to the latest', async () => {
  const { calls, exec } = recorder()
  const t = createTranslator({ paneId: 'w1:p1', exec, coalesceMs: 5, seqSeed: 0 })
  t.handleEvent({ type: 'state_changed', seq: 1, state: 'working' })
  t.handleEvent({ type: 'state_changed', seq: 2, state: 'blocked' })
  t.handleEvent({ type: 'state_changed', seq: 3, state: 'idle' })
  await sleep(30)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].args.slice(-3), ['idle', '--seq', '3'])
})

test('LD_PRELOAD is scrubbed and invalid session ids get no resume argv', () => {
  const { calls, exec } = recorder()
  const t = createTranslator({ paneId: 'w1:p1', exec, env: { LD_PRELOAD: '/musl.so', PATH: '/bin' } })
  t.handleEvent({ type: 'session_started', seq: 1, sessionId: '../evil; rm -rf /', cwd: '/' })
  assert.equal(calls[0].env.LD_PRELOAD, undefined)
  assert.equal(calls[0].env.PATH, '/bin')
  assert.ok(!calls[0].args.includes('--continue'))
})

test('session_started forwards cwd, model, and the lifecycle env wrapper', () => {
  const { calls, exec } = recorder()
  const t = createTranslator({
    paneId: 'w1:p1',
    exec,
    seqSeed: 0,
    socketPath: '/state/herdr/plugins/mbanucu.freebuff-lifecycle/lifecycle.sock',
  })
  t.handleEvent({
    type: 'session_started',
    seq: 1,
    ts: 1,
    sessionId: '2026-12-24T19-17-26.360Z',
    cwd: '/work/freebuff-17',
    model: 'm-9a7e098cc1',
  })
  assert.deepEqual(calls[0].args, [
    'pane', 'report-agent-session', 'w1:p1', '--source', 'freebuff', '--agent', 'freebuff',
    '--seq', '1', '--agent-session-id', '2026-12-24T19-17-26.360Z', '--',
    'env',
    'FREEBUFF_LIFECYCLE_SOCKET=/state/herdr/plugins/mbanucu.freebuff-lifecycle/lifecycle.sock',
    'FREEBUFF_LIFECYCLE_PANE_ID=w1:p1',
    'freebuff', '--continue', '2026-12-24T19-17-26.360Z',
    '--cwd', '/work/freebuff-17', '--model', 'm-9a7e098cc1',
  ])
})

test('unsafe cwd or model values are dropped without losing the resume command', () => {
  const { calls, exec } = recorder()
  const t = createTranslator({ paneId: 'w1:p1', exec, seqSeed: 0 })
  t.handleEvent({
    type: 'session_started',
    seq: 1,
    ts: 1,
    sessionId: 's1',
    cwd: "/work/it's broken",
    model: "evil'model",
  })
  const argv = calls[0].args.slice(calls[0].args.indexOf('--') + 1)
  assert.deepEqual(argv, ['freebuff', '--continue', 's1'])
})

test('legacy session_started events without model keep a valid resume argv', () => {
  const { calls, exec } = recorder()
  const t = createTranslator({ paneId: 'w1:p1', exec, seqSeed: 0 })
  t.handleEvent({ type: 'session_started', seq: 1, ts: 1, sessionId: 's1', cwd: '/work' })
  const argv = calls[0].args.slice(calls[0].args.indexOf('--') + 1)
  assert.deepEqual(argv, ['freebuff', '--continue', 's1', '--cwd', '/work'])
})

test('herdr failure never propagates', () => {
  const t = createTranslator({
    paneId: 'w1:p1',
    exec: () => { throw new Error('herdr down') },
  })
  t.handleEvent({ type: 'session_started', seq: 1, sessionId: 's1', cwd: '/' })
  t.handleEvent({ type: 'session_ended', seq: 2, sessionId: 's1' })
  t.close() // must not throw
})

async function withServer(options, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'fb-lifecycle-'))
  const socketPath = join(dir, 'lifecycle.sock')
  const server = createConsumerServer(options)
  await new Promise((r) => server.listen(socketPath, r))
  try {
    await fn(socketPath)
  } finally {
    server.close()
  }
}

function sendLines(socketPath, lines, { end = true } = {}) {
  return new Promise((resolve) => {
    const socket = connect(socketPath, () => {
      socket.write(lines.join('\n') + '\n')
      if (end) socket.end()
    })
    socket.on('close', resolve)
    socket.on('error', resolve)
    if (!end) setTimeout(() => { socket.end(); resolve() }, 50)
  })
}

test('two concurrent streams map to their hello panes; malformed lines ignored', async () => {
  const { calls, exec } = recorder()
  await withServer({ exec, coalesceMs: 1, seqSeed: 0 }, async (socketPath) => {
    await Promise.all([
      sendLines(socketPath, [
        '{"type":"lifecycle_hello","version":1,"context":{"paneId":"wA:p1"},"pid":111,"cwd":"/a"}',
        'this is not json',
        '{"type":"session_started","seq":1,"sessionId":"sA","cwd":"/a"}',
        '{"type":"state_changed","seq":2,"state":"working"}',
        '{"type":"session_ended","seq":3,"sessionId":"sA"}',
      ]),
      sendLines(socketPath, [
        '{"type":"lifecycle_hello","version":1,"context":{"paneId":"wB:p2"},"pid":222,"cwd":"/b"}',
        '{"type":"session_started","seq":1,"sessionId":"sB","cwd":"/b"}',
        '{"broken":',
        '{"type":"turn_completed","seq":2,"turnId":"t9","outcome":"done"}',
      ]),
    ])
    await sleep(30)
    const panes = calls.map((c) => c.args[2])
    assert.ok(panes.includes('wA:p1') && panes.includes('wB:p2'))
    // Stream B disconnected mid-session: agent released for wB:p2.
    const releases = calls.filter((c) => c.args[1] === 'release-agent').map((c) => c.args[2])
    assert.deepEqual(releases.sort(), ['wA:p1', 'wB:p2'])
  })
})

test('stream without a valid hello is rejected without any herdr call', async () => {
  const { calls, exec } = recorder()
  await withServer({ exec }, async (socketPath) => {
    await sendLines(socketPath, ['{"type":"session_started","seq":1,"sessionId":"s"}'])
    await sleep(20)
    assert.equal(calls.length, 0)
  })
})

test('fake herdr executable receives argv and a scrubbed environment', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fb-fake-herdr-'))
  const log = join(dir, 'argv.log')
  const fake = join(dir, 'herdr')
  writeFileSync(fake, `#!/bin/sh\nprintf '%s|%s\\n' "$*" "\${LD_PRELOAD:-unset}" >> ${log}\nexit 1\n`)
  chmodSync(fake, 0o755)
  process.env.LD_PRELOAD = '/musl/libucontext.so.1'
  try {
    await withServer({ bin: fake, coalesceMs: 1, seqSeed: 0 }, async (socketPath) => {
      await new Promise((resolve) => {
        const socket = connect(socketPath, async () => {
          socket.write([
            '{"type":"lifecycle_hello","version":1,"context":{"paneId":"wZ:p9"},"pid":999,"cwd":"/"}',
            '{"type":"session_started","seq":1,"sessionId":"s1","cwd":"/"}',
            '{"type":"state_changed","seq":2,"state":"blocked"}',
          ].join('\n') + '\n')
          // Let the coalesced state report fire before the stream ends.
          await sleep(50)
          socket.end('{"type":"session_ended","seq":3,"sessionId":"s1"}\n')
        })
        socket.on('close', resolve)
        socket.on('error', resolve)
      })
      await sleep(100)
    })
  } finally {
    delete process.env.LD_PRELOAD
  }
  assert.ok(existsSync(log))
  const lines = readFileSync(log, 'utf8').trim().split('\n')
  assert.equal(lines.length, 3)
  assert.ok(lines.every((l) => l.endsWith('|unset')), lines.join('\n'))
  // herdr calls are spawned concurrently, so their log order is not fixed.
  assert.ok(lines.some((l) => /report-agent-session wZ:p9 .* -- freebuff --continue s1/.test(l)), lines.join('\n'))
  assert.ok(lines.some((l) => /report-agent wZ:p9 .* --state blocked/.test(l)), lines.join('\n'))
  assert.ok(lines.some((l) => /release-agent wZ:p9/.test(l)), lines.join('\n'))
})

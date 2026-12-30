import { test } from 'node:test'
import assert from 'node:assert/strict'
import { connect } from 'node:net'
import { createHash } from 'node:crypto'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createTranslator,
  createConsumerServer,
  defaultRecoveryDir,
  recoveryKindForEvent,
  recoverySignalPath,
} from '../consumer.mjs'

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

const fixture = JSON.parse(readFileSync(new URL('./fixtures/lifecycle-v2.golden.json', import.meta.url), 'utf8'))

test('v2 golden fixture matches contract revision and checksum', () => {
  assert.equal(fixture.schema_version, 2)
  assert.ok(fixture.fixture_revision >= 7)
  const { checksum, ...body } = fixture
  const digest = createHash('sha256').update(JSON.stringify(body)).digest('hex')
  assert.equal(checksum, `sha256:${digest}`)
  assert.equal(checksum, 'sha256:a72941d090b748aac7cd9751533f4d594bd0cb5ef6416a530dae865c2d053740')
})

test('every v2 golden sequence replays to monotonic herdr reports with duplicate suppression', () => {
  const validStates = ['idle', 'working', 'blocked']
  for (const [name, sequence] of Object.entries(fixture.sequences)) {
    const { calls, exec } = recorder()
    const t = createTranslator({
      paneId: 'wG:p1', exec, seqSeed: 0, v2: true, cwd: '/repo',
      socketPath: '/state/lifecycle.sock', coalesceMs: 1, recovery: true,
    })
    for (const event of sequence.events) {
      assert.doesNotThrow(() => t.handleEvent(event), name)
    }
    const reporting = calls.filter((c) => c.args.includes('--seq'))
    const recovery = calls.filter((c) => !c.args.includes('--seq'))
    const seqs = reporting.map((c) => Number(c.args[c.args.indexOf('--seq') + 1]))
    assert.ok(seqs.length > 0, name)
    for (let i = 1; i < seqs.length; i++) {
      assert.ok(Number.isFinite(seqs[i]) && seqs[i] > seqs[i - 1], `${name}: seq ${seqs.join(',')}`)
    }
    for (const c of reporting) {
      if (c.args[1] !== 'report-agent') continue
      const state = c.args[c.args.indexOf('--state') + 1]
      assert.ok(validStates.includes(state), `${name}: invalid state ${state}`)
    }
    const expectedRecovery = sequence.events.filter(
      (e) => e.type === 'hours_paywall'
    ).length
    assert.equal(recovery.length, expectedRecovery, `${name}: recovery calls`)
    for (const c of recovery) {
      assert.deepEqual(c.args, ['agent', 'send-keys', 'wG:p1', 'enter'], name)
    }
    const last = calls.at(-1)
    assert.equal(last.args[1], 'release-agent', name)
    assert.equal(last.args[2], 'wG:p1', name)

    const completed = sequence.events.filter((e) => e.type === 'turn_completed')
    const before = reporting.filter((c) => c.args.includes('turn_completed')).length
    assert.equal(before, completed.length, `${name}: one report per turn_completed`)
    if (completed.length > 0) {
      const dup = completed[0]
      t.handleEvent({ ...dup, seq: sequence.events.at(-1).seq + 1 })
      const after = calls.filter((c) => c.args.includes('turn_completed')).length
      assert.equal(after, before, `${name}: duplicate turn_completed suppressed`)
    }
    t.close()
  }
})

test('v2 snapshot reconnect reports session and state, ignores covered events, applies tail', async () => {
  const sequence = fixture.sequences.queueing
  const snapshotSeq = 6
  const snapshotState = 'working'
  const snapshot = { type: 'lifecycle_snapshot', schema_version: 2, seq: snapshotSeq,
    sessionId: 's-golden', state: snapshotState }
  const covered = sequence.events.filter((e) => e.seq <= snapshotSeq)
  const tail = sequence.events.filter((e) => e.seq > snapshotSeq)
  const { calls, exec } = recorder()
  await withServer({ exec, coalesceMs: 1, seqSeed: 0 }, async (socketPath) => {
    await sendLines(socketPath, [
      '{"type":"lifecycle_hello","version":1,"supported_versions":[1,2],"context":{"paneId":"wR:p1"},"pid":7,"cwd":"/repo"}',
      JSON.stringify(snapshot),
      ...covered.map((e) => JSON.stringify(e)),
      ...tail.map((e) => JSON.stringify(e)),
    ])
    await sleep(30)
  })
  const sessions = calls.filter((c) => c.args[1] === 'report-agent-session')
  assert.equal(sessions.length, 1)
  assert.ok(sessions[0].args.includes('s-golden'))
  const argv = sessions[0].args.slice(sessions[0].args.indexOf('--') + 1)
  assert.deepEqual(argv, ['freebuff', '--continue', 's-golden', '--cwd', '/repo'])
  assert.ok(!sessions[0].args.includes('--model'))
  const states = calls.filter((c) => c.args[1] === 'report-agent')
    .map((c) => c.args[c.args.indexOf('--state') + 1])
  assert.ok(states.includes(snapshotState), states.join(','))
  assert.equal(states.at(-1), 'idle')
  const turnEvents = calls.filter((c) => c.args[1] === 'report-turn-event')
  assert.ok(!turnEvents.some((c) => c.args.includes('session_ready')))
  assert.ok(!turnEvents.some((c) =>
    c.args.includes('prompt_accepted') && c.args.includes('t-1')))
  assert.deepEqual(turnEvents.map((c) =>
    [c.args[c.args.indexOf('--event') + 1], c.args[c.args.indexOf('--turn-id') + 1] || null]),
  [
    ['prompt_accepted', 't-2'],
    ['turn_completed', 't-1'],
    ['turn_started', 't-2'],
    ['turn_completed', 't-2'],
  ])
  assert.equal(calls.at(-1).args[1], 'release-agent')
})

test('v2 snapshot model is passed to report-agent-session on connect and reconnect', async () => {
  const { calls, exec } = recorder()
  await withServer({ exec, coalesceMs: 1, seqSeed: 0 }, async (socketPath) => {
    const hello = '{"type":"lifecycle_hello","version":1,"supported_versions":[1,2],"context":{"paneId":"wM:p1"},"pid":9,"cwd":"/repo"}'
    await sendLines(socketPath, [
      hello,
      JSON.stringify({ type: 'lifecycle_snapshot', schema_version: 2, seq: 6,
        sessionId: 's-golden', state: 'working', model: 'm-9a7e098cc1' }),
    ])
    await sleep(20)
    await sendLines(socketPath, [
      hello,
      JSON.stringify({ type: 'lifecycle_snapshot', schema_version: 2, seq: 8,
        sessionId: 's-golden', state: 'idle', model: 'm-9a7e098cc1' }),
    ])
    await sleep(20)
  })
  const sessions = calls.filter((c) => c.args[1] === 'report-agent-session')
  assert.equal(sessions.length, 2)
  for (const s of sessions) {
    const argv = s.args.slice(s.args.indexOf('--') + 1)
    assert.deepEqual(argv, ['freebuff', '--continue', 's-golden', '--cwd', '/repo',
      '--model', 'm-9a7e098cc1'])
  }
})

test('v2 snapshot without a model or with an invalid model omits --model', () => {
  for (const model of [undefined, null, 42, '', { id: 'm-1' }]) {
    const { calls, exec } = recorder()
    const t = createTranslator({ paneId: 'w2:p1', exec, seqSeed: 0, v2: true,
      cwd: '/repo', coalesceMs: 1 })
    const snapshot = { type: 'lifecycle_snapshot', schema_version: 2, seq: 1,
      sessionId: 's1', state: 'working' }
    if (model !== undefined) snapshot.model = model
    t.handleEvent(snapshot)
    const sessions = calls.filter((c) => c.args[1] === 'report-agent-session')
    assert.equal(sessions.length, 1, String(model))
    const argv = sessions[0].args.slice(sessions[0].args.indexOf('--') + 1)
    assert.deepEqual(argv, ['freebuff', '--continue', 's1', '--cwd', '/repo'], String(model))
    assert.ok(!sessions[0].args.includes('--model'), String(model))
  }
})

test('v2 disconnect releases the agent and a reconnect snapshot resumes at seq + 1', async () => {
  const sequence = fixture.sequences.queueing
  const { calls, exec } = recorder()
  await withServer({ exec, coalesceMs: 1, seqSeed: 0 }, async (socketPath) => {
    const hello = '{"type":"lifecycle_hello","version":1,"supported_versions":[1,2],"context":{"paneId":"wS:p1"},"pid":8,"cwd":"/repo"}'
    await sendLines(socketPath, [
      hello,
      JSON.stringify({ type: 'lifecycle_snapshot', schema_version: 2, seq: 6,
        sessionId: 's-golden', state: 'working' }),
      JSON.stringify(sequence.events[6]),
    ])
    await sleep(20)
    const releasesAfterDrop = calls.filter((c) => c.args[1] === 'release-agent').length
    assert.equal(releasesAfterDrop, 1)
    await sendLines(socketPath, [
      hello,
      JSON.stringify({ type: 'lifecycle_snapshot', schema_version: 2, seq: 8,
        sessionId: 's-golden', state: 'idle' }),
      JSON.stringify(sequence.events[6]), // covered, ignored
      JSON.stringify(sequence.events[7]), // covered, ignored
      JSON.stringify(sequence.events[8]), // tail: turn_completed t-1
    ])
    await sleep(20)
  })
  const sessions = calls.filter((c) => c.args[1] === 'report-agent-session')
  assert.equal(sessions.length, 2)
  const completed = calls.filter((c) => c.args[1] === 'report-turn-event' &&
    c.args.includes('turn_completed'))
  assert.equal(completed.length, 1)
  assert.ok(completed[0].args.includes('t-1'))
})

const v2Snapshot = (seq, sessionId = 's1', state = null) => ({
  type: 'lifecycle_snapshot', schema_version: 2, seq, sessionId, state,
})
const v2Event = (type, seq, sessionId, extra = {}) => ({
  schema_version: 2, seq, sessionId, type, ...extra,
})

test('v2 snapshot seq must be a safe integer >= 1 and fractional seqs are ignored', () => {
  const { calls, exec } = recorder()
  const t = createTranslator({ paneId: 'w2:p1', exec, seqSeed: 0, v2: true, coalesceMs: 1 })
  t.handleEvent(v2Snapshot(0))
  t.handleEvent(v2Snapshot(1.5))
  t.handleEvent(v2Snapshot(Number.NaN))
  t.handleEvent(v2Snapshot(1))
  assert.equal(calls.filter((c) => c.args[1] === 'report-agent-session').length, 1)
  calls.length = 0
  t.handleEvent(v2Event('prompt_accepted', 1.5, 's1', { turnId: 't-frac' }))
  t.handleEvent(v2Event('turn_started', 2, 's1', { turnId: 't-1' }))
  assert.deepEqual(calls.map((c) => [c.args[c.args.indexOf('--event') + 1], c.args.at(-1)]),
    [['turn_started', '2']])
})

test('v2 forward-gap seq is ignored without advancing coveredSeq', () => {
  const { calls, exec } = recorder()
  const t = createTranslator({ paneId: 'w2:p1', exec, seqSeed: 0, v2: true, coalesceMs: 1 })
  t.handleEvent(v2Snapshot(1))
  calls.length = 0
  t.handleEvent(v2Event('prompt_accepted', 3, 's1', { turnId: 't-gap' }))
  t.handleEvent(v2Event('prompt_accepted', 2, 's1', { turnId: 't-1' }))
  assert.deepEqual(calls.map((c) => [c.args[c.args.indexOf('--turn-id') + 1], c.args.at(-1)]),
    [['t-1', '2']])
})

test('v2 duplicate and out-of-order seqs are ignored', () => {
  const { calls, exec } = recorder()
  const t = createTranslator({ paneId: 'w2:p1', exec, seqSeed: 0, v2: true, coalesceMs: 1 })
  t.handleEvent(v2Snapshot(1))
  calls.length = 0
  t.handleEvent(v2Event('prompt_accepted', 2, 's1', { turnId: 't-1' }))
  t.handleEvent(v2Event('prompt_accepted', 2, 's1', { turnId: 't-dup' }))
  t.handleEvent(v2Event('turn_started', 1, 's1', { turnId: 't-old' }))
  t.handleEvent(v2Event('turn_started', 3, 's1', { turnId: 't-1' }))
  assert.deepEqual(calls.map((c) => [c.args[c.args.indexOf('--event') + 1],
    c.args[c.args.indexOf('--turn-id') + 1], c.args.at(-1)]), [
    ['prompt_accepted', 't-1', '2'],
    ['turn_started', 't-1', '3'],
  ])
})

test('v2 events reject missing, invalid, and unestablished session ids', () => {
  const { calls, exec } = recorder()
  const t = createTranslator({ paneId: 'w2:p1', exec, seqSeed: 0, v2: true, coalesceMs: 1 })
  // No snapshot or session_started yet: a valid sessionId is still rejected.
  t.handleEvent(v2Event('prompt_accepted', 1, 's1', { turnId: 't-early' }))
  assert.equal(calls.length, 0)
  t.handleEvent(v2Snapshot(1))
  calls.length = 0
  t.handleEvent(v2Event('prompt_accepted', 2, undefined, { turnId: 't-missing' }))
  t.handleEvent(v2Event('prompt_accepted', 3, '../bad', { turnId: 't-invalid' }))
  t.handleEvent(v2Event('session_started', 2, '', { cwd: '/repo' }))
  // Rejected events did not advance coveredSeq, so seq 2 with a valid id applies.
  t.handleEvent(v2Event('prompt_accepted', 2, 's1', { turnId: 't-ok' }))
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].args.slice(calls[0].args.indexOf('--event')),
    ['--event', 'prompt_accepted', '--turn-id', 't-ok', '--seq', '2'])
})

test('v2 events reject a sessionId that differs from the established stream id', () => {
  const { calls, exec } = recorder()
  const t = createTranslator({ paneId: 'w2:p1', exec, seqSeed: 0, v2: true, coalesceMs: 1 })
  t.handleEvent(v2Snapshot(1))
  calls.length = 0
  t.handleEvent(v2Event('prompt_accepted', 2, 's2', { turnId: 't-wrong' }))
  t.handleEvent(v2Event('session_started', 2, 's2', { cwd: '/repo' }))
  t.handleEvent(v2Event('prompt_accepted', 2, 's1', { turnId: 't-ok' }))
  assert.equal(calls.length, 1)
  assert.ok(calls[0].args.includes('t-ok'))
})

test('v2 session_started establishes the stream id when no snapshot came first', () => {
  const { calls, exec } = recorder()
  const t = createTranslator({ paneId: 'w2:p1', exec, seqSeed: 0, v2: true, coalesceMs: 1 })
  t.handleEvent(v2Event('session_started', 1, 's1', { cwd: '/repo' }))
  t.handleEvent(v2Event('prompt_accepted', 2, 's2', { turnId: 't-wrong' }))
  t.handleEvent(v2Event('prompt_accepted', 2, 's1', { turnId: 't-ok' }))
  assert.equal(calls.filter((c) => c.args[1] === 'report-agent-session').length, 1)
  assert.ok(calls.some((c) => c.args.includes('t-ok')))
  assert.ok(!calls.some((c) => c.args.includes('t-wrong')))
})

test('v2 snapshot with a conflicting sessionId is ignored without advancing', async () => {
  const { calls, exec } = recorder()
  const t = createTranslator({ paneId: 'w2:p1', exec, seqSeed: 0, v2: true, coalesceMs: 1 })
  t.handleEvent(v2Snapshot(2, 's1', 'working'))
  calls.length = 0
  t.handleEvent(v2Snapshot(3, 's2', 'blocked'))
  t.handleEvent(v2Event('prompt_accepted', 3, 's1', { turnId: 't-ok' }))
  await sleep(20)
  assert.ok(!calls.some((c) => c.args[1] === 'report-agent-session'))
  assert.ok(!calls.some((c) => c.args.includes('blocked')))
  assert.ok(calls.some((c) => c.args.includes('t-ok')))
})

test('plain v1 hello and supported_versions [1] stay on the v1 path', async () => {
  for (const hello of [
    '{"type":"lifecycle_hello","version":1,"context":{"paneId":"wV:p1"},"pid":1,"cwd":"/v1"}',
    '{"type":"lifecycle_hello","version":1,"supported_versions":[1],"context":{"paneId":"wV:p1"},"pid":1,"cwd":"/v1"}',
  ]) {
    const { calls, exec } = recorder()
    await withServer({ exec, coalesceMs: 1, seqSeed: 0 }, async (socketPath) => {
      await sendLines(socketPath, [
        hello,
        '{"type":"session_started","seq":1,"sessionId":"v1s","cwd":"/v1"}',
        '{"type":"state_changed","seq":2,"state":"working"}',
        '{"type":"session_ended","seq":3,"sessionId":"v1s"}',
      ])
      await sleep(20)
    })
    assert.ok(calls.some((c) => c.args[1] === 'report-agent-session'), hello)
    assert.ok(calls.some((c) => c.args[1] === 'report-agent'), hello)
    assert.ok(calls.some((c) => c.args[1] === 'release-agent'), hello)
  }
})

test('other-version hellos are still rejected', async () => {
  const { calls, exec } = recorder()
  await withServer({ exec, seqSeed: 0 }, async (socketPath) => {
    await sendLines(socketPath, [
      '{"type":"lifecycle_hello","version":2,"supported_versions":[2],"context":{"paneId":"wX:p1"},"pid":1,"cwd":"/"}',
      '{"type":"session_started","seq":1,"sessionId":"s","cwd":"/"}',
    ])
    await sleep(20)
    assert.equal(calls.length, 0)
  })
})

const isSendKeys = (c) => c.args[0] === 'agent' && c.args[1] === 'send-keys'
const sendKeys = (calls) => calls.filter(isSendKeys).map((c) => c.args)

test('v2 released_session writes one typed signal per blocker episode, sends no keys and survives close', async () => {
  const recoveryDir = mkdtempSync(join(tmpdir(), 'fb-plugin-recovery-'))
  const { calls, exec } = recorder()
  const t = createTranslator({ paneId: 'w2:p1', exec, seqSeed: 0, v2: true, coalesceMs: 1,
    recovery: true, recoveryDir })
  t.handleEvent({ ...v2Snapshot(1, 's1'), model: 'm-model-1', cwd: '/repo' })
  t.handleEvent(v2Event('released_session', 2, 's1'))
  t.handleEvent(v2Event('released_session', 3, 's1'))
  await sleep(20)
  assert.deepEqual(sendKeys(calls), [])
  const signalPath = recoverySignalPath(recoveryDir, 'w2:p1')
  assert.ok(existsSync(signalPath))
  const signal = JSON.parse(readFileSync(signalPath, 'utf8'))
  assert.equal(signal.version, 1)
  assert.equal(signal.paneId, 'w2:p1')
  assert.equal(signal.kind, 'released')
  assert.equal(signal.event, 'released_session')
  assert.equal(signal.sessionId, 's1')
  assert.equal(signal.model, 'm-model-1')
  assert.equal(signal.cwd, '/repo')

  t.handleEvent(v2Event('admission_dismissed', 4, 's1'))
  assert.equal(existsSync(signalPath), false)
  t.handleEvent(v2Event('released_session', 5, 's1'))
  assert.ok(existsSync(signalPath))
  assert.deepEqual(sendKeys(calls), [])
  t.close()
  assert.equal(existsSync(signalPath), true)
})

test('v2 expired and superseded events write distinct typed signals', async () => {
  const cases = [
    ['session_expired', 'expired'],
    ['session_expired_error', 'expired'],
    ['session_superseded', 'superseded'],
    ['session_taken_over', 'superseded'],
  ]
  for (const [eventType, kind] of cases) {
    assert.equal(recoveryKindForEvent(eventType), kind)
    const recoveryDir = mkdtempSync(join(tmpdir(), 'fb-plugin-recovery-'))
    const { calls, exec } = recorder()
    const t = createTranslator({ paneId: 'w2:p1', exec, seqSeed: 0, v2: true,
      coalesceMs: 1, recovery: true, recoveryDir })
    t.handleEvent(v2Event('session_started', 1, 's1', { cwd: '/repo', model: 'm-1' }))
    t.handleEvent(v2Event(eventType, 2, 's1'))
    const signalPath = recoverySignalPath(recoveryDir, 'w2:p1')
    assert.ok(existsSync(signalPath), eventType)
    const signal = JSON.parse(readFileSync(signalPath, 'utf8'))
    assert.equal(signal.kind, kind, eventType)
    assert.equal(signal.event, eventType, eventType)
    assert.equal(signal.model, 'm-1', eventType)
    assert.deepEqual(sendKeys(calls), [], eventType)
    t.close()
    // Closing the stream or a later event must not erase the evidence for
    // the bridge; only an explicit admission_dismissed clears the signal.
    assert.equal(existsSync(signalPath), true, eventType)
    t.handleEvent(v2Event('admission_dismissed', 3, 's1'))
    assert.equal(existsSync(signalPath), false, eventType)
  }
})

test('a replacement blocker rewrites the signal and close after replacement keeps the newest', async () => {
  const recoveryDir = mkdtempSync(join(tmpdir(), 'fb-plugin-recovery-'))
  const { exec } = recorder()
  const t = createTranslator({ paneId: 'w2:p1', exec, seqSeed: 0, v2: true, coalesceMs: 1,
    recovery: true, recoveryDir })
  t.handleEvent(v2Snapshot(1, 's1'))
  t.handleEvent(v2Event('released_session', 2, 's1'))
  t.handleEvent(v2Event('admission_dismissed', 3, 's1'))
  t.handleEvent(v2Event('session_taken_over', 4, 's1'))
  t.close()
  const signalPath = recoverySignalPath(recoveryDir, 'w2:p1')
  const signal = JSON.parse(readFileSync(signalPath, 'utf8'))
  assert.equal(signal.kind, 'superseded')
  assert.equal(signal.event, 'session_taken_over')
  assert.equal(signal.seq, 4)
})

test('dismissing after a replacement clears the newest signal', async () => {
  const recoveryDir = mkdtempSync(join(tmpdir(), 'fb-plugin-recovery-'))
  const { exec } = recorder()
  const t = createTranslator({ paneId: 'w2:p1', exec, seqSeed: 0, v2: true, coalesceMs: 1,
    recovery: true, recoveryDir })
  t.handleEvent(v2Snapshot(1, 's1'))
  t.handleEvent(v2Event('released_session', 2, 's1'))
  t.handleEvent(v2Event('admission_dismissed', 3, 's1'))
  t.handleEvent(v2Event('session_taken_over', 4, 's1'))
  t.handleEvent(v2Event('admission_dismissed', 5, 's1'))
  assert.equal(existsSync(recoverySignalPath(recoveryDir, 'w2:p1')), false)
  t.close()
})

test('defaultRecoveryDir follows the shared precedence and env overrides', () => {
  assert.equal(defaultRecoveryDir({ HERDR_PLUGIN_STATE_DIR: '/state/x' }), '/state/x/recovery')
  assert.equal(defaultRecoveryDir({
    HERDR_PLUGIN_STATE_DIR: '/state/x',
    FREEBUFF_LIFECYCLE_RECOVERY_DIR: '/custom/r',
  }), '/custom/r')
  assert.equal(defaultRecoveryDir({
    CHAT_BRIDGE_RECOVERY_DIR: '/bridge/r',
    FREEBUFF_LIFECYCLE_RECOVERY_DIR: '/custom/r',
    HERDR_PLUGIN_STATE_DIR: '/state/x',
  }), '/bridge/r')
  assert.equal(defaultRecoveryDir({ HOME: '/home/u' }),
    '/home/u/.local/state/herdr/plugins/mbanucu.freebuff-lifecycle/recovery')
  assert.equal(defaultRecoveryDir({ XDG_STATE_HOME: '/xdg' }),
    '/xdg/herdr/plugins/mbanucu.freebuff-lifecycle/recovery')
})

test('socket server forwards recoveryDir and writes a typed signal', async () => {
  const recoveryDir = mkdtempSync(join(tmpdir(), 'fb-plugin-recovery-'))
  const { calls, exec } = recorder()
  await withServer({ exec, coalesceMs: 1, seqSeed: 0, recoveryDir }, async (socketPath) => {
    const socket = connect(socketPath)
    await new Promise((resolve, reject) => {
      socket.once('error', reject)
      socket.once('connect', resolve)
    })
    socket.write([
      '{"type":"lifecycle_hello","version":1,"supported_versions":[1,2],"context":{"paneId":"wS:p1"},"pid":1,"cwd":"/repo"}',
      JSON.stringify(v2Event('session_started', 1, 'sS', { cwd: '/repo', model: 'm-s' })),
      JSON.stringify(v2Event('released_session', 2, 'sS')),
    ].join('\n') + '\n')
    const signalPath = recoverySignalPath(recoveryDir, 'wS:p1')
    for (let i = 0; i < 80 && !existsSync(signalPath); i += 1) await sleep(5)
    const signal = JSON.parse(readFileSync(signalPath, 'utf8'))
    assert.equal(signal.kind, 'released')
    assert.equal(signal.sessionId, 'sS')
    assert.equal(signal.model, 'm-s')
    assert.equal(signal.cwd, '/repo')
    socket.end()
    await sleep(20)
    assert.equal(existsSync(signalPath), true)
  })
  assert.deepEqual(sendKeys(calls), [])
})

test('v2 hours_paywall sends enter then a second enter after recoveryDelayMs', async () => {
  const { calls, exec } = recorder()
  const t = createTranslator({ paneId: 'w2:p1', exec, seqSeed: 0, v2: true, recoveryDelayMs: 30, recovery: true })
  t.handleEvent(v2Snapshot(1, 's1'))
  t.handleEvent(v2Event('hours_paywall', 2, 's1'))
  t.handleEvent(v2Event('hours_paywall', 3, 's1')) // duplicate suppressed
  assert.deepEqual(sendKeys(calls), [['agent', 'send-keys', 'w2:p1', 'enter']])
  await sleep(10)
  assert.equal(sendKeys(calls).length, 1)
  await sleep(60)
  assert.deepEqual(sendKeys(calls), [
    ['agent', 'send-keys', 'w2:p1', 'enter'],
    ['agent', 'send-keys', 'w2:p1', 'enter'],
  ])
  t.close()
})

test('v2 clearing, dismissal, new snapshot and close cancel the pending second enter', async () => {
  const cases = [
    ['admission_dismissed', (seq) => v2Event('admission_dismissed', seq, 's1')],
    ['session_ready', (seq) => v2Event('session_ready', seq, 's1')],
    ['prompt_accepted', (seq) => v2Event('prompt_accepted', seq, 's1', { turnId: 't-1' })],
    ['prompt_queued', (seq) => v2Event('prompt_queued', seq, 's1', { turnId: 't-1' })],
    ['turn_started', (seq) => v2Event('turn_started', seq, 's1', { turnId: 't-1' })],
    ['turn_resumed', (seq) => v2Event('turn_resumed', seq, 's1', { turnId: 't-1' })],
    ['session_started', (seq) => v2Event('session_started', seq, 's1', { cwd: '/repo' })],
    ['session_ended', (seq) => v2Event('session_ended', seq, 's1', { reason: 'user_exit' })],
    ['fresh snapshot', (seq) => v2Snapshot(seq, 's1', 'blocked')],
  ]
  for (const [name, clearEvent] of cases) {
    const { calls, exec } = recorder()
    const t = createTranslator({ paneId: 'w2:p1', exec, seqSeed: 0, v2: true, recoveryDelayMs: 30, recovery: true })
    t.handleEvent(v2Snapshot(1, 's1'))
    t.handleEvent(v2Event('hours_paywall', 2, 's1'))
    t.handleEvent(clearEvent(3))
    await sleep(70)
    assert.equal(sendKeys(calls).length, 1, name)
    t.close()
  }
  // close() cancels the pending second enter too.
  const { calls, exec } = recorder()
  const t = createTranslator({ paneId: 'w2:p1', exec, seqSeed: 0, v2: true, recoveryDelayMs: 30, recovery: true })
  t.handleEvent(v2Snapshot(1, 's1'))
  t.handleEvent(v2Event('hours_paywall', 2, 's1'))
  t.close()
  await sleep(70)
  assert.equal(sendKeys(calls).length, 1, 'close')
})

test('v2 non-key blockers send no keys and keep blocker tracking', async () => {
  for (const type of [
    'session_taken_over',
    'session_expired',
    'waiting_room_required',
    'session_model_mismatch',
    'session_superseded',
    'waiting_room_queued',
    'admission_timeout',
    'admission_server_error',
    'admission_refused',
    'admission_failed',
    'admission_error',
    'session_expired_error', // legacy core name
  ]) {
    const { calls, exec } = recorder()
    const t = createTranslator({ paneId: 'w2:p1', exec, seqSeed: 0, v2: true, recoveryDelayMs: 10, recovery: true })
    t.handleEvent(v2Snapshot(1, 's1'))
    t.handleEvent(v2Event(type, 2, 's1'))
    t.handleEvent(v2Event(type, 3, 's1'))
    // A different blocker while one is active is not a new episode.
    t.handleEvent(v2Event('released_session', 4, 's1'))
    await sleep(30)
    assert.equal(sendKeys(calls).length, 0, type)
    t.handleEvent(v2Event('admission_dismissed', 5, 's1'))
    t.handleEvent(v2Event('released_session', 6, 's1'))
    // released_session also sends no Enter now: the bridge owns recovery.
    assert.equal(sendKeys(calls).length, 0, type)
    t.close()
  }
})

test('v2 purchase_in_use reports blocked, injects no keys or signals', async () => {
  const recoveryDir = mkdtempSync(join(tmpdir(), 'fb-plugin-recovery-'))
  const { calls, exec } = recorder()
  const t = createTranslator({ paneId: 'w2:p1', exec, seqSeed: 0, v2: true,
    coalesceMs: 1, recovery: true, recoveryDir })
  t.handleEvent(v2Snapshot(1, 's1'))
  t.handleEvent(v2Event('purchase_in_use', 2, 's1'))
  t.handleEvent(v2Event('state_changed', 3, 's1', { state: 'blocked_purchase_in_use' }))
  await sleep(20)
  assert.deepEqual(sendKeys(calls), [])
  const states = calls.filter((c) => c.args[1] === 'report-agent')
    .map((c) => c.args[c.args.indexOf('--state') + 1])
  assert.ok(states.includes('blocked'))
  assert.equal(existsSync(recoverySignalPath(recoveryDir, 'w2:p1')), false)
  // admission_dismissed clears the tracked blocker.
  t.handleEvent(v2Event('admission_dismissed', 4, 's1'))
  t.handleEvent(v2Event('purchase_in_use', 5, 's1'))
  await sleep(20)
  assert.deepEqual(sendKeys(calls), [])
  assert.equal(existsSync(recoverySignalPath(recoveryDir, 'w2:p1')), false)
  t.close()
})

test('v2 snapshot with blocked_purchase_in_use reports blocked', async () => {
  const { calls, exec } = recorder()
  const t = createTranslator({ paneId: 'w2:p1', exec, seqSeed: 0, v2: true,
    coalesceMs: 1, recovery: true, recoveryDelayMs: 10 })
  t.handleEvent(v2Snapshot(1, 's1', 'blocked_purchase_in_use'))
  await sleep(20)
  const reports = calls.filter((c) => c.args[1] === 'report-agent')
  assert.ok(reports.length > 0)
  for (const c of reports) {
    assert.equal(c.args[c.args.indexOf('--state') + 1], 'blocked')
  }
  assert.equal(sendKeys(calls).length, 0)
  t.close()
})

test('v2 snapshot blocked states report coarse blocked and never trigger recovery', async () => {
  for (const state of ['blocked', 'blocked_released_session', 'blocked_session_taken_over', 'blocked_question']) {
    const { calls, exec } = recorder()
    const t = createTranslator({ paneId: 'w2:p1', exec, seqSeed: 0, v2: true,
      recoveryDelayMs: 10, recovery: true, coalesceMs: 1 })
    t.handleEvent(v2Snapshot(1, 's1', state))
    t.handleEvent(v2Snapshot(2, 's1', state))
    await sleep(40)
    assert.equal(sendKeys(calls).length, 0, state)
    const reports = calls.filter((c) => c.args[1] === 'report-agent')
    assert.ok(reports.length > 0, state)
    for (const c of reports) {
      assert.equal(c.args[c.args.indexOf('--state') + 1], 'blocked', state)
    }
    t.close()
  }
})

test('v2 recovery defaults on with explicit opt-out', async () => {
  // Default-on translator cases: released_session sends no keys (the bridge
  // owns it); hours_paywall sends its first and delayed second Enter.
  for (const [name, options] of [
    ['env unset', { env: { PATH: '/bin' } }],
    ['env 1', { env: { FREEBUFF_LIFECYCLE_RECOVERY: '1', PATH: '/bin' } }],
    ['env other value', { env: { FREEBUFF_LIFECYCLE_RECOVERY: 'yes', PATH: '/bin' } }],
  ]) {
    const { calls, exec } = recorder()
    const t = createTranslator({ paneId: 'w2:p1', exec, seqSeed: 0, v2: true, recoveryDelayMs: 10, ...options })
    t.handleEvent(v2Snapshot(1, 's1'))
    t.handleEvent(v2Event('released_session', 2, 's1'))
    t.handleEvent(v2Event('admission_dismissed', 3, 's1'))
    t.handleEvent(v2Event('hours_paywall', 4, 's1'))
    await sleep(30)
    assert.deepEqual(sendKeys(calls), [
      ['agent', 'send-keys', 'w2:p1', 'enter'],
      ['agent', 'send-keys', 'w2:p1', 'enter'],
    ], name)
    t.close()
  }
  // Disabled cases: env 0 / false (case-insensitive) and explicit recovery: false.
  for (const [name, options] of [
    ['env 0', { env: { FREEBUFF_LIFECYCLE_RECOVERY: '0', PATH: '/bin' } }],
    ['env false', { env: { FREEBUFF_LIFECYCLE_RECOVERY: 'false', PATH: '/bin' } }],
    ['env FALSE', { env: { FREEBUFF_LIFECYCLE_RECOVERY: 'FALSE', PATH: '/bin' } }],
    ['explicit option false despite env 1', {
      recovery: false, env: { FREEBUFF_LIFECYCLE_RECOVERY: '1', PATH: '/bin' } }],
  ]) {
    const { calls, exec } = recorder()
    const t = createTranslator({ paneId: 'w2:p1', exec, seqSeed: 0, v2: true, recoveryDelayMs: 10, ...options })
    t.handleEvent(v2Snapshot(1, 's1'))
    t.handleEvent(v2Event('released_session', 2, 's1'))
    t.handleEvent(v2Event('admission_dismissed', 3, 's1'))
    t.handleEvent(v2Event('hours_paywall', 4, 's1'))
    await sleep(30)
    assert.equal(sendKeys(calls).length, 0, name)
    t.close()
  }
  // Server env unset enables recovery by default; opt-outs disable it.
  // released_session sends no keys; hours_paywall sends its first Enter before
  // the test client closes.
  for (const [name, options, expected] of [
    ['server env unset', { env: { PATH: '/bin' } }, 1],
    ['server env 0', { env: { FREEBUFF_LIFECYCLE_RECOVERY: '0', PATH: '/bin' } }, 0],
    ['server env false', { env: { FREEBUFF_LIFECYCLE_RECOVERY: 'false', PATH: '/bin' } }, 0],
    ['server env 1', { env: { FREEBUFF_LIFECYCLE_RECOVERY: '1', PATH: '/bin' } }, 1],
    ['server explicit recovery false', {
      recovery: false, env: { FREEBUFF_LIFECYCLE_RECOVERY: '1', PATH: '/bin' } }, 0],
  ]) {
    const { calls, exec } = recorder()
    await withServer({ exec, coalesceMs: 1, seqSeed: 0, recoveryDelayMs: 10, ...options }, async (socketPath) => {
      await sendLines(socketPath, [
        '{"type":"lifecycle_hello","version":1,"supported_versions":[1,2],"context":{"paneId":"wD:p1"},"pid":1,"cwd":"/repo"}',
        JSON.stringify(v2Snapshot(1, 's1')),
        JSON.stringify(v2Event('released_session', 2, 's1')),
        JSON.stringify(v2Event('admission_dismissed', 3, 's1')),
        JSON.stringify(v2Event('hours_paywall', 4, 's1')),
      ])
      await sleep(40)
    })
    assert.equal(calls.filter(isSendKeys).length, expected, name)
  }
})

test('v1 ignores admission-like facts and sends no recovery keys', async () => {
  const { calls, exec } = recorder()
  const t = createTranslator({ paneId: 'w1:p1', exec, seqSeed: 0, coalesceMs: 1, recoveryDelayMs: 10, recovery: true })
  t.handleEvent({ type: 'session_started', seq: 1, sessionId: 's1', cwd: '/repo' })
  const types = ['released_session', 'hours_paywall', 'admission_error',
    'session_expired_error', 'admission_dismissed']
  for (const [index, type] of types.entries()) {
    t.handleEvent({ type, seq: index + 2, sessionId: 's1' })
  }
  await sleep(30)
  assert.equal(sendKeys(calls).length, 0)
  t.close()
})

test('v2 recovery calls use argv arrays with scrubbed env and isolate failures', async () => {
  const { calls, exec } = recorder()
  const t = createTranslator({ paneId: 'w2:p1', exec, seqSeed: 0, v2: true, recovery: true,
    env: { LD_PRELOAD: '/musl.so', PATH: '/bin' }, recoveryDelayMs: 10 })
  t.handleEvent(v2Snapshot(1, 's1'))
  t.handleEvent(v2Event('released_session', 2, 's1'))
  assert.equal(calls.filter(isSendKeys).length, 0)
  t.handleEvent(v2Event('admission_dismissed', 3, 's1'))
  calls.length = 0
  t.handleEvent(v2Event('hours_paywall', 4, 's1'))
  const recoveryCalls = calls.filter(isSendKeys)
  assert.equal(recoveryCalls.length, 1)
  assert.ok(Array.isArray(recoveryCalls[0].args))
  assert.deepEqual(recoveryCalls[0].args, ['agent', 'send-keys', 'w2:p1', 'enter'])
  assert.equal(recoveryCalls[0].bin, 'herdr')
  assert.equal(recoveryCalls[0].env.LD_PRELOAD, undefined)
  assert.equal(recoveryCalls[0].env.PATH, '/bin')
  t.close()

  const failingExecs = [
    () => { throw new Error('herdr down') },
    () => Promise.reject(new Error('herdr down')),
  ]
  for (const failing of failingExecs) {
    const t2 = createTranslator({ paneId: 'w2:p2', exec: failing, seqSeed: 0, v2: true,
      coalesceMs: 1, recoveryDelayMs: 10, recovery: true })
    t2.handleEvent(v2Snapshot(1, 's1'))
    assert.doesNotThrow(() => t2.handleEvent(v2Event('released_session', 2, 's1')))
    assert.doesNotThrow(() => t2.handleEvent(v2Event('admission_dismissed', 3, 's1')))
    assert.doesNotThrow(() => t2.handleEvent(v2Event('hours_paywall', 4, 's1')))
    await sleep(30)
    t2.close()
  }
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

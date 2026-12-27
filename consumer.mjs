// Freebuff lifecycle -> herdr reporting, as a herdr plugin consumer.
//
// Freebuff (with the vendor-neutral lifecycle emitter) connects to this
// process's Unix socket and streams NDJSON lifecycle events. The first line
// is a lifecycle_hello carrying the herdr pane id; every following line is one
// lifecycle event from the contract in docs/lifecycle-events.md of the
// prototype. Each event is translated into the same herdr CLI reports the
// in-process adapter (prototype/lifecycle-adapter) makes, via argv arrays,
// never a shell, with LD_PRELOAD scrubbed from the child environment.

import { execFile } from 'node:child_process'
import { createServer as createNetServer } from 'node:net'
import { mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const VALID_STATES = ['idle', 'working', 'blocked']
const ADMISSION_BLOCKERS = new Set([
  'released_session',
  'hours_paywall',
  'admission_error',
  'session_expired_error',
])
const DEFAULT_SOURCE = 'freebuff'
const DEFAULT_AGENT = 'freebuff'
const DEFAULT_COALESCE_MS = 10
const RESUME_COMMAND = 'freebuff'
// herdr's resume-argv rules (verified against herdr 0.9.5): starts with a
// plain command name (no path separators), no apostrophes or control
// characters in any arg, at most 64 args and 8 KiB total.
const MAX_RESUME_ARGS = 64
const MAX_RESUME_BYTES = 8 * 1024

export function isValidSessionId(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return false
  if (sessionId === '.' || sessionId === '..' || sessionId.includes('..')) return false
  if (!/^[A-Za-z0-9._:-]+$/.test(sessionId)) return false
  return Buffer.byteLength(sessionId, 'utf8') <= 512
}

export function isValidPaneId(paneId) {
  return typeof paneId === 'string' && /^[A-Za-z0-9:_-]+$/.test(paneId)
}

function isResumeSafeArg(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !value.includes("'") &&
    // eslint-disable-next-line no-control-regex
    !/[\u0000-\u001f\u007f]/.test(value)
  )
}

export function isValidResumeArgv(argv) {
  if (!Array.isArray(argv) || argv.length === 0 || argv.length > MAX_RESUME_ARGS) {
    return false
  }
  const [command] = argv
  if (typeof command !== 'string' || !command || /[/\\]/.test(command)) return false
  let bytes = 0
  for (const arg of argv) {
    if (!isResumeSafeArg(arg)) return false
    bytes += Buffer.byteLength(arg, 'utf8') + 1
    if (bytes > MAX_RESUME_BYTES) return false
  }
  return true
}

/**
 * Resume command herdr runs after a server restart. The conversation id is
 * the `--continue` id reported in session_started; the selected model must
 * be passed explicitly because `--model` is a per-launch override that is
 * never written to settings. When the plugin knows its socket path, the
 * command is wrapped with `env` so the restored process keeps streaming
 * lifecycle events (and can refresh this same resume command on the next
 * restart).
 */
export function buildResumeArgv({ sessionId, cwd, model, paneId, socketPath }) {
  if (!isValidSessionId(sessionId)) return null
  const base = [RESUME_COMMAND, '--continue', sessionId]
  const withOptional = [...base]
  if (isResumeSafeArg(cwd)) withOptional.push('--cwd', cwd)
  if (isResumeSafeArg(model)) withOptional.push('--model', model)
  let argv = isValidResumeArgv(withOptional) ? withOptional : base
  if (isValidPaneId(paneId) && isResumeSafeArg(socketPath)) {
    const wrapped = [
      'env',
      `FREEBUFF_LIFECYCLE_SOCKET=${socketPath}`,
      `FREEBUFF_LIFECYCLE_PANE_ID=${paneId}`,
      ...argv,
    ]
    if (isValidResumeArgv(wrapped)) argv = wrapped
  }
  return isValidResumeArgv(argv) ? argv : null
}

function scrubEnv(env) {
  const out = { ...env }
  delete out.LD_PRELOAD
  return out
}

function defaultExec(bin, args, opts) {
  try {
    const child = execFile(bin, args, { env: opts.env }, () => {})
    child.on('error', () => {})
  } catch {
    // Failure isolation: herdr errors never reach the event stream.
  }
}

// One translator per connected stream (one pane). Mirrors the mapping in
// cli/src/lifecycle/herdr-adapter.ts of the in-process prototype.
export function createTranslator(options) {
  const paneId = options.paneId
  const bin = options.bin ?? 'herdr'
  const exec = options.exec ?? defaultExec
  const source = options.source ?? DEFAULT_SOURCE
  const agent = options.agent ?? DEFAULT_AGENT
  const coalesceMs = options.coalesceMs ?? DEFAULT_COALESCE_MS
  const socketPath = options.socketPath
  const v2 = options.v2 === true || options.protocol === 'v2'
  const helloCwd = typeof options.cwd === 'string' ? options.cwd : undefined
  const childEnv = scrubEnv(options.env ?? process.env)

  const completedTurns = new Set()
  // v2 projection tracking: core emits state_changed, so this is bookkeeping
  // only; the display state always comes from core's state_changed.
  const openTurns = new Set()
  const blockedTurns = new Set()
  const queuedTurns = new Set()
  let admissionBlocker = null
  // Last v2 sequence already covered by a snapshot or applied event.
  let coveredSeq = 0
  // Seed the report sequence from the wall clock: event seq restarts at 1
  // for every Freebuff process, but herdr remembers the last seq per pane
  // and source across restarts and ignores stale reports, so forwarding
  // the raw event seq would make a restarted agent invisible. The
  // in-process adapter seeds from Date.now() for the same reason.
  let lastSeq = options.seqSeed ?? Date.now()
  let sessionActive = false
  let pendingState = null
  let stateTimer = null

  const nextSeq = (eventSeq) => {
    const seq = Math.max(typeof eventSeq === 'number' ? eventSeq : 0, lastSeq + 1)
    lastSeq = seq
    return seq
  }

  const run = (args) => {
    try {
      const result = exec(bin, args, { env: childEnv })
      if (result && typeof result.then === 'function') result.then(() => {}, () => {})
    } catch {
      // Failure isolation.
    }
  }

  const flushState = () => {
    if (stateTimer !== null) clearTimeout(stateTimer)
    stateTimer = null
    const pending = pendingState
    pendingState = null
    if (!pending) return
    run(['pane', 'report-agent', paneId, '--source', source, '--agent', agent,
      '--state', pending.state, '--seq', String(pending.seq)])
  }

  const reportState = (state, eventSeq) => {
    if (!VALID_STATES.includes(state)) return
    pendingState = { state, seq: nextSeq(eventSeq) }
    if (stateTimer === null) stateTimer = setTimeout(flushState, coalesceMs)
  }

  const turnEvent = (event, extra) => {
    run(['pane', 'report-turn-event', paneId, '--source', source, '--agent', agent,
      '--event', event.type, ...extra, '--seq', String(nextSeq(event.seq))])
  }

  const reportSession = (sessionId, cwd, model, eventSeq) => {
    const args = ['pane', 'report-agent-session', paneId, '--source', source,
      '--agent', agent, '--seq', String(nextSeq(eventSeq)),
      '--agent-session-id', String(sessionId ?? '')]
    const resumeArgv = buildResumeArgv({
      sessionId,
      cwd,
      model,
      paneId,
      socketPath,
    })
    if (resumeArgv) args.push('--', ...resumeArgv)
    run(args)
  }

  const resetTurns = () => {
    openTurns.clear()
    blockedTurns.clear()
    queuedTurns.clear()
    admissionBlocker = null
  }

  function handleV1Event(event) {
    if (event.type !== 'state_changed' && pendingState) flushState()
    switch (event.type) {
      case 'session_started':
        completedTurns.clear()
        sessionActive = true
        reportSession(event.sessionId, event.cwd, event.model, event.seq)
        break
      case 'session_ready':
        turnEvent(event, [])
        break
      case 'session_ended':
        sessionActive = false
        run(['pane', 'release-agent', paneId, '--source', source, '--agent', agent,
          '--seq', String(nextSeq(event.seq))])
        break
      case 'prompt_accepted':
      case 'turn_started':
      case 'turn_resumed':
        turnEvent(event, ['--turn-id', String(event.turnId ?? '')])
        break
      case 'turn_blocked':
        turnEvent(event, ['--turn-id', String(event.turnId ?? ''), '--kind', String(event.kind ?? '')])
        break
      case 'turn_completed': {
        if (completedTurns.has(event.turnId)) return
        completedTurns.add(event.turnId)
        turnEvent(event, ['--turn-id', String(event.turnId ?? ''),
          '--outcome', String(event.outcome ?? '')])
        break
      }
      case 'state_changed':
        reportState(event.state, event.seq)
        break
      default:
        break
    }
  }

  function handleV2Event(event) {
    if (event.type === 'lifecycle_snapshot') {
      if (event.schema_version !== 2 ||
          typeof event.seq !== 'number' || !Number.isSafeInteger(event.seq) || event.seq < 0 ||
          !isValidSessionId(event.sessionId) ||
          !(event.state === null || VALID_STATES.includes(event.state))) {
        return
      }
      if (event.seq < coveredSeq) return
      coveredSeq = event.seq
      completedTurns.clear()
      resetTurns()
      if (!sessionActive) {
        sessionActive = true
        reportSession(event.sessionId, helloCwd, undefined, event.seq)
      }
      if (event.state !== null) reportState(event.state, event.seq)
      return
    }
    if (event.schema_version !== 2) return
    if (typeof event.seq !== 'number' || !Number.isFinite(event.seq)) return
    if (event.seq <= coveredSeq) return
    coveredSeq = event.seq
    if (event.type !== 'state_changed' && pendingState) flushState()
    switch (event.type) {
      case 'session_started':
        completedTurns.clear()
        resetTurns()
        sessionActive = true
        reportSession(event.sessionId, event.cwd, event.model, event.seq)
        break
      case 'session_ready':
        admissionBlocker = null
        turnEvent(event, [])
        break
      case 'session_ended':
        sessionActive = false
        resetTurns()
        run(['pane', 'release-agent', paneId, '--source', source, '--agent', agent,
          '--seq', String(nextSeq(event.seq))])
        break
      case 'prompt_queued':
        // Accepted from the contract, but herdr has no report for it.
        admissionBlocker = null
        queuedTurns.add(event.turnId)
        break
      case 'prompt_accepted':
        admissionBlocker = null
        openTurns.add(event.turnId)
        turnEvent(event, ['--turn-id', String(event.turnId ?? '')])
        break
      case 'turn_started':
        admissionBlocker = null
        queuedTurns.delete(event.turnId)
        openTurns.add(event.turnId)
        turnEvent(event, ['--turn-id', String(event.turnId ?? '')])
        break
      case 'turn_blocked':
        blockedTurns.add(event.turnId)
        turnEvent(event, ['--turn-id', String(event.turnId ?? ''), '--kind', String(event.kind ?? '')])
        break
      case 'turn_resumed':
        admissionBlocker = null
        blockedTurns.delete(event.turnId)
        turnEvent(event, ['--turn-id', String(event.turnId ?? '')])
        break
      case 'turn_completed': {
        openTurns.delete(event.turnId)
        blockedTurns.delete(event.turnId)
        queuedTurns.delete(event.turnId)
        if (completedTurns.has(event.turnId)) return
        completedTurns.add(event.turnId)
        turnEvent(event, ['--turn-id', String(event.turnId ?? ''),
          '--outcome', String(event.outcome ?? '')])
        break
      }
      case 'state_changed':
        reportState(event.state, event.seq)
        break
      case 'released_session':
      case 'hours_paywall':
      case 'admission_error':
      case 'session_expired_error':
        if (ADMISSION_BLOCKERS.has(event.type)) admissionBlocker = event.type
        break
      case 'admission_dismissed':
        admissionBlocker = null
        break
      default:
        break
    }
  }

  function handleEvent(event) {
    try {
      if (!event || typeof event !== 'object' || typeof event.type !== 'string') return
      if (v2) handleV2Event(event)
      else handleV1Event(event)
    } catch {
      // Failure isolation.
    }
  }

  // Stream closed: release the agent if a session was still active, so a
  // crashed Freebuff does not leave a stale agent in the sidebar.
  function close() {
    if (stateTimer !== null) clearTimeout(stateTimer)
    stateTimer = null
    pendingState = null
    if (sessionActive) {
      sessionActive = false
      run(['pane', 'release-agent', paneId, '--source', source, '--agent', agent,
        '--seq', String(nextSeq(0))])
    }
  }

  return { handleEvent, close }
}

// Unix-socket NDJSON server. First line per connection must be the hello:
// {"type":"lifecycle_hello","version":1,"context":{"paneId":"wG:p29"},
//  "pid":1234,"cwd":"/work"}
// context.paneId is the pane to report for; streams without a valid hello
// are dropped. The herdr binary comes from the consumer's HERDR_BIN_PATH.
export function createConsumerServer(options = {}) {
  const defaultBin = options.bin ?? process.env.HERDR_BIN_PATH ?? 'herdr'
  const server = createNetServer((socket) => {
    let buffer = ''
    let translator = null
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => {
      buffer += chunk
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (!line) continue
        let parsed
        try {
          parsed = JSON.parse(line)
        } catch {
          continue // Malformed lines are ignored, never fatal.
        }
        if (!translator) {
          if (parsed?.type !== 'lifecycle_hello' || parsed.version !== 1 ||
              !isValidPaneId(parsed.context?.paneId)) {
            socket.destroy()
            return
          }
          const supported = parsed.supported_versions
          translator = createTranslator({
            paneId: parsed.context.paneId,
            bin: defaultBin,
            exec: options.exec,
            env: options.env,
            coalesceMs: options.coalesceMs,
            seqSeed: options.seqSeed,
            socketPath: options.socketPath,
            v2: Array.isArray(supported) && supported.includes(2),
            cwd: parsed.cwd,
          })
          continue
        }
        translator.handleEvent(parsed)
      }
    })
    const done = () => translator?.close()
    socket.on('close', done)
    socket.on('error', done)
  })
  return server
}

export function defaultSocketPath(env = process.env) {
  if (env.FREEBUFF_LIFECYCLE_SOCKET) return env.FREEBUFF_LIFECYCLE_SOCKET
  const stateDir = env.HERDR_PLUGIN_STATE_DIR
  if (stateDir) return join(stateDir, 'lifecycle.sock')
  return join(dirname(fileURLToPath(import.meta.url)), 'lifecycle.sock')
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const socketPath = process.argv[2] ?? defaultSocketPath()
  mkdirSync(dirname(socketPath), { recursive: true })
  rmSync(socketPath, { force: true })
  const server = createConsumerServer({ socketPath })
  server.listen(socketPath, () => {
    console.log(`freebuff-lifecycle consumer listening on ${socketPath}`)
    console.log('connect with a hello line: {"type":"lifecycle_hello","version":1,"context":{"paneId":"<pane id>"},"pid":<pid>,"cwd":"<cwd>"}')
  })
  const shutdown = () => {
    server.close(() => process.exit(0))
    rmSync(socketPath, { force: true })
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

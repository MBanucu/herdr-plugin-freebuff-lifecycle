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
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const COARSE_STATES = ['idle', 'working', 'blocked']
// Every v2 admission blocker event type (contract revision 6, plus the
// legacy session_expired_error name from older core streams).
const ADMISSION_BLOCKER_TYPES = new Set([
  'released_session',
  'session_taken_over',
  'hours_paywall',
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
  'session_expired_error',
])

// Typed recovery signals consumed by the chat bridge. The bridge owns pane
// rotation; this plugin only reports the structured cause. Keep this mapping
// in sync with scripts/lib/session-recovery.ts in agent-human-chat-environment.
const RECOVERY_KINDS = new Map([
  ['released_session', 'released'],
  ['session_expired', 'expired'],
  ['session_expired_error', 'expired'],
  ['session_superseded', 'superseded'],
  ['session_taken_over', 'superseded'],
])

export function recoveryKindForEvent(type) {
  return RECOVERY_KINDS.get(type) ?? null
}

export function recoverySignalPath(recoveryDir, paneId) {
  const safe = String(paneId).replace(/[^A-Za-z0-9_-]/g, '_')
  return join(recoveryDir, `${safe}.json`)
}

function writeRecoverySignal(recoveryDir, signal) {
  try {
    mkdirSync(recoveryDir, { recursive: true, mode: 0o700 })
    const target = recoverySignalPath(recoveryDir, signal.paneId)
    const temp = `${target}.${process.pid}.tmp`
    writeFileSync(temp, `${JSON.stringify(signal)}\n`, { mode: 0o600 })
    renameSync(temp, target)
  } catch {
    // Failure isolation: a signal write error must never stop the stream.
  }
}

function clearRecoverySignal(recoveryDir, paneId) {
  if (!recoveryDir) return
  try {
    rmSync(recoverySignalPath(recoveryDir, paneId), { force: true })
  } catch {
    // Failure isolation.
  }
}

// herdr accepts only its coarse states. Contract revision 5+ blocked states
// name their cause (`blocked_question`, `blocked_released_session`,
// `blocked_session_taken_over`, ...); map them to `blocked`, while still
// accepting the coarse `blocked` value too.
function normalizeState(state) {
  if (typeof state !== 'string') return null
  if (COARSE_STATES.includes(state)) return state
  if (state.startsWith('blocked_')) return 'blocked'
  return null
}
const DEFAULT_SOURCE = 'freebuff'
const DEFAULT_AGENT = 'freebuff'
const DEFAULT_COALESCE_MS = 10
const DEFAULT_RECOVERY_DELAY_MS = 500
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
  const recoveryDir = typeof options.recoveryDir === 'string' && options.recoveryDir
    ? options.recoveryDir
    : null
  const childEnv = scrubEnv(options.env ?? process.env)
  const recoveryDelayMs = typeof options.recoveryDelayMs === 'number' &&
    Number.isFinite(options.recoveryDelayMs) && options.recoveryDelayMs >= 0
    ? options.recoveryDelayMs
    : DEFAULT_RECOVERY_DELAY_MS
  const recoveryEnv = childEnv.FREEBUFF_LIFECYCLE_RECOVERY
  const recoveryEnvDisabled = typeof recoveryEnv === 'string' &&
    (recoveryEnv === '0' || recoveryEnv.toLowerCase() === 'false')
  const recoveryEnabled = typeof options.recovery === 'boolean'
    ? options.recovery
    : !recoveryEnvDisabled

  const completedTurns = new Set()
  // Last v2 sequence already covered by a snapshot or applied event.
  let coveredSeq = 0
  // Stream session id established by the first snapshot or session_started.
  let streamSessionId = null
  // Seed the report sequence from the wall clock: event seq restarts at 1
  // for every Freebuff process, but herdr remembers the last seq per pane
  // and source across restarts and ignores stale reports, so forwarding
  // the raw event seq would make a restarted agent invisible. The
  // in-process adapter seeds from Date.now() for the same reason.
  let lastSeq = options.seqSeed ?? Date.now()
  let sessionActive = false
  let pendingState = null
  let stateTimer = null
  let admissionBlocker = null
  let recoveryTimer = null
  let closed = false
  let currentModel = null
  let currentCwd = helloCwd ?? null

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

  const sendEnter = () => run(['agent', 'send-keys', paneId, 'enter'])

  const clearRecoveryTimer = () => {
    if (recoveryTimer !== null) clearTimeout(recoveryTimer)
    recoveryTimer = null
  }

  const clearAdmissionBlocker = (removeSignal = false) => {
    admissionBlocker = null
    clearRecoveryTimer()
    if (removeSignal) clearRecoverySignal(recoveryDir, paneId)
  }

  const writeBlockerSignal = (type, eventSeq) => {
    const kind = recoveryKindForEvent(type)
    if (!kind || !recoveryDir) return
    writeRecoverySignal(recoveryDir, {
      version: 1,
      paneId,
      kind,
      event: type,
      sessionId: streamSessionId,
      model: currentModel,
      cwd: currentCwd,
      seq: typeof eventSeq === 'number' ? eventSeq : 0,
      updatedAt: new Date().toISOString(),
    })
  }

  const handleAdmissionFact = (type, eventSeq) => {
    if (ADMISSION_BLOCKER_TYPES.has(type)) {
      // Trigger recovery only on a new blocker episode.
      if (admissionBlocker !== null) return
      admissionBlocker = type
      writeBlockerSignal(type, eventSeq)
      if (!recoveryEnabled) return
      if (type === 'released_session') {
        // Keep the pre-signal Enter retry so this plugin still recovers
        // released sessions if it is merged or deployed before the bridge.
        // A bridge that sees the signal rotates to a fresh pane anyway.
        sendEnter()
      } else if (type === 'hours_paywall') {
        // First Enter opens the model picker; the second accepts the
        // low-cost fallback only while the same paywall blocker is active.
        sendEnter()
        clearRecoveryTimer()
        recoveryTimer = setTimeout(() => {
          recoveryTimer = null
          if (closed || admissionBlocker !== 'hours_paywall') return
          sendEnter()
        }, recoveryDelayMs)
        recoveryTimer.unref?.()
      }
      // released/expired/superseded blockers are reported to the bridge as
      // typed signals; only released keeps a fallback Enter retry.
      return
    }
    switch (type) {
      case 'admission_dismissed':
        clearAdmissionBlocker(true)
        return
      case 'session_ready':
      case 'prompt_accepted':
      case 'prompt_queued':
      case 'turn_started':
      case 'turn_resumed':
        // Retain the signal file: a stream/session transition can end before
        // the bridge polls, and the file is the durable recovery evidence.
        clearAdmissionBlocker(false)
        return
      default:
        return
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
    const normalized = normalizeState(state)
    if (normalized === null) return
    pendingState = { state: normalized, seq: nextSeq(eventSeq) }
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
          typeof event.seq !== 'number' || !Number.isSafeInteger(event.seq) || event.seq < 1 ||
          !isValidSessionId(event.sessionId) ||
          !(event.state === null || normalizeState(event.state) !== null)) {
        return
      }
      if (streamSessionId !== null && event.sessionId !== streamSessionId) return
      if (event.seq <= coveredSeq) return
      streamSessionId = event.sessionId
      coveredSeq = event.seq
      completedTurns.clear()
      // A fresh snapshot replaces the blocker and any pending recovery.
      clearAdmissionBlocker()
      if (typeof event.model === 'string' && event.model.length > 0) {
        currentModel = event.model
      }
      if (typeof event.cwd === 'string' && event.cwd.length > 0) {
        currentCwd = event.cwd
      }
      if (!sessionActive) {
        sessionActive = true
        // Optional snapshot model: only a non-empty string is used; any
        // other present value is ignored, and a missing model is omitted.
        const snapshotModel = typeof event.model === 'string' && event.model.length > 0
          ? event.model
          : undefined
        reportSession(event.sessionId, helloCwd, snapshotModel, event.seq)
      }
      if (event.state !== null) reportState(event.state, event.seq)
      return
    }
    if (event.schema_version !== 2) return
    if (typeof event.seq !== 'number' || !Number.isSafeInteger(event.seq)) return
    if (!isValidSessionId(event.sessionId)) return
    if (event.type === 'session_started') {
      if (streamSessionId !== null && event.sessionId !== streamSessionId) return
    } else if (event.sessionId !== streamSessionId) {
      return
    }
    if (event.seq !== coveredSeq + 1) return
    coveredSeq = event.seq
    if (event.type === 'session_started' && streamSessionId === null) {
      streamSessionId = event.sessionId
    }
    if (event.type !== 'state_changed' && pendingState) flushState()
    switch (event.type) {
      case 'session_started':
        clearAdmissionBlocker()
        completedTurns.clear()
        sessionActive = true
        if (typeof event.model === 'string' && event.model.length > 0) {
          currentModel = event.model
        }
        if (typeof event.cwd === 'string' && event.cwd.length > 0) {
          currentCwd = event.cwd
        }
        reportSession(event.sessionId, event.cwd, event.model, event.seq)
        break
      case 'session_ready':
        clearAdmissionBlocker()
        turnEvent(event, [])
        break
      case 'session_ended':
        clearAdmissionBlocker()
        sessionActive = false
        run(['pane', 'release-agent', paneId, '--source', source, '--agent', agent,
          '--seq', String(nextSeq(event.seq))])
        break
      case 'prompt_queued':
        clearAdmissionBlocker()
        break
      case 'released_session':
      case 'session_taken_over':
      case 'hours_paywall':
      case 'session_expired':
      case 'waiting_room_required':
      case 'session_model_mismatch':
      case 'session_superseded':
      case 'waiting_room_queued':
      case 'admission_timeout':
      case 'admission_server_error':
      case 'admission_refused':
      case 'admission_failed':
      case 'admission_error':
      case 'session_expired_error':
      case 'admission_dismissed':
        // Accepted from the contract, but herdr has no report for them;
        // core-emitted state_changed carries the blocked/idle state.
        handleAdmissionFact(event.type, event.seq)
        break
      case 'prompt_accepted':
      case 'turn_started':
      case 'turn_resumed':
        clearAdmissionBlocker()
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
    closed = true
    clearRecoveryTimer()
    admissionBlocker = null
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
            recovery: options.recovery,
            recoveryDelayMs: options.recoveryDelayMs,
            recoveryDir: options.recoveryDir,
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

export function defaultRecoveryDir(env = process.env) {
  if (env.FREEBUFF_LIFECYCLE_RECOVERY_DIR) return env.FREEBUFF_LIFECYCLE_RECOVERY_DIR
  const stateDir = env.HERDR_PLUGIN_STATE_DIR
  if (stateDir) return join(stateDir, 'recovery')
  // Same default as the chat bridge, and writable under a Nix store path.
  const stateHome = env.XDG_STATE_HOME
    || (env.HOME ? join(env.HOME, '.local', 'state') : null)
  if (stateHome) return join(stateHome, 'herdr', 'plugins', 'mbanucu.freebuff-lifecycle', 'recovery')
  return join(dirname(fileURLToPath(import.meta.url)), 'recovery')
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const socketPath = process.argv[2] ?? defaultSocketPath()
  mkdirSync(dirname(socketPath), { recursive: true })
  rmSync(socketPath, { force: true })
  const server = createConsumerServer({ socketPath, recoveryDir: defaultRecoveryDir() })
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

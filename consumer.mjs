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

const DEFAULT_SOURCE = 'freebuff'
const DEFAULT_AGENT = 'freebuff'
const DEFAULT_COALESCE_MS = 10

export function isValidSessionId(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return false
  if (sessionId === '.' || sessionId === '..' || sessionId.includes('..')) return false
  if (!/^[A-Za-z0-9._:-]+$/.test(sessionId)) return false
  return Buffer.byteLength(sessionId, 'utf8') <= 512
}

export function isValidPaneId(paneId) {
  return typeof paneId === 'string' && /^[A-Za-z0-9:_-]+$/.test(paneId)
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
  const childEnv = scrubEnv(options.env ?? process.env)

  const completedTurns = new Set()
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
    stateTimer = null
    const pending = pendingState
    pendingState = null
    if (!pending) return
    run(['pane', 'report-agent', paneId, '--source', source, '--agent', agent,
      '--state', pending.state, '--seq', String(pending.seq)])
  }

  const turnEvent = (event, extra) => {
    run(['pane', 'report-turn-event', paneId, '--source', source, '--agent', agent,
      '--event', event.type, ...extra, '--seq', String(nextSeq(event.seq))])
  }

  function handleEvent(event) {
    try {
      if (!event || typeof event !== 'object' || typeof event.type !== 'string') return
      if (event.type !== 'state_changed' && pendingState) flushState()
      switch (event.type) {
        case 'session_started': {
          completedTurns.clear()
          sessionActive = true
          const args = ['pane', 'report-agent-session', paneId, '--source', source,
            '--agent', agent, '--seq', String(nextSeq(event.seq)),
            '--agent-session-id', String(event.sessionId ?? '')]
          if (isValidSessionId(event.sessionId)) {
            args.push('--', 'freebuff', '--continue', event.sessionId)
          }
          run(args)
          break
        }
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
        case 'state_changed': {
          if (!['idle', 'working', 'blocked'].includes(event.state)) return
          pendingState = { state: event.state, seq: nextSeq(event.seq) }
          if (stateTimer === null) stateTimer = setTimeout(flushState, coalesceMs)
          break
        }
        default:
          break
      }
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
          translator = createTranslator({
            paneId: parsed.context.paneId,
            bin: defaultBin,
            exec: options.exec,
            env: options.env,
            coalesceMs: options.coalesceMs,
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
  const server = createConsumerServer()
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

# Freebuff Lifecycle — herdr plugin prototype

A prototype of the Freebuff lifecycle herdr adapter as a **herdr plugin**
instead of code inside the Freebuff binary. Freebuff keeps only the
vendor-neutral lifecycle contract and emitter; this plugin consumes the
emitter's NDJSON stream and reports agent state to herdr. No herdr-specific
code ships in Freebuff.

## Architecture

```
Freebuff (emitter + NDJSON socket sink, zero herdr code)
  │  Unix socket, one JSON line per event
  ▼
consumer.mjs (this plugin, runs detached in the background, no pane)
  │  herdr CLI via HERDR_BIN_PATH, argv arrays, LD_PRELOAD scrubbed
  ▼
herdr server (report-agent / report-agent-session / report-turn-event /
              release-agent / agent send-keys) → sidebar, agent list,
              exact prompt --wait, v2 admission recovery
```

- `herdr-plugin.toml` declares a `consumer` pane entrypoint (split
  placement), a `start-consumer` action, and `install-freebuff` /
  `launch-freebuff` actions (`actions.mjs`). Manifest schema follows herdr
  plugin v1 exactly (id/name/version/min_herdr_version/platforms,
  `[[panes]]`, `[[actions]]`).
- `consumer.mjs` listens on a Unix socket: `$FREEBUFF_LIFECYCLE_SOCKET`,
  else `$HERDR_PLUGIN_STATE_DIR/lifecycle.sock`, else `./lifecycle.sock`.
  A socket path may also be passed as the first argument.
- Each connection is one Freebuff session in one pane. Events are translated
  with the same mapping as the in-process adapter prototype
  (`prototype/lifecycle-adapter`, `cli/src/lifecycle/herdr-adapter.ts`):
  `session_started` → `report-agent-session` with resume argv
  `freebuff --continue <sessionId> --cwd <cwd> --model <model>` (each
  optional flag only when present and safe; the conversation id must
  validate, and the plugin wraps the argv with `env
  FREEBUFF_LIFECYCLE_SOCKET=… FREEBUFF_LIFECYCLE_PANE_ID=…` so a restored
  process keeps reporting), `session_ready`
  and the turn events → `report-turn-event`, `state_changed` →
  `report-agent` (rapid reports coalesced, latest wins), `session_ended`
  and stream disconnect → `release-agent`. Duplicate `turn_completed` is
  suppressed, sequence numbers are kept monotonic per stream, malformed
  lines are ignored, and herdr failures never propagate to the stream.

## Wire protocol

The Freebuff side connects to a Unix socket whose path comes from the
environment variable `FREEBUFF_LIFECYCLE_SOCKET`. The first NDJSON line on
the connection is a hello of this form:

```json
{"type":"lifecycle_hello","version":1,"context":{"paneId":"wG:p29"},"pid":1234,"cwd":"/work"}
```

`context.paneId` is present when the host provides one; it is the pane the
plugin reports for. The hello is additive: the v2 transport adds
`"supported_versions":[1,2]` to the same version 1 hello. The consumer
selects v2 only when `supported_versions` is an array that contains `2`;
a missing `supported_versions` or `[1]` stays on the v1 path. Any other
hello version or a missing/invalid pane id is rejected as before.

On the v1 path every following line is one v1 lifecycle event from the
contract (`seq`, `ts`, `type`, payload):

```json
{"type":"session_started","seq":1,"ts":1766275200000,"sessionId":"2026-12-24T19-17-26.360Z","cwd":"/work","model":"m-9a7e098cc1"}
{"type":"session_ready","seq":2,"ts":1766275200100,"sessionId":"s1"}
{"type":"state_changed","seq":3,"ts":1766275200200,"state":"working"}
```

On the v2 path (Freebuff with `FREEBUFF_LIFECYCLE_V2=1`) the hello is
followed by a snapshot and then v2 events. Every v2 event carries
`schema_version: 2`, `seq`, `ts`, and `sessionId`:

```json
{"type":"lifecycle_hello","version":1,"supported_versions":[1,2],"context":{"paneId":"wG:p29"},"pid":1234,"cwd":"/work"}
{"type":"lifecycle_snapshot","schema_version":2,"seq":6,"sessionId":"s1","state":"working","model":"m-9a7e098cc1"}
{"type":"prompt_accepted","schema_version":2,"seq":7,"ts":1766275200300,"sessionId":"s1","turnId":"t-2"}
{"type":"state_changed","schema_version":2,"seq":8,"ts":1766275200400,"sessionId":"s1","state":"working"}
```

The snapshot covers `seq` and everything before it. `snapshot.seq` must be
a safe integer at least 1, and every v2 event must have a safe integer
`seq` equal to `covered + 1`; fractional, duplicate, out-of-order, and
forward-gap sequence numbers are ignored without advancing the covered
sequence. The stream `sessionId` is established by a valid snapshot (or by
`session_started` when no snapshot came first); every other event must
carry a valid `sessionId` matching it, and a snapshot with a conflicting
`sessionId` is ignored. Because v2 does not repeat `session_started`, a
snapshot with no active session reports the pane session from
`snapshot.sessionId` and the hello `cwd`, and passes `snapshot.model` as
`--model` when it is a non-empty string (a missing or invalid model is
omitted; the lifecycle env wrapper is kept when the socket path is known). A valid
snapshot `state` is reported through the coalesced `report-agent` path so
a reconnect restores the visible state. Snapshot-covered turns do not emit
turn events. A reconnect repeats hello and sends a fresh snapshot.

The consumer maps v2 facts after the snapshot like v1: `session_started`
if it arrives, `session_ready`, `prompt_accepted`, `turn_started`,
`turn_blocked` with `kind`, `turn_resumed`, `turn_completed` with `outcome`,
`session_ended`, and `state_changed` (core-emitted; the consumer never
recomputes state). Contract revision 5+ blocked states name their cause
(`blocked_question`, `blocked_released_session`, `blocked_session_taken_over`,
...); the consumer maps every `blocked_*` value to herdr's coarse `blocked`
state and still accepts the coarse `blocked` value from older core. `prompt_queued` is accepted and
ignored for herdr reports, but it clears any active admission blocker.
Unknown types,
malformed lines, invalid or mismatched session ids, out-of-order events and
duplicates are ignored without crashing. Duplicate `turn_completed`
suppression still applies. Closing the stream still releases an active
agent.

## v2 admission recovery watchdog

Only the v2 translator runs recovery. The v1 path ignores the admission
facts and never sends keys. The watchdog tracks one active admission blocker
per connection and triggers recovery only on a new blocker episode: a
repeated blocker while one is already active sends nothing extra. The
blocker is cleared, and any pending recovery timer is cancelled, by
`admission_dismissed`, by the contract non-blocker facts (`session_ready`,
`prompt_accepted`, `prompt_queued`, `turn_started`, `turn_resumed`), by
`session_started` or `session_ended`, by a fresh accepted `lifecycle_snapshot`,
and by stream close.

| Admission fact | Tracked as | Recovery action |
| --- | --- | --- |
| `released_session` | blocker + typed signal | No keys: writes a `released` signal file for the bridge |
| `session_taken_over` | blocker + typed signal | No keys: writes a `superseded` signal file and does not fight the other instance |
| `hours_paywall` | blocker | One Enter to open the model picker, then a second Enter after `recoveryDelayMs` (default 500 ms) |
| `session_expired`, `session_superseded` | blocker + typed signal | No keys: write an `expired` / `superseded` signal file |
| `waiting_room_required`, `session_model_mismatch`, `waiting_room_queued`, `admission_timeout`, `admission_server_error`, `admission_refused`, `admission_failed`, `admission_error` | blocker | No keys; the core `state_changed` report already shows blocked |
| `session_expired_error` (legacy core) | blocker + typed signal | No keys; writes an `expired` signal file |
| `purchase_in_use` | blocker | No keys; no typed signal; maps to `blocked` via core-emitted `state_changed: blocked_purchase_in_use` (takeover prompt; user chooses Enter/Esc) |
| `admission_dismissed` | clears the blocker | Cancels the pending second Enter and removes the signal file |

For `hours_paywall`, Freebuff's model picker starts on its low-cost fallback
model, so the second Enter accepts that fallback. The pending second Enter
fires only if the same `hours_paywall` blocker is still active and the
translator has not closed; any clearing fact, dismissal, session boundary,
fresh snapshot, or `close()` cancels it. Recovery calls use the existing
argv-array exec path with no shell, the scrubbed child environment, and
failure isolation.

**Snapshot limit:** a snapshot-only connection carries only `state`, not a
granular admission blocker. The watchdog never infers a recovery action from
snapshot state, including `state: "blocked"` or a `blocked_<cause>` value;
it only reacts to granular v2 blocker facts after the snapshot.

**Default on:** recovery is enabled by default. Disable it with explicit
`recovery: false` for the translator and server options (this always wins),
or with `FREEBUFF_LIFECYCLE_RECOVERY=0` or `FREEBUFF_LIFECYCLE_RECOVERY=false`
(case-insensitive) in the server environment when the option is omitted. An
unset variable, `1`, or any other value keeps default recovery on, and
explicit `recovery: true` also enables it. Keep it on only where herdr core
does not own Freebuff recovery, so only one owner presses Enter. The server
reads the variable from its environment (`options.env` when provided,
otherwise `process.env`).

**Typed recovery signals (v2, contract version 1):** when a recovery signal
directory is configured, the translator writes one JSON file per pane for the
three bridge-owned recovery kinds. Both sides resolve the directory with the
same precedence: `CHAT_BRIDGE_RECOVERY_DIR`, else
`FREEBUFF_LIFECYCLE_RECOVERY_DIR`, else `$HERDR_PLUGIN_STATE_DIR/recovery`,
else
`${XDG_STATE_HOME:-$HOME/.local/state}/herdr/plugins/mbanucu.freebuff-lifecycle/recovery`.
The Nix wrappers (`nix/plugin.nix`) export that same `XDG_STATE_HOME`-based
fallback, so a packaged plugin never tries to write beside the read-only store
copy of `consumer.mjs`. Explicit `recoveryDir` on the translator/server options
wins over the environment.

- `<recoveryDir>/<safe pane id>.json`, where every character outside
  `[A-Za-z0-9_-]` in the pane id is replaced by `_` (for example `wK:p20` →
  `wK_p20.json`).
- Fields: `version` (`1`), `paneId`, `kind` (`released` | `expired` |
  `superseded`), `event` (the lifecycle admission fact that triggered it),
  `sessionId` (stream session id or null), `model` (last known model or null),
  `cwd` (last known cwd or null), `seq` (event seq), `updatedAt` (ISO time).
- Event mapping: `released_session` → `released`; `session_expired` and
  `session_expired_error` → `expired`; `session_superseded` and
  `session_taken_over` → `superseded`. Other blockers, including
  `hours_paywall` and `purchase_in_use`, write no signal.
- The file is written atomically (temp file + rename, mode 0600) on a new
  blocker episode. Only an explicit `admission_dismissed` fact removes the
  signal file; stream close, `session_started`, `session_ended`, non-blocker
  facts and ordinary snapshots leave the signal in place so the bridge can
  observe it even when the lifecycle stream closes first. The bridge removes the
  file itself after a successful recovery only if the signal is unchanged (same
  pane, kind, seq and timestamp), so a newer replacement signal survives.
  Signal write/remove errors are isolated and never break event translation.
- `released_session`, `session_expired*`, and `session_superseded`/`session_taken_over`
  send no keys: the bridge owns their recovery through the typed signal, so no
  plugin Enter can race the bridge rotation. `hours_paywall` keeps its two-step
  Enter key recovery (first opens the model picker, second accepts the fallback
  while the same blocker is active). Deploy the bridge before or together with
  this plugin; if the plugin is deployed first, released sessions have no
  recovery until the bridge is active.

The reference contract is Freebuff commit
`a19a89b100ffe878889076cf5cc35c46d5e90306` on `feat/lifecycle-purchase-in-use`
(`docs/lifecycle-events-v2.md`, golden fixture revision 7). The golden
fixture is copied byte-for-byte into
`test/fixtures/lifecycle-v2.golden.json`; its checksum is
`sha256:a72941d090b748aac7cd9751533f4d594bd0cb5ef6416a530dae865c2d053740`.

A stream whose first line is not a valid `lifecycle_hello` with a pane id
is dropped. The herdr binary comes from the consumer's own
`HERDR_BIN_PATH`, injected by herdr into the plugin pane.

## Install / link

```bash
herdr plugin install MBanucu/herdr-plugin-freebuff-lifecycle
```

Then invoke the **Launch Freebuff (lifecycle variant)** action from the
action palette (or `herdr plugin action invoke
mbanucu.freebuff-lifecycle.launch-freebuff`). That single action:

1. installs the matching Freebuff variant `@mbanucu/freebuff-lifecycle`
   (version pinned in `actions.mjs`, currently `0.2.39-lifecycle.17`) into a
   plugin-owned npm prefix under `$HERDR_PLUGIN_STATE_DIR/freebuff` — never
   into the global npm state; idempotent when already present;
2. starts the consumer detached in the background if its socket is not
   already accepting (pidfile and log in the plugin state dir, see below);
3. splits a new pane and starts the installed binary there with
   `FREEBUFF_LIFECYCLE_SOCKET` and `FREEBUFF_LIFECYCLE_PANE_ID` already set.

The **Install Freebuff** action performs only step 1. Overrides for testing:
`FREEBUFF_LIFECYCLE_VERSION` selects another published version,
`FREEBUFF_LIFECYCLE_TARBALL` installs from a local tarball instead.

For local development, link a checkout instead:
`herdr plugin link /path/to/herdr-plugin-freebuff-lifecycle`.

Manual wiring remains possible: open the consumer pane
(`herdr plugin pane open --plugin mbanucu.freebuff-lifecycle --entrypoint consumer`,
kept as a fallback; nothing opens it automatically) and start Freebuff with
`FREEBUFF_LIFECYCLE_SOCKET=<socket path> FREEBUFF_LIFECYCLE_PANE_ID=$HERDR_PANE_ID freebuff`.

## Detached consumer

The consumer does not need a pane. Whenever the plain `freebuff` command
or the launch action finds the lifecycle socket not accepting, it spawns
`consumer.mjs` detached (`detached: true`, unref'd), inheriting
`HERDR_SOCKET_PATH` / `HERDR_BIN_PATH` when present and falling back to
`herdr` on PATH with its default socket otherwise. A spawn lock in the
state dir keeps concurrent starts from double-spawning; a stale socket
file, a dead pidfile, and a live-but-not-accepting consumer are detected
and replaced (a reused pid is never killed).

Inspect or stop it via the plugin state dir
(`$HERDR_PLUGIN_STATE_DIR`, conventionally
`~/.local/state/herdr/plugins/mbanucu.freebuff-lifecycle/`):

```bash
cat ~/.local/state/herdr/plugins/mbanucu.freebuff-lifecycle/consumer.pid
tail ~/.local/state/herdr/plugins/mbanucu.freebuff-lifecycle/consumer.log
kill $(cat ~/.local/state/herdr/plugins/mbanucu.freebuff-lifecycle/consumer.pid)
```

The next `freebuff` start respawns it. Already-running Freebuff sessions
do not reconnect, so stopping the consumer stops their reporting until
they are restarted.

## Limits

- **A plugin cannot register the `freebuff` agent kind.** That list is
  hard-coded in herdr's detection code, so `herdr agent start --kind
  freebuff` still needs the upstream identity entry or Michael's herdr fork.
  The plugin reports state for a pane; it does not create the identity.
- **Startup hooks are one-shot, not supervised daemons.** The consumer
  therefore runs as a detached background process spawned on demand (see
  above), not as a `[[startup]]` hook and not in a pane. It is invisible
  except for its pidfile/log; if it dies, the next `freebuff` start
  respawns it, but already-running sessions do not reconnect.
- **Install friction, mostly removed.** The launch action installs the
  matching Freebuff variant into a plugin-owned prefix, starts the consumer,
  and wires the environment, so the remaining manual steps are installing
  the plugin and invoking one action. The in-process adapter still needs
  none of this: it activates from `HERDR_ENV`, `HERDR_BIN_PATH`, and
  `HERDR_PANE_ID` alone.
- **Pane mapping is explicit.** The hello must carry the correct pane
  id; a wrong id reports state onto the wrong pane. The in-process adapter
  cannot get this wrong.
- **v2 coverage is partial.** Permission and auth blocks are not
  emitted by Freebuff yet (only `question` blocks are). Since fixture
  revision 4, `lifecycle_snapshot` carries an optional `model`. A v2
  `report-agent-session` resumes with the snapshot model when present and
  omits `--model` when absent, on first connect and reconnect. Model
  switches remain v1-only. v2 admission recovery exists only for the
  granular blocker facts listed above; snapshot-only connections cannot
  trigger it, and v1 has no recovery.
- Unix sockets only in this prototype (Linux/macOS/Termux Android); Windows
  would need the named-pipe equivalent. On Termux the plugin actions use the
  Termux `node` and `npm` binaries and unmodified Termux bash panes start the
  npm launcher through termux-exec.

## Compared to the in-process adapter

| | In-process adapter | This plugin |
| --- | --- | --- |
| herdr code in Freebuff binary | one isolated module | none |
| Activation | automatic from env | install plugin + one launch action |
| Pane identity | from environment, cannot mismatch | hello context, must be correct |
| Turn ids / seq / resume argv | preserved | preserved |
| Exact `prompt --wait` | yes | yes |
| Agent kind registration | no (hard-coded in herdr) | no (same) |
| Failure surface | exec failures isolated in-process | socket + consumer process lifecycle |
| Maintenance | versioned with Freebuff | versioned independently, herdr-side |

The plugin is the cleanest end state for the upstream conversation — the
Freebuff-side ask shrinks to the generic lifecycle hook alone — at the cost
of install friction and an extra process. The in-process adapter remains
the right prototype for proving the contract.

## Tests

```bash
npm test
```

Consumer tests cover full event-to-argv mapping, duplicate suppression with
monotonic seq, state coalescing, `LD_PRELOAD` scrubbing and resume-argv
validation (including `--model`/`--cwd` forwarding and the lifecycle env
wrapper), herdr failure isolation, two concurrent streams mapped by hello
pane with malformed lines ignored and disconnect release, invalid-hello
rejection, and a fake herdr executable recording argv and environment. They
also verify the copied v2 golden fixture (`schema_version` 2, revision >= 7,
checksum), replay every fixture sequence through the v2 translator with
monotonic reported `--seq`, valid `--state` values, duplicate
`turn_completed` suppression and a final release, cover the v2 snapshot
reconnect path (session re-established from snapshot plus hello cwd, covered
events ignored, tail applied), snapshot model forwarding and omission on
connect and reconnect, v2 disconnect/reconnect, strict v2 sequence
progression (fractional, forward-gap, duplicate, and out-of-order seqs
ignored), and v2 sessionId validation (missing/invalid/mismatched event
sessionId and conflicting snapshot sessionId rejected), and check that
plain v1 hello and `supported_versions: [1]` stay on v1. Recovery tests
cover released_session and hours_paywall Enter calls, duplicate blocker
suppression, the delayed second Enter and its cancellation on every
clearing fact, snapshot, and close, no keys for the non-key blockers
(`session_taken_over`, `session_expired`, `waiting_room_required`, `session_model_mismatch`,
`session_superseded`, `waiting_room_queued`, `admission_timeout`,
`admission_server_error`, `admission_refused`, `admission_failed`,
`admission_error`, and legacy `session_expired_error`), snapshot-only blocked
states, the env and option opt-outs (including server env), v1 ignoring
admission facts, scrubbed env
with argv arrays, and failure isolation. The actions tests
cover install, launch, and detached-consumer spawn with fakes.

## NixOS (declarative)

The flake in this repository packages the plugin and the lifecycle
Freebuff variant (glibc-loader wrapper, so the binary execs on NixOS)
and provides a NixOS module:

```nix
# flake.nix inputs
herdr-freebuff-lifecycle = {
  url = "github:MBanucu/herdr-plugin-freebuff-lifecycle";
  inputs.nixpkgs.follows = "nixpkgs";
};

# configuration.nix
imports = [ inputs.herdr-freebuff-lifecycle.nixosModules.default ];
programs.herdr-freebuff-lifecycle = {
  enable = true;
  user = "michi"; # whose herdr registry to manage
};
```

The module installs both packages from the store and registers the
plugin with `herdr plugin link <store path>` from a systemd user
oneshot at login. The launch action then runs the nix-packaged binary
via `FREEBUFF_LIFECYCLE_BIN` and never touches npm. Setting
`enable = false` unlinks the plugin at next login; removing the import
entirely leaves the registration in place (unlink once by hand).

The plugin package also provides a plain `freebuff` command in the
system profile, so no plugin action invocation is needed: typing
`freebuff` in a herdr pane ensures the consumer is running and starts
the lifecycle Freebuff in that same pane with socket and pane identity
wired (arguments pass through, e.g. `freebuff --continue <id>`).
Outside herdr it simply execs the lifecycle binary with no reporting.
The unwired binary remains available as `freebuff-lifecycle`.

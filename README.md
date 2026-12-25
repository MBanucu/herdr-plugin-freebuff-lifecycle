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
              release-agent) → sidebar, agent list, exact prompt --wait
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
the connection is a hello of exactly this form:

```json
{"type":"lifecycle_hello","version":1,"context":{"paneId":"wG:p29"},"pid":1234,"cwd":"/work"}
```

`context.paneId` is present when the host provides one; it is the pane the
plugin reports for. Every following line is one lifecycle event from the
contract (`seq`, `ts`, `type`, payload):

```json
{"type":"session_started","seq":1,"ts":1766275200000,"sessionId":"2026-12-24T19-17-26.360Z","cwd":"/work","model":"m-9a7e098cc1"}
{"type":"session_ready","seq":2,"ts":1766275200100,"sessionId":"s1"}
{"type":"state_changed","seq":3,"ts":1766275200200,"state":"working"}
```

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
   (version pinned in `actions.mjs`, currently `0.2.39-lifecycle.10`) into a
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
rejection, and a fake herdr executable recording argv and environment; the
actions tests cover install, launch, and detached-consumer spawn with fakes.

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

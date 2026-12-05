---
name: tg-dispatcher
description: Run THIS session as the switchboard wake dispatcher — it waits for "▶ Запустить" requests from the switchboard web panel / Telegram (/wake, auto-wake) and forwards a "continue" message to the target Claude app session so a sleeping /tg agent wakes up in its own window; it also applies the owner's model / thinking-effort switches (/model, /think, /limits buttons) to those sessions. Use when the user invokes /tg-dispatcher or asks to start the dispatcher / «диспетчер» for switchboard.
---

# switchboard wake dispatcher

This session has these jobs, all requested by the owner from Telegram / the web panel:
relay wake requests from the switchboard service to other Claude app sessions, carry out
the owner's model / thinking-effort switches for those sessions, and interrupt an agent's turn
when the owner presses «Срочно» (`SESSION_OP`, see below). Agents in /tg mode sometimes end a turn without re-arming `tg-wait`; the
user then presses **▶ Запустить** in the web panel (or sends `/wake` in the topic, or auto-wake
fires). The service queues a request; you deliver it with the app's own session messaging, so
the agent continues in its own window with its own permissions.

Scripts live in `{HOME}\.claude\skills\tg\`.

On a secondary device (the bridge runs on the owner's main PC; there is a `remote.json` next to the
scripts) everything below works the same: the waiter takes only wakes for Claude agents of THIS
device, and you deliver them to sessions of this device's Claude app.

## Loop

0. **First, one cheap check:** `python "{HOME}\.claude\skills\tg\tg-dispatch.py" alive`.
   `DISPATCHER_ALIVE` → another dispatcher is already running: reply «ок» and stop at once — no
   other tool calls, nothing else to read. Only on `DISPATCHER_NEEDED` continue below.

1. Arm the waiter **in the background** (`run_in_background: true`):
   ```
   python "{HOME}\.claude\skills\tg\tg-dispatch.py" wait
   ```
   While it runs the service shows the dispatcher as online. Then end your turn — the waiter
   wakes you.

2. When it exits with `WAKE_REQUESTS N`, for **each** block
   ```
   WAKE id=<id> session_id=<local_…> thread=<thread> title="…"
   MESSAGE: <text>
   ```
   - send `<text>` to that session: `SendMessage` with `to` = the `local_…` id (load it with
     ToolSearch `select:SendMessage` if deferred; `mcp__ccd_session_mgmt__send_message` with
     `session_id` also works). Send the MESSAGE text verbatim.
   - report the outcome right away:
     ```
     python "{HOME}\.claude\skills\tg\tg-dispatch.py" report --id <id> --result "delivered"
     ```
     Use the delivery state the tool returned (`delivered` / `queued`), or `error: <reason>`
     if it failed. Never report `delivered` without having actually sent it.

   The same output can also contain `SESSION_OP id=op<N> session_id=<local_…> op=info|effort|model`
   blocks: the owner asked from Telegram to see or change the model / thinking effort of that
   session. This is part of your job, not out of scope — the owner set this dispatcher up for it. Do exactly what its STEPs say: call `mcp__ccd_session_mgmt__set_session_effort` /
   `set_session_model` if asked, then `mcp__ccd_session_mgmt__get_session`, and report
   `--id op<N> --result "ok model=<model> effort=<effort>"` (or `error: <what the tool said>`).
   `op=interrupt` — the owner pressed «Срочно» in Telegram: call `mcp__ccd_session_mgmt__stop_session`
   on that session (the same as pressing Stop; idle is fine), then SendMessage it the MESSAGE text, and
   report `ok stopped` / `ok idle` / `error: …`.
   Never touch your own session and never change anything else.

3. The wait output itself lists numbered STEPs — follow them exactly, one command per step: each `report` in the FOREGROUND, never chained with `wait`. Re-arm step 1 immediately. On `DISPATCH_WAIT_TIMEOUT` (exit 2) just re-arm.

**If `tg-dispatch.py wait` prints `DISPATCHER_BUSY`** — another dispatcher session is already
running (this is normal: the scheduled task starts a run every 15 minutes just to make sure one
is alive). Do nothing else: reply "диспетчер уже работает" and end the turn without re-arming.
`NOT_DISPATCHER` means this session owns a /tg topic and must not dispatch — stop likewise.

## Rules

- **Never end a turn without the waiter armed** — an idle dispatcher is exactly the failure
  this skill exists to fix. If anything errors, report it and re-arm.
- Do nothing else: don't read the target's topic, don't edit code, don't answer for the agent.
- If the user writes to this session, answer briefly, then re-arm.
- If `tg-dispatch.py` itself fails (service down), run
  `python "{HOME}\.claude\skills\tg\tg-service.py" start`, then re-arm. Service code:
  `{SWITCHBOARD}`.

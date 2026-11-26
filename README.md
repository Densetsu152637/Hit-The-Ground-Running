# Hit The Ground Running

A Claude Code mod that keeps long, agent-heavy sessions inside the plan's usage limits and gets them going again after a cap resets.

- **Usage push.** The plan's 5-hour and weekly readings (pushed by the engine as `session.measure`) are compared with tiers. Each time a tier is crossed the model gets one short hidden note, so it knows how much room is left without being asked.
- **Spawn gate.** Near a limit the mod refuses new subagents. Running agents finish and `SendMessage` to them still works. It matches the agent-pool usage gate of the workflow this mod was written for. Once a window is used up and the session runs on usage credits, the gate stays open. `/htgr-gate` switches it off, or suspends it until the 5-hour reset, for the session and the sessions it starts, or for all sessions with `all`.
- **Auto-pause.** At 90% of the 5-hour limit, every session with a running turn stops and schedules its resume for the 5-hour reset, as `/htgr-pause` would.
- **End-of-week cleanup.** When weekly usage closes the gate, each working session is asked once to prune itself before the weekly limit stops it. See [End-of-week cleanup](#end-of-week-cleanup).
- **Auto-resume.** When a rate-limit stop is a real plan cap, the mod waits for the reset and then sends a clearly labeled resume prompt.
- **Compaction before resume.** If more than 25% of the context window is in use when the limits have reset, the session is compacted first, with instructions that keep the plan, decisions, subagent assignments, commits and the exact next step.
- **Instructions loader.** Every session start, clear, compaction, resume or fork hands the model your `~/.claude/CLAUDE.md` again (imports expanded), so your instructions hold for the whole session; with `workflowDir` set it adds that workflow's root instructions and what to read before acting. See [Instructions loader](#instructions-loader).

## Tiers and the gate

| Window | Warn note | Gate closes | Gate reopens |
| - | - | - | - |
| 5-hour | 70% | 85% | when the window resets |
| Weekly | 90% | 95% | when the window resets |

Notes are edge-triggered, once per window per reset period. A jump from below the warn tier straight to the gate gives the gate note alone. When the gate closes you also get a toast; when the window resets one "gate reopened" note and toast follow.

### Usage credits

The gate protects plan usage; once a window reads 100% before its reset there is none left to protect. A session that still gets responses then is running on usage credits (extra usage), and one without credits is refused by the API anyway, so the gate does not clamp: while any window is used up it stays open, whatever the other window reads. Crossing into credits gives one note and toast, and the gate of that session suspends itself until the next 5-hour reset as `/htgr-gate suspend` would (`⏸ Gate suspended until HH:MM (credits)` in the status line; `💳 Gate open (credits)` when no 5-hour reset is known). If a window is still used up at that reset, it suspends again until the next one. When the used-up window resets the session is back on plan usage and the tiers apply again. The engine reports no credit balance to mods, so this is read from the windows alone, and any agent cap for credits is the workflow's to keep.

A pending resume still waits for the plan windows to drop below their gate tiers, as before.

### Switching the gate off

`/htgr-gate off` switches the gate off until `/htgr-gate on`; `/htgr-gate suspend` suspends it until the next 5-hour reset, after which it holds again (so a weekly window still at its gate tier closes it at once). With no argument the command toggles. While it is off, spawns are not refused, the tier notes still come but tell the model the gate is off, and the status line shows `⚪ Gate off`, or `⏸ Gate suspended until HH:MM`. Switching it off while the gate is closed gives the model one note that subagents may be spawned again; switching it on while a window is at its gate tier closes the gate at once, with the usual note. The switch does not touch auto-pause or the resumes. When usage runs out the mod sets the suspension itself (see Usage credits) but never replaces a manual `off`; `/htgr-gate on` after an automatic suspension keeps the gate on for the rest of that 5-hour period.

**Scope.** By default the switch applies to the session it was typed in and to the sessions that session starts, never to the session above it:

- **Sessions it starts.** When a session starts another through the desktop app's session tools (`start_session`, `hand_off_to_session`), the mod adds one line to the new session's brief: `[Hit The Ground Running] parent session: <id>`. The new session's mod reads it from its opening prompt and from then on takes the nearest parent's switch, all the way up the chain, unless it has its own. A parent's change reaches its children at their next spawn check. The status line marks an inherited switch `(inherited)`. A parent's automatic suspension (usage credits) is its own and is not inherited.
- **Overriding.** `/htgr-gate on` in a child keeps its gate on whatever its parent says, and the sessions it starts follow it; `/htgr-gate off` there replaces the inherited switch with its own.
- **All sessions.** `/htgr-gate off all`, `suspend all` and `on all` set a switch for every session. A session's own switch and its parents' come first, so a session that typed `/htgr-gate on` keeps its gate. The status line marks it `(all)`.

A session's switch and its parent link are dropped when it ends; `all` stays until switched on (or, suspended, until the 5-hour reset). Sessions started by hand in the app, or by any other route, carry no mark and are not linked.

While the gate is closed the mod answers `{ deny }` to the `Agent` tool and to `agent.spawn` (workflow agents and teammates included). A resumed agent is not a new one and passes. The hooks fail open, as Claude Code hooks do, except that each carries a `.catch` that refuses only while the gate is closed, so a failed check never blocks spawning when usage is low.

The status line shows a compact reading after the mod's name: `🟢 Gate open  ·  5h ▰▰▰▱▱ 62%  ·  wk ▰▰▱▱▱ 41%  ·  ⏰ Resume 06:03 (in 2h14m)`. A window at its warn tier gets ⚠; a closed gate shows 🔴 Gate closed; usage credits show 💳 Gate open (credits); a switched-off gate shows ⚪ Gate off; a suspended one ⏸ Gate suspended until HH:MM.

## End-of-week cleanup

When the weekly window reaches its gate tier (95%) and that closes the gate, the session is asked, once per weekly period, to prune itself before the limit stops it: finish or checkpoint the current step, spawn no new subagents, commit (and push where its instructions say), stop the processes it started, close out finished tasks and scratch files, and leave a short handoff with the exact next step, then stop unless you say otherwise. A running turn gets this as a note; an idle session that has done work gets it as a labeled prompt, so it acts on it. A session with no prompts yet, or one halted waiting for a resume, gets the note alone and no turn is started. A toast says so.

It is sent only when usage closes the gate: not while the gate is switched off (its own switch, a parent's or `all`), not when `/htgr-gate on` closes it later, not on usage credits, and never for the 5-hour gate. A session only sees readings from its own responses, so a session idle for the whole crossing is not asked. `weeklyCleanup: off` turns it off.

## Auto-resume

A resume is scheduled from three sources:

1. **A rate-limit cap.** On a `StopFailure` with `error: "rate_limit"` the mod reads this session's usage. Only if some window reads at or above its gate tier (5-hour 85%, weekly 95%) with a reset still ahead is it treated as a plan cap; a transient 429 is ignored and nothing is scheduled.
2. **`/htgr-pause`**, typed (see below) or automatic (next section).
3. **A stored schedule.** The schedule is kept in the mod's store (`{ sessionId, resetsAt, reason, attempts }` plus the fire time), so an app restart or a mod reload re-arms it when the session starts again. A schedule more than a day overdue is dropped.

The resume fires at the reset plus 30 to 90 seconds of jitter. About a minute before, a toast says so; `/htgr-cancel` stops it. At fire time the mod:

1. waits for the session to be idle (it retries every 30 seconds for up to 10 minutes);
2. re-reads the usage. If a window is still at its gate tier it re-arms for that window's reset. That counts as an attempt; after 2 re-arms it stops and tells you (toast and notification);
3. compacts if the context is over 25% (below);
4. submits: *"Usage limits reset (Hit The Ground Running). Continue where you stopped; re-check the agent-pool usage gate before spawning. If a limit is hit again, stop."* The model reads it as a message from this mod.

Safety: if you type anything in the session after the halt, the schedule is cancelled; you are back. Prompts from background tasks, the mod's own commands and `isMeta` rows do not count. The mod never approves anything: permission prompts still wait for you.

### Auto-pause at 90% of the 5-hour limit

When a 5-hour reading reaches the `autoPause` tier (90% by default) while a session's main turn is running, the mod does in that session what `/htgr-pause` does: it stops the turn and schedules a resume at the 5-hour reset (plus jitter), with a toast. Every session with the mod runs this on its own readings, so every chat that is working when usage crosses the tier pauses; an idle chat has nothing to stop and pauses on its first response if it starts working later in the same period.

It fires once per session per 5-hour period (remembered across reloads): typing a prompt after an auto-pause cancels the resume as usual, and the session then keeps working until the next reset. `autoPause` takes `85`, `90` (default), `95` or `off`.

### The reading is this session's last API response

The engine hands the mod the rate-limit figures of the last response. After a cap that reading stays frozen at the pre-halt value. The mod treats a window whose reset time has passed as reset (0%), which is what makes "the limits have reset" checkable without a fresh response. It cannot see usage spent by other sessions or devices since then; if they used the new window up, the resume simply hits the limit again and the mod, being at a new `StopFailure`, schedules the next reset.

### Compaction before resume

Compaction runs only when **both** hold:

1. the limits have reset (re-checked readings are below the gate tiers) and the session is idle between turns, so `$.session.compact` can run; and
2. more than 25% of the context window is used, from the last response's token count over the window. If the size cannot be read, compaction is skipped.

Never during a cap, never while gated. If compaction fails or a hook vetoes it, the resume still goes and a toast says so.

## Native auto-continue and the `fiveHourResume` option

Claude Code already has an auto-continue for 5-hour caps: the desktop app's **Auto-continue when limits reset** checkbox on the session-limit card, and the CLI's `autoContinueAtUsageLimit` setting (**Continue automatically at usage limit** in `/config`). The two are separate switches. Neither covers the weekly limit. To avoid two resumes, the mod has two modes:

| `fiveHourResume` | Behaviour |
| - | - |
| `native` (default) | The mod does not resume 5-hour caps. It tells you the native one is expected, and takes no action. **No compaction happens in this mode:** the host refuses a compaction raised from the prompt hook (it would run under the turn that hook holds), and the mod cannot tell in advance that the native resume is about to fire. |
| `mod` | The mod owns 5-hour resumes, including compaction. **Turn the native auto-continue off** (desktop checkbox; `autoContinueAtUsageLimit: false`) or both will resume the session. |

Recommended: if you want compaction before 5-hour resumes, use `fiveHourResume: mod` and switch the native one off. Otherwise leave the default and the native resume, and use the mod for the gate and the notes.

`weeklyResume` (`on` by default, or `off`) controls weekly caps, which only this mod resumes. `/htgr-pause`, typed or automatic (`autoPause`, above), is always the mod's.

Set these in the plugin's config menu or under `pluginConfigs` in settings.

## Instructions loader

Claude Code loads `~/.claude/CLAUDE.md` at the start, but a long session drifts from it, and a compaction summary carries none of its rules. So at every session start, `/clear`, compaction, resume or fork, the mod answers the main session's `SessionStart` with that file again, as extra context. Subagents start through `SubagentStart` and never get it.

- **Your instructions (`userInstructions`, on by default).** `~/.claude/CLAUDE.md` with its `@path` import lines replaced by the files they name, as the host reads them: up to five levels deep, each file once, relative links made absolute from each file's folder. An import that cannot be read stays as its line with a note to read it. A fresh session is told to follow it from its first action; a compacted or resumed one, that it is the rules again. `off` turns this part off.
- **An agent workflow (`workflowDir`, off unless set).** The absolute path of an [Agent-Custom-Workflow](https://github.com/Densetsu152637/Agent-Custom-Workflow)-style checkout. Its `workflows/AGENTS.root.md` comes in full as well, and its own `CLAUDE.md` (with `@AGENTS.md` and the rest) when your file does not import it already. The lead then changes:
  - **Start or `/clear`:** a mandatory first action. The model must read `workflows/root-delegation.md`, `personalities/README.md` and the selected personality before any other tool call or reply.
  - **Compaction, resume or fork:** a recovery instruction. The model re-reads the root owners the summary dropped, reloads the personality and sends a restored checkpoint.

  The personality is the first `Personality:` line in `~/.claude/CLAUDE.md`, else in the workflow's `CLAUDE.md`. A workflow file that cannot be read is named for the model to read itself.

Each context entry stays under the host's 10,000-character limit for one: a longer file is split at line ends into several.

## Keep the computer awake

A timer in a sleeping machine does not fire, and the mod cannot wake it. For an unattended resume:

- Desktop app: **Settings > This computer > System > Keep computer awake**. The app must stay open; a closed laptop lid still sleeps the machine.
- CLI: the terminal session must be open and the machine awake.

If the machine slept through a reset, the resume fires shortly after the session loads again (up to a day late), unless you typed first.

## Commands

| Command | What it does |
| - | - |
| `/htgr` | Readings, gate state, the pending resume and its re-arm count, the options. |
| `/htgr-pause [HH:MM \| reset]` | Stops the running turn if there is one and schedules a resume at the local time `HH:MM` (the next time that clock reads) or, with `reset` or no argument, at the next 5-hour reset. Use it to park work deliberately. |
| `/htgr-gate [on \| off \| suspend] [all]` | Switches the agent-pool gate on or off, or suspends it until the next 5-hour reset, for this session and the sessions it starts; with `all`, for every session. No argument toggles it. |
| `/htgr-cancel` | Cancels the pending resume. |

## Not feasible

- **Compacting subagents.** `$.session.compact` takes no agent id, so a subagent's context cannot be compacted from a mod. Subagents keep their own context, and their results flow back through the main session, which is the one this mod compacts.
- **Compaction during a cap.** The summary is a model request; it needs usage. The mod only compacts after the reset.
- **Compaction in `native` mode** (see above). Use `mod` mode.
- **Waking a sleeping machine.** See above.
- **Account-wide fresh usage.** The mod has this session's last API response, not a live account query.

## Install

In a terminal session:

```
/plugin install hit-the-ground-running --marketplace Densetsu152637/Hit-The-Ground-Running
```

From a shell:

```
claude plugin install hit-the-ground-running --marketplace Densetsu152637/Hit-The-Ground-Running
```

In the desktop app, where `/plugin` does not run: click + next to the prompt box, then Plugins, Add marketplace with `Densetsu152637/Hit-The-Ground-Running`, then Add plugin.

Requires a Claude Code build with function-hook mods (2.1.308 was used to build and test).

## Develop

```
claude plugin validate .
claude plugin test .
```

The hooks module is `hooks/register.ts`, pure helpers are in `hooks/logic.ts`, and the tests run the module against an in-memory engine (`hooks/harness.ts`).

## License

MIT. See `LICENSE`.

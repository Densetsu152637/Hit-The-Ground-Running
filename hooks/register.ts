import type { EngineInterface, Register, SessionRateLimit, Timer } from 'claude-code'

import {
  COMPACT_ABOVE, GATE, LABEL, MAX_REARMS, SHORT, WARN,
  atGate, contextPercent, effective, exhausted, fmtClock, fmtDuration, gating, jitter, levelOf, meter, parseWhen, pct,
  expandImports, loaderContext, personalityOf,
} from './logic'
import type { Effective, Kind, Workflow } from './logic'

// Hit The Ground Running: pushes the plan's usage readings to the model, closes the agent-pool gate (no new
// subagents) near a limit, and resumes the session after a cap resets, compacting first when the context is big.

const TAG = '[Hit The Ground Running]'
const RESUME_PROMPT =
  'Usage limits reset (Hit The Ground Running). Continue where you stopped; re-check the agent-pool usage gate before spawning. If a limit is hit again, stop.'
const COMPACT_INSTRUCTIONS = [
  'Hit The Ground Running is compacting before an automatic resume after a usage-limit reset.',
  'Preserve, in this order: the user\'s goals and acceptance checks; the task list or plan and the status of each item;',
  'decisions made and why; active and queued subagent assignments with their agent IDs and what each was asked to do;',
  'files changed and commit SHAs; and the exact next step to take when work resumes.',
].join(' ')
/** The end-of-week cleanup, once per weekly period when the weekly window reaches its gate tier. */
const cleanupText = (when: string, percent: string): string =>
  `${TAG} Weekly usage ${percent}${when}: end-of-week cleanup. The weekly limit is close, so prune this session before ` +
  'it stops: finish or checkpoint the current step instead of starting new work; let running subagents finish and spawn ' +
  'no new ones; commit finished work (and push it where your instructions say to); stop the processes you started; close ' +
  'out finished tasks and remove scratch files; and leave a short handoff (state, open items, the exact next step) so ' +
  'the work can resume after the weekly reset. Then stop, unless the user asks otherwise.'

const GATE_DENY =
  `${TAG} Agent-pool usage gate is closed: spawn no new subagents; let running ones finish, or wait for the reset. Messaging a running agent (SendMessage) is still allowed.`

const MS_MIN = 60_000
const REOPEN_SLACK_MS = 2_000
const PERIOD_SLACK_MS = 10 * MS_MIN
const MAX_OVERDUE_MS = 24 * 3_600_000
const NATIVE_KEEP_MS = 6 * 3_600_000
const DEFER_MS = 30_000
const MAX_DEFER = 20
const WARN_BEFORE_MS = MS_MIN
const TICK_MS = 15_000
const NO_READING_RETRY_MS = 15 * MS_MIN

type Owner = 'mod' | 'native'
type Reason = 'rate_limit-5h' | 'rate_limit-weekly' | 'pause' | 'native-5h'

/** The pending resume: persisted in `$.store` so a reload or an app restart can arm it again. */
type Resume = {
  sessionId: string
  /** When the cap resets (or the time the user paused until), epoch ms. */
  resetsAt: number
  /** When the resume actually fires: resetsAt plus jitter. */
  fireAt: number
  reason: Reason
  attempts: number
  haltedAt: number
  owner: Owner
}

type Tier = { resets: number; level: number }

/**
 * The switch on the gate, kept per session (other sessions keep their own): off until `until` (epoch ms), or until
 * switched on (null). `auto` marks a suspension the mod set itself because this session's usage ran out.
 */
type GateOff = { until: number | null; at: number; auto?: boolean }

/** A session's explicit `/htgr-gate on` over a switch it would otherwise take from a parent session or `all`. */
type GateOn = { on: true; at: number }

/** Where the switch in effect comes from: this session, a session that started it (or one above), or every session. */
type Source = 'own' | 'parent' | 'all'
type Switch = GateOff & { source: Source }

/** Keys of the switch shared by every session before it became per-session: removed on start. */
const LEGACY_GATE_KEYS = ['gate-off', 'gate-auto-skip']
/** The switch for every session (`/htgr-gate off all`); a session's own switch and its parents' come first. */
const GLOBAL_GATE_KEY = 'gate-off:all'
/** How far up the chain of parent sessions a switch is looked for. */
const MAX_PARENT_DEPTH = 8
/** Appended to a session brief so the session it starts knows its parent; read back by that session's mod. */
const PARENT_MARK = `${TAG} parent session:`
const PARENT_RE = /\[Hit The Ground Running\] parent session: ([A-Za-z0-9_-]{1,128})/
/** The tools that start a session from this one, and the argument that carries the brief. */
const SESSION_STARTERS: Record<string, string> = {
  mcp__ccd_session__start_session: 'prompt',
  mcp__ccd_session__hand_off_to_session: 'remaining_plan',
}

const isGateOff = (v: unknown): v is GateOff => {
  const g = v as GateOff | null
  return typeof g === 'object' && g !== null && typeof g.at === 'number' && (g.until === null || typeof g.until === 'number')
}

const isGateOn = (v: unknown): v is GateOn => {
  const g = v as GateOn | null
  return typeof g === 'object' && g !== null && g.on === true && typeof g.at === 'number'
}

// Machine origins of a prompt: everything else (composer, bridge, sdk, unclassified, channel) may be the person.
const MACHINE_ORIGINS = new Set([
  'task-notification', 'scheduled-trigger', 'peer', 'peer-send-message', 'projects-relay', 'coordinator', 'observer',
  'observer-activity', 'auto-continuation', 'plugin',
])

const isResume = (v: unknown): v is Resume => {
  const r = v as Resume | null
  return (
    typeof r === 'object' && r !== null && typeof r.sessionId === 'string' && typeof r.resetsAt === 'number' &&
    typeof r.fireAt === 'number' && typeof r.attempts === 'number' && (r.owner === 'mod' || r.owner === 'native') &&
    typeof r.reason === 'string' && typeof r.haltedAt === 'number'
  )
}

const freshState = () => ({
  sid: '',
  gated: false,
  /** A window is used up, so the session runs on usage credits and the gate stays open. */
  credits: false,
  /** The gate is switched off by the person (`/htgr-gate`); the readings and notes go on. */
  off: null as Switch | null,
  offTimer: null as Timer | null,
  tiers: {} as Partial<Record<Kind, Tier>>,
  eff: [] as Effective[],
  resume: null as Resume | null,
  fireTimer: null as Timer | null,
  warnTimer: null as Timer | null,
  tick: null as Timer | null,
  reopenTimer: null as Timer | null,
  deferrals: 0,
  firing: false,
  mainTurn: '',
  /** The 5-hour reset whose period this session was already auto-paused in, epoch ms (0: none). */
  pausedFor: 0,
})

let s = freshState()

const cfg = { ownsFiveHour: false, resumesWeekly: true, weeklyCleanup: true, autoPauseAt: null as number | null, workflowDir: '', userInstructions: true }

const resumeKey = () => `resume:${s.sid}`
const tiersKey = () => `tiers:${s.sid}`
const gateOffKey = () => `gate-off:${s.sid}`
/** The 5-hour reset of a period in which the person switched an automatic suspension back on: none again then. */
const autoSkipKey = () => `gate-auto-skip:${s.sid}`
/** The session that started this one, when its brief carried the parent mark. */
const parentKey = (sid = s.sid) => `parent:${sid}`

const toast = ($: EngineInterface, text: string, timeoutMs = 8000) => {
  try { $.ui.toast(text, { timeoutMs }) } catch { /* a surface without toasts */ }
}

const note = async ($: EngineInterface, text: string) => {
  try {
    await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } })
  } catch { /* the engine refused the row: the gate still holds through the tool hooks */ }
}

const gateText = (windows: readonly Effective[], now: number): string =>
  windows.map(x => `${LABEL[x.kind]} usage ${pct(x.percent)}${x.resetsAt ? ` (resets ${fmtClock(x.resetsAt, now)})` : ''}`).join(' and ')

const offText = (off: GateOff, now: number): string =>
  off.until === null ? 'until switched back on' : `until ${fmtClock(off.until, now)}`

const SOURCE_TEXT: Record<Source, string> = { own: '', parent: ' (from a parent session)', all: ' (all sessions)' }
const SOURCE_SHORT: Record<Source, string> = { own: '', parent: ' (inherited)', all: ' (all)' }

/** A stored off switch still in force: an until-reset switch that has lapsed is removed (when `own`) and reads as none. */
const liveOff = async ($: EngineInterface, key: string, now: number, own: boolean): Promise<GateOff | null> => {
  const saved = await $.store.get(key)
  if (!isGateOff(saved)) return null
  if (saved.until !== null && saved.until <= now) {
    if (own) await $.store.delete(key)
    return null
  }
  return saved
}

/** The chain of sessions above this one, nearest first, as the parent marks recorded it. */
const parents = async ($: EngineInterface): Promise<string[]> => {
  const chain: string[] = []
  let sid = s.sid
  for (let i = 0; i < MAX_PARENT_DEPTH; i++) {
    const up = await $.store.get(parentKey(sid))
    if (typeof up !== 'string' || up === s.sid || chain.includes(up)) break
    chain.push(up)
    sid = up
  }
  return chain
}

/**
 * The switch this session takes from above, ignoring its own: the nearest parent session's (a switch flows down to the
 * sessions a session starts, never up), else the one for all sessions. A parent's explicit `/htgr-gate on` stops the
 * search there; a parent's automatic suspension is its own and is not inherited.
 */
const inheritedOff = async ($: EngineInterface, now: number): Promise<Switch | null> => {
  for (const sid of await parents($)) {
    const key = `gate-off:${sid}`
    if (isGateOn(await $.store.get(key))) return null
    const up = await liveOff($, key, now, false)
    if (up && !up.auto) return { until: up.until, at: up.at, source: 'parent' }
  }
  const all = await liveOff($, GLOBAL_GATE_KEY, now, true)
  return all ? { ...all, source: 'all' } : null
}

/** The switch in effect for this session: its own (an explicit `on` included), else the one it inherits. */
const gateOff = async ($: EngineInterface, now: number): Promise<Switch | null> => {
  s.sid ||= await $.session.id()
  if (isGateOn(await $.store.get(gateOffKey()))) return null
  const own = await liveOff($, gateOffKey(), now, true)
  if (own) return { ...own, source: 'own' }
  return inheritedOff($, now)
}

// ---- status line -------------------------------------------------------------------------------------------------

const setStatus = ($: EngineInterface, now: number) => {
  try {
    // Plain text is all a status line takes: block meters and colored dots stand in for a drawing.
    const credits = s.credits ? ' (credits)' : ''
    const parts = [
      s.off ? (s.off.until === null ? `⚪ Gate off${SOURCE_SHORT[s.off.source]}${credits}` : `⏸ Gate suspended until ${fmtClock(s.off.until, now)}${SOURCE_SHORT[s.off.source]}${credits}`)
        : s.credits ? '💳 Gate open (credits)'
        : s.gated ? '🔴 Gate closed' : '🟢 Gate open',
    ]
    if (s.eff.length === 0) parts.push('waiting for a usage reading')
    else parts.push(...s.eff.map(x => `${SHORT[x.kind]} ${meter(x.percent)} ${Math.round(x.percent)}%${levelOf(x.kind, x.percent) === 1 ? ' ⚠' : ''}`))
    const r = s.resume
    if (r?.owner === 'mod') parts.push(`⏰ Resume ${fmtClock(r.fireAt, now)} (in ${fmtDuration(r.fireAt - now)})`)
    else if (r?.owner === 'native') parts.push(`⏰ Native resume ~${fmtClock(r.resetsAt, now)}`)
    $.ui.status(parts.join('  ·  '))
  } catch { /* no status line on this surface */ }
}

const refreshStatus = async ($: EngineInterface) => setStatus($, await $.clock.now())

// ---- usage tiers and the gate -----------------------------------------------------------------------------------

const persistTiers = async ($: EngineInterface) => {
  await $.store.set(tiersKey(), { tiers: s.tiers, gated: s.gated, credits: s.credits, pausedFor: s.pausedFor })
}

/**
 * Compares a reading with the tiers: one note per tier crossing per reset period, one when the gate reopens, and one
 * when a used-up window moves the session onto usage credits, where the gate stays open.
 */
const evaluate = async ($: EngineInterface, readings: readonly SessionRateLimit[]) => {
  const now = await $.clock.now()
  const eff = effective(readings, now)
  s.eff = eff
  let off = await gateOff($, now)
  const usedUp = exhausted(eff)
  const isCredits = usedUp.length > 0
  // Usage ran out: suspend the gate until the 5-hour reset, unless the person switched it back on in this period.
  let isAutoSuspended = false
  const five = eff.find(x => x.kind === 'five_hour' && x.resetsAt !== undefined && x.resetsAt > now)
  if (isCredits && off === null && five?.resetsAt !== undefined) {
    const skip = await $.store.get(autoSkipKey())
    if (typeof skip !== 'number' || Math.abs(skip - five.resetsAt) > PERIOD_SLACK_MS) {
      off = { until: five.resetsAt, at: now, auto: true, source: 'own' }
      await $.store.set(gateOffKey(), { until: off.until, at: off.at, auto: true })
      isAutoSuspended = true
    }
  }
  const isLapsed = s.off !== null && s.off.until !== null && off === null
  s.off = off
  const notes: string[] = []
  let gateNoted = false
  let cleanup = ''
  for (const x of eff) {
    const t = s.tiers[x.kind] ?? (s.tiers[x.kind] = { resets: 0, level: 0 })
    if (x.isExpired) t.level = 0
    else {
      if (t.resets && x.resetsAt !== undefined && Math.abs(x.resetsAt - t.resets) > PERIOD_SLACK_MS) t.level = 0
      if (x.resetsAt !== undefined) t.resets = x.resetsAt
    }
    const level = levelOf(x.kind, x.percent)
    if (level <= t.level) continue
    t.level = level
    const when = x.resetsAt ? ` (resets ${fmtClock(x.resetsAt, now)})` : ''
    if (level === 2) {
      // On credits the gate does not close; the credits note below says so instead.
      if (isCredits) continue
      gateNoted = true
      // Only usage closing the gate asks for the cleanup: not with the gate switched off, nor `/htgr-gate on` later.
      if (x.kind === 'seven_day' && cfg.weeklyCleanup && !off) cleanup = cleanupText(when, pct(x.percent))
      notes.push(off
        ? `${TAG} ${LABEL[x.kind]} usage ${pct(x.percent)}${when}. The agent-pool gate is switched off by the user${SOURCE_TEXT[off.source]} ${offText(off, now)}: subagents may still be spawned; keep them to what the task needs.`
        : `${TAG} ${LABEL[x.kind]} usage ${pct(x.percent)}${when}. Agent-pool gate closed: spawn no new subagents; let running ones finish.`)
    } else {
      notes.push(`${TAG} ${LABEL[x.kind]} usage ${pct(x.percent)}${when}. Approaching the agent-pool gate at ${GATE[x.kind]}%: keep new subagent spawns to what the task needs.`)
    }
  }
  const closing = gating(eff)
  const isGated = closing.length > 0 && off === null
  if (isLapsed) toast($, 'Agent-pool gate switched back on: the 5-hour window reset.')
  let toastText = ''
  const wasCredits = s.credits
  s.credits = isCredits
  if (isCredits) {
    s.gated = false
    const state = isAutoSuspended && off ? `suspended ${offText(off, now)}, the 5-hour reset` : 'open'
    if (!wasCredits) {
      toastText = `Running on usage credits (${gateText(usedUp, now)}): agent-pool gate ${state}.`
      notes.push(`${TAG} ${gateText(usedUp, now)}: plan usage is used up, so work now draws on usage credits. Agent-pool gate ${state}: subagents may be spawned within the workflow's usage-credits agent cap.`)
    } else if (isAutoSuspended) {
      toastText = `Usage still used up: agent-pool gate ${state}.`
      notes.push(`${TAG} ${gateText(usedUp, now)}: still on usage credits. Agent-pool gate ${state}.`)
    }
  } else if (isGated && !s.gated) {
    s.gated = true
    toastText = `Agent-pool gate closed: ${gateText(closing, now)}. No new subagents until it resets.`
    if (!gateNoted) notes.push(`${TAG} ${gateText(closing, now)}. Agent-pool gate closed: spawn no new subagents; let running ones finish.`)
  } else if (off && s.gated) {
    s.gated = false
    toastText = `Agent-pool gate switched off ${offText(off, now)}.`
    notes.push(`${TAG} The user switched the agent-pool gate off${SOURCE_TEXT[off.source]} ${offText(off, now)}${closing.length > 0 ? ` (${gateText(closing, now)})` : ''}: subagents may be spawned again; keep them to what the task needs.`)
  } else if (!isGated && (s.gated || wasCredits)) {
    s.gated = false
    const readingsText = eff.map(x => `${LABEL[x.kind]} ${pct(x.percent)}`).join(', ')
    toastText = 'Agent-pool gate reopened: usage limits reset.'
    notes.push(`${TAG} Usage limits reset${readingsText ? ` (${readingsText})` : ''}. Agent-pool gate reopened: subagents may be spawned again, within the workflow's usage gates.`)
  }
  for (const text of notes) await note($, text)
  if (toastText) toast($, toastText)
  if (cleanup) await askCleanup($, cleanup)

  s.reopenTimer?.cancel()
  s.reopenTimer = null
  // Re-read once the windows holding the gate closed (or the session on credits) have reset.
  const holding = isCredits ? usedUp : closing
  if (holding.length > 0) {
    const until = Math.max(...holding.map(x => x.resetsAt ?? now + NO_READING_RETRY_MS))
    s.reopenTimer = $.clock.after(Math.max(until - now, 0) + REOPEN_SLACK_MS, () => { void recheck($) })
  }
  s.offTimer?.cancel()
  s.offTimer = null
  // An until-reset switch lapses at the reset: re-read then, so a window still at its gate tier closes the gate again.
  if (off?.until != null) s.offTimer = $.clock.after(Math.max(off.until - now, 0) + REOPEN_SLACK_MS, () => { void recheck($) })
  await persistTiers($)
  setStatus($, now)
  await autoPause($, eff, now)
}

/**
 * Hands the session its end-of-week cleanup: a note the running turn reads, or, when the session is idle after doing
 * work, a labeled prompt so the cleanup still happens before the weekly limit stops it. A session with no prompts yet
 * has nothing to prune, and one waiting on a resume is halted: those get the note alone, and no turn is started.
 */
const askCleanup = async ($: EngineInterface, text: string) => {
  toast($, 'Weekly limit close: end-of-week cleanup asked (Hit The Ground Running).', 10_000)
  let hasWork = false
  if (!s.mainTurn && !s.resume) {
    try { hasWork = (await $.session.turns()) > 0 } catch { /* unknown: do not start a turn */ }
  }
  if (!hasWork) {
    await note($, text)
    return
  }
  try { await $.prompt.submit({ text }) } catch { await note($, text) }
}

const recheck = async ($: EngineInterface) => {
  try { await evaluate($, (await $.session.usage()).rateLimits) } catch { /* the next measurement tries again */ }
}

/** The gate as the usage stands now, read fresh: the spawn hooks do not trust a cached verdict. */
const gateNow = async ($: EngineInterface): Promise<string | null> => {
  const now = await $.clock.now()
  if (await gateOff($, now)) return null
  const eff = effective((await $.session.usage()).rateLimits, now)
  const text = gateText(gating(eff), now)
  return text ? `${TAG} Agent-pool usage gate is closed (${text}): spawn no new subagents; let running ones finish, or wait for the reset. Messaging a running agent (SendMessage) is still allowed.` : null
}

// ---- workflow loader ---------------------------------------------------------------------------------------------

/** The first `Personality:` line of the workflow's CLAUDE.md or the user's ~/.claude/CLAUDE.md. */
const findPersonality = async ($: EngineInterface, root: string): Promise<string | undefined> => {
  const home = ((await $.env.get('USERPROFILE')) || (await $.env.get('HOME')) || '').replace(/\\/g, '/')
  for (const path of [home && `${home}/.claude/CLAUDE.md`, `${root}/CLAUDE.md`]) {
    if (!path) continue
    try {
      const found = personalityOf(await $.fs.read(path) as string)
      if (found) return found
    } catch { /* missing: try the next */ }
  }
  return undefined
}

/**
 * The loader's context entries for this start; none when both parts are off. The user's ~/.claude/CLAUDE.md comes with
 * its imports expanded (for this workflow it imports the workflow's CLAUDE.md, which imports AGENTS.md); a workflow's
 * own CLAUDE.md is added when the user's file does not reach it. An unreadable file is named for the model to read.
 */
const workflowNote = async ($: EngineInterface, source: string): Promise<string[]> => {
  const root = cfg.workflowDir
  if (!root && !cfg.userInstructions) return []
  const read = async (path: string) => (await $.fs.read(path)) as string
  const home = ((await $.env.get('USERPROFILE')) || (await $.env.get('HOME')) || '').replace(/\\/g, '/').replace(/\/+$/, '')
  const userPath = home ? `${home}/.claude/CLAUDE.md` : '~/.claude/CLAUDE.md'
  const notes: string[] = []
  const seen = new Set<string>()
  const parts: string[] = []
  if (cfg.userInstructions && home) {
    try {
      parts.push(await expandImports(await read(userPath), `${home}/.claude`, read, 5, seen))
    } catch { /* no user instructions: nothing to add */ }
  }
  let workflow: Workflow | undefined
  if (root) {
    try {
      workflow = { root, rootText: await read(`${root}/workflows/AGENTS.root.md`), personality: await findPersonality($, root) }
    } catch {
      notes.push(`${TAG} Workflow loader: ${root}/workflows/AGENTS.root.md could not be read. Read it and ${root}/CLAUDE.md yourself before acting, as the top-level root.`)
    }
    // The workflow's CLAUDE.md points on to the rest (`@AGENTS.md`, the host adapter); unless the user's file imported it.
    const top = `${root}/CLAUDE.md`
    if (!seen.has(top.toLowerCase())) {
      seen.add(top.toLowerCase())
      try {
        parts.push(`(${top}, imported by the workflow loader)\n${await expandImports(await read(top), root, read, 5, seen)}`)
      } catch {
        notes.push(`${TAG} Workflow loader: ${top} could not be read. Read it and the files it imports yourself before acting.`)
      }
    }
  }
  const userText = parts.length > 0 ? parts.join('\n\n') : undefined
  if (!userText && !workflow) return notes
  return [...loaderContext(source, userPath, userText, workflow), ...notes]
}

// ---- pending resume ---------------------------------------------------------------------------------------------

const stopTimers = () => {
  s.fireTimer?.cancel(); s.fireTimer = null
  s.warnTimer?.cancel(); s.warnTimer = null
  s.tick?.cancel(); s.tick = null
}

const forget = async ($: EngineInterface) => {
  stopTimers()
  s.resume = null
  s.deferrals = 0
  try { await $.store.delete(resumeKey()) } catch { /* nothing stored */ }
  await refreshStatus($)
}

const arm = async ($: EngineInterface) => {
  stopTimers()
  const r = s.resume
  if (!r || r.owner !== 'mod') return
  const now = await $.clock.now()
  s.fireTimer = $.clock.after(Math.max(r.fireAt - now, 0), () => { void fire($) })
  const untilWarn = r.fireAt - WARN_BEFORE_MS - now
  s.warnTimer = $.clock.after(Math.max(untilWarn, 0), () => {
    toast($, `Resuming in about a minute (Hit The Ground Running). /htgr-cancel to stop it.`, 10_000)
  })
  s.tick = $.clock.every(TICK_MS, () => { void refreshStatus($) })
  setStatus($, now)
}

const schedule = async ($: EngineInterface, r: Omit<Resume, 'sessionId' | 'fireAt'>, spread: number) => {
  s.sid ||= await $.session.id()
  s.resume = { ...r, sessionId: s.sid, fireAt: r.resetsAt + spread }
  await $.store.set(resumeKey(), s.resume)
  await arm($)
}

const giveUp = async ($: EngineInterface, why: string) => {
  await forget($)
  const text = `Not resuming (Hit The Ground Running): ${why}. Continue yourself once usage allows.`
  toast($, text, 15_000)
  try { await $.ui.notify(text) } catch { /* no notification channel */ }
}

type CompactOutcome = { text: string; isCompacted: boolean; isFailed: boolean }

/** Compacts only when the context is more than COMPACT_ABOVE full and the session is idle between turns. */
const compactIfNeeded = async ($: EngineInterface): Promise<CompactOutcome> => {
  const { context } = await $.session.usage()
  const fill = contextPercent(context)
  if (fill === undefined) return { text: 'context size unreadable, compaction skipped', isCompacted: false, isFailed: false }
  if (fill <= COMPACT_ABOVE) return { text: `context ${Math.round(fill)}% full, no compaction needed`, isCompacted: false, isFailed: false }
  if (s.mainTurn) return { text: 'a turn is running, compaction skipped', isCompacted: false, isFailed: false }
  try {
    const done = await $.session.compact({ instructions: COMPACT_INSTRUCTIONS })
    if (done.skip !== undefined) return { text: `compaction vetoed (${done.skip})`, isCompacted: false, isFailed: true }
    const sizes = done.tokensBefore !== undefined && done.tokensAfter !== undefined ? ` (${done.tokensBefore} to ${done.tokensAfter} tokens)` : ''
    return { text: `context compacted from ${Math.round(fill)}%${sizes}`, isCompacted: true, isFailed: false }
  } catch (err) {
    return { text: `compaction failed (${err instanceof Error ? err.message : String(err)})`, isCompacted: false, isFailed: true }
  }
}

const fire = async ($: EngineInterface) => {
  const r = s.resume
  if (s.firing || !r || r.owner !== 'mod') return
  s.firing = true
  try {
    const now = await $.clock.now()
    if (s.mainTurn) {
      if (s.deferrals >= MAX_DEFER) return await giveUp($, 'the session never went idle')
      s.deferrals++
      r.fireAt = now + DEFER_MS
      await $.store.set(resumeKey(), r)
      await arm($)
      return
    }
    // A resume waits on the plan windows themselves: a window still at its gate tier is still capped.
    const usage = await $.session.usage()
    const blocking = atGate(effective(usage.rateLimits, now))
    if (blocking.length > 0) {
      if (r.attempts >= MAX_REARMS) return await giveUp($, `usage is still at the gate after ${r.attempts} re-arms`)
      r.attempts++
      r.resetsAt = Math.max(...blocking.map(x => x.resetsAt ?? now + NO_READING_RETRY_MS))
      r.fireAt = r.resetsAt + jitter()
      await $.store.set(resumeKey(), r)
      await arm($)
      toast($, `Usage is still high (${gateText(blocking, now)}); resume re-armed for ${fmtClock(r.fireAt, now)} (attempt ${r.attempts} of ${MAX_REARMS}).`, 12_000)
      return
    }
    const compaction = await compactIfNeeded($)
    await forget($)
    toast($, compaction.isFailed ? `Resuming: ${compaction.text}; resuming anyway.` : `Resuming: ${compaction.text}.`, 10_000)
    try {
      await $.prompt.submit({ text: RESUME_PROMPT })
    } catch (err) {
      toast($, `Could not submit the resume prompt (${err instanceof Error ? err.message : String(err)}).`, 15_000)
    }
  } catch (err) {
    toast($, `Resume failed (${err instanceof Error ? err.message : String(err)}). /htgr shows the state.`, 15_000)
  } finally {
    s.firing = false
  }
}

/** Schedules a mod resume at `resetsAt` (plus `spread`) and stops the running main turn, if any. */
const pauseUntil = async ($: EngineInterface, now: number, resetsAt: number, spread: number): Promise<string> => {
  await schedule($, { resetsAt, reason: 'pause', attempts: 0, haltedAt: now, owner: 'mod' }, spread)
  let stopped = ''
  if (s.mainTurn) {
    try {
      await $.turn.abort({ turnId: s.mainTurn })
      stopped = 'Stopped the running turn. '
    } catch {
      stopped = 'Could not stop the running turn (press stop yourself). '
    }
  }
  const at = s.resume?.fireAt ?? resetsAt
  return `${stopped}Resume scheduled for ${fmtClock(at, now)} (in ${fmtDuration(at - now)}). Keep the computer awake; any prompt you type cancels it, as does /htgr-cancel.`
}

/**
 * The automatic /htgr-pause: once per 5-hour period, a session whose main turn is running when the 5-hour reading
 * reaches the auto-pause tier is stopped and resumed after the reset. An idle session has nothing to stop; it pauses
 * on its first response if it starts working in the same period. Typing after a pause cancels it for that period.
 */
const autoPause = async ($: EngineInterface, eff: readonly Effective[], now: number) => {
  const at = cfg.autoPauseAt
  const x = eff.find(w => w.kind === 'five_hour')
  if (at === null || !x || x.isExpired || x.resetsAt === undefined || x.percent < at) return
  if (!s.mainTurn || s.resume || Math.abs(s.pausedFor - x.resetsAt) <= PERIOD_SLACK_MS) return
  s.pausedFor = x.resetsAt
  await persistTiers($)
  const text = await pauseUntil($, now, x.resetsAt, jitter())
  toast($, `5-hour usage ${pct(x.percent)}: auto-paused at ${at}% (Hit The Ground Running). ${text}`, 15_000)
}

const rehydrate = async ($: EngineInterface) => {
  const saved = await $.store.get(resumeKey())
  if (saved === undefined) return
  const now = await $.clock.now()
  if (!isResume(saved) || saved.sessionId !== s.sid || now - saved.fireAt > (saved.owner === 'native' ? NATIVE_KEEP_MS : MAX_OVERDUE_MS)) {
    await $.store.delete(resumeKey())
    return
  }
  s.resume = saved
  if (saved.owner === 'mod') {
    // Overdue after an app restart: fire shortly, once the session has finished loading.
    if (saved.fireAt <= now) saved.fireAt = now + 10_000
    await arm($)
  } else {
    setStatus($, now)
  }
}

export const register: Register = (on, options) => {
  s = freshState()
  cfg.ownsFiveHour = options.fiveHourResume === 'mod'
  cfg.resumesWeekly = options.weeklyResume !== 'off'
  cfg.weeklyCleanup = options.weeklyCleanup !== 'off'
  const pauseAt = Number(options.autoPause)
  cfg.autoPauseAt = Number.isFinite(pauseAt) && pauseAt > 0 ? pauseAt : null
  cfg.workflowDir = String(options.workflowDir ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '')
  cfg.userInstructions = options.userInstructions !== 'off'

  // ---- hooks ------------------------------------------------------------------------------------------------------

  on('session.start', async ($, e, next) => {
    const r = await next(e)
    try {
      s.sid = await $.session.id()
      await $.command.register({
        name: 'htgr',
        description: 'Hit The Ground Running: usage readings, agent-pool gate, pending resume',
        immediate: true,
      })
      await $.command.register({
        name: 'htgr-pause',
        description: 'Stop the current work and resume at a time or at the next 5-hour reset (Hit The Ground Running)',
        argumentHint: '[HH:MM | reset]',
        immediate: true,
      })
      await $.command.register({
        name: 'htgr-gate',
        description: "Switch the agent-pool gate on or off, or suspend it until the next 5-hour reset, for this session and the sessions it starts, or with all for every session; no argument toggles it (Hit The Ground Running)",
        argumentHint: '[on | off | suspend] [all]',
        immediate: true,
      })
      await $.command.register({
        name: 'htgr-cancel',
        description: 'Cancel the pending automatic resume (Hit The Ground Running)',
        immediate: true,
      })
      const savedTiers = (await $.store.get(tiersKey())) as { tiers?: Partial<Record<Kind, Tier>>; gated?: boolean; credits?: boolean; pausedFor?: number } | undefined
      if (savedTiers && typeof savedTiers === 'object') {
        s.tiers = savedTiers.tiers ?? {}
        s.gated = savedTiers.gated === true
        s.credits = savedTiers.credits === true
        s.pausedFor = typeof savedTiers.pausedFor === 'number' ? savedTiers.pausedFor : 0
      }
      for (const key of LEGACY_GATE_KEYS) await $.store.delete(key)
      await rehydrate($)
      await recheck($)
    } catch (err) {
      toast($, `Hit The Ground Running could not start (${err instanceof Error ? err.message : String(err)}).`, 15_000)
    }
    return r
  })

  // The workflow loader: at every start, clear, compaction, resume or fork of the main session, hand the model the
  // root workflow and what to read before acting. Subagents start through SubagentStart, so they never get it.
  on('classic.SessionStart', async ($, e, next) => {
    const r = await next(e)
    try {
      const entries = await workflowNote($, e.source)
      if (entries.length > 0) return { ...r, additionalContext: [...(r.additionalContext ?? []), ...entries] }
    } catch { /* never stand in the way of a start */ }
    return r
  })

  on('session.end', async ($, e, next) => {
    try {
      s.sid ||= e.sessionId
      if (e.sessionId === s.sid) {
        // A cleared conversation has nothing to resume; any other end may be resumed later, so its schedule stays stored.
        if (e.reason === 'clear') await $.store.delete(resumeKey())
        await $.store.delete(tiersKey())
        // The gate switch belongs to this session (and the sessions it started) and ends with it.
        await $.store.delete(gateOffKey())
        await $.store.delete(autoSkipKey())
        await $.store.delete(parentKey())
      }
      stopTimers()
      s.reopenTimer?.cancel()
      s.offTimer?.cancel()
    } catch { /* ending anyway */ }
    return next(e)
  })

  on('session.measure', async ($, e, next) => {
    try { await evaluate($, e.rateLimits) } catch { /* the next measurement tries again */ }
    return next(e)
  })

  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) s.mainTurn = e.turnId
    return next(e)
  })

  on('turn.complete', ($, e, next) => {
    if (e.agentId === undefined) s.mainTurn = ''
    return next(e)
  })

  // The gate: new spawns are refused while a window is at its gate tier. Running agents and SendMessage are untouched.
  on('tool.call', { tool: 'Agent' }, async ($, e, next) => {
    const closed = await gateNow($)
    if (closed) return { deny: closed }
    return next(e)
  }).catch(($, e, next) => (!next.called && s.gated ? { deny: GATE_DENY } : next(e)))

  on('agent.spawn', async ($, e, next) => {
    // A resumed agent is the same assignment continuing, not a new one.
    if (e.resume) return next(e)
    const closed = await gateNow($)
    if (closed) return { deny: closed }
    return next(e)
  }).catch(($, e, next) => (!next.called && s.gated && !e.resume ? { deny: GATE_DENY } : next(e)))

  // Parent links: a session started from this one gets a mark naming this session at the end of its brief, so its own
  // mod can take this session's gate switch. Nothing else is changed; a failure leaves the brief as it was.
  for (const [tool, field] of Object.entries(SESSION_STARTERS)) {
    on('tool.call', { tool }, async ($, e, next) => {
      try {
        const brief = (e as unknown as Record<string, unknown>)[field]
        if (typeof brief === 'string' && brief.length > 0 && !PARENT_RE.test(brief)) {
          s.sid ||= await $.session.id()
          return next({ ...e, [field]: `${brief}\n\n${PARENT_MARK} ${s.sid}` } as typeof e)
        }
      } catch { /* pass the call on unchanged */ }
      return next(e)
    })
  }

  // Halt detection: a rate_limit stop is a plan cap only when a window reads at its gate tier with a reset still ahead
  // (the last reading before a cap is often below 100%; a transient 429 below the gate is ignored).
  on('classic.StopFailure', async ($, e, next) => {
    if (e.error === 'rate_limit' && e.agent_id === undefined) {
      try {
        const now = await $.clock.now()
        const usage = await $.session.usage()
        const eff = effective(usage.rateLimits, now)
        const capped = eff.filter(x => x.raw >= GATE[x.kind] && x.resetsAt !== undefined && x.resetsAt > now)
        if (capped.length > 0) {
          s.sid ||= await $.session.id()
          const resetsAt = Math.max(...capped.map(x => x.resetsAt as number))
          const isWeekly = capped.some(x => x.kind === 'seven_day')
          const owner: Owner = isWeekly ? 'mod' : cfg.ownsFiveHour ? 'mod' : 'native'
          const covered = isWeekly ? cfg.resumesWeekly : true
          const keep = s.resume && s.resume.resetsAt >= resetsAt && (s.resume.owner === owner)
          if (covered && !keep) {
            const reason: Reason = isWeekly ? 'rate_limit-weekly' : cfg.ownsFiveHour ? 'rate_limit-5h' : 'native-5h'
            const label = capped.map(x => LABEL[x.kind]).join(' and ')
            if (owner === 'mod') {
              await schedule($, { resetsAt, reason, attempts: 0, haltedAt: now, owner }, jitter())
              toast($, `${label} limit reached. Auto-resume armed for ${fmtClock(s.resume?.fireAt ?? resetsAt, now)}; /htgr-cancel to stop it. Keep the computer awake until then.`, 15_000)
            } else {
              s.resume = { sessionId: s.sid, resetsAt, fireAt: resetsAt, reason, attempts: 0, haltedAt: now, owner }
              await $.store.set(resumeKey(), s.resume)
              setStatus($, now)
              toast($, `${label} limit reached. Resuming is left to the native auto-continue (~${fmtClock(resetsAt, now)}); the mod does not compact in native mode (set fiveHourResume to mod for that).`, 15_000)
            }
          }
        }
      } catch { /* a failed check changes nothing: the session just stays halted */ }
    }
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    try {
      const kind = e.origin.kind
      // The opening brief of a session started from another carries the parent mark: link once, from the first prompt.
      const mark = e.command === undefined ? PARENT_RE.exec(e.text) : null
      if (mark) {
        s.sid ||= await $.session.id()
        const isOpening = (await $.session.turns()) <= 1
        if (isOpening && mark[1] !== s.sid && (await $.store.get(parentKey())) === undefined) {
          await $.store.set(parentKey(), mark[1])
          await recheck($)
        }
      }
      const isMine = e.command !== undefined && e.command.name.startsWith('htgr')
      const isPerson = !e.isMeta && !MACHINE_ORIGINS.has(kind) && !isMine
      if (isPerson && s.resume) {
        const owner = s.resume.owner
        await forget($)
        toast($, owner === 'mod' ? 'You are back: the automatic resume was cancelled (Hit The Ground Running).' : 'You are back: pre-resume compaction was cancelled (Hit The Ground Running).')
      } else if (kind === 'auto-continuation' && s.resume?.owner === 'native') {
        // Claude's own auto-continue is resuming. The host refuses a compaction raised from this hook (it would run
        // under the turn the hook holds), so the mod only drops its note here.
        await forget($)
      }
    } catch { /* never stand in the way of a prompt */ }
    return next(e)
  })

  // ---- commands ---------------------------------------------------------------------------------------------------

  on('command.run', { command: 'htgr' }, async $ => {
    const now = await $.clock.now()
    const lines = ['Hit The Ground Running']
    if (s.eff.length === 0) lines.push('usage     no reading yet (readings come from this session\'s API responses)')
    for (const x of s.eff) {
      const reset = x.resetsAt ? `resets ${fmtClock(x.resetsAt, now)}${x.isExpired ? ' (passed)' : ''}` : 'reset unknown'
      lines.push(`${LABEL[x.kind].padEnd(9)} ${pct(x.percent).padStart(6)}  ${reset}  (warn ${WARN[x.kind]}%, gate ${GATE[x.kind]}%)`)
    }
    const off = await gateOff($, now)
    const onCredits = s.credits ? ' (a window is used up, running on usage credits)' : ''
    lines.push(`gate      ${off ? `${off.until === null ? 'OFF' : off.auto ? 'SUSPENDED automatically' : 'SUSPENDED'}${SOURCE_TEXT[off.source]} ${offText(off, now)}${onCredits}: spawns are not gated; /htgr-gate on switches it back`
      : s.credits ? 'open: a window is used up, running on usage credits'
      : s.gated ? 'CLOSED: no new subagents' : 'open'}`)
    const r = s.resume
    if (!r) lines.push('resume    none pending')
    else if (r.owner === 'mod') lines.push(`resume    ${fmtClock(r.fireAt, now)} (in ${fmtDuration(r.fireAt - now)}), ${r.reason}, re-arms ${r.attempts}/${MAX_REARMS}; /htgr-cancel stops it`)
    else lines.push(`resume    left to the native auto-continue (~${fmtClock(r.resetsAt, now)}); no compaction in native mode`)
    const parent = await $.store.get(parentKey())
    if (typeof parent === 'string') lines.push(`parent    ${parent} (its gate switch applies here unless this session sets its own)`)
    lines.push(`options   fiveHourResume=${cfg.ownsFiveHour ? 'mod' : 'native'} weeklyResume=${cfg.resumesWeekly ? 'on' : 'off'} weeklyCleanup=${cfg.weeklyCleanup ? 'on' : 'off'} autoPause=${cfg.autoPauseAt ?? 'off'}`)
    return { text: lines.join('\n') }
  })

  on('command.run', { command: 'htgr-gate' }, async ($, e) => {
    const now = await $.clock.now()
    const words = e.args.trim().toLowerCase().split(/\s+/).filter(Boolean)
    const isAll = words.includes('all')
    const rest = words.filter(w => w !== 'all')
    if (rest.length > 1) return { text: `"${e.args.trim()}" is not a gate setting: use on, off or suspend, optionally with all` }
    const scope = isAll ? '(all sessions)' : '(this session and the sessions it starts)'
    const current = isAll ? await liveOff($, GLOBAL_GATE_KEY, now, true) : await gateOff($, now)
    const want = rest[0] ?? (current ? 'on' : 'off')
    if (want === 'on') {
      if (!current) return { text: isAll ? 'No switch for all sessions is set.' : 'The agent-pool gate is already on.' }
      if (isAll) await $.store.delete(GLOBAL_GATE_KEY)
      else {
        // Switching an automatic suspension back on holds for the rest of its period, so it is not set again at once.
        if (current.source === 'own' && current.auto && current.until !== null) await $.store.set(autoSkipKey(), current.until)
        await $.store.delete(gateOffKey())
        // A switch from a parent session or for all sessions still applies here unless this session says on.
        if (await inheritedOff($, now)) await $.store.set(gateOffKey(), { on: true, at: now } satisfies GateOn)
      }
      s.off = null
      // Re-read at once: a window already at its gate tier closes the gate now, with its note.
      await recheck($)
      const kept = isAll ? ' Sessions with their own switch, or one from a parent session, keep it.' : ''
      return { text: `Agent-pool gate switched on${s.gated ? ' and closed: no new subagents until the window resets' : ''} ${scope}.${kept}` }
    }
    let until: number | null
    if (want === 'off') until = null
    else if (want === 'suspend') {
      const five = effective((await $.session.usage()).rateLimits, now).find(x => x.kind === 'five_hour' && x.resetsAt !== undefined && x.resetsAt > now)
      if (!five?.resetsAt) return { text: `No upcoming 5-hour reset is known yet. Use /htgr-gate off${isAll ? ' all' : ''}, and /htgr-gate on${isAll ? ' all' : ''} later.` }
      until = five.resetsAt
    } else return { text: `"${e.args.trim()}" is not a gate setting: use on, off or suspend, optionally with all` }
    const off: GateOff = { until, at: now }
    await $.store.set(isAll ? GLOBAL_GATE_KEY : gateOffKey(), off)
    await recheck($)
    const back = `/htgr-gate on${isAll ? ' all' : ''}`
    const own = isAll ? ' A session with its own /htgr-gate on keeps its gate.' : ''
    if (until === null) return { text: `Agent-pool gate switched off ${offText(off, now)} ${scope}: new subagents are not gated; ${back} switches it back.${own}` }
    return { text: `Agent-pool gate suspended ${offText(off, now)} (the 5-hour reset) ${scope}: new subagents are not gated; it switches back on by itself then, or with ${back}.${own}` }
  })

  on('command.run', { command: 'htgr-cancel' }, async $ => {
    if (!s.resume) return { text: 'Nothing is pending.' }
    await forget($)
    return { text: 'Cancelled the pending resume.' }
  })

  on('command.run', { command: 'htgr-pause' }, async ($, e) => {
    const now = await $.clock.now()
    const when = parseWhen(e.args, now)
    if (when.kind === 'error') return { text: when.message }
    let resetsAt: number
    let spread = 0
    if (when.kind === 'at') resetsAt = when.ms
    else {
      const five = effective((await $.session.usage()).rateLimits, now).find(x => x.kind === 'five_hour' && x.resetsAt !== undefined && x.resetsAt > now)
      if (!five?.resetsAt) return { text: 'No upcoming 5-hour reset is known yet. Give a time: /htgr-pause HH:MM' }
      resetsAt = five.resetsAt
      spread = jitter()
    }
    return { text: await pauseUntil($, now, resetsAt, spread) }
  })
}

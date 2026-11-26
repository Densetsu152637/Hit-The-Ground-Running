import { expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'

import { AGENT_CALL, HOUR, NOW, SID, SPAWN, five, measure, notes, rig, runCommand, spawns } from './harness'

const reset5 = NOW + 3 * HOUR
const MARK = '[Hit The Ground Running] parent session:'

/** What `$.session.turns()` answers: the user prompts so far. */
const turns = (on: On, count: { n: number }) => {
  on('session.turns', () => ({ value: count.n }) as never)
}

/** The session's opening brief, as a session started from another receives it. */
const brief = async ($: Engine, parent: string) => {
  await $.prompt.submit({ text: `Do the side task.\n\n${MARK} ${parent}`, origin: { kind: 'unclassified' }, wait: false } as never)
}

test('lineage: a session brief from this session gets the parent mark', async ($, on) => {
  const seen: Array<Record<string, unknown>> = []
  on('tool.call', { tool: 'mcp__ccd_session__start_session' }, (_$, e) => { seen.push(e as never); return { result: 'started' } as never })
  on('tool.call', { tool: 'mcp__ccd_session__hand_off_to_session' }, (_$, e) => { seen.push(e as never); return { result: 'started' } as never })
  await rig($, on)
  await $.tool.call({ tool: 'mcp__ccd_session__start_session', title: 'Side', prompt: 'Do the side task.', initiation: 'user_asked' } as never)
  await $.tool.call({ tool: 'mcp__ccd_session__hand_off_to_session', title: 'Rest', remaining_plan: 'Finish it.' } as never)
  await $.tool.call({ tool: 'mcp__ccd_session__start_session', title: 'Offer', initiation: 'offer' } as never)
  expect(seen[0].prompt).toBe(`Do the side task.\n\n${MARK} ${SID}`)
  expect(seen[1].remaining_plan).toBe(`Finish it.\n\n${MARK} ${SID}`)
  expect(seen[2].prompt).toBeUndefined()
})

test("lineage: a child session takes its parent's switch from the opening brief", async ($, on) => {
  const seen = spawns(on)
  turns(on, { n: 1 })
  const r = await rig($, on, { store: { 'gate-off:parent-1': { until: null, at: NOW } } })
  await measure($, r, [five(86, reset5)])
  expect(r.statuses.at(-1)).toContain('🔴 Gate closed')
  await brief($, 'parent-1')
  expect(r.store[`parent:${SID}`]).toBe('parent-1')
  expect(r.statuses.at(-1)).toContain('⚪ Gate off (inherited)')
  expect(notes(r).at(-1)).toContain('switched the agent-pool gate off (from a parent session)')
  await $.agent.spawn(SPAWN as never)
  expect(seen.spawned).toBe(1)
  // The parent switches back on: the child follows at its next spawn check.
  delete r.store['gate-off:parent-1']
  const spawn = (await $.agent.spawn(SPAWN as never)) as { deny?: string }
  expect(spawn.deny).toContain('gate is closed')
})

test('lineage: a switch flows down a chain of sessions', async ($, on) => {
  const seen = spawns(on)
  const r = await rig($, on, {
    store: { [`parent:${SID}`]: 'p1', 'parent:p1': 'p0', 'gate-off:p0': { until: null, at: NOW } },
  })
  await measure($, r, [five(86, reset5)])
  await $.tool.call(AGENT_CALL as never)
  expect(seen.agentCalls).toBe(1)
})

test("lineage: a child's switch never opens its parent's gate", async ($, on) => {
  const seen = spawns(on)
  const r = await rig($, on, { store: { 'parent:child-1': SID, 'gate-off:child-1': { until: null, at: NOW } } })
  await measure($, r, [five(86, reset5)])
  expect(r.statuses.at(-1)).toContain('🔴 Gate closed')
  const spawn = (await $.agent.spawn(SPAWN as never)) as { deny?: string }
  expect(spawn.deny).toContain('gate is closed')
  expect(seen.spawned).toBe(0)
})

test("lineage: a parent's automatic suspension is not inherited", async ($, on) => {
  const r = await rig($, on, { store: { [`parent:${SID}`]: 'p1', 'gate-off:p1': { until: reset5, at: NOW, auto: true } } })
  await measure($, r, [five(86, reset5)])
  expect(r.statuses.at(-1)).toContain('🔴 Gate closed')
})

test('lineage: /htgr-gate on in a child overrides the inherited switch, and off replaces it', async ($, on) => {
  const seen = spawns(on)
  const r = await rig($, on, { store: { [`parent:${SID}`]: 'p1', 'gate-off:p1': { until: null, at: NOW } } })
  await measure($, r, [five(86, reset5)])
  expect(await runCommand($, 'htgr-gate', 'on')).toContain('switched on and closed')
  expect(r.store[`gate-off:${SID}`]).toEqual({ on: true, at: NOW })
  const spawn = (await $.agent.spawn(SPAWN as never)) as { deny?: string }
  expect(spawn.deny).toContain('gate is closed')
  expect(await runCommand($, 'htgr-gate', 'off')).toContain('switched off')
  expect(r.store[`gate-off:${SID}`]).toEqual({ until: null, at: NOW })
  await $.agent.spawn(SPAWN as never)
  expect(seen.spawned).toBe(1)
})

test('lineage: a mark in a later prompt, or naming this session, does not link', async ($, on) => {
  const count = { n: 3 }
  turns(on, count)
  const r = await rig($, on)
  await brief($, 'parent-1')
  expect(r.store[`parent:${SID}`]).toBeUndefined()
  count.n = 1
  await brief($, SID)
  expect(r.store[`parent:${SID}`]).toBeUndefined()
  await brief($, 'parent-1')
  await brief($, 'parent-2')
  expect(r.store[`parent:${SID}`]).toBe('parent-1')
})

test('lineage: the parent link ends with the session', async ($, on) => {
  const r = await rig($, on, { store: { [`parent:${SID}`]: 'p1' } })
  await $.session.end({ sessionId: SID, reason: 'other' } as never)
  expect(r.store[`parent:${SID}`]).toBeUndefined()
})

test('all: /htgr-gate off all opens the gate of every session until /htgr-gate on all', async ($, on) => {
  const seen = spawns(on)
  const r = await rig($, on)
  await measure($, r, [five(86, reset5)])
  expect(await runCommand($, 'htgr-gate', 'off all')).toContain('(all sessions)')
  expect(r.store['gate-off:all']).toEqual({ until: null, at: NOW })
  expect(r.store[`gate-off:${SID}`]).toBeUndefined()
  expect(r.statuses.at(-1)).toContain('⚪ Gate off (all)')
  await $.tool.call(AGENT_CALL as never)
  expect(seen.agentCalls).toBe(1)
  expect(await runCommand($, 'htgr')).toContain('(all sessions)')
  expect(await runCommand($, 'htgr-gate', 'on all')).toContain('switched on and closed')
  expect(r.store['gate-off:all']).toBeUndefined()
  expect(await runCommand($, 'htgr-gate', 'on all')).toContain('No switch for all sessions')
})

test("all: another session's switch for all sessions applies here, unless this session switched on", async ($, on) => {
  const r = await rig($, on, { store: { 'gate-off:all': { until: null, at: NOW } } })
  await measure($, r, [five(86, reset5)])
  expect(r.statuses.at(-1)).toContain('⚪ Gate off (all)')
  await runCommand($, 'htgr-gate', 'on')
  expect(r.store[`gate-off:${SID}`]).toEqual({ on: true, at: NOW })
  expect(r.statuses.at(-1)).toContain('🔴 Gate closed')
  expect(r.store['gate-off:all']).toEqual({ until: null, at: NOW })
})

test('all: suspend all lapses at the 5-hour reset', async ($, on) => {
  const r = await rig($, on)
  await measure($, r, [five(86, reset5)])
  expect(await runCommand($, 'htgr-gate', 'suspend all')).toContain('suspended until')
  expect(r.store['gate-off:all']).toEqual({ until: reset5, at: NOW })
  r.usage.rateLimits = [five(1, reset5 + 5 * HOUR)]
  await r.clock.advance(3 * HOUR + 60_000)
  expect(r.store['gate-off:all']).toBeUndefined()
  expect(r.statuses.at(-1)).toContain('🟢 Gate open')
})

test('all: a bad argument is refused', async ($, on) => {
  await rig($, on)
  expect(await runCommand($, 'htgr-gate', 'off later')).toContain('is not a gate setting')
  expect(await runCommand($, 'htgr-gate', 'all all off')).toContain('switched off')
})

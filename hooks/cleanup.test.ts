import { expect, test } from 'claude-code/testing'

import { HOUR, NOW, five, measure, notes, rig, runCommand, week } from './harness'

const reset5 = NOW + 3 * HOUR
const resetWk = NOW + 48 * HOUR
const CLEANUP = 'end-of-week cleanup'

test('cleanup: a running turn gets the end-of-week cleanup note once when the weekly gate is reached', async ($, on) => {
  const r = await rig($, on)
  await $.turn.start({ turnId: 'turn-1' } as never)
  await measure($, r, [five(40, reset5), week(94, resetWk)])
  expect(notes(r).some(n => n.includes(CLEANUP))).toBe(false)
  await measure($, r, [five(40, reset5), week(95, resetWk)])
  expect(notes(r).filter(n => n.includes(CLEANUP))).toHaveLength(1)
  expect(notes(r).at(-1)).toContain('leave a short handoff')
  expect(r.submitted).toHaveLength(0)
  expect(r.toasts.some(t => t.includes('end-of-week cleanup'))).toBe(true)
  // Later readings in the same weekly period ask nothing more.
  await measure($, r, [five(40, reset5), week(97, resetWk)])
  expect(notes(r).filter(n => n.includes(CLEANUP))).toHaveLength(1)
})

test('cleanup: an idle session that has worked is asked with a labeled prompt', async ($, on) => {
  on('session.turns', () => ({ value: 4 }) as never)
  const r = await rig($, on)
  await measure($, r, [five(40, reset5), week(96, resetWk)])
  expect(r.submitted).toHaveLength(1)
  expect(r.submitted[0]).toContain('[Hit The Ground Running] Weekly usage 96%')
  expect(r.submitted[0]).toContain(CLEANUP)
})

test('cleanup: a fresh session gets the note alone, no turn started', async ($, on) => {
  on('session.turns', () => ({ value: 0 }) as never)
  const r = await rig($, on, { rateLimits: [five(40, reset5), week(96, resetWk)] })
  expect(r.submitted).toHaveLength(0)
  expect(notes(r).some(n => n.includes(CLEANUP))).toBe(true)
})

test('cleanup: only usage closing the gate asks it: not with the gate switched off, nor /htgr-gate on later', async ($, on) => {
  const r = await rig($, on)
  await $.turn.start({ turnId: 'turn-1' } as never)
  await runCommand($, 'htgr-gate', 'off')
  await measure($, r, [five(40, reset5), week(95, resetWk)])
  expect(notes(r).some(n => n.includes(CLEANUP))).toBe(false)
  // Switching the gate on closes it at once, by the command: still no cleanup.
  expect(await runCommand($, 'htgr-gate', 'on')).toContain('switched on and closed')
  expect(notes(r).some(n => n.includes(CLEANUP))).toBe(false)
  await measure($, r, [five(40, reset5), week(97, resetWk)])
  expect(notes(r).some(n => n.includes(CLEANUP))).toBe(false)
})

test('cleanup: not for the 5-hour gate', async ($, on) => {
  const r = await rig($, on)
  await $.turn.start({ turnId: 'turn-1' } as never)
  await measure($, r, [five(90, reset5), week(40, resetWk)])
  expect(notes(r).some(n => n.includes(CLEANUP))).toBe(false)
})

test('cleanup: a used-up window (usage credits) asks no cleanup', async ($, on) => {
  const r = await rig($, on)
  await $.turn.start({ turnId: 'turn-1' } as never)
  await measure($, r, [five(40, reset5), week(100, resetWk)])
  expect(notes(r).some(n => n.includes(CLEANUP))).toBe(false)
})

test('cleanup: weeklyCleanup off asks nothing, and /htgr shows the option', { options: { weeklyCleanup: 'off' } }, async ($, on) => {
  const r = await rig($, on)
  await measure($, r, [five(40, reset5), week(96, resetWk)])
  expect(notes(r).some(n => n.includes(CLEANUP))).toBe(false)
  expect(r.submitted).toHaveLength(0)
  expect(await runCommand($, 'htgr')).toContain('weeklyCleanup=off')
})

import assert from 'node:assert/strict'
import { sameRun } from './main.mjs'
const live = { title: 'Review', run: 'one', state: 'working', startedAt: 123 }
const history = { title: 'Review', subagentId: 'two', updatedAt: 124 }
assert.equal(sameRun(live, history), false)
assert.equal(sameRun(live, { ...history, subagentId: 'one' }), true)
assert.equal(sameRun({ ...live, run: '' }, history), true)
assert.equal(sameRun({ ...live, run: '' }, { ...history, updatedAt: 0 }), false)

import assert from 'node:assert/strict'
import { sameRun } from './main.mjs'
const live = { title: 'Review', run: 'one', state: 'working', startedAt: 123 }
const history = { title: 'Review', subagentId: 'two', updatedAt: 124 }
assert.equal(sameRun(live, history), false)
assert.equal(sameRun(live, { ...history, subagentId: 'one' }), true)
assert.equal(sameRun({ ...live, run: '' }, history), true)
assert.equal(sameRun({ ...live, run: '' }, { ...history, updatedAt: 0 }), false)

import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const db = new DatabaseSync(':memory:')
db.exec(`CREATE TABLE journal_items(session_id, epoch, item_id, sequence, ordinal, subagent_row, hidden, payload_json)`)
const insert = db.prepare("INSERT INTO journal_items VALUES (?, 1, ?, ?, ?, 1, ?, ?)")
for (const parent of ['one', 'two']) {
  for (let i = 0; i < 28; i++) {
    const body = { blocks: [{ type: 'subagent', id: String(i) }] }
    insert.run(parent, i, i, i, Number(i === 27), JSON.stringify({ body }))
  }
}
const source = readFileSync(new URL('./main.mjs', import.meta.url), 'utf8')
const lookup = runInNewContext(source.slice(source.indexOf('function readNativeSubagentsForSessions'),
  source.indexOf('// The prompt lives')) + '\nreadNativeSubagentsForSessions', {
  AGENT_DB_PATH: '', withReadOnlyDb: (_, fn) => fn(db), normalizeState: x => x,
})
const baseline = lookup(['one', 'two'])
assert.equal(baseline.length, 50)
assert.equal(baseline[0].subagentId, '26')
db.exec(`CREATE TABLE journal_item_subagent_names AS SELECT session_id, epoch, item_id FROM journal_items;
  INSERT INTO journal_item_subagent_names SELECT * FROM journal_item_subagent_names`)
assert.deepEqual(lookup(['one', 'two']), baseline)
db.exec("UPDATE journal_items SET hidden = 1 WHERE item_id = 26 AND session_id = 'one'")
assert.equal(lookup(['one'])[0].subagentId, '25')
assert.equal(lookup(['two'])[0].subagentId, '26')
db.close()

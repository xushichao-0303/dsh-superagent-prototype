import { DatabaseSync } from 'node:sqlite'
const db = new DatabaseSync(process.env.HOME + '/.dsh/state/superagent-gitea/orchestrator.sqlite', { readOnly: true })
const tables = db.prepare("select name from sqlite_master where type='table' order by name").all().map(r => r.name)
console.log('tables:', tables.join(', '))
for (const t of ['trigger', 'thread', 'ticket', 'decision', 'outbox', 'effect']) {
  try { console.log(t, db.prepare(`select count(*) c from ${t}`).get().c) } catch { console.log(t, 'n/a') }
}
console.log('schema:', JSON.stringify(db.prepare("select value from kv where key='schema'").get()))
db.close()
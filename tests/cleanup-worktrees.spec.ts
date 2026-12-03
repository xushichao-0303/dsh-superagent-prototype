import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const script = join(import.meta.dirname, '..', 'scripts', 'cleanup-worktrees.py')
const git = (args: string[], cwd?: string) => execFileSync('git', args, { cwd, encoding: 'utf8' })
const ticket = (id: string, directory: string, ended: boolean) => ({ id, title: id, decisionId: 'd', channels: [], assignments: [],
  inputs: [], undelivered: [], createdAt: '', updatedAt: '', origin: { triggerId: 't', triggerIds: ['t'] },
  execution: { name: id, directory, assignment: '' },
  ...(ended ? { ended: { at: '2026-01-01T00:00:00Z', by: 'executor', outcome: 'merged' } } : {}) })

describe('cleanup-worktrees script', () => {
  it('removes an ended Ticket worktree, keeps its branch, and leaves a live one alone', () => {
    const directory = mkdtempSync(join(tmpdir(), 'cleanup-worktrees-'))
    try {
      const main = join(directory, 'clone')
      mkdirSync(main)
      git(['init', '-q', '-b', 'main', '.'], main)
      writeFileSync(join(main, 'file.txt'), 'content\n')
      git(['-c', 'user.email=a@b', '-c', 'user.name=a', 'add', '.'], main)
      git(['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-qm', 'init'], main)
      const endedAt = join(directory, 'ended'), liveAt = join(directory, 'live')
      git(['worktree', 'add', '-q', '-b', 'agent/ended', endedAt, 'HEAD'], main)
      git(['worktree', 'add', '-q', '-b', 'agent/live', liveAt, 'HEAD'], main)
      const state = join(directory, 'state')
      mkdirSync(state)
      const database = new DatabaseSync(join(state, 'orchestrator.sqlite'))
      database.exec('create table ticket (id text primary key, value text not null)')
      const insert = database.prepare('insert into ticket values (?, ?)')
      insert.run('ended', JSON.stringify(ticket('ended', endedAt, true)))
      insert.run('live', JSON.stringify(ticket('live', liveAt, false)))
      database.close()
      const dry = execFileSync('python3', [script, '--state-dir', state], { encoding: 'utf8' })
      expect(dry).toContain('would remove ' + endedAt)
      expect(existsSync(endedAt)).toBe(true)
      const applied = execFileSync('python3', [script, '--state-dir', state, '--apply'], { encoding: 'utf8' })
      expect(applied).toContain('removed ' + endedAt)
      expect(existsSync(endedAt)).toBe(false)
      expect(existsSync(liveAt)).toBe(true)
      expect(git(['branch', '--list', 'agent/ended'], main)).toContain('agent/ended')
      expect(git(['worktree', 'list', '--porcelain'], main)).not.toContain(endedAt)
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })
})

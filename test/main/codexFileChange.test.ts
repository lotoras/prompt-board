import { readFileSync } from 'fs'
import { join } from 'path'
import { describe, expect, it } from 'vitest'
import { codexItemToChat } from '../../src/main/codex/items'

// A real `fileChange` item recorded from `codex app-server` (apply_patch: one edit, one new file).
const [item] = JSON.parse(
  readFileSync(join(__dirname, '../fixtures/codex/file-change.json'), 'utf8')
) as unknown[]

describe('recorded Codex fileChange', () => {
  const [edit, write] = codexItemToChat(item)

  it('maps the update hunk to an Edit diff', () => {
    expect(edit).toMatchObject({ kind: 'tool', name: 'Edit', status: 'ok' })
    if (edit.kind !== 'tool' || !edit.diff) throw new Error('no diff')
    expect(edit.diff).toMatchObject({ added: 1, removed: 1 })
    expect(edit.diff.lines.map((l) => `${l.type}:${l.text}`)).toEqual([
      'ctx:line one',
      'del:line two',
      'add:line 2',
      'ctx:line three'
    ])
  })

  it('maps the added file (raw content) to a Write diff', () => {
    expect(write).toMatchObject({ kind: 'tool', name: 'Write', status: 'ok' })
    if (write.kind !== 'tool' || !write.diff) throw new Error('no diff')
    expect(write.diff).toMatchObject({ added: 2, removed: 0 })
    expect(write.diff.lines.map((l) => l.text)).toEqual(['alpha', 'beta'])
  })
})

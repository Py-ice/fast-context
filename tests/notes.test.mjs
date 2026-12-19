import test from 'node:test'
import assert from 'node:assert/strict'

import {
  MAX_NOTES,
  MAX_NOTE_TEXT,
  MAX_SOURCE_TEXT,
  addNote,
  looksSensitive,
  normalizeRecord,
  removeNote,
} from '../lib/notes.js'

const NOW = Date.parse('2026-12-19T08:00:00.000Z')

test('adds a note with a stable id, source, and timestamp', () => {
  const result = addNote(undefined, { text: 'Use pnpm test', source: 'package.json' }, NOW)
  assert.deepEqual(result.note, {
    id: 'n1',
    text: 'Use pnpm test',
    source: 'package.json',
    savedAt: '2026-12-19T08:00:00.000Z',
  })
  assert.equal(result.deduplicated, false)
  assert.equal(result.record.nextId, 2)
  assert.equal(result.record.notes.length, 1)
})

test('collapses whitespace and validates text and source', () => {
  const result = addNote(undefined, { text: '  Run\n\t tests  ', source: '  Makefile ' }, NOW)
  assert.equal(result.note.text, 'Run tests')
  assert.equal(result.note.source, 'Makefile')
  assert.throws(() => addNote(undefined, { text: ' \n\t ' }), { name: 'NoteValidationError', code: 'INVALID_NOTE' })
  assert.throws(() => addNote(undefined, { text: 'x'.repeat(MAX_NOTE_TEXT + 1) }), /at most 600 characters/)
  assert.throws(() => addNote(undefined, { text: 'ok', source: 's'.repeat(MAX_SOURCE_TEXT + 1) }), /at most 240 characters/)
  assert.throws(() => addNote(undefined, { text: 'ok', source: 42 }), /source must be a string/)
})

test('rejects common credential shapes in notes without echoing them', () => {
  const secretShapes = [
    '-----BEGIN PRIVATE KEY-----',
    `ghp_${'a'.repeat(28)}`,
    `github_pat_${'b'.repeat(24)}`,
    `sk-proj-${'c'.repeat(24)}`,
    `AKIA${'D'.repeat(16)}`,
    `xoxb-${'1234567890abc'}`,
    `Bearer ${'e'.repeat(24)}`,
  ]
  for (const secret of secretShapes) {
    assert.equal(looksSensitive(`use ${secret}`), true)
    assert.throws(
      () => addNote(undefined, { text: `use ${secret}` }, NOW),
      error => error.name === 'NoteValidationError' && error.code === 'INVALID_NOTE'
        && /credential or secret/.test(error.message) && !error.message.includes(secret),
    )
  }
  assert.equal(looksSensitive('Run pnpm test; token labels such as sk-short are fine.'), false)
  assert.equal(looksSensitive('See README and docs/notes.md for API details.'), false)
})

test('re-saving identical text refreshes the same note instead of duplicating it', () => {
  const first = addNote(undefined, { text: 'Use pnpm test', source: 'package.json' }, NOW)
  const later = NOW + 60_000
  const second = addNote(first.record, { text: 'Use  pnpm\ntest' }, later)
  assert.equal(second.deduplicated, true)
  assert.equal(second.note.id, 'n1')
  assert.equal(second.note.text, 'Use pnpm test')
  assert.equal(second.note.source, 'package.json')
  assert.equal(second.note.savedAt, new Date(later).toISOString())
  assert.equal(second.record.notes.length, 1)
  assert.equal(second.record.nextId, 2)

  const third = addNote(second.record, { text: 'Use pnpm test', source: 'README.md' }, later + 60_000)
  assert.equal(third.note.source, 'README.md')
  assert.equal(third.record.notes.length, 1)
})

test('evicts the oldest note at the limit and keeps monotonic ids', () => {
  let record
  for (let index = 1; index <= MAX_NOTES + 1; index += 1) {
    const result = addNote(record, { text: `note ${index}` }, NOW + index)
    record = result.record
    if (index === MAX_NOTES + 1) {
      assert.equal(result.evicted.id, 'n1')
      assert.equal(result.note.id, `n${index}`)
    }
  }
  assert.equal(record.notes.length, MAX_NOTES)
  assert.equal(record.notes[0].id, 'n2')
  assert.equal(record.notes.at(-1).id, `n${MAX_NOTES + 1}`)
  assert.equal(record.nextId, MAX_NOTES + 2)
})

test('forgets an existing note and leaves unknown ids untouched', () => {
  const first = addNote(undefined, { text: 'alpha' }, NOW)
  const second = addNote(first.record, { text: 'beta' }, NOW)
  const removed = removeNote(second.record, 'n1')
  assert.equal(removed.removed.text, 'alpha')
  assert.deepEqual(removed.record.notes.map(note => note.id), ['n2'])
  assert.equal(removed.record.nextId, 3)

  const missing = removeNote(removed.record, 'n99')
  assert.equal(missing.removed, undefined)
  assert.deepEqual(missing.record.notes, removed.record.notes)
})

test('normalizes malformed persisted records without mutating the input', () => {
  const raw = {
    nextId: 2,
    notes: [
      { id: 'n2', text: '  valid\tnote  ', source: ' a.js ' },
      { id: 'n2', text: 'duplicate id' },
      { id: 'bad', text: 'bad id' },
      { id: 'n9', text: '   ' },
      { text: 42 },
      null,
    ],
  }
  const before = JSON.stringify(raw)
  const record = normalizeRecord(raw)
  assert.equal(JSON.stringify(raw), before)
  assert.equal(record.notes.length, 3)
  assert.equal(new Set(record.notes.map(note => note.id)).size, 3)
  assert.deepEqual(record.notes[0], { id: 'n2', text: 'valid note', source: 'a.js' })
  assert.equal(record.nextId, 4)
  assert.deepEqual(normalizeRecord(null), { nextId: 1, notes: [] })
  assert.deepEqual(normalizeRecord('garbage'), { nextId: 1, notes: [] })
})

test('keeps the newest 24 valid notes even when malformed entries sit at the tail', () => {
  const notes = []
  for (let index = 1; index <= 25; index += 1) notes.push({ id: `n${index}`, text: `valid ${index}` })
  for (let index = 0; index < 5; index += 1) notes.push({ id: 'bad', text: '   ' })
  const record = normalizeRecord({ notes })
  assert.equal(record.notes.length, MAX_NOTES)
  assert.equal(record.notes[0].id, 'n2')
  assert.equal(record.notes[0].text, 'valid 2')
  assert.equal(record.notes.at(-1).id, 'n25')
  assert.equal(record.nextId, 26)
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../index.js'

function fakeStorage() {
  const units = new Map()
  const persisted = new Map()
  const backend = {
    kv: {
      async open(descriptor) {
        if (units.has(descriptor.name)) throw new Error(`unit '${descriptor.name}' is already open`)
        let state = persisted.get(descriptor.name)
        if (!state) {
          state = { tables: { workspaces: {} }, global: null }
          persisted.set(descriptor.name, state)
        }
        let closed = false
        const unit = {
          async loadAll() {
            if (closed) throw new Error('closed')
            return structuredClone(state)
          },
          async putRecord(table, key, value) {
            if (closed) throw new Error('closed')
            state.tables[table][key] = structuredClone(value)
          },
          async deleteRecord(table, key) {
            delete state.tables[table][key]
          },
          async deleteRecords(table, keys) {
            for (const key of keys) delete state.tables[table][key]
          },
          async setGlobal() { throw new Error('no global') },
          async close() {
            closed = true
            units.delete(descriptor.name)
          },
        }
        units.set(descriptor.name, unit)
        return unit
      },
    },
  }
  return {
    units,
    backend,
    storage: {
      backend: {
        names: () => ['json'],
        get: name => name === 'json' ? backend : undefined,
      },
    },
  }
}

function loadPlugin({ cwd, storage }) {
  let cleanup
  let tool
  const currentStorage = () => (typeof storage === 'function' ? storage() : storage)
  const ctx = {
    get(name) { return name === 'storage' ? currentStorage() : undefined },
    effect(factory) { cleanup = factory() },
    tools: { register(definition) { tool = definition } },
    workingDirectory: {
      defaultDirectory: cwd,
      async ensure(agent, signal) {
        assert.equal(agent.id, 'test-agent')
        assert.equal(signal.aborted, false)
        return cwd
      },
    },
  }
  apply(ctx)
  return { tool, cleanup }
}

const exec = { agent: { id: 'test-agent' }, signal: new AbortController().signal }

test('brief, remember, recall, dedupe, and forget work through the registered tool', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'fast-context-tool-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'tool-fixture', scripts: { test: 'node --test' } }), 'utf8')
  const fake = fakeStorage()
  const storage = fake.storage
  const firstLoad = loadPlugin({ cwd: dir, storage })
  assert.equal(firstLoad.tool.name, 'fast_context')
  assert.equal(firstLoad.tool.isConcurrencySafe({}), true)
  assert.equal(firstLoad.tool.isConcurrencySafe({ action: 'brief' }), true)
  assert.equal(firstLoad.tool.isConcurrencySafe({ action: 'recall', id: 'n1' }), true)
  assert.equal(firstLoad.tool.isConcurrencySafe({ action: 'remember' }), false)
  assert.equal(firstLoad.tool.isConcurrencySafe({ action: 'forget', id: 'n1' }), false)
  assert.equal(firstLoad.tool.presentCall({}).title, 'Brief workspace')
  assert.deepEqual(firstLoad.tool.presentCall({ action: 'recall' }), { card: 'generic', title: 'Recall workspace note', kind: 'read' })
  assert.equal(firstLoad.tool.presentCall({ action: 'remember' }).title, 'Remember workspace note')

  const empty = await firstLoad.tool.execute({}, exec)
  assert.equal(empty.action, 'brief')
  assert.equal(empty.brief.cwd, dir)
  assert.deepEqual(empty.brief.notes, [])
  assert.equal(empty.brief.project.manifests[0].name, 'tool-fixture')
  assert.deepEqual(JSON.parse(JSON.stringify(empty)), empty)
  assert.match(firstLoad.tool.output.render({}, empty)[0].text, /Notes: none saved/)

  const saved = await firstLoad.tool.execute({ action: 'remember', text: 'Run node --test', source: 'package.json' }, exec)
  assert.equal(saved.action, 'remember')
  assert.equal(saved.note.id, 'n1')
  assert.equal(saved.remaining, 1)
  assert.equal(saved.deduplicated, false)
  assert.match(firstLoad.tool.output.render({}, saved)[0].text, /^Saved note n1/)
  await assert.rejects(
    firstLoad.tool.execute({ action: 'remember', text: `ghp_${'x'.repeat(24)}` }, exec),
    /credential or secret/,
  )

  const again = await firstLoad.tool.execute({ action: 'remember', text: 'Run  node\n--test' }, exec)
  assert.equal(again.deduplicated, true)
  assert.equal(again.note.id, 'n1')
  assert.equal(again.remaining, 1)
  assert.match(firstLoad.tool.output.render({}, again)[0].text, /^Updated note n1/)

  const recalled = await firstLoad.tool.execute({ action: 'brief', maxFiles: 0 }, exec)
  assert.deepEqual(recalled.brief.files, [])
  assert.equal(recalled.brief.fileMapOmitted, true)
  assert.equal(recalled.brief.notes[0].text, 'Run node --test')
  assert.match(firstLoad.tool.output.render({}, recalled)[0].text, /\[n1\] Run node --test/)
  assert.match(firstLoad.tool.output.render({}, recalled)[0].text, /recall n1 for full text/)
  assert.match(firstLoad.tool.output.render({}, recalled)[0].text, /Files: omitted by caller \(maxFiles=0\)/)

  const recalledNote = await firstLoad.tool.execute({ action: 'recall', id: 'n1' }, exec)
  assert.equal(recalledNote.action, 'recall')
  assert.equal(recalledNote.note.id, 'n1')
  assert.equal(recalledNote.note.text, 'Run node --test')
  assert.match(firstLoad.tool.output.render({}, recalledNote)[0].text, /^\[n1\] Run node --test\nSource: package\.json/m)

  await firstLoad.cleanup()
  assert.equal(fake.units.size, 0)
  const secondLoad = loadPlugin({ cwd: dir, storage })
  const afterRestart = await secondLoad.tool.execute({ action: 'brief' }, exec)
  assert.equal(afterRestart.brief.notes.length, 1)
  assert.equal(afterRestart.brief.notes[0].id, 'n1')

  const forgotten = await secondLoad.tool.execute({ action: 'forget', id: 'n1' }, exec)
  assert.equal(forgotten.remaining, 0)
  assert.equal(forgotten.removed.text, 'Run node --test')
  await assert.rejects(secondLoad.tool.execute({ action: 'forget', id: 'n1' }, exec), /was not found/)
  await assert.rejects(secondLoad.tool.execute({ action: 'recall', id: 'n1' }, exec), /was not found/)
  await secondLoad.cleanup()
})

test('brief still works without note storage and remember reports the limitation', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'fast-context-nostore-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { tool, cleanup } = loadPlugin({ cwd: dir, storage: undefined })
  const brief = await tool.execute({}, exec)
  assert.equal(brief.action, 'brief')
  assert.deepEqual(brief.brief.notes, [])
  assert.match(brief.brief.notesUnavailableReason, /storage backend/)
  assert.match(tool.output.render({}, brief)[0].text, /Notes: unavailable/)
  await assert.rejects(tool.execute({ action: 'remember', text: 'a fact' }, exec), /note storage is unavailable/)
  await assert.rejects(tool.execute({ action: 'recall', id: 'n1' }, exec), /note storage is unavailable/)
  await cleanup()
})

test('retries note storage after an initially unavailable backend becomes ready', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'fast-context-late-store-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  let current
  const { tool, cleanup } = loadPlugin({ cwd: dir, storage: () => current })
  const first = await tool.execute({}, exec)
  assert.match(first.brief.notesUnavailableReason, /storage backend/)
  current = fakeStorage().storage
  const second = await tool.execute({}, exec)
  assert.equal(second.brief.notesUnavailableReason, undefined)
  assert.deepEqual(second.brief.notes, [])
  const saved = await tool.execute({ action: 'remember', text: 'Now the store is ready' }, exec)
  assert.equal(saved.note.id, 'n1')
  assert.equal(saved.remaining, 1)
  await cleanup()
})

test('uses another kv backend when the preferred json backend has no kv facet', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'fast-context-fallback-store-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const fake = fakeStorage()
  fake.storage.backend.names = () => ['json', 'good']
  fake.storage.backend.get = name => name === 'json' ? {} : name === 'good' ? fake.backend : undefined
  const { tool, cleanup } = loadPlugin({ cwd: dir, storage: fake.storage })
  const saved = await tool.execute({ action: 'remember', text: 'Fallback works' }, exec)
  assert.equal(saved.remaining, 1)
  await cleanup()
})

test('argument validation rejects wrong shapes, missing fields, and extra fields', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'fast-context-args-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { tool, cleanup } = loadPlugin({ cwd: dir, storage: undefined })
  await assert.rejects(tool.execute([], exec), /expected an object/)
  await assert.rejects(tool.execute({ action: 'explode' }, exec), /action must be/)
  await assert.rejects(tool.execute({ maxFiles: 1.5 }, exec), /maxFiles must be an integer/)
  await assert.rejects(tool.execute({ maxFiles: 301 }, exec), /maxFiles must be an integer/)
  await assert.rejects(tool.execute({ action: 'remember' }, exec), /text is required/)
  await assert.rejects(tool.execute({ action: 'remember', text: 'x', source: 4 }, exec), /source must be a string/)
  await assert.rejects(tool.execute({ action: 'forget' }, exec), /id is required/)
  await assert.rejects(tool.execute({ action: 'recall' }, exec), /id is required/)
  await assert.rejects(tool.execute({ action: 'recall', id: 'n1', extra: true }, exec), /unexpected argument "extra"/)
  await assert.rejects(tool.execute({ action: 'remember', text: 'x', extra: true }, exec), /unexpected argument "extra"/)
  await assert.rejects(tool.execute({ action: 'brief', text: 'x' }, exec), /unexpected argument "text"/)
  await cleanup()
})

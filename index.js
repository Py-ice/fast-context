/** Host half of Quick Context: one workspace brief plus a small persistent note store. */

import {
  DEFAULT_MAX_FILES,
  MAX_FILES_LIMIT,
  renderBrief,
  scanWorkspace,
} from './lib/scan.js'
import {
  MAX_NOTES,
  MAX_NOTE_TEXT,
  MAX_SOURCE_TEXT,
  addNote,
  normalizeRecord,
  removeNote,
} from './lib/notes.js'

export const name = 'fast-context'
export const inject = ['tools', 'workingDirectory']

const NOTE_UNIT = 'fast_context_notes'
const NOTE_TABLE = 'workspaces'
const ACTIONS = ['brief', 'remember', 'forget', 'recall']

function invalidArguments(message) {
  const error = new Error(`invalid arguments: ${message}`)
  error.name = 'ToolArgsError'
  error.code = 'INVALID_ARGS'
  return error
}

function shortError(error) {
  const message = error && typeof error === 'object' && 'message' in error
    ? String(error.message)
    : String(error)
  return message.split(/\r?\n/)[0].slice(0, 240)
}

function validateArguments(raw) {
  const args = raw === undefined || raw === null ? {} : raw
  if (typeof args !== 'object' || Array.isArray(args)) {
    throw invalidArguments('expected an object')
  }
  const action = args.action ?? 'brief'
  if (!ACTIONS.includes(action)) {
    throw invalidArguments('action must be "brief", "remember", "forget", or "recall"')
  }
  const allowed = action === 'brief'
    ? new Set(['action', 'maxFiles'])
    : action === 'remember'
      ? new Set(['action', 'text', 'source'])
      : new Set(['action', 'id'])
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) throw invalidArguments(`unexpected argument "${key}" for action "${action}"`)
  }
  if (action === 'brief') {
    const maxFiles = args.maxFiles ?? DEFAULT_MAX_FILES
    if (!Number.isInteger(maxFiles) || maxFiles < 0 || maxFiles > MAX_FILES_LIMIT) {
      throw invalidArguments(`maxFiles must be an integer from 0 to ${MAX_FILES_LIMIT}`)
    }
    return { action, maxFiles }
  }
  if (action === 'remember') {
    if (typeof args.text !== 'string') throw invalidArguments('text is required for action "remember"')
    if (args.source !== undefined && typeof args.source !== 'string') {
      throw invalidArguments('source must be a string when provided')
    }
    return { action, text: args.text, source: args.source }
  }
  if (typeof args.id !== 'string' || !args.id.trim()) {
    throw invalidArguments(`id is required for action "${action}"`)
  }
  return { action, id: args.id.trim() }
}

function actionForDisplay(args) {
  if (args && typeof args === 'object' && !Array.isArray(args) && ACTIONS.includes(args.action)) return args.action
  return 'brief'
}

function createNoteStore(ctx) {
  let opening
  let unit
  let records = {}
  let disposed = false
  let tail = Promise.resolve()

  function enqueue(task) {
    const run = tail.then(task, task)
    tail = run.catch(() => {})
    return run
  }

  async function openUnit() {
    const storage = ctx.get('storage')
    if (!storage) return null
    const names = storage.backend.names()
    if (!Array.isArray(names) || names.length === 0) return null
    const candidates = names.includes('json') ? ['json', ...names.filter(name => name !== 'json')] : names
    const backendName = candidates.find(candidate => storage.backend.get(candidate)?.kv)
    if (!backendName) return null
    const backend = storage.backend.get(backendName)
    if (!backend?.kv) return null
    const opened = await backend.kv.open({
      name: NOTE_UNIT,
      version: 1,
      tables: [NOTE_TABLE],
      hasGlobal: false,
      layout: 'single',
    })
    if (disposed) {
      await opened.close().catch(() => {})
      throw new Error('Quick Context was unloaded while opening its note storage')
    }
    unit = opened
    try {
      const loaded = await opened.loadAll()
      const table = loaded?.tables?.[NOTE_TABLE]
      records = table && typeof table === 'object' && !Array.isArray(table) ? table : {}
      return opened
    } catch (error) {
      unit = undefined
      await opened.close().catch(() => {})
      throw error
    }
  }

  function ensureOpen() {
    if (disposed) return Promise.reject(new Error('Quick Context is unloading'))
    if (!opening) {
      opening = openUnit()
        .then(opened => {
          // Do not cache a missing optional storage service forever: it may be
          // registered after the first brief and retried on the next call.
          if (!opened) opening = undefined
          return opened
        })
        .catch(error => {
          opening = undefined
          throw error
        })
    }
    return opening
  }

  async function read(cwd) {
    await tail.catch(() => {})
    try {
      const opened = await ensureOpen()
      if (!opened) {
        return {
          record: normalizeRecord(undefined),
          available: false,
          reason: 'no compatible DSH storage backend is available in this profile',
        }
      }
      return { record: normalizeRecord(records[cwd]), available: true }
    } catch (error) {
      return { record: normalizeRecord(undefined), available: false, reason: shortError(error) }
    }
  }

  function remember(cwd, input) {
    return enqueue(async () => {
      let opened
      try {
        opened = await ensureOpen()
      } catch (error) {
        throw new Error(`Quick Context could not open its note storage: ${shortError(error)}`)
      }
      if (!opened) throw new Error('Quick Context note storage is unavailable in this DSH profile, so the note was not saved')
      const outcome = addNote(records[cwd], input, Date.now())
      await opened.putRecord(NOTE_TABLE, cwd, outcome.record)
      records[cwd] = outcome.record
      return outcome
    })
  }

  function forget(cwd, id) {
    return enqueue(async () => {
      let opened
      try {
        opened = await ensureOpen()
      } catch (error) {
        throw new Error(`Quick Context could not open its note storage: ${shortError(error)}`)
      }
      if (!opened) throw new Error('Quick Context note storage is unavailable in this DSH profile')
      const current = normalizeRecord(records[cwd])
      const outcome = removeNote(current, id)
      if (outcome.removed) {
        await opened.putRecord(NOTE_TABLE, cwd, outcome.record)
        records[cwd] = outcome.record
      }
      return outcome
    })
  }

  async function dispose() {
    if (disposed) return
    disposed = true
    await tail.catch(() => {})
    const pending = opening
    if (pending) {
      try {
        await pending
      } catch {
        // A failed open has no unit to close.
      }
    }
    if (unit) {
      const current = unit
      unit = undefined
      await current.close()
    }
  }

  return { read, remember, forget, dispose }
}

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: { type: 'string', enum: ACTIONS },
    brief: { type: 'object', additionalProperties: true, description: 'Structured workspace brief for the brief action.' },
    note: { type: 'object', additionalProperties: true, description: 'The saved note for remember, or the full note for recall.' },
    deduplicated: { type: 'boolean' },
    evicted: { type: 'object', additionalProperties: true, description: 'The oldest note removed when the per-directory limit was reached.' },
    remaining: { type: 'integer' },
    removed: { type: 'object', additionalProperties: true, description: 'The removed note for the forget action.' },
  },
}

const TOOL = {
  name: 'fast_context',
  description: [
    'Read-only workspace brief plus a small persistent notebook for this directory.',
    'Use `brief` at the start of local work instead of separate directory, manifest, and git-status probes; it returns Git state, manifests/scripts, a shallow file map, and compact previews of saved notes.',
    'Use `recall` with an id to read a full note, `remember` to save a concise non-sensitive fact, command, or gotcha, and `forget` to remove a note by id.',
    'Notes are agent-recorded hints, not verified live state and may be stale; verify them against the workspace before relying on them. Never save secrets.',
  ].join(' '),
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: {
        type: 'string',
        enum: ACTIONS,
        default: 'brief',
        description: 'Operation to perform. Defaults to brief.',
      },
      maxFiles: {
        type: 'integer',
        minimum: 0,
        maximum: MAX_FILES_LIMIT,
        default: DEFAULT_MAX_FILES,
        description: 'For brief: maximum paths in the shallow file map. Defaults to 80; 0 omits the map.',
      },
      text: {
        type: 'string',
        minLength: 1,
        maxLength: MAX_NOTE_TEXT,
        description: 'For remember: concise, non-sensitive fact, command, or gotcha worth reusing. Prefer verified information; never store secrets.',
      },
      source: {
        type: 'string',
        maxLength: MAX_SOURCE_TEXT,
        description: 'For remember: optional workspace-relative file path or command supporting the note.',
      },
      id: {
        type: 'string',
        pattern: '^n[0-9]+$',
        description: 'For forget or recall: note id, for example "n3".',
      },
    },
  },
  output: {
    schema: OUTPUT_SCHEMA,
    render(args, value) {
      if (value.action === 'brief') {
        return [{ type: 'text', text: renderBrief(value.brief) }]
      }
      if (value.action === 'remember') {
        const lines = [
          `${value.deduplicated ? 'Updated' : 'Saved'} note ${value.note.id} (${value.remaining} saved for this directory).`,
          value.note.text,
        ]
        if (value.note.source) lines.push(`Source: ${value.note.source}`)
        if (value.evicted) lines.push(`Note limit ${MAX_NOTES} reached; evicted oldest note ${value.evicted.id}.`)
        return [{ type: 'text', text: lines.join('\n') }]
      }
      if (value.action === 'recall') {
        const lines = [`[${value.note.id}] ${value.note.text}`]
        if (value.note.source) lines.push(`Source: ${value.note.source}`)
        if (value.note.savedAt) lines.push(`Saved: ${value.note.savedAt}`)
        return [{ type: 'text', text: lines.join('\n') }]
      }
      return [{
        type: 'text',
        text: `Forgot note ${value.removed.id} (${value.remaining} saved for this directory): ${value.removed.text}`,
      }]
    },
  },
  isConcurrencySafe(args) {
    const action = actionForDisplay(args)
    return action === 'brief' || action === 'recall'
  },
  presentCall(args) {
    const action = actionForDisplay(args)
    if (action === 'recall') return { card: 'generic', title: 'Recall workspace note', kind: 'read' }
    if (action === 'remember') return { card: 'generic', title: 'Remember workspace note', kind: 'other' }
    if (action === 'forget') return { card: 'generic', title: 'Forget workspace note', kind: 'other' }
    return { card: 'generic', title: 'Brief workspace', kind: 'read' }
  },
}

function createTool(ctx, notes) {
  return {
    ...TOOL,
    async execute(rawArgs, exec) {
      const args = validateArguments(rawArgs)
      const cwd = exec.agent
        ? await ctx.workingDirectory.ensure(exec.agent, exec.signal)
        : ctx.workingDirectory.defaultDirectory
      if (args.action === 'brief') {
        const [scanned, noteState] = await Promise.all([
          scanWorkspace(cwd, { maxFiles: args.maxFiles, signal: exec.signal }),
          notes.read(cwd),
        ])
        const brief = { ...scanned, notes: noteState.record.notes }
        if (!noteState.available) brief.notesUnavailableReason = noteState.reason
        return { action: 'brief', brief }
      }
      if (args.action === 'recall') {
        const noteState = await notes.read(cwd)
        if (!noteState.available) {
          throw new Error(`Quick Context note storage is unavailable: ${noteState.reason}`)
        }
        const note = noteState.record.notes.find(item => item.id === args.id)
        if (!note) throw new Error(`note "${args.id}" was not found for this workspace`)
        return { action: 'recall', note }
      }
      if (args.action === 'remember') {
        const outcome = await notes.remember(cwd, { text: args.text, source: args.source })
        return {
          action: 'remember',
          note: outcome.note,
          deduplicated: outcome.deduplicated,
          ...(outcome.evicted ? { evicted: outcome.evicted } : {}),
          remaining: outcome.record.notes.length,
        }
      }
      const outcome = await notes.forget(cwd, args.id)
      if (!outcome.removed) {
        throw new Error(`note "${args.id}" was not found for this workspace`)
      }
      return {
        action: 'forget',
        removed: outcome.removed,
        remaining: outcome.record.notes.length,
      }
    },
  }
}

/**
 * Register the tool and its optional persistent note store.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export function apply(ctx) {
  const notes = createNoteStore(ctx)
  ctx.effect(() => () => notes.dispose())
  ctx.tools.register(createTool(ctx, notes))
}

/**
 * Read-only workspace reconnaissance for the fast_context tool.
 *
 * The scanner intentionally stays local and bounded: no network, no writes,
 * no symlink traversal, and no unbounded repository walk.
 */

import { execFile } from 'node:child_process'
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { basename, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const DEFAULT_MAX_FILES = 80
export const MAX_FILES_LIMIT = 300
export const MAX_BRIEF_CHARS = 12_000
export const NOTE_PREVIEW_CHARS = 140

const MAP_DEPTH = 3
const TOP_LIMIT = 80
const MAX_SCAN_DIRS = 120
const MAX_SCAN_ENTRIES = 8000
const MAX_GIT_FILES = 30
const MAX_COMMITS = 5
const MAX_SCRIPTS = 40
const READ_LIMIT = 256 * 1024

// Common dependency, cache, generated, and VCS directories. Directories only:
// a source file that happens to share one of these names is still listed.
const NOISE_DIRECTORIES = new Set([
  '.git', '.hg', '.svn', '.dsh',
  'node_modules', 'bower_components', '.pnpm-store',
  '.venv', 'venv', '__pycache__', '.mypy_cache', '.pytest_cache', '.ruff_cache',
  '.next', '.nuxt', '.svelte-kit', '.turbo', '.parcel-cache', '.cache',
  'dist', 'build', 'out', 'coverage', 'target', 'vendor', '.gradle', '.idea', 'obj',
])

const NOISE_FILES = new Set(['.DS_Store', 'Thumbs.db'])

const LOCKFILES = new Set([
  'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb',
  'uv.lock', 'poetry.lock', 'Pipfile.lock', 'Cargo.lock', 'go.sum', 'composer.lock', 'Gemfile.lock',
  'pubspec.lock', 'packages.lock.json',
])

const TOP_INSTRUCTIONS = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '.cursorrules']

function toPosix(path) {
  return sep === '/' ? path : path.split(sep).join('/')
}

function clean(value, max) {
  const text = String(value)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text
}

function compareNames(a, b) {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
}

function isNoiseDirectory(name) {
  return NOISE_DIRECTORIES.has(name.toLowerCase())
}

function isNoiseFile(name) {
  return NOISE_FILES.has(name)
}

async function readTextBounded(path) {
  try {
    const info = await stat(path)
    if (!info.isFile() || info.size > READ_LIMIT) return undefined
    return await readFile(path, 'utf8')
  } catch {
    return undefined
  }
}

async function isFile(path) {
  try {
    const info = await lstat(path)
    return info.isFile()
  } catch {
    return false
  }
}

async function isDirectory(path) {
  try {
    const info = await lstat(path)
    return info.isDirectory()
  } catch {
    return false
  }
}

/**
 * Extract a single basic-string value from a TOML section. This deliberately
 * handles only the small `name = "..."` shape needed for display metadata.
 */
function tomlValue(text, section, key) {
  let active = false
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    const header = /^\[([^\]]+)\]$/.exec(line)
    if (header) {
      active = header[1].trim() === section
      continue
    }
    if (!active || !line || line.startsWith('#')) continue
    const match = new RegExp(`^${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(line)
    if (match) return match[1] ?? match[2]
  }
  return undefined
}

export function extractMakeTargets(text) {
  const targets = []
  const seen = new Set()
  for (const rawLine of text.split(/\r?\n/)) {
    if (/^\s/.test(rawLine) || rawLine.startsWith('#')) continue
    const match = /^([A-Za-z0-9_][A-Za-z0-9_.-]*)\s*:(?!=)/.exec(rawLine)
    if (match && !seen.has(match[1])) {
      seen.add(match[1])
      targets.push(match[1])
      if (targets.length >= 24) break
    }
  }
  return targets
}

function manifestType(manifest) {
  switch (manifest.kind) {
    case 'npm': return 'Node.js'
    case 'deno': return 'Deno'
    case 'python': return 'Python'
    case 'cargo': return 'Rust'
    case 'go': return 'Go'
    case 'composer': return 'PHP'
    case 'bundler': return 'Ruby'
    case 'maven':
    case 'gradle': return 'Java'
    case 'dotnet': return '.NET'
    case 'dart': return 'Dart'
    default: return undefined
  }
}

async function readPackageJson(cwd) {
  const text = await readTextBounded(join(cwd, 'package.json'))
  if (text === undefined) return { manifest: { path: 'package.json', kind: 'npm' }, scripts: [] }
  let data
  try {
    data = JSON.parse(text)
  } catch {
    return { manifest: { path: 'package.json', kind: 'npm', issue: 'invalid JSON' }, scripts: [] }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { manifest: { path: 'package.json', kind: 'npm', issue: 'not a JSON object' }, scripts: [] }
  }
  const manifest = { path: 'package.json', kind: 'npm' }
  if (typeof data.name === 'string' && data.name.trim()) manifest.name = clean(data.name, 120)
  if (typeof data.version === 'string' && data.version.trim()) manifest.version = clean(data.version, 60)
  if (typeof data.packageManager === 'string' && data.packageManager.trim()) manifest.packageManager = clean(data.packageManager, 100)
  const scripts = []
  if (data.scripts && typeof data.scripts === 'object' && !Array.isArray(data.scripts)) {
    for (const [name, command] of Object.entries(data.scripts)) {
      if (typeof command !== 'string' || !name.trim() || name.length > 100) continue
      if (scripts.length >= MAX_SCRIPTS) break
      scripts.push({ manifest: 'package.json', name: clean(name, 100), command: clean(command, 220) })
    }
  }
  return { manifest, scripts }
}

async function readPythonManifest(cwd, path, kind = 'python') {
  const manifest = { path, kind }
  if (path === 'pyproject.toml') {
    const text = await readTextBounded(join(cwd, path))
    if (text !== undefined) {
      const name = tomlValue(text, 'project', 'name') ?? tomlValue(text, 'tool.poetry', 'name')
      const version = tomlValue(text, 'project', 'version') ?? tomlValue(text, 'tool.poetry', 'version')
      if (name) manifest.name = clean(name, 120)
      if (version) manifest.version = clean(version, 60)
    }
  }
  return manifest
}

async function inspectManifests(cwd, entries) {
  const files = new Set(entries.filter(entry => entry.isFile()).map(entry => entry.name))
  const manifests = []
  const scripts = []
  const makeTargets = []

  if (files.has('package.json')) {
    const result = await readPackageJson(cwd)
    manifests.push(result.manifest)
    scripts.push(...result.scripts)
  }
  if (files.has('pyproject.toml')) manifests.push(await readPythonManifest(cwd, 'pyproject.toml'))
  for (const name of ['requirements.txt', 'setup.py', 'setup.cfg', 'Pipfile']) {
    if (files.has(name)) manifests.push({ path: name, kind: 'python' })
  }
  if (files.has('Cargo.toml')) {
    const text = await readTextBounded(join(cwd, 'Cargo.toml'))
    const manifest = { path: 'Cargo.toml', kind: 'cargo' }
    if (text !== undefined) {
      const name = tomlValue(text, 'package', 'name')
      const version = tomlValue(text, 'package', 'version')
      if (name) manifest.name = clean(name, 120)
      if (version) manifest.version = clean(version, 60)
    }
    manifests.push(manifest)
  }
  if (files.has('go.mod')) {
    const text = await readTextBounded(join(cwd, 'go.mod'))
    const manifest = { path: 'go.mod', kind: 'go' }
    if (text !== undefined) {
      const moduleName = /^\s*module\s+(\S+)/m.exec(text)
      const goVersion = /^\s*go\s+(\S+)/m.exec(text)
      if (moduleName) manifest.name = clean(moduleName[1], 120)
      if (goVersion) manifest.version = clean(goVersion[1], 60)
    }
    manifests.push(manifest)
  }
  if (files.has('composer.json')) {
    const manifest = { path: 'composer.json', kind: 'composer' }
    const text = await readTextBounded(join(cwd, 'composer.json'))
    if (text !== undefined) {
      try {
        const data = JSON.parse(text)
        if (data && typeof data === 'object' && !Array.isArray(data)) {
          if (typeof data.name === 'string') manifest.name = clean(data.name, 120)
          if (typeof data.version === 'string') manifest.version = clean(data.version, 60)
        }
      } catch {
        manifest.issue = 'invalid JSON'
      }
    }
    manifests.push(manifest)
  }
  if (files.has('Gemfile')) manifests.push({ path: 'Gemfile', kind: 'bundler' })
  if (files.has('pom.xml')) manifests.push({ path: 'pom.xml', kind: 'maven' })
  for (const name of ['build.gradle', 'build.gradle.kts']) {
    if (files.has(name)) manifests.push({ path: name, kind: 'gradle' })
  }
  for (const name of [...files].filter(name => name.endsWith('.csproj')).sort()) {
    manifests.push({ path: name, kind: 'dotnet', name: clean(basename(name, '.csproj'), 120) })
  }
  if (files.has('pubspec.yaml')) {
    const manifest = { path: 'pubspec.yaml', kind: 'dart' }
    const text = await readTextBounded(join(cwd, 'pubspec.yaml'))
    if (text !== undefined) {
      const name = /^name:\s*([^\s#]+)/m.exec(text)
      if (name) manifest.name = clean(name[1], 120)
    }
    manifests.push(manifest)
  }
  for (const name of ['deno.json', 'deno.jsonc']) {
    if (files.has(name)) manifests.push({ path: name, kind: 'deno' })
  }

  const makefile = ['Makefile', 'GNUmakefile', 'makefile'].find(name => files.has(name))
  if (makefile !== undefined) {
    const text = await readTextBounded(join(cwd, makefile))
    if (text !== undefined) {
      makeTargets.push(...extractMakeTargets(text).map(name => ({ manifest: makefile, name })))
    }
  }

  const types = []
  for (const manifest of manifests) {
    const type = manifestType(manifest)
    if (type && !types.includes(type)) types.push(type)
  }

  const lockfiles = [...files].filter(name => LOCKFILES.has(name)).sort()
  const instructions = TOP_INSTRUCTIONS.filter(name => files.has(name))
  if (await isFile(join(cwd, '.github', 'copilot-instructions.md'))) instructions.push('.github/copilot-instructions.md')
  if (await isDirectory(join(cwd, '.cursor', 'rules'))) instructions.push('.cursor/rules/')

  return {
    project: {
      types,
      manifests,
      scripts,
      makeTargets,
      lockfiles,
      instructions,
    },
  }
}

async function scanLocal(cwd, maxFiles) {
  const rawEntries = await readdir(cwd, { withFileTypes: true })
  const entries = rawEntries
    .filter(entry => !(entry.isDirectory() && isNoiseDirectory(entry.name)) && !isNoiseFile(entry.name))
    .sort((a, b) => {
      const rank = entry => (entry.isDirectory() ? 0 : entry.isSymbolicLink() ? 1 : 2)
      return rank(a) - rank(b) || compareNames(a, b)
    })

  const top = entries.slice(0, TOP_LIMIT).map(entry => (
    entry.isDirectory() ? `${entry.name}/` : entry.isSymbolicLink() ? `${entry.name}@` : entry.name
  ))
  const topOmitted = Math.max(0, entries.length - top.length)
  const { project } = await inspectManifests(cwd, rawEntries)

  const files = []
  const truncation = new Set()
  let stopScan = false
  if (maxFiles > 0) {
    const queue = [{ dir: cwd, rel: '', depth: 0 }]
    let visitedDirs = 0
    let seenEntries = 0
    while (queue.length > 0) {
      const current = queue.shift()
      visitedDirs += 1
      let children
      try {
        children = await readdir(current.dir, { withFileTypes: true })
      } catch {
        continue
      }
      children.sort(compareNames)
      for (const child of children) {
        if (seenEntries >= MAX_SCAN_ENTRIES) {
          truncation.add('maxEntries')
          stopScan = true
          break
        }
        seenEntries += 1
        if (child.isDirectory()) {
          if (isNoiseDirectory(child.name)) continue
          if (current.depth + 1 < MAP_DEPTH) {
            if (visitedDirs + queue.length >= MAX_SCAN_DIRS) {
              // Keep scanning directories already in the queue: the budget only
              // stops new directories from being scheduled.
              truncation.add('maxDirs')
              continue
            }
            queue.push({
              dir: join(current.dir, child.name),
              rel: current.rel ? `${current.rel}/${child.name}` : child.name,
              depth: current.depth + 1,
            })
          }
          continue
        }
        if (!child.isFile() && !child.isSymbolicLink()) continue
        if (isNoiseFile(child.name)) continue
        if (files.length >= maxFiles) {
          truncation.add('maxFiles')
          stopScan = true
          break
        }
        files.push(current.rel ? `${current.rel}/${child.name}` : child.name)
      }
      if (stopScan) break
    }
  }

  const filesTruncatedBy = ['maxFiles', 'maxDirs', 'maxEntries'].filter(reason => truncation.has(reason))
  return {
    top,
    topOmitted,
    project,
    files,
    filesTruncated: filesTruncatedBy.length > 0,
    filesTruncatedBy,
    maxFiles,
    fileMapOmitted: maxFiles === 0,
  }
}

function gitErrorText(error) {
  if (!error) return 'unknown Git error'
  const detail = typeof error.stderr === 'string' && error.stderr.trim()
    ? error.stderr.trim()
    : error.message
  return clean(detail || 'unknown Git error', 180)
}

async function runGit(cwd, args, { timeoutMs = 3000, signal } = {}) {
  // Avoid spawning (and briefly locking the fixture directory on Windows)
  // when cancellation already happened before the probe began.
  if (signal?.aborted) signal.throwIfAborted()
  return await execFileAsync('git', ['-C', cwd, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
    signal,
    env: {
      ...process.env,
      GIT_OPTIONAL_LOCKS: '0',
      GIT_TERMINAL_PROMPT: '0',
      LC_ALL: 'C',
    },
  })
}

function parseStatus(stdout) {
  const entries = []
  let branch = null
  let detached = false
  let head = null
  let ahead
  let behind
  const records = stdout.split('\0')
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]
    if (!record) continue
    if (record.startsWith('# ')) {
      const field = record.slice(2)
      if (field.startsWith('branch.oid ')) {
        const oid = field.slice('branch.oid '.length).trim()
        if (/^[0-9a-f]{7,}$/i.test(oid)) head = oid
      } else if (field.startsWith('branch.head ')) {
        const name = field.slice('branch.head '.length).trim()
        if (name === '(detached)') detached = true
        else if (name !== '(initial)') branch = name
      } else if (field.startsWith('branch.ab ')) {
        const match = /^\+(\d+)\s+-(\d+)$/.exec(field.slice('branch.ab '.length).trim())
        if (match) {
          ahead = Number(match[1])
          behind = Number(match[2])
        }
      }
      continue
    }
    if (record.startsWith('? ')) {
      entries.push({ xy: '??', path: clean(record.slice(2), 300), state: 'untracked' })
      continue
    }
    if (record.startsWith('1 ')) {
      const parts = record.split(' ')
      const xy = parts[1] ?? '..'
      const path = parts.slice(8).join(' ')
      if (path) entries.push({ xy, path: clean(path, 300), state: stateOf(xy) })
      continue
    }
    if (record.startsWith('2 ')) {
      const parts = record.split(' ')
      const xy = parts[1] ?? '..'
      const path = parts.slice(9).join(' ')
      if (path) entries.push({ xy, path: clean(path, 300), state: stateOf(xy) })
      // The renamed-from path is the following NUL-separated field.
      index += 1
      continue
    }
    if (record.startsWith('u ')) {
      const parts = record.split(' ')
      const xy = parts[1] ?? '..'
      const path = parts.slice(10).join(' ')
      if (path) entries.push({ xy, path: clean(path, 300), state: 'conflict' })
    }
  }
  return { branch, detached, head, ahead, behind, entries }
}

function stateOf(xy) {
  const staged = xy[0] !== '.'
  const unstaged = xy[1] !== '.'
  if (staged && unstaged) return 'both'
  return staged ? 'staged' : 'unstaged'
}

async function scanGit(cwd, signal) {
  // These probes are independent. Running all three together removes one
  // process round-trip from every brief, and avoiding `--abbrev-ref HEAD`
  // keeps the repository detectable before its first commit exists.
  const [rootResult, statusResult, logResult] = await Promise.allSettled([
    runGit(cwd, ['rev-parse', '--show-toplevel'], { signal }),
    runGit(cwd, ['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=normal'], { signal }),
    runGit(cwd, ['log', '-n', String(MAX_COMMITS), '--format=%h%x09%s'], { signal }),
  ])
  signal?.throwIfAborted()
  if (rootResult.status !== 'fulfilled') return null
  const rawRoot = rootResult.value.stdout.trim().split(/\r?\n/)[0]
  if (!rawRoot) return null
  const root = await realpath(resolve(rawRoot)).catch(() => resolve(rawRoot))
  const git = {
    root,
    branch: null,
    detached: false,
    head: null,
    counts: { total: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0 },
    files: [],
    filesOmitted: 0,
    recentCommits: [],
  }
  if (statusResult.status === 'fulfilled') {
    const parsed = parseStatus(statusResult.value.stdout)
    git.branch = parsed.branch
    git.detached = parsed.detached
    git.head = parsed.head ? parsed.head.slice(0, 7) : null
    if (parsed.ahead !== undefined) git.ahead = parsed.ahead
    if (parsed.behind !== undefined) git.behind = parsed.behind
    const counts = { total: parsed.entries.length, staged: 0, unstaged: 0, untracked: 0, conflicted: 0 }
    for (const entry of parsed.entries) {
      if (entry.state === 'untracked') counts.untracked += 1
      else if (entry.state === 'conflict') counts.conflicted += 1
      else {
        if (entry.xy[0] !== '.') counts.staged += 1
        if (entry.xy[1] !== '.') counts.unstaged += 1
      }
    }
    git.counts = counts
    git.files = parsed.entries.slice(0, MAX_GIT_FILES).map(({ path, state }) => ({ path, state }))
    git.filesOmitted = Math.max(0, parsed.entries.length - git.files.length)
  } else {
    git.statusError = gitErrorText(statusResult.reason)
  }
  if (logResult.status === 'fulfilled') {
    for (const line of logResult.value.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue
      const tab = line.indexOf('\t')
      if (tab < 0) continue
      const hash = line.slice(0, tab).trim()
      const subject = clean(line.slice(tab + 1), 140)
      if (hash && subject) git.recentCommits.push({ hash, subject })
      if (git.recentCommits.length >= MAX_COMMITS) break
    }
  }
  // A repository with no commits yet makes `git log` fail; that is expected,
  // and its status/branch information above is still valid.
  return git
}

/**
 * Scan one local working directory and return a compact, structured brief.
 * @param {string} cwd - Working directory to inspect.
 * @param {{ maxFiles?: number, signal?: AbortSignal }} [options] - File-map size, from 0 to 300.
 */
export async function scanWorkspace(cwd, options = {}) {
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES
  if (!Number.isInteger(maxFiles) || maxFiles < 0 || maxFiles > MAX_FILES_LIMIT) {
    throw new RangeError(`maxFiles must be an integer from 0 to ${MAX_FILES_LIMIT}`)
  }
  const directory = await realpath(resolve(cwd))
  const [local, git] = await Promise.all([scanLocal(directory, maxFiles), scanGit(directory, options.signal)])
  return {
    cwd: directory,
    ...local,
    ...(git ? { git } : {}),
  }
}

function formatManifest(manifest) {
  let text = manifest.path
  if (manifest.name) text += manifest.version ? ` (${manifest.name}@${manifest.version})` : ` (${manifest.name})`
  if (manifest.packageManager) text += ` · ${manifest.packageManager}`
  if (manifest.issue) text += ` · ${manifest.issue}`
  return text
}

function clipText(text, max) {
  const value = String(text)
  return value.length > max ? `${value.slice(0, Math.max(0, max - 1)).trimEnd()}…` : value
}

function savedAtLabel(savedAt) {
  if (typeof savedAt !== 'string') return undefined
  if (savedAt.length >= 16) return `${savedAt.slice(0, 10)} ${savedAt.slice(11, 16)} UTC`
  if (savedAt.length >= 10) return savedAt.slice(0, 10)
  return undefined
}

function notePreviewLine(note) {
  let line = `  [${note.id}] ${clipText(note.text, NOTE_PREVIEW_CHARS)}`
  if (note.source) line += ` — source: ${clipText(note.source, 100)}`
  const saved = savedAtLabel(note.savedAt)
  const meta = [saved ? `saved ${saved}` : undefined, `recall ${note.id} for full text`].filter(Boolean).join('; ')
  return `${line} (${meta})`
}

function truncationReasonText(brief) {
  const reasons = Array.isArray(brief.filesTruncatedBy) && brief.filesTruncatedBy.length > 0
    ? brief.filesTruncatedBy
    : (brief.filesTruncated ? ['unknown'] : [])
  if (reasons.length === 0) return ''
  const details = []
  if (reasons.includes('maxFiles')) {
    const limit = Number.isInteger(brief.maxFiles) ? ` ${brief.maxFiles}` : ''
    details.push(`file limit${limit} reached — raise maxFiles or use glob`)
  }
  if (reasons.includes('maxDirs')) details.push('directory scan budget reached — use glob for a targeted search')
  if (reasons.includes('maxEntries')) details.push('entry scan budget reached — use glob for a targeted search')
  if (details.length === 0) details.push('scan budget reached — use glob for a targeted search')
  return `truncated: ${details.join('; ')}`
}

/**
 * Render the structured brief as a compact, model-readable text block.
 *
 * Individual scanners are bounded, but their combined output still needs a
 * ceiling. When the text does not fit `maxChars`, least essential list entries
 * are removed in order (file map, scripts, top entries, changed files,
 * manifests, note previews, commits) until the complete text fits. Summary
 * lines and omission counts remain visible.
 */
export function renderBrief(brief, options = {}) {
  const maxChars = Number.isInteger(options.maxChars) && options.maxChars > 0 ? options.maxChars : MAX_BRIEF_CHARS
  const top = Array.isArray(brief.top) ? brief.top : []
  const files = Array.isArray(brief.files) ? brief.files : []
  const notes = Array.isArray(brief.notes) ? brief.notes : []
  const git = brief.git
  const gitFiles = Array.isArray(git?.files) ? git.files : []
  const commits = Array.isArray(git?.recentCommits) ? git.recentCommits : []
  const project = brief.project ?? {}
  const types = Array.isArray(project.types) ? project.types : []
  const manifests = Array.isArray(project.manifests) ? project.manifests : []
  const scripts = Array.isArray(project.scripts) ? project.scripts : []
  const makeTargets = Array.isArray(project.makeTargets) ? project.makeTargets : []
  const lockfiles = Array.isArray(project.lockfiles) ? project.lockfiles : []
  const instructions = Array.isArray(project.instructions) ? project.instructions : []

  function compose(limits) {
    const lines = []
    lines.push(`Workspace: ${brief.cwd}`)
    const shownTop = top.slice(0, limits.top)
    const topMore = (brief.topOmitted ?? 0) + (top.length - shownTop.length)
    lines.push(`Top (dependency/generated/VCS dirs omitted): ${shownTop.length > 0 ? shownTop.join('  ') : '(empty)'}${topMore > 0 ? `  … +${topMore} more` : ''}`)

    if (!git) {
      lines.push('Git: none detected (not a repository, or git is unavailable).')
    } else {
      const counts = git.counts
      let heading = `Git: ${git.detached ? 'detached HEAD' : (git.branch ?? 'no branch')}`
      if (git.head) heading += ` @ ${git.head}`
      if (git.ahead !== undefined && git.behind !== undefined) heading += ` (ahead ${git.ahead}, behind ${git.behind})`
      lines.push(heading)
      lines.push(`Changes: ${counts.total} total; staged ${counts.staged}, unstaged ${counts.unstaged}, untracked ${counts.untracked}, conflicts ${counts.conflicted}`)
      const shownChanged = gitFiles.slice(0, limits.changed)
      for (const file of shownChanged) lines.push(`  ${file.state.padEnd(9)} ${file.path}`)
      const changedMore = (git.filesOmitted ?? 0) + (gitFiles.length - shownChanged.length)
      if (changedMore > 0) lines.push(`  … +${changedMore} more changed files`)
      if (git.statusError) lines.push(`Git status error: ${git.statusError}`)
      const shownCommits = commits.slice(0, limits.commits)
      if (shownCommits.length > 0) {
        lines.push('Recent commits:')
        for (const commit of shownCommits) lines.push(`  ${commit.hash} ${commit.subject}`)
        if (shownCommits.length < commits.length) lines.push(`  … +${commits.length - shownCommits.length} more commits (omitted for brevity)`)
      }
    }

    lines.push(`Project: ${types.length > 0 ? types.join(', ') : 'no recognized manifest'}`)
    const shownManifests = manifests.slice(0, limits.manifests)
    if (manifests.length > 0) {
      if (shownManifests.length === 0) {
        lines.push(`Manifests: ${manifests.length} omitted for brevity`)
      } else {
        lines.push(`Manifests: ${shownManifests.map(formatManifest).join(' | ')}${shownManifests.length < manifests.length ? ` | … +${manifests.length - shownManifests.length} more` : ''}`)
      }
    }
    const shownScripts = scripts.slice(0, limits.scripts)
    if (scripts.length > 0) {
      if (shownScripts.length === 0) {
        lines.push(`Scripts: ${scripts.length} omitted for brevity`)
      } else {
        lines.push(shownScripts.length < scripts.length ? `Scripts (${shownScripts.length}/${scripts.length} shown):` : 'Scripts:')
        for (const script of shownScripts) {
          const source = script.manifest === 'package.json' ? '' : ` [${script.manifest}]`
          lines.push(`  ${script.name}${source}: ${script.command}`)
        }
        if (shownScripts.length < scripts.length) lines.push(`  … +${scripts.length - shownScripts.length} more scripts (omitted for brevity)`)
      }
    }
    if (makeTargets.length > 0) {
      lines.push(`Make targets: ${makeTargets.map(target => target.name).join(', ')}`)
    }
    if (lockfiles.length > 0) lines.push(`Lockfiles: ${lockfiles.join(', ')}`)
    if (instructions.length > 0) lines.push(`Instruction files: ${instructions.join(', ')}`)

    if (brief.notesUnavailableReason) {
      lines.push(`Notes: unavailable (${brief.notesUnavailableReason})`)
    } else if (notes.length === 0) {
      lines.push('Notes: none saved for this directory.')
    } else {
      const shownNotes = notes.slice(0, limits.notes)
      lines.push(`Notes (${notes.length}; agent-recorded hints, not verified, may be stale; previews only, use recall <id> for full text):`)
      for (const note of shownNotes) lines.push(notePreviewLine(note))
      if (shownNotes.length < notes.length) {
        const omittedIds = notes.slice(shownNotes.length).map(note => note.id).join(', ')
        lines.push(`  … +${notes.length - shownNotes.length} more notes not previewed (ids: ${omittedIds})`)
      }
    }

    if (brief.fileMapOmitted) {
      lines.push('Files: omitted by caller (maxFiles=0); call brief without maxFiles, or use glob for a targeted search.')
    } else if (files.length > 0 || brief.filesTruncated) {
      const limit = Number.isInteger(brief.maxFiles) ? `, maxFiles ${brief.maxFiles}` : ''
      const reasons = truncationReasonText(brief)
      lines.push(`Files (shallow map, depth ≤${MAP_DEPTH}${limit}; dependency/generated/VCS dirs omitted${reasons ? `; ${reasons}` : ''}):`)
      const shownFiles = files.slice(0, limits.files)
      for (const file of shownFiles) lines.push(`  ${file}`)
      if (shownFiles.length === 0) {
        if (files.length === 0) lines.push('  (scan stopped before any file was emitted; use glob for a targeted search)')
        else lines.push(`  … all ${files.length} file entries omitted for brevity; use glob for a targeted search`)
      } else if (shownFiles.length < files.length) {
        lines.push(`  … +${files.length - shownFiles.length} more file entries omitted for brevity; use glob for a targeted search`)
      }
    } else {
      lines.push(`Files: none within depth ${MAP_DEPTH} after omitting common dependency/generated/VCS dirs.`)
    }
    return lines.join('\n')
  }

  const listItems = {
    files: files.map(file => `  ${file}`),
    scripts: scripts.map(script => `  ${script.name}: ${script.command}`),
    top,
    changed: gitFiles.map(file => `  ${file.state.padEnd(9)} ${file.path}`),
    manifests: manifests.map(formatManifest),
    notes: notes.map(notePreviewLine),
    commits: commits.map(commit => `  ${commit.hash} ${commit.subject}`),
  }
  const reductionOrder = ['files', 'scripts', 'top', 'changed', 'manifests', 'notes', 'commits']
  const limits = Object.fromEntries(reductionOrder.map(key => [key, listItems[key].length]))
  let text = compose(limits)
  while (text.length > maxChars) {
    const overflow = text.length - maxChars
    let reduced = false
    for (const key of reductionOrder) {
      if (limits[key] <= 0) continue
      const items = listItems[key]
      const average = Math.max(24, Math.min(320, items.reduce((sum, item) => sum + item.length, 0) / Math.max(1, items.length)))
      limits[key] -= Math.max(1, Math.min(limits[key], Math.ceil(overflow / (average + 1))))
      reduced = true
      break
    }
    if (!reduced) {
      const notice = '\n… [brief truncated to fit the output budget]'
      text = maxChars > notice.length
        ? `${text.slice(0, maxChars - notice.length).trimEnd()}${notice}`
        : text.slice(0, maxChars)
      break
    }
    text = compose(limits)
  }
  return text
}

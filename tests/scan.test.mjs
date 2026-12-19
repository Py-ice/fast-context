import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { MAX_BRIEF_CHARS, extractMakeTargets, renderBrief, scanWorkspace } from '../lib/scan.js'

async function fixture(files) {
  const dir = await mkdtemp(join(tmpdir(), 'fast-context-test-'))
  for (const [path, content] of Object.entries(files)) {
    const full = join(dir, path)
    await mkdir(dirname(full), { recursive: true })
    await writeFile(full, content, 'utf8')
  }
  return { dir: await realpath(dir), cleanup: () => rm(dir, { recursive: true, force: true }) }
}

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

test('extracts make targets without recipes, comments, or dot targets', () => {
  const text = [
    '.PHONY: test build lint',
    '# comment: not-a-target',
    'test: build',
    '\tnode --test',
    'build:',
    'lint := echo assignment-not-target',
    'check: test lint',
    'path/to/file:',
    'test: duplicate-ignored',
  ].join('\n')
  assert.deepEqual(extractMakeTargets(text), ['test', 'build', 'check'])
})

test('summarizes a Node workspace while skipping noise and deep files', async t => {
  const fx = await fixture({
    'package.json': JSON.stringify({
      name: 'fixture-app',
      version: '1.2.3',
      packageManager: 'pnpm@10.0.0',
      scripts: { test: 'node --test', build: 'tsc -p .', veryLong: `echo ${'x'.repeat(400)}` },
    }, null, 2),
    'pnpm-lock.yaml': 'lockfileVersion: 9\n',
    'AGENTS.md': '# Instructions\n',
    'Makefile': '.PHONY: test\n\ntest:\n\tnode --test\nbuild: test\n\techo build\n',
    '.gitignore': 'node_modules\n',
    'README.md': '# Fixture\n',
    'src/index.js': 'export {}\n',
    'src/lib/helper.js': 'export const helper = 1\n',
    'src/lib/deep/hidden.js': 'too deep\n',
    'tests/a.test.js': '// test\n',
    'node_modules/secret/index.js': 'not listed\n',
    'dist/out.js': 'not listed\n',
    '.github/copilot-instructions.md': 'Be concise.\n',
    '.cursor/rules/style.md': 'Style.\n',
  })
  t.after(fx.cleanup)

  const brief = await scanWorkspace(fx.dir)
  assert.equal(brief.cwd, fx.dir)
  assert.deepEqual(brief.top.slice(0, 4), ['.cursor/', '.github/', 'src/', 'tests/'])
  assert.ok(brief.top.includes('package.json'))
  assert.ok(!brief.top.includes('node_modules/'))
  assert.ok(!brief.top.includes('dist/'))
  assert.equal(brief.git, undefined)
  assert.deepEqual(JSON.parse(JSON.stringify(brief)), brief)
  assert.deepEqual(brief.project.types, ['Node.js'])
  assert.deepEqual(brief.project.manifests, [{
    path: 'package.json', kind: 'npm', name: 'fixture-app', version: '1.2.3', packageManager: 'pnpm@10.0.0',
  }])
  assert.deepEqual(brief.project.scripts.map(script => script.name), ['test', 'build', 'veryLong'])
  assert.equal(brief.project.scripts[1].command, 'tsc -p .')
  assert.ok(brief.project.scripts[2].command.endsWith('…'))
  assert.equal(brief.project.scripts[2].command.length, 220)
  assert.deepEqual(brief.project.makeTargets.map(target => target.name), ['test', 'build'])
  assert.deepEqual(brief.project.lockfiles, ['pnpm-lock.yaml'])
  assert.deepEqual(brief.project.instructions, ['AGENTS.md', '.github/copilot-instructions.md', '.cursor/rules/'])
  assert.ok(brief.files.includes('src/index.js'))
  assert.ok(brief.files.includes('src/lib/helper.js'))
  assert.ok(brief.files.includes('tests/a.test.js'))
  assert.ok(!brief.files.includes('src/lib/deep/hidden.js'))
  assert.ok(!brief.files.some(file => file.startsWith('node_modules/')))
  assert.ok(!brief.files.some(file => file.startsWith('dist/')))
  assert.equal(brief.filesTruncated, false)
  assert.deepEqual(brief.filesTruncatedBy, [])

  const bounded = await scanWorkspace(fx.dir, { maxFiles: 3 })
  assert.equal(bounded.files.length, 3)
  assert.equal(bounded.filesTruncated, true)
  assert.deepEqual(bounded.filesTruncatedBy, ['maxFiles'])
  const omitted = await scanWorkspace(fx.dir, { maxFiles: 0 })
  assert.deepEqual(omitted.files, [])
  assert.equal(omitted.filesTruncated, false)
  assert.equal(omitted.fileMapOmitted, true)
  assert.equal(bounded.fileMapOmitted, false)
  assert.equal(bounded.maxFiles, 3)
  assert.match(renderBrief(omitted), /Files: omitted by caller \(maxFiles=0\)/)
  await assert.rejects(scanWorkspace(fx.dir, { maxFiles: 301 }), /maxFiles must be an integer/)
  await assert.rejects(scanWorkspace(fx.dir, { maxFiles: 1.5 }), /maxFiles must be an integer/)

  const text = renderBrief({ ...brief, notes: [{ id: 'n1', text: 'Use pnpm test', source: 'package.json', savedAt: '2026-12-19T08:00:00.000Z' }] })
  assert.match(text, /^Workspace: /)
  assert.match(text, /^Top \(dependency\/generated\/VCS dirs omitted\): /m)
  assert.match(text, /Git: none detected/)
  assert.match(text, /Project: Node\.js/)
  assert.match(text, /test: node --test/)
  assert.match(text, /Notes \(1; agent-recorded hints, not verified, may be stale; previews only, use recall <id> for full text\):/)
  assert.match(text, /\[n1\] Use pnpm test — source: package\.json \(saved 2026-12-19 08:00 UTC; recall n1 for full text\)/)
})

test('reads Python metadata and gracefully handles malformed manifests', async t => {
  const fx = await fixture({
    'pyproject.toml': [
      '[project]',
      'name = "demo-py"',
      "version = '0.4.0'",
      '',
      '[tool.poetry]',
      'name = "wrong"',
      '',
    ].join('\n'),
    'requirements.txt': 'pytest\n',
  })
  t.after(fx.cleanup)
  const brief = await scanWorkspace(fx.dir)
  assert.deepEqual(brief.project.types, ['Python'])
  assert.deepEqual(brief.project.manifests, [
    { path: 'pyproject.toml', kind: 'python', name: 'demo-py', version: '0.4.0' },
    { path: 'requirements.txt', kind: 'python' },
  ])

  const bad = await fixture({ 'package.json': '{not json' })
  t.after(bad.cleanup)
  const badBrief = await scanWorkspace(bad.dir)
  assert.deepEqual(badBrief.project.types, ['Node.js'])
  assert.equal(badBrief.project.manifests[0].issue, 'invalid JSON')
  assert.deepEqual(badBrief.project.scripts, [])
})

test('reports Git branch, counts, changed states, and recent commits', async t => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
  } catch {
    t.skip('git is not available on PATH')
    return
  }
  const fx = await fixture({
    'package.json': '{"name":"git-fixture","version":"1.0.0"}\n',
    'src/index.js': 'export const value = 1\n',
    'docs/guide.md': '# Guide\n',
  })
  t.after(fx.cleanup)
  git(fx.dir, 'init', '-b', 'main')
  git(fx.dir, 'config', 'user.email', 'test@example.invalid')
  git(fx.dir, 'config', 'user.name', 'Quick Context Test')
  git(fx.dir, 'config', 'commit.gpgsign', 'false')
  git(fx.dir, 'add', '.')
  git(fx.dir, 'commit', '-m', 'Initial fixture commit')
  const head = git(fx.dir, 'rev-parse', '--short', 'HEAD').trim()

  await writeFile(join(fx.dir, 'src', 'index.js'), 'export const value = 2\n', 'utf8')
  git(fx.dir, 'add', 'src/index.js')
  await writeFile(join(fx.dir, 'src', 'index.js'), 'export const value = 3\n', 'utf8')
  await writeFile(join(fx.dir, 'docs', 'guide.md'), '# Updated guide\n', 'utf8')
  await writeFile(join(fx.dir, 'new-file.txt'), 'untracked\n', 'utf8')

  const brief = await scanWorkspace(fx.dir)
  assert.ok(brief.git)
  assert.equal(brief.git.root, fx.dir)
  assert.equal(brief.git.branch, 'main')
  assert.equal(brief.git.detached, false)
  assert.equal(brief.git.head, head)
  assert.deepEqual(Object.keys(brief.git).filter(key => brief.git[key] === undefined), [])
  assert.deepEqual(JSON.parse(JSON.stringify(brief)), brief)
  assert.deepEqual(brief.git.counts, { total: 3, staged: 1, unstaged: 2, untracked: 1, conflicted: 0 })
  const states = Object.fromEntries(brief.git.files.map(file => [file.path, file.state]))
  assert.equal(states['src/index.js'], 'both')
  assert.equal(states['docs/guide.md'], 'unstaged')
  assert.equal(states['new-file.txt'], 'untracked')
  assert.deepEqual(brief.git.recentCommits, [{ hash: head, subject: 'Initial fixture commit' }])
  assert.match(renderBrief(brief), new RegExp(`Git: main @ ${head}`))
  assert.match(renderBrief(brief), /Changes: 3 total; staged 1, unstaged 2, untracked 1, conflicts 0/)
})

test('includes bounded Git file details when changes exceed the display limit', async t => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
  } catch {
    t.skip('git is not available on PATH')
    return
  }
  const fx = await fixture({ 'base.txt': 'base\n' })
  t.after(fx.cleanup)
  git(fx.dir, 'init', '-b', 'main')
  git(fx.dir, 'config', 'user.email', 'test@example.invalid')
  git(fx.dir, 'config', 'user.name', 'Quick Context Test')
  git(fx.dir, 'config', 'commit.gpgsign', 'false')
  git(fx.dir, 'add', '.')
  git(fx.dir, 'commit', '-m', 'base')
  for (let index = 0; index < 35; index += 1) {
    await writeFile(join(fx.dir, `file-${index}.txt`), 'x\n', 'utf8')
  }
  const brief = await scanWorkspace(fx.dir, { maxFiles: 0 })
  assert.equal(brief.git.counts.untracked, 35)
  assert.equal(brief.git.files.length, 30)
  assert.equal(brief.git.filesOmitted, 5)
  assert.match(renderBrief(brief), /\+5 more changed files/)
})

test('reports Git for an unborn repository and honors an aborted scan signal', async t => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
  } catch {
    t.skip('git is not available on PATH')
    return
  }
  const fx = await fixture({ 'README.md': '# Fresh repository\n' })
  t.after(fx.cleanup)
  git(fx.dir, 'init', '-b', 'main')

  const brief = await scanWorkspace(fx.dir)
  assert.ok(brief.git, 'an initialized repository without commits must still be reported')
  assert.equal(brief.git.branch, 'main')
  assert.equal(brief.git.head, null)
  assert.equal(brief.git.detached, false)
  assert.equal(brief.git.ahead, undefined)
  assert.equal(brief.git.behind, undefined)
  assert.deepEqual(brief.git.counts, { total: 1, staged: 0, unstaged: 0, untracked: 1, conflicted: 0 })
  assert.deepEqual(brief.git.files, [{ path: 'README.md', state: 'untracked' }])
  assert.deepEqual(brief.git.recentCommits, [])
  assert.match(renderBrief(brief), /^Git: main$/m)

  const controller = new AbortController()
  controller.abort()
  await assert.rejects(scanWorkspace(fx.dir, { signal: controller.signal }), error => error.name === 'AbortError')
})

test('reports ahead/behind counts and detached HEAD from status', async t => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
  } catch {
    t.skip('git is not available on PATH')
    return
  }
  const fx = await fixture({ 'README.md': '# local\n' })
  const remote = await mkdtemp(join(tmpdir(), 'fast-context-remote-'))
  const peer = await mkdtemp(join(tmpdir(), 'fast-context-peer-'))
  t.after(async () => {
    await fx.cleanup()
    await rm(remote, { recursive: true, force: true })
    await rm(peer, { recursive: true, force: true })
  })
  git(remote, 'init', '--bare', '-b', 'main')
  git(fx.dir, 'init', '-b', 'main')
  git(fx.dir, 'config', 'user.email', 'test@example.invalid')
  git(fx.dir, 'config', 'user.name', 'Quick Context Test')
  git(fx.dir, 'config', 'commit.gpgsign', 'false')
  git(fx.dir, 'add', '.')
  git(fx.dir, 'commit', '-m', 'Local base')
  git(fx.dir, 'remote', 'add', 'origin', remote)
  git(fx.dir, 'push', '-u', 'origin', 'main')

  await writeFile(join(fx.dir, 'local.txt'), 'local commit\n', 'utf8')
  git(fx.dir, 'add', 'local.txt')
  git(fx.dir, 'commit', '-m', 'Local commit')

  execFileSync('git', ['clone', remote, peer], { stdio: 'ignore' })
  git(peer, 'config', 'user.email', 'test@example.invalid')
  git(peer, 'config', 'user.name', 'Quick Context Test')
  git(peer, 'config', 'commit.gpgsign', 'false')
  await writeFile(join(peer, 'remote.txt'), 'remote commit\n', 'utf8')
  git(peer, 'add', 'remote.txt')
  git(peer, 'commit', '-m', 'Remote commit')
  git(peer, 'push', 'origin', 'main')
  git(fx.dir, 'fetch', 'origin')

  const aheadBehind = await scanWorkspace(fx.dir, { maxFiles: 0 })
  assert.equal(aheadBehind.git.ahead, 1)
  assert.equal(aheadBehind.git.behind, 1)
  assert.match(renderBrief(aheadBehind), /Git: main @ [0-9a-f]+ \(ahead 1, behind 1\)/)

  git(fx.dir, 'checkout', '--detach', 'HEAD')
  const detached = await scanWorkspace(fx.dir, { maxFiles: 0 })
  assert.equal(detached.git.detached, true)
  assert.equal(detached.git.branch, null)
  const head = git(fx.dir, 'rev-parse', '--short', 'HEAD').trim()
  assert.equal(detached.git.head, head)
  assert.match(renderBrief(detached), /Git: detached HEAD @ /)
})

test('keeps scanning queued directories when the directory budget is reached', async t => {
  const fixtureFiles = {}
  for (let index = 0; index < 125; index += 1) {
    fixtureFiles[`d${String(index).padStart(3, '0')}/x.txt`] = 'x\n'
  }
  const fx = await fixture(fixtureFiles)
  t.after(fx.cleanup)
  const brief = await scanWorkspace(fx.dir, { maxFiles: 300 })
  assert.equal(brief.files.length, 119)
  assert.ok(brief.files.every(path => path.endsWith('/x.txt')))
  assert.equal(brief.filesTruncated, true)
  assert.deepEqual(brief.filesTruncatedBy, ['maxDirs'])
  const text = renderBrief({ ...brief, notes: [] })
  assert.match(text, /Files \(shallow map, depth ≤3, maxFiles 300; .*truncated: directory scan budget reached/)
  assert.doesNotMatch(text, /Files: none/)
})

test('bounds the rendered brief with a global character budget and compact note previews', () => {
  const large = {
    cwd: 'C:/work/example',
    top: Array.from({ length: 80 }, (_, index) => `entry-${index}${index % 2 ? '/' : ''}`),
    topOmitted: 20,
    git: {
      root: 'C:/work/example',
      branch: 'main',
      detached: false,
      head: 'abcdef1',
      ahead: 2,
      behind: 1,
      counts: { total: 500, staged: 100, unstaged: 200, untracked: 197, conflicted: 3 },
      files: Array.from({ length: 30 }, (_, index) => ({ path: `src/modified-file-${index}.js`, state: 'unstaged' })),
      filesOmitted: 470,
      recentCommits: Array.from({ length: 5 }, (_, index) => ({ hash: 'abcdef1', subject: `commit ${index} ${'m'.repeat(100)}` })),
    },
    project: {
      types: ['Node.js'],
      manifests: Array.from({ length: 12 }, (_, index) => ({ path: `manifest-${index}.json`, kind: 'npm', name: 'x'.repeat(80) })),
      scripts: Array.from({ length: 40 }, (_, index) => ({ manifest: 'package.json', name: `script-${index}`, command: 'x'.repeat(220) })),
      makeTargets: [{ manifest: 'Makefile', name: 'test' }],
      lockfiles: ['pnpm-lock.yaml'],
      instructions: ['AGENTS.md'],
    },
    files: Array.from({ length: 300 }, (_, index) => `packages/pkg-${index}/src/a-reasonably-long-file-name-${index}.test.ts`),
    filesTruncated: true,
    filesTruncatedBy: ['maxFiles'],
    maxFiles: 300,
    fileMapOmitted: false,
    notes: Array.from({ length: 24 }, (_, index) => ({
      id: `n${index + 1}`,
      text: 'n'.repeat(600),
      source: 's'.repeat(240),
      savedAt: '2026-12-19T08:00:00.000Z',
    })),
  }
  const text = renderBrief(large)
  assert.ok(text.length <= MAX_BRIEF_CHARS, `rendered ${text.length} chars`)
  assert.match(text, /^Workspace: C:\/work\/example/m)
  assert.match(text, /Notes \(24; .*previews only, use recall <id> for full text\):/)
  assert.match(text, /\[n1\] n{139}… — source: s{99}…/)
  assert.match(text, /omitted for brevity|more .* (?:files|scripts|entries)|not previewed/)

  const tighter = renderBrief(large, { maxChars: 3000 })
  assert.ok(tighter.length <= 3000, `rendered ${tighter.length} chars`)
  assert.match(tighter, /Workspace: C:\/work\/example/)
  assert.match(tighter, /Notes \(24;/)
  assert.match(tighter, /omitted for brevity|not previewed|more /)
})

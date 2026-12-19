import test from 'node:test'
import assert from 'node:assert/strict'
import { access, readFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const exists = async path => access(path).then(() => true, () => false)

test('manifest, locales, patch, icon, and packaged sources are consistent', async () => {
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  assert.equal(manifest.name, '@local/fast-context')
  assert.equal(manifest.version, '1.1.0')
  assert.equal(manifest.private, true)
  assert.equal(manifest.type, 'module')
  assert.match(manifest.engines.dsh, /^\^0\.3\.0-rc\.4$/)
  assert.equal(manifest.engines.node, '>=20')
  assert.equal(manifest.scripts.test, 'node --test')
  assert.equal(manifest.scripts['test:coverage'], 'node --test --experimental-test-coverage')
  assert.equal(manifest.dependencies, undefined)
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  for (const target of ['./index.js', './cordis.patch.yml', './icon.svg', './package.json']) {
    assert.equal(await exists(join(root, target)), true, target)
  }

  const patch = await readFile(join(root, manifest.dsh.bundle.patch), 'utf8')
  assert.match(patch, /id:\s*fast-context/)
  assert.match(patch, /name:\s*['"]@local\/fast-context['"]/)

  for (const locale of ['en', 'zh']) {
    const data = JSON.parse(await readFile(join(root, 'locale', `${locale}.json`), 'utf8'))
    assert.ok(data.meta.title.length > 0)
    assert.ok(data.meta.description.length > 80)
    assert.doesNotMatch(data.meta.description, /`/)
    assert.equal(data.meta.detail, `docs/DETAIL${locale === 'zh' ? '.zh' : ''}.md`)
    const detailPath = join(root, data.meta.detail)
    const detail = (await readFile(detailPath, 'utf8')).trim()
    assert.equal(detail.split(/\r?\n/).length, 1)
    const imageMatch = /^!\[([^\]]+)\]\((preview\.svg)\)$/.exec(detail)
    assert.ok(imageMatch, 'detail document must contain one local image line')
    assert.ok(imageMatch[1].length > 10)
    assert.equal(await exists(join(dirname(detailPath), imageMatch[2])), true)
  }
  const english = JSON.parse(await readFile(join(root, 'locale', 'en.json'), 'utf8'))
  const chinese = JSON.parse(await readFile(join(root, 'locale', 'zh.json'), 'utf8'))
  assert.equal(english.meta.title, 'Quick Context')
  assert.equal(chinese.meta.title, '工作区速览')
  assert.match(english.meta.description, /fast_context/)
  assert.match(chinese.meta.description, /fast_context/)
  assert.match(english.meta.description, /unverified.*plain JSON.*do not store passwords/i)
  assert.match(chinese.meta.description, /未核对.*明文 JSON.*请勿保存密码/)

  const iconPath = join(root, manifest.exports['./icon'])
  const icon = await readFile(iconPath, 'utf8')
  assert.ok((await stat(iconPath)).size < 256 * 1024)
  assert.match(icon, /^<svg width="36" height="36" viewBox="0 0 36 36"/)
  assert.match(icon, /<\/svg>\s*$/)
  assert.doesNotMatch(icon, /<(?:script|style|text|image|foreignObject)\b|\son\w+\s*=/i)
  assert.match(icon, /#2A8C8C/)
  assert.match(icon, /#E9A23B/)

  const previewPath = join(root, 'docs', 'preview.svg')
  const preview = await readFile(previewPath, 'utf8')
  const previewSize = (await stat(previewPath)).size
  assert.ok(previewSize < 1024 * 1024)
  assert.match(preview, /^<svg width="640" height="300" viewBox="0 0 640 300"/)
  assert.match(preview, /<\/svg>\s*$/)
  assert.doesNotMatch(preview, /<(?:script|style|text|image|foreignObject)\b|\son\w+\s*=/i)
  assert.match(preview, /id="qcPreviewBg"/)

  for (const required of [
    'index.js', 'lib/scan.js', 'lib/notes.js', 'cordis.patch.yml', 'locale/en.json', 'locale/zh.json',
    'icon.svg', 'docs/DETAIL.md', 'docs/DETAIL.zh.md', 'docs/preview.svg', 'README.md', 'README.zh.md', 'LICENSE',
  ]) {
    assert.equal(await exists(join(root, required)), true, required)
  }
  for (const entry of ['index.js', 'lib', 'cordis.patch.yml', 'locale/*.json', 'icon.svg', 'docs', 'README.md', 'README.zh.md', 'LICENSE']) {
    assert.ok(manifest.files.includes(entry), `files is missing ${entry}`)
  }
})

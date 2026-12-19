import assert from 'node:assert/strict'
import test from 'node:test'
import { audit, baseline, tags } from '../scripts/check-compatibility.mjs'

const host = '0.3.0-rc.4'
const sha = 'a'.repeat(40)
const pkg = {
  engines: { dsh: host },
  peerDependencies: { '@deepseek-ai/dsh-client-store': host },
  devDependencies: { '@deepseek-ai/dsh': host },
}
const run = {
  head_sha: sha, event: 'push', head_branch: 'main', status: 'completed', conclusion: 'success', id: 7,
}
function fixture({ next = host, broken, ci = run } = {}) {
  return async url => {
    if (url.includes(broken ?? 'never-match')) throw new Error('cannot load metadata')
    if (url.endsWith('/dist-tags')) return JSON.stringify({ latest: host, next })
    if (url.endsWith('/commits/main')) return JSON.stringify({ sha })
    if (url.includes('/runs?')) {
      assert.ok(url.includes('head_sha=' + sha))
      return JSON.stringify({ workflow_runs: [ci] })
    }
    assert.ok(url.includes('/' + sha + '/'))
    if (url.endsWith('/package.json')) return JSON.stringify(pkg)
    if (url.endsWith('/scripts/verify-dsh.mjs')) return "const version = '" + host + "'"
    if (url.endsWith('.yml')) return [
      'npm install @deepseek-ai/dsh@' + host, 'node scripts/verify-dsh.mjs', 'node scripts/stock-host.mjs',
      'pnpm run test:stock', 'pnpm test:plugin', 'tests/dsh-adapter-loader.integration.spec.ts',
      'node scripts/verify-web.mjs',
    ].join('\n')
    throw new Error('unexpected request')
  }
}

test('a single run covers all seven main revisions', async () => {
  const { ok, report } = await audit(fixture())
  assert.equal(ok, true)
  assert.equal(report.match(/pins and CI match/g).length, 7)
})

test('next can diverge even while latest still matches', async () => {
  const { ok, report } = await audit(fixture({ next: '0.3.0-rc.5' }))
  assert.equal(ok, false)
  assert.equal(report.match(/next needs validation/g).length, 7)
  assert.doesNotMatch(report, /latest needs validation/)
})

test('missing tags and unpinned host or peers cannot pass', () => {
  assert.throws(() => tags({ latest: host }))
  assert.throws(() => tags({ latest: 'garbage', next: host }))
  assert.throws(() => baseline('plugin', JSON.stringify({ ...pkg, peerDependencies: {} }), ''))
  assert.throws(() => baseline('plugin', JSON.stringify({
    ...pkg, peerDependencies: { '@deepseek-ai/dsh-client-store': '^' + host },
  }), ''))
  assert.throws(() => baseline('runtime', JSON.stringify(pkg), 'npm install @deepseek-ai/dsh@0.2.1'))
  assert.throws(() => baseline('skill', "const version = '" + host + "'", 'node scripts/verify-dsh.mjs'))
})

test('another revision, event, failed or pending CI never counts', async () => {
  for (const change of [{ head_sha: 'b'.repeat(40) }, { event: 'pull_request' },
    { head_branch: 'other' }, { conclusion: 'failure' }, { status: 'in_progress' }]) {
    const { ok } = await audit(fixture({ ci: { ...run, ...change } }))
    assert.equal(ok, false)
  }
})

test('a repository read failure is reported without losing the other six', async () => {
  const { ok, report } = await audit(fixture({ broken: '/toybox/' }))
  assert.equal(ok, false)
  assert.match(report, /toybox .*cannot load metadata/)
  assert.equal(report.match(/pins and CI match/g).length, 6)
})

test('a main workflow with the stock test commented out fails the audit', async () => {
  const get = fixture()
  const { ok, report } = await audit(async url =>
    (await get(url)).replace('pnpm run test:stock', '# pnpm run test:stock'))
  assert.equal(ok, false)
  assert.match(report, /dsh-accessibility .*missing host verification step/)
})

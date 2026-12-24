import assert from 'node:assert/strict'
import test from 'node:test'
import { admits, audit, baseline, compare, declared, tags } from '../scripts/check-compatibility.mjs'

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
function fixture({ next = host, latest = host, broken, ci = run, manifest = pkg, hosts = [host] } = {}) {
  return async url => {
    if (url.includes(broken ?? 'never-match')) throw new Error('cannot load metadata')
    if (url.endsWith('/dist-tags')) return JSON.stringify({ latest, next })
    if (url.endsWith('/commits/main')) return JSON.stringify({ sha })
    if (url.includes('/runs?')) {
      assert.ok(url.includes('head_sha=' + sha))
      return JSON.stringify({ workflow_runs: [ci] })
    }
    assert.ok(url.includes('/' + sha + '/'))
    if (url.endsWith('/package.json')) return JSON.stringify(manifest)
    if (url.endsWith('/scripts/verify-dsh.mjs')) return "const version = '" + host + "'"
    if (url.endsWith('.yml')) return [
      ...hosts.map(v => 'npm install @deepseek-ai/dsh@' + v), 'node scripts/verify-dsh.mjs', 'node scripts/stock-host.mjs',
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
  // Exact pins refuse rc.5, so users are already blocked, not merely unverified.
  assert.equal(report.match(/next outside declared range/g).length, 7)
  assert.doesNotMatch(report, /latest (needs validation|outside)/)
})

const span = '>=0.3.0-rc.4 <=0.3.0'
const ranged = {
  engines: { dsh: span },
  peerDependencies: { '@deepseek-ai/dsh-client-store': span },
  devDependencies: { '@deepseek-ai/dsh': host },
}

test('a bounded declared range passes while CI tests the current host', async () => {
  const { ok, report } = await audit(fixture({ manifest: ranged }))
  assert.equal(ok, true)
  assert.match(report, />=0\.3\.0-rc\.4 <=0\.3\.0 \(tested 0\.3\.0-rc\.4\)/)
})

test('a tag inside the declared range still needs validation; one outside it is refused', async () => {
  const inside = await audit(fixture({ manifest: ranged, latest: '0.3.0', next: '0.3.0' }))
  assert.equal(inside.ok, false)
  assert.match(inside.report, /latest needs validation/)
  const outside = await audit(fixture({ manifest: ranged, next: '0.3.1' }))
  assert.equal(outside.ok, false)
  assert.match(outside.report, /next outside declared range/)
})

test('several CI hosts count as tested, so latest and next may differ', async () => {
  const both = ['0.3.0-rc.4', '0.3.0-rc.5']
  const plugin = baseline('plugin', JSON.stringify(ranged), both.map(v => '@deepseek-ai/dsh@' + v).join('\n'))
  assert.deepEqual(plugin.tested, both)
  const runtime = { engines: { dsh: span } }
  const { ok, report } = await audit(fixture({ manifest: ranged, hosts: [...both].reverse(), next: '0.3.0-rc.5' }))
  assert.equal(report.match(/\(tested 0\.3\.0-rc\.4, 0\.3\.0-rc\.5\) \| \[CI\]\([^)]+\) \| pins and CI match/g).length, 5)
  // The fixture serves one workflow to every repository; skills pin a single host, so they fail here.
  assert.equal(report.match(/CI host differs from target/g).length, 2)
  assert.equal(ok, false)
  assert.doesNotThrow(() => baseline('runtime', JSON.stringify(runtime), both.map(v => '@deepseek-ai/dsh@' + v).join(' ')))
  // The primary dev pin must be one of the hosts CI installs.
  assert.throws(() => baseline('plugin', JSON.stringify(ranged), '@deepseek-ai/dsh@0.3.0-rc.5'), /CI host differs from target/)
  // Every host must be admitted by the declared range.
  assert.throws(() => baseline('plugin', JSON.stringify(ranged), '@deepseek-ai/dsh@0.3.0-rc.4 @deepseek-ai/dsh@0.3.1'),
    /tested host outside declared range/)
  // A skill pins exactly one host.
  assert.throws(() => baseline('skill', "const version = '" + host + "'", both.map(v => '@deepseek-ai/dsh@' + v).join(' ')),
    /CI host differs from target/)
})

test('declared ranges must be bounded and consistent', () => {
  for (const bad of ['^0.3.0-rc.4', '>=0.3.0-rc.4', '~0.3.0', '>=0.3.0 <0.3.0-rc.4', '>=0.3.0-rc.4 || 0.4.0', '']) {
    assert.throws(() => declared(bad), bad)
  }
  assert.throws(() => baseline('plugin', JSON.stringify({ ...ranged,
    peerDependencies: { '@deepseek-ai/dsh-client-store': host } }), ''), /inconsistent DSH peerDependencies/)
  assert.throws(() => baseline('plugin', JSON.stringify({ ...ranged,
    devDependencies: { '@deepseek-ai/dsh': span } }), ''))
  assert.throws(() => baseline('runtime', JSON.stringify({ engines: { dsh: '>=0.3.0 <=0.3.1' } }),
    'npm install @deepseek-ai/dsh@0.3.0-rc.4'), /tested host outside declared range/)
})

test('prerelease ordering matches SemVer and the bounds behave', () => {
  const order = ['0.2.3-alpha.4', '0.3.0-alpha.1', '0.3.0-rc.1', '0.3.0-rc.4', '0.3.0-rc.10', '0.3.0', '0.3.1-rc.1', '0.3.1']
  for (let i = 1; i < order.length; i++) assert.equal(compare(order[i - 1], order[i]), -1, order[i])
  const r = declared(span)
  assert.deepEqual(order.map(v => admits(r, v)), [false, false, false, true, true, true, false, false])
  assert.equal(admits(declared('>=0.3.0-rc.4 <0.4.0-0'), '0.4.0-alpha.1'), false)
  assert.equal(admits(declared('>=0.3.0-rc.4 <0.4.0'), '0.4.0-alpha.1'), true)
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

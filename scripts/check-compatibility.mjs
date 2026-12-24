// Read metadata only. No checkout, install or execution of other repositories.
import { appendFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'

const registry = 'https://registry.npmjs.org/-/package/@deepseek-ai%2Fdsh/dist-tags'
const targets = [
  ['dsh-accessibility', 'ci.yml', 'plugin', 'pnpm run test:stock'],
  ['omdsh-plugin-lab', 'ci.yml', 'plugin', 'pnpm test:plugin'],
  ['session-teleport', 'ci.yml', 'plugin', 'tests/dsh-adapter-loader.integration.spec.ts'],
  ['7d7d', 'verify.yml', 'plugin', 'node scripts/verify-web.mjs'],
  ['omdsh-runtime', 'ci.yml', 'runtime', 'node scripts/stock-host.mjs'],
  ['toybox', 'verify.yml', 'skill', 'node scripts/verify-dsh.mjs'],
  ['dsh-github-integration', 'verify.yml', 'skill', 'node scripts/verify-dsh.mjs'],
]

function exact(value) {
  if (typeof value !== 'string' || !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(value)) {
    throw new Error('missing or invalid exact version')
  }
  return value
}

// SemVer 2.0 precedence. DSH evaluates engines.dsh with includePrerelease, so plain
// ordering is enough for the bounded ranges accepted below.
export function compare(a, b) {
  const [coreA, preA] = split(a)
  const [coreB, preB] = split(b)
  for (let i = 0; i < 3; i++) if (coreA[i] !== coreB[i]) return coreA[i] < coreB[i] ? -1 : 1
  if (!preA.length || !preB.length) return preA.length === preB.length ? 0 : preA.length ? -1 : 1
  for (let i = 0; i < Math.max(preA.length, preB.length); i++) {
    if (preA[i] === undefined) return -1
    if (preB[i] === undefined) return 1
    if (preA[i] === preB[i]) continue
    const numA = /^\d+$/.test(preA[i])
    const numB = /^\d+$/.test(preB[i])
    if (numA && numB) return Number(preA[i]) < Number(preB[i]) ? -1 : 1
    if (numA !== numB) return numA ? -1 : 1
    return preA[i] < preB[i] ? -1 : 1
  }
  return 0
}

function split(version) {
  const [core, pre = ''] = exact(version).split(/-(.*)/s)
  return [core.split('.').map(Number), pre ? pre.split('.') : []]
}

/**
 * A declared DSH range: an exact version, or a bounded ">=A <B" / ">=A <=B".
 * Open-ended and caret ranges are rejected on purpose: a plugin declares only a span
 * it is prepared to stand behind.
 */
export function declared(value) {
  if (typeof value !== 'string') throw new Error('missing or invalid DSH range')
  const parts = value.trim().split(/\s+/)
  if (parts.length === 1) return { text: value, min: exact(parts[0]), max: parts[0], maxInclusive: true }
  const lower = parts[0].match(/^>=(.+)$/)
  const upper = parts[1]?.match(/^(<=?)(.+)$/)
  if (parts.length !== 2 || !lower || !upper) throw new Error('missing or invalid DSH range')
  const range = { text: value, min: exact(lower[1]), max: exact(upper[2]), maxInclusive: upper[1] === '<=' }
  if (compare(range.min, range.max) > 0) throw new Error('missing or invalid DSH range')
  return range
}

export function admits(range, version) {
  const top = compare(version, range.max)
  return compare(version, range.min) >= 0 && (range.maxInclusive ? top <= 0 : top < 0)
}

export function tags(data) {
  return { latest: exact(data.latest), next: exact(data.next) }
}

/**
 * Returns the DSH versions CI actually tests (`tested`, one or more) and the range the
 * project declares to users (`range`). Peers carry the declared range. Dev and runtime
 * DSH dependencies carry one primary version; every stock host CI installs counts as
 * tested, and all of them must sit inside the range. Testing several hosts lets a
 * project stay green while npm latest and next point at different releases.
 */
export function baseline(kind, source, workflow) {
  const hosts = [...new Set([...workflow.matchAll(/@deepseek-ai\/dsh@([^\s'"]+)/g)].map(m => exact(m[1])))]
  let primary
  let range
  if (kind === 'skill') {
    primary = exact(source.match(/^const version = ['"]([^'"]+)['"]/m)?.[1])
    range = declared(primary)
  } else {
    const pkg = JSON.parse(source)
    range = declared(pkg.engines?.dsh)
    primary = pkg.devDependencies?.['@deepseek-ai/dsh'] ?? hosts[0] ?? range.min
    exact(primary)
    if (kind === 'plugin') {
      const isDsh = ([name]) => /^@deepseek-ai\/dsh(?:-|$)/.test(name)
      for (const [key, expected] of [['peerDependencies', range.text], ['devDependencies', primary], ['dependencies', primary]]) {
        const entries = Object.entries(pkg[key] ?? {}).filter(isDsh)
        if (!entries.length && key !== 'dependencies') throw new Error('missing DSH ' + key)
        if (entries.some(([, spec]) => spec !== expected)) throw new Error('inconsistent DSH ' + key)
      }
      if (!hosts.length && pkg.devDependencies['@deepseek-ai/dsh'] !== primary) {
        throw new Error('no pinned stock host')
      }
    }
  }
  if (kind !== 'plugin' && !hosts.length) throw new Error('missing stock host in CI')
  if (kind === 'skill' ? hosts.some(host => host !== primary) : hosts.length && !hosts.includes(primary)) {
    throw new Error('CI host differs from target')
  }
  const tested = (hosts.length ? hosts : [primary]).sort(compare)
  if (!tested.every(version => admits(range, version))) throw new Error('tested host outside declared range')
  return { tested, range }
}

async function read(url) {
  const headers = { 'User-Agent': 'omdsh-compatibility' }
  if (new URL(url).origin === 'https://api.github.com' && process.env.GITHUB_TOKEN) {
    headers.Authorization = 'Bearer ' + process.env.GITHUB_TOKEN
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(url, { headers, signal: AbortSignal.timeout(15000), redirect: 'error' })
      if (r.ok) return await r.text()
      // A repository token can have narrower access to public Actions runs than anonymous reads.
      if ([401, 403, 404].includes(r.status)) delete headers.Authorization
      throw new Error('HTTP ' + r.status)
    } catch (error) {
      if (attempt === 2) throw new Error(new URL(url).hostname + ' unavailable')
      await sleep(1000 * (attempt + 1))
    }
  }
}

export function resultFor(run, sha, { tested, range }, releases) {
  const problems = []
  if (run?.head_sha !== sha || run?.event !== 'push' || run?.head_branch !== 'main') {
    problems.push('no matching main CI')
  } else if (run.status !== 'completed' || run.conclusion !== 'success') {
    problems.push('CI pending or unsuccessful')
  }
  // Any move of a tag away from the tested hosts still raises the alarm; the declared
  // range only tells whether users are already being refused meanwhile.
  for (const [tag, release] of Object.entries(releases)) {
    if (tested.includes(release)) continue
    problems.push(tag + (admits(range, release) ? ' needs validation' : ' outside declared range'))
  }
  return problems
}

async function inspect([repo, file, kind, step], releases, get) {
  const api = 'https://api.github.com/repos/omdsh-dev/' + repo
  const web = 'https://github.com/omdsh-dev/' + repo
  const { sha } = JSON.parse(await get(api + '/commits/main'))
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error('invalid main revision')
  const raw = 'https://raw.githubusercontent.com/omdsh-dev/' + repo + '/' + sha + '/'
  const [source, workflow, ci] = await Promise.all([
    get(raw + (kind === 'skill' ? 'scripts/verify-dsh.mjs' : 'package.json')),
    get(raw + '.github/workflows/' + file),
    get(api + '/actions/workflows/' + file + '/runs?event=push&branch=main&head_sha=' + sha + '&per_page=1'),
  ])
  const active = workflow.split('\n').filter(line => !line.trimStart().startsWith('#')).join('\n')
  if (!active.includes(step)) throw new Error('missing host verification step')
  const target = baseline(kind, source, active)
  const run = JSON.parse(ci).workflow_runs?.[0]
  const problems = resultFor(run, sha, target, releases)
  const only = target.tested.length === 1 && target.tested[0]
  const version = target.range.text === only ? only : target.range.text + ' (tested ' + target.tested.join(', ') + ')'
  const link = Number.isSafeInteger(run?.id) ? '[CI](' + web + '/actions/runs/' + run.id + ')' : '—'
  return {
    ok: !problems.length,
    line: '| [' + repo + '](' + web + '/commit/' + sha + ') | ' + version + ' | ' + link +
      ' | ' + (problems.join(', ') || 'pins and CI match') + ' |',
  }
}

export async function audit(get = read) {
  const releases = tags(JSON.parse(await get(registry)))
  const rows = await Promise.all(targets.map(async target => {
    try {
      return await inspect(target, releases, get)
    } catch (error) {
      // Do not echo remote payloads, failed JSON or arbitrary markup into Actions.
      const reason = error instanceof SyntaxError ? 'invalid metadata' : error.message
      const safe = /^[a-zA-Z0-9. -]{1,80}$/.test(reason) ? reason : 'metadata error'
      return { ok: false, line: '| ' + target[0] + ' | — | — | ' + safe + ' |' }
    }
  }))
  return {
    ok: rows.every(row => row.ok),
    report: [
      '## DSH compatibility for main branches',
      '', 'npm latest ' + releases.latest + ' · next ' + releases.next, '',
      '| Project and revision | DSH | Main check | Result |', '| --- | --- | --- | --- |',
      ...rows.map(row => row.line), '',
      'Review changes and rerun the affected stock host tests before updating pins.',
      'This checks source and CI evidence only. Published packages and human accessibility results are separate.', '',
    ].join('\n'),
  }
}

if (import.meta.main) {
  const { ok, report } = await audit()
  console.log(report)
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, report)
  if (!ok) process.exitCode = 1
}

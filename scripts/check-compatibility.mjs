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

export function tags(data) {
  return { latest: exact(data.latest), next: exact(data.next) }
}

export function baseline(kind, source, workflow) {
  const hosts = [...workflow.matchAll(/@deepseek-ai\/dsh@([^\s'"]+)/g)].map(m => exact(m[1]))
  let version
  if (kind === 'skill') {
    version = exact(source.match(/^const version = ['"]([^'"]+)['"]/m)?.[1])
  } else {
    const pkg = JSON.parse(source)
    version = exact(pkg.engines?.dsh)
    if (kind === 'plugin') {
      const isDsh = ([name]) => /^@deepseek-ai\/dsh(?:-|$)/.test(name)
      for (const key of ['peerDependencies', 'devDependencies', 'dependencies']) {
        const entries = Object.entries(pkg[key] ?? {}).filter(isDsh)
        if (!entries.length && key !== 'dependencies') throw new Error('missing DSH ' + key)
        if (entries.some(([, spec]) => spec !== version)) throw new Error('inconsistent DSH ' + key)
      }
      if (!hosts.length && pkg.devDependencies['@deepseek-ai/dsh'] !== version) {
        throw new Error('no pinned stock host')
      }
    }
  }
  if (kind !== 'plugin' && !hosts.length) throw new Error('missing stock host in CI')
  if (hosts.some(host => host !== version)) throw new Error('CI host differs from target')
  return version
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

export function resultFor(run, sha, version, releases) {
  const problems = []
  if (run?.head_sha !== sha || run?.event !== 'push' || run?.head_branch !== 'main') {
    problems.push('no matching main CI')
  } else if (run.status !== 'completed' || run.conclusion !== 'success') {
    problems.push('CI pending or unsuccessful')
  }
  for (const [tag, release] of Object.entries(releases)) {
    if (release !== version) problems.push(tag + ' needs validation')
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
  const version = baseline(kind, source, active)
  const run = JSON.parse(ci).workflow_runs?.[0]
  const problems = resultFor(run, sha, version, releases)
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

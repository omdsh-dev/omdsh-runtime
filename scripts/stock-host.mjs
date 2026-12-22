import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { beginLaunch } from '../dist/generations.mjs'
import { ExtensionManager } from '../dist/manager.mjs'

import { admits, declared } from './check-compatibility.mjs'

// engines.dsh is the declared range; the host under test is whatever DSH_BIN reports,
// and it must fall inside that range.
const range = declared(JSON.parse(await readFile(new URL('../package.json', import.meta.url))).engines.dsh)
const bin = resolve(process.env.DSH_BIN)
const name = '@ohmydsh/runtime'
const temp = await mkdtemp(join(tmpdir(), 'omdsh-stock-'))
const home = join(temp, '.dsh')
const env = {
  HOME: temp, TMPDIR: temp, PATH: process.env.PATH, DSH_HOME: home,
  CI: '1', DSH_TELEMETRY_DISABLED: '1', LANG: 'en_US.UTF-8',
}
try {
  const exec = promisify(execFile)
  const { stdout } = await exec('npm', ['pack', '--ignore-scripts', '--pack-destination', temp, '--json'], {
    env, cwd: resolve(import.meta.dirname, '..'), timeout: 30000,
  })
  const tarball = join(temp, JSON.parse(stdout)[0].filename)
  const manager = new ExtensionManager({ home, dshBin: bin, environment: env })
  const version = (await manager.runDsh(['--version'])).stdout.trim()
  assert(admits(range, version), `DSH ${version} is outside engines.dsh ${range.text}`)
  await manager.runDsh(['plugin', '--profile', 'web', 'install', '--ignore-scripts'])
  assert.equal((await manager.capabilities()).repositoryPlugin.integration, 'guided')
  const staged = await manager.stageInstall({ packageName: name, spec: tarball, enable: true })
  assert(staged.pending)
  assert.equal((await manager.inspect()).installed[name], undefined)
  const id = await manager.activate()
  assert.equal(id, staged.pending)
  assert((await manager.inspect()).enabled.includes(name))
  const config = await manager.runDsh(['--profile', id, '--dump-config'])
  assert(config.stdout.includes(name))
  // Require the real Cordis plugin to confirm the candidate after the loader settles.
  const launch = await beginLaunch(home, 'web')
  assert.equal(launch.selectedProfile, id)
  assert.ok(launch.requiresConfirmation)
  const child = spawn(process.execPath, [
    bin, '--profile', id, '--port', '0', '--host', '127.0.0.1', '--no-open',
  ], {
    cwd: temp, stdio: 'ignore',
    env: { ...env, OMDSH_LOGICAL_PROFILE: 'web', OMDSH_GENERATION: id, OMDSH_BOOT_TOKEN: launch.token },
  })
  const closed = once(child, 'close')
  try {
    for (let i = 0; i < 150 && child.exitCode === null; i++) {
      if ((await manager.status()).bootAttempt === null) break
      await sleep(200)
    }
    assert.equal(child.exitCode, null)
    assert.equal((await manager.status()).bootAttempt, null, 'Runtime did not confirm readiness')
  } finally {
    child.kill('SIGTERM')
    await Promise.race([closed, sleep(5000, undefined, { ref: false })])
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await closed
  }
  // A second generation must not delete the working profile on failure.
  const removal = await manager.stageUninstall(name)
  assert(removal.pending)
  await manager.activate()
  assert(!(await manager.inspect()).enabled.includes(name))
  const recovery = await manager.recover('web', { reason: 'simulated startup failure' })
  assert.equal(recovery.to, id)
  assert((await manager.inspect()).enabled.includes(name))
  await manager.recover('web', { to: 'web' })
  assert.equal((await manager.inspect()).installed[name], undefined)
  console.log('Verified candidate isolation, activation, confirmation, uninstall, failed-boot recovery and baseline restore', version)
} finally {
  await rm(temp, { recursive: true, force: true, maxRetries: 3 })
}

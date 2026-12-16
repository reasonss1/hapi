const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs/promises')
const { readFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { dirname, join } = require('node:path')
const { test } = require('node:test')
const vm = require('node:vm')

const source = readFileSync(join(__dirname, '../public/install-hapi-runner.cjs'), 'utf8')
const { createRunnerEnrollmentSystemd, runnerEnrollmentUnit, runnerEnrollmentUnitName } = vm.runInNewContext(
    source.slice(0, source.lastIndexOf('\nmain().catch')) +
    '\n({ createRunnerEnrollmentSystemd, runnerEnrollmentUnit, runnerEnrollmentUnitName })',
    { require, process },
)

async function fixture(t, { platform = 'linux', bus = true, lingering = false, lingerAllowed = true } = {}) {
    const home = await fs.mkdtemp(join(tmpdir(), 'hapi-enroll-systemd-'))
    t.after(() => fs.rm(home, { recursive: true, force: true }))
    const hapiHome = join(home, 'profile')
    const env = { XDG_CONFIG_HOME: join(home, 'settings'), PATH: '/usr/local/hapi:/bin' }
    const name = runnerEnrollmentUnitName(hapiHome)
    const path = join(env.XDG_CONFIG_HOME, 'systemd', 'user', name)
    const calls = []
    let active = false
    let enabled = false
    let rejectEnable = false
    let alternateFragment = ''
    const runCommand = async (file, args, options) => {
        calls.push([file, ...args])
        assert.equal(options.timeout, 15_000)
        assert.equal(options.env.XDG_RUNTIME_DIR, '/run/user/1234')
        assert.ok(args.includes('--no-ask-password'))
        if (file === 'loginctl') {
            assert.ok(args.includes('1234'))
            if (args.includes('show-user')) return { stdout: lingering ? 'yes\n' : 'no\n' }
            if (!lingerAllowed) throw new Error('permission denied')
            lingering = true
            return { stdout: '' }
        }
        assert.equal(file, 'systemctl')
        assert.ok(args.includes('--user'))
        if (!bus) throw new Error('Failed to connect to bus')
        if (args.includes('--property=Version')) return { stdout: '255\n' }
        if (args.includes('show')) {
            const exists = await fs.access(path).then(() => true, () => false)
            return { stdout: [
                'LoadState=' + (exists || alternateFragment ? 'loaded' : 'not-found'),
                'ActiveState=' + (active ? 'active' : 'inactive'),
                'MainPID=' + (active ? 4321 : 0),
                'FragmentPath=' + (alternateFragment || (exists ? path : '')),
                'UnitFileState=' + (enabled ? 'enabled' : ''),
            ].join('\n') }
        }
        const action = args[3]
        if (action === 'enable' && rejectEnable) throw new Error('enable refused')
        if (action === 'enable') enabled = true
        if (action === 'disable') enabled = false
        if (action === 'start' || action === 'restart') active = true
        if (action === 'stop') active = false
        return { stdout: '' }
    }
    return {
        helper: createRunnerEnrollmentSystemd({ runCommand, platform, env, home, uid: 1234 }),
        calls, path, hapiHome, runner: join(home, 'runner-cli', 'bin', 'hapi'),
        refuseEnable: () => { rejectEnable = true },
        setAlternateFragment: (value) => { alternateFragment = value },
    }
}

test('scopes unit identity to a profile and preserves literal service arguments', async t => {
    const f = await fixture(t)
    const runner = join(dirname(f.runner), 'hapi %i $NAME')
    const hapiHome = f.hapiHome + ' with %n and $ROOT'
    assert.equal(runnerEnrollmentUnitName(f.hapiHome + '/.'), runnerEnrollmentUnitName(f.hapiHome))
    assert.notEqual(runnerEnrollmentUnitName(hapiHome), runnerEnrollmentUnitName(f.hapiHome))
    assert.match(runnerEnrollmentUnitName(hapiHome), /^hapi-runner-enrollment-[a-f0-9]{24}\.service$/)
    const flags = ['--workspace-root', '/tmp/my project %n $HOME "a" \\']
    const unit = runnerEnrollmentUnit({ hapiHome, runner, flags, pathEnv: '/bin:/usr/bin' })
    assert.ok(unit.includes('WorkingDirectory=' + f.hapiHome + ' with %%n and $ROOT/.'))
    assert.ok(unit.includes('ExecStart=":' + dirname(f.runner) + '/hapi %%i $NAME" "runner" "start-sync" "--workspace-root" "/tmp/my project %%n $HOME \\"a\\" \\\\"'))
    assert.match(unit, /\bKillMode=process\b/)
    assert.match(unit, /\bRestart=always\b/)
    assert.match(unit, /\bWantedBy=default.target\b/)
    assert.match(unit, /\bHAPI_RUNNER_SUPERVISED=1\b/)
    assert.throws(() => runnerEnrollmentUnit({ hapiHome, runner, flags: ['x\ny'] }), /control characters/)
    assert.throws(() => runnerEnrollmentUnit({ hapiHome, runner: 'relative' }), /absolute/)
    await fs.mkdir(dirname(runner), { recursive: true })
    await fs.symlink('/usr/bin/true', runner)
    await fs.mkdir(hapiHome)
    await fs.mkdir(dirname(f.path), { recursive: true })
    await fs.writeFile(f.path + '.test.service', unit)
    const verify = spawnSync('systemd-analyze', ['verify', f.path + '.test.service'], { encoding: 'utf8' })
    if (verify.error?.code === 'ENOENT') return
    assert.equal(verify.status, 0, verify.stderr)
})

test('installs a persistent unit, starts it explicitly, and keeps repeat installs idempotent', async t => {
    const f = await fixture(t)
    const prior = await f.helper.inspect(f.hapiHome)
    assert.equal(prior.owned, false)
    const config = { hapiHome: f.hapiHome, runner: f.runner, flags: ['--workspace-root', '/work'] }
    const installed = await f.helper.install(config)
    assert.equal(installed.changed, true)
    assert.equal(installed.active, false)
    assert.equal((await fs.stat(f.path)).mode & 0o777, 0o600)
    assert.match(await fs.readFile(f.path, 'utf8'), /Environment="PATH=\/usr\/local\/hapi:\/bin"/)
    await f.helper.start(f.hapiHome)
    assert.equal((await f.helper.inspect(f.hapiHome)).pid, 4321)
    const count = f.calls.length
    const repeated = await f.helper.install(config)
    assert.equal(repeated.changed, false)
    assert.equal(repeated.active, true)
    assert.ok(f.calls.slice(count).every((call) => call.includes('show')))
    await f.helper.restore(f.hapiHome, prior)
    await assert.rejects(fs.access(f.path), /ENOENT/)
    assert.ok(f.calls.some((call) => call.includes('disable')))
    assert.ok(f.calls.some((call) => call.includes('stop')))
})

test('restores the previous content after a managed unit upgrade', async t => {
    const f = await fixture(t)
    const config = { hapiHome: f.hapiHome, runner: f.runner, flags: ['--workspace-root', '/work'] }
    await f.helper.install(config)
    const prior = await f.helper.inspect(f.hapiHome)
    await f.helper.install({ ...config, flags: [...config.flags, '--workspace-root', '/other'] })
    assert.notEqual((await f.helper.inspect(f.hapiHome)).content, prior.content)
    await f.helper.restore(f.hapiHome, prior)
    const restored = await f.helper.inspect(f.hapiHome)
    assert.equal(restored.content, prior.content)
    assert.equal(restored.enabled, true)
})

test('recognizes an unrelated service fragment and leaves it unchanged', async t => {
    const f = await fixture(t)
    f.setAlternateFragment('/etc/systemd/user/unrelated.service')
    const existing = await f.helper.inspect(f.hapiHome)
    assert.equal(existing.conflict, true)
    await assert.rejects(f.helper.install({ hapiHome: f.hapiHome, runner: f.runner }), /name is already in use/)
    assert.ok(f.calls.every((call) => call.includes('show')))
})

test('cleans up a new unit file if it cannot be enabled', async t => {
    const f = await fixture(t)
    f.refuseEnable()
    await assert.rejects(f.helper.install({ hapiHome: f.hapiHome, runner: f.runner }), /enable refused/)
    await assert.rejects(fs.access(f.path), /ENOENT/)
    assert.equal(f.calls.filter((call) => call.includes('daemon-reload')).length, 2)
})

test('verifies lingering without sudo and distinguishes failure', async t => {
    const f = await fixture(t)
    assert.equal(await f.helper.ensureBoot(), true)
    assert.equal(await f.helper.ensureBoot(), true)
    assert.equal(f.calls.filter((call) => call.includes('enable-linger')).length, 1)
    const denied = await fixture(t, { lingerAllowed: false, lingering: false })
    assert.equal(await denied.helper.ensureBoot(), false)
    assert.ok([...f.calls, ...denied.calls].every((call) => call[0] === 'loginctl'))
})

test('reports unavailable user managers without changing the system', async t => {
    const noBus = await fixture(t, { bus: false })
    assert.equal(await noBus.helper.inspect(noBus.hapiHome), null)
    assert.ok(noBus.calls.every((call) => call.includes('show')))
    const unsupported = await fixture(t, { platform: 'darwin' })
    assert.equal(await unsupported.helper.inspect(unsupported.hapiHome), null)
    assert.equal(unsupported.calls.length, 0)
})

test('backs up both old workspace overrides, repeats cleanly and restores them on rollback', async t => {
    const f = await fixture(t)
    const config = { hapiHome: f.hapiHome, runner: f.runner, flags: ['--workspace-root', '/old project'] }
    await f.helper.install(config)
    const prior = await f.helper.inspect(f.hapiHome)
    const dir = f.path + '.d'
    await fs.mkdir(dir)
    const old = '[Service]\nExecStart=\nExecStart=' + f.runner + ' runner start-sync --workspace-root "/old project"\n'
    const names = ['10-old.conf', '99-old.conf']
    for (const name of names) await fs.writeFile(join(dir, name), old)
    const next = { ...config, flags: [...config.flags, '--workspace-root', '/new'] }
    await f.helper.install(next, prior)
    const files = await fs.readdir(dir)
    assert.equal(files.length, 2)
    for (const file of files) {
        assert.ok(file.endsWith('.bak'))
        assert.equal(await fs.readFile(join(dir, file), 'utf8'), old)
    }
    assert.equal((await f.helper.install(next)).changed, false)
    await f.helper.restore(f.hapiHome, prior)
    assert.deepEqual((await fs.readdir(dir)).sort(), names)
    for (const name of names) assert.equal(await fs.readFile(join(dir, name), 'utf8'), old)
    assert.equal(await fs.readFile(f.path, 'utf8'), prior.content)
})

test('preserves a mixed-purpose override and rejects symlinked drop-in directories', async t => {
    const f = await fixture(t)
    const config = { hapiHome: f.hapiHome, runner: f.runner, flags: ['--workspace-root', '/work'] }
    await f.helper.install(config)
    const dir = f.path + '.d'
    await fs.mkdir(dir)
    const path = join(dir, 'custom.conf')
    const content = '[Service]\nExecStart=\nExecStart=' + f.runner + ' runner start-sync --workspace-root /work\nEnvironment=KEEP=1\n'
    await fs.writeFile(path, content)
    await assert.rejects(f.helper.install(config), /custom.conf/)
    assert.equal(await fs.readFile(path, 'utf8'), content)
    await fs.rename(dir, dir + '.other')
    await fs.symlink(dir + '.other', dir)
    await assert.rejects(f.helper.install(config), /drop-in directory/)
})

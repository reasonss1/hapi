const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs/promises')
const { readFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { dirname, join } = require('node:path')
const vm = require('node:vm')

const source = readFileSync(join(__dirname, '../public/install-hapi-runner.cjs'), 'utf8')
const hub = 'https://hub.example.test'
const customBuildUrl = hub + '/api/runner-builds/linux-x64'

async function setup(t, {
    running = true, roots = ['/old'], installed = true, saved = true, version = '0.36.5', systemd = null,
    codexEnrollment = false, sourceStatus = [],
} = {}) {
    const home = await fs.mkdtemp(join(tmpdir(), 'hapi-enroll-test-'))
    t.after(() => fs.rm(home, { recursive: true, force: true }))
    const cwd = join(home, 'new project')
    await fs.mkdir(cwd)
    const settings = saved ? { apiUrl: hub, cliApiToken: 'saved-token', machineId: 'machine' } : {}
    await fs.writeFile(join(home, 'settings.json'), JSON.stringify(settings))
    const calls = []
    const output = []
    const state = {
        pid: 123, startedWithApiUrl: hub, startedWithMachineId: 'machine',
        startedWithCliVersion: version,
        startedWithArgv: ['runner', 'start-sync', ...roots.flatMap(root => ['--workspace-root', root])],
    }
    const sandbox = vm.createContext({
        require: name => name === 'node:timers/promises' ? { setTimeout: async () => {} } : require(name),
        console: { log(message) { output.push(message) }, warn(message) { output.push(message) }, error() {} },
        URL, AbortSignal, fetch: async (url, options) => {
            calls.push(['request', url])
            if (url.endsWith('/api/machines?includeOffline=true')) return { ok: true, json: async () => ({ machines: [{ id: 'machine', metadata: { workspaceRoots: roots, happyCliVersion: version } }] }) }
            if (url.endsWith('/api/auth')) return { ok: true, json: async () => ({ token: 'jwt' }) }
            if (url.endsWith('/api/runner-enrollment/redeem')) return { ok: true, json: async () => ({ accessToken: 'saved-token' }) }
            if (url.endsWith('/api/codex-sources')) {
                assert.equal(options.headers.Authorization, 'Bearer jwt')
                assert(sourceStatus.length > 0, 'unexpected source status request')
                return { ok: true, json: async () => sourceStatus.shift() }
            }
            throw new Error('Unexpected request: ' + url)
        },
        process: { platform: 'linux', arch: 'x64', versions: { node: '22.0.0' }, argv: ['node', 'installer', hub, 'expired-code'],
            env: { HAPI_HOME: home }, cwd: () => cwd, stdin: { isTTY: false } },
        setInterval, clearInterval, calls, state, roots, installed, isRunning: running, systemd, codexEnrollment,
    })
    vm.runInContext(source.slice(0, source.lastIndexOf('\nmain().catch')), sandbox)
    vm.runInContext(`
        globalThis.verifyStart = startAndVerify;
        globalThis.findExecutable = restartableExecutable;
        runningRunner = async () => isRunning ? state : null;
        onlineMachine = async () => ({ metadata: { workspaceRoots: roots, happyCliVersion: state.startedWithCliVersion,
            supervisedRestart: systemd?.owned } });
        restartableExecutable = async () => '/existing/hapi';
        installedRunner = async () => installed ? '/existing/hapi' : null;
        hubHealth = async () => {
            calls.push(['health']);
            return { appVersion: '0.36.5', capabilities: { codexEnrollment } };
        };
        run = async (runner, args) => { calls.push(['run', runner, args]); };
        exposeRunnerCommand = async () => { calls.push(['expose']); };
        installNpmRunner = async () => { calls.push(['install']); return '/new/hapi'; };
        stopManagedRunner = async () => { calls.push(['stop']); isRunning = false; };
        startAndVerify = async (runner, context, flags, custom, options) => {
            calls.push(['start', runner, flags]);
            await options?.start?.(runner, flags);
            isRunning = true;
        };
        createRunnerEnrollmentSystemd = () => ({
            inspect: async () => systemd ? { ...systemd, pid: systemd.active ? state.pid : null } : null,
            checkOverrides: async () => {
                if (systemd.conflictingOverride) throw new Error('Custom systemd ExecStart')
            },
            install: async (config) => {
                calls.push(['service-install', config.runner, config.flags]);
                systemd.owned = true;
                systemd.enabled = true;
            },
            start: async () => { calls.push(['service-start']); systemd.active = true; },
            stop: async () => { calls.push(['service-stop']); systemd.active = false; isRunning = false; },
            restore: async (_home, prior) => { calls.push(['service-restore']); Object.assign(systemd, prior); },
            ensureBoot: async () => { calls.push(['linger']); return systemd.linger === true; },
        });
        globalThis.api = { main, authenticate, waitForCodexSource };
    `, sandbox)
    return { home, cwd, calls, output, api: sandbox.api, sandbox }
}

async function customBuildFixture(t, {
    additionalDirectory = false,
    exactBuild = false,
    runningVersion = '0.36.5',
    releaseBytes,
    unavailable = false,
} = {}) {
    const fixture = await setup(t, { version: runningVersion })
    const artifactBytes = Buffer.from('synthetic compiled HAPI 0.36.6')
    const manifest = { version: '0.36.6', sha256: createHash('sha256').update(artifactBytes).digest('hex'), bytes: artifactBytes.length }
    const prefix = join(fixture.home, 'runner-cli')
    const staged = join(prefix, 'builds', manifest.sha256, 'hapi')
    const old = exactBuild ? staged : join(fixture.home, 'legacy', 'hapi')
    const active = join(prefix, 'bin', 'hapi')
    await fs.mkdir(dirname(old), { recursive: true })
    await fs.mkdir(dirname(active), { recursive: true })
    await fs.writeFile(old, exactBuild ? artifactBytes : 'legacy runner', { mode: 0o700 })
    await fs.symlink(old, active)
    fixture.sandbox.process.report = { getReport: () => ({ header: { glibcVersionRuntime: '2.39' } }) }
    fixture.sandbox.legacyExecutable = old
    fixture.sandbox.releaseVersion = manifest.version
    if (!additionalDirectory) {
        fixture.sandbox.roots.push(fixture.cwd)
        fixture.sandbox.state.startedWithArgv.push('--workspace-root', fixture.cwd)
    }
    const previousFetch = fixture.sandbox.fetch
    fixture.sandbox.fetch = async (url, options) => {
        if (url === customBuildUrl || url === customBuildUrl + '/' + manifest.sha256) {
            assert.equal(options.headers.Authorization, 'Bearer jwt')
            assert.equal(options.redirect, 'error')
            if (url === customBuildUrl) {
                fixture.calls.push(['manifest'])
                return new Response(JSON.stringify(manifest), { headers: { 'Content-Type': 'application/json' } })
            }
            fixture.calls.push(['download'])
            return unavailable ? new Response(null, { status: 503 }) : new Response(releaseBytes ?? artifactBytes)
        }
        return previousFetch(url, options)
    }
    vm.runInContext(`
        hubHealth = async () => {
            calls.push(['health']);
            return { appVersion: releaseVersion, capabilities: { customLinuxX64Runner: true } };
        };
        runnerExecutable = async () => legacyExecutable;
        restartableExecutable = async () => legacyExecutable;
    `, fixture.sandbox)
    return { ...fixture, active, old, staged, artifactBytes }
}

test('fresh setup prepares Codex before starting Runner and waits for its source receipt', async t => {
    const active = { sourceId: 'source', version: 3 }
    const device = { id: 'machine', online: true, supportsSync: true }
    const { api, calls, output, sandbox, home } = await setup(t, {
        running: false, installed: false, saved: false, codexEnrollment: true,
        sourceStatus: [
            { active, devices: [{ ...device, status: 'pending' }] },
            { active, devices: [{ ...device, status: 'synced' }] }
        ]
    })
    sandbox.markMachineReady = async () => {
        const path = join(home, 'settings.json')
        const settings = JSON.parse(await fs.readFile(path, 'utf8'))
        await fs.writeFile(path, JSON.stringify({ ...settings, machineId: 'machine' }))
    }
    vm.runInContext(`
        const verify = startAndVerify;
        startAndVerify = async (...args) => { await verify(...args); await markMachineReady(); };
    `, sandbox)
    await api.main()
    assert.deepEqual(calls.filter(([method, url]) => method === 'run' || method === 'start' || url === hub + '/api/codex-sources')
        .map(([method, value]) => [method, value]), [
        ['run', '/new/hapi'],
        ['start', '/new/hapi'],
        ['request', hub + '/api/codex-sources'],
        ['request', hub + '/api/codex-sources']
    ])
    assert(calls.some(([method, url]) => method === 'request' && url === hub + '/api/runner-enrollment/redeem'))
    assert.equal(calls.find(([method]) => method === 'run')[2].join(' '), 'runner install-codex')
    assert(output.some(message => message.startsWith('Codex source synced.')))
})

test('a device with no active source stays enrolled, and failed writes report how to retry', async t => {
    const { api, calls, output, home } = await setup(t, {
        sourceStatus: [
            { active: null, devices: [] },
            { active: { version: 1 }, devices: [{ id: 'machine', online: true, supportsSync: true, status: 'failed' }] }
        ]
    })
    const context = { hub, jwt: 'jwt', accessToken: 'saved-token', settingsPath: join(home, 'settings.json') }
    await api.waitForCodexSource({ ...context, accessToken: 'saved-token:other' })
    assert.equal(calls.length, 0)
    await api.waitForCodexSource(context)
    assert(output.some(message => message.startsWith('No Codex source')))
    await assert.rejects(api.waitForCodexSource(context), /could not save the Codex source/)
})

test('first install passes the actual working directory to Runner and persists it', async t => {
    const h = await setup(t, { running: false, installed: false, saved: false, roots: [] })
    await h.api.main()
    assert.equal(h.calls.filter(c => c[0] === 'install').length, 1)
    const start = h.calls.find(c => c[0] === 'start')
    assert.deepEqual(Array.from(start[2]), ['--workspace-root', h.cwd])
    assert.deepEqual(JSON.parse(await fs.readFile(join(h.home, 'runner-enrollment.json'))).flags, ['--workspace-root', h.cwd])
})

test('first install starts and verifies a persistent user service when systemd is available', async t => {
    const systemd = { owned: false, enabled: false, active: false, linger: true }
    const h = await setup(t, { running: false, installed: false, saved: false, roots: [], systemd })
    await h.api.main()
    const install = h.calls.find(([event]) => event === 'service-install')
    assert.equal(install[1], '/new/hapi')
    assert.deepEqual(Array.from(install[2]), ['--workspace-root', h.cwd])
    assert.deepEqual(h.calls.filter(([event]) => event.startsWith('service-') || event === 'linger').map(([event]) => event),
        ['service-install', 'service-start', 'linger'])
    assert.ok(h.output.some(message => message.includes('automatically when Linux boots')))
})

test('an already running owned service with the same workspace is not restarted', async t => {
    const systemd = { owned: true, enabled: true, active: true, linger: false }
    const h = await setup(t, { systemd })
    h.sandbox.roots.push(h.cwd)
    h.sandbox.state.startedWithArgv.push('--workspace-root', h.cwd)
    await h.api.main()
    assert.equal(h.calls.some(([event]) => ['service-stop', 'service-start', 'service-install', 'stop', 'start'].includes(event)), false)
    assert.ok(h.output.some(message => message.includes('enable systemd lingering')))
    assert.ok(h.output.every(message => !message.includes('automatically when Linux boots')))
})

test('adds directories to an enrollment-owned supervised Runner by stopping and updating its unit', async t => {
    const systemd = { owned: true, enabled: true, active: true, linger: true }
    const h = await setup(t, { systemd })
    await h.api.main()
    assert.deepEqual(h.calls.filter(([event]) => event.startsWith('service-')).map(([event]) => event),
        ['service-stop', 'service-install', 'service-start'])
    assert.equal(h.calls.some(([event]) => event === 'stop'), false)
    const install = h.calls.find(([event]) => event === 'service-install')
    assert.deepEqual(Array.from(install[2]), ['--workspace-root', '/old', '--workspace-root', h.cwd])
})

test('existing device adds a directory with its current executable when the Hub offers the same npm version', async t => {
    const h = await setup(t)
    await h.api.main()
    assert.deepEqual(h.calls.filter(c => ['install', 'stop', 'start'].includes(c[0])).map(c => c[0]), ['stop', 'start'])
    const start = h.calls.find(c => c[0] === 'start')
    assert.equal(start[1], '/existing/hapi')
    assert.deepEqual(Array.from(start[2]), ['--workspace-root', '/old', '--workspace-root', h.cwd])
    assert.deepEqual(h.calls.filter(c => c[0] === 'request').map(c => c[1]), [hub + '/api/auth'])
})

test('same directory (including symlink alias) does not restart or install', async t => {
    const h = await setup(t)
    const alias = join(h.home, 'alias')
    await fs.symlink(h.cwd, alias)
    h.sandbox.roots.push(alias)
    await h.api.main()
    await h.api.main()
    assert.ok(h.calls.every(c => c[0] === 'request' || c[0] === 'health'))
})

for (const additionalDirectory of [true, false]) {
    test(`updates an online legacy Runner to the verified Hub build for an ${additionalDirectory ? 'additional' : 'existing'} directory`, async t => {
        const h = await customBuildFixture(t, { additionalDirectory })
        await h.api.main()
        const actions = h.calls.filter(([event]) => event !== 'request')
        assert.deepEqual(actions.map(([event]) => event), ['health', 'manifest', 'download', 'stop', 'start'])
        const [, executable, flags] = actions.at(-1)
        assert.equal(executable, h.staged)
        assert.deepEqual(Array.from(flags), ['--workspace-root', '/old', '--workspace-root', h.cwd])
        assert.deepEqual(await fs.readFile(h.staged), h.artifactBytes)
        assert.equal(await fs.realpath(h.active), h.staged)
        assert.equal(await fs.readFile(h.old, 'utf8'), 'legacy runner')
        const saved = JSON.parse(await fs.readFile(join(h.home, 'runner-enrollment.json'), 'utf8'))
        assert.deepEqual(saved.flags, ['--workspace-root', '/old', '--workspace-root', h.cwd])
    })
}

test('re-running setup for an already-registered directory and exact Hub build never downloads or restarts', async t => {
    const h = await customBuildFixture(t, { exactBuild: true, runningVersion: '0.36.6' })
    await h.api.main()
    await h.api.main()
    assert.deepEqual(h.calls.filter(([event]) => event !== 'request').map(([event]) => event), ['health', 'manifest', 'health', 'manifest'])
    assert.equal(await fs.realpath(h.active), h.staged)
    assert.equal(h.sandbox.isRunning, true)
})

test('updates a same-version Runner when the Hub publishes a different verified build', async t => {
    const h = await customBuildFixture(t, { runningVersion: '0.36.6' })
    await h.api.main()
    assert.deepEqual(h.calls.filter(([event]) => event !== 'request').map(([event]) => event),
        ['health', 'manifest', 'download', 'stop', 'start'])
    assert.equal(await fs.realpath(h.active), h.staged)
})

for (const failure of ['a download error', 'a checksum mismatch']) {
    test(`leaves the active Runner in place after ${failure}`, async t => {
        const h = await customBuildFixture(t, {
            unavailable: failure === 'a download error',
            releaseBytes: failure === 'a checksum mismatch' ? Buffer.from('synthetic compiled HAPI 0.36.7') : undefined,
            additionalDirectory: true,
        })
        await assert.rejects(h.api.main(), /Could not download the custom Runner|download failed verification/i)
        assert.deepEqual(h.calls.filter(([event]) => event !== 'request').map(([event]) => event), ['health', 'manifest', 'download'])
        assert.equal(h.sandbox.isRunning, true)
        assert.equal(await fs.realpath(h.active), h.old)
        assert.equal(await fs.readFile(h.old, 'utf8'), 'legacy runner')
        await assert.rejects(fs.access(h.staged))
        await assert.rejects(fs.access(join(h.home, 'runner-enrollment.json')))
    })
}

test('retains the prior executable link and restores its flags if the new build cannot register', async t => {
    const h = await customBuildFixture(t, { additionalDirectory: true })
    vm.runInContext(`
        startAndVerify = async (runner, context, flags) => {
            calls.push(['start', runner, flags]);
            if (runner !== legacyExecutable) throw new Error('New Runner failed to register.');
            isRunning = true;
        };
    `, h.sandbox)
    await assert.rejects(h.api.main(), /previous Runner was restored/i)
    const starts = h.calls.filter(([event]) => event === 'start')
    assert.deepEqual(starts.map(([, runner, flags]) => [runner, Array.from(flags)]), [
        [h.staged, ['--workspace-root', '/old', '--workspace-root', h.cwd]],
        [h.old, ['--workspace-root', '/old']],
    ])
    assert.equal(await fs.realpath(h.active), h.old)
    assert.equal(h.sandbox.isRunning, true)
    await assert.rejects(fs.access(join(h.home, 'runner-enrollment.json')))
})

test('stopped installed device preserves saved directories without downloading a newer build', async t => {
    const h = await setup(t, { running: false })
    await fs.writeFile(join(h.home, 'runner-enrollment.json'), JSON.stringify({ flags: ['--workspace-root=/old'] }))
    await h.api.main()
    const actions = h.calls.filter(c => ['install', 'stop', 'start'].includes(c[0]))
    assert.equal(actions.length, 1)
    assert.equal(actions[0][0], 'start')
    assert.deepEqual(Array.from(actions[0][2]), ['--workspace-root=/old', '--workspace-root', h.cwd])
})

test('failed restart restores previous start flags', async t => {
    const h = await setup(t)
    vm.runInContext(`startAndVerify = async (runner, context, flags) => {
        calls.push(['start', runner, flags]);
        if (calls.filter(c => c[0] === 'start').length === 1) throw new Error('offline');
    }`, h.sandbox)
    await assert.rejects(h.api.main(), /previous Runner was restored/)
    assert.deepEqual(Array.from(h.calls.filter(c => c[0] === 'start')[1][2]), ['--workspace-root', '/old'])
    await assert.rejects(fs.access(join(h.home, 'runner-enrollment.json')))
})

test('another Hub is rejected before authentication, installation or stop', async t => {
    const h = await setup(t)
    await fs.writeFile(join(h.home, 'settings.json'), JSON.stringify({ apiUrl: 'https://other.example.test' }))
    await assert.rejects(h.api.main(), /another Hub/)
    assert.equal(h.calls.length, 0)
})

test('unmanaged Runner fails without installing or stopping it', async t => {
    const h = await setup(t)
    vm.runInContext('restartableExecutable = async () => null', h.sandbox)
    await assert.rejects(h.api.main(), /supervised|restarted safely/)
    assert.ok(h.calls.every(c => c[0] === 'request'))
})

test('invalid saved credentials fall back to a fresh pairing code', async t => {
    const h = await setup(t)
    vm.runInContext(`let authCalls = 0; request = async (hub, path) => {
        calls.push([path]);
        if (path === '/api/auth' && authCalls++ === 0) throw new Error('expired');
        return path.endsWith('/redeem') ? { accessToken: 'new-token' } : { token: 'jwt' };
    }`, h.sandbox)
    const result = await h.api.authenticate(hub, 'new-code', 'old-token')
    assert.equal(result.accessToken, 'new-token')
    assert.deepEqual(h.calls.map(c => c[0]), ['/api/auth', '/api/runner-enrollment/redeem', '/api/auth'])
})


test('stopped legacy install recovers old workspace roots from Hub metadata', async t => {
    const h = await setup(t, { running: false })
    await h.api.main()
    const start = h.calls.find(c => c[0] === 'start')
    assert.deepEqual(Array.from(start[2]), ['--workspace-root', '/old', '--workspace-root', h.cwd])
})

test('start verification waits for workspace metadata before reporting success', async t => {
    const h = await setup(t)
    vm.runInContext(`
        let checks = 0;
        runningRunner = async () => checks++ === 0 ? null : state;
        run = async () => {};
        onlineMachine = async () => ({ metadata: { workspaceRoots: ['/new'] } });
    `, h.sandbox)
    await h.sandbox.verifyStart('/existing/hapi', {
        hapiHome: h.home, settingsPath: join(h.home, 'settings.json'), hub, jwt: 'jwt', env: {},
    }, ['--workspace-root', '/new'])
})


test('global/manual installation works when runner-cli directory does not exist', async t => {
    const h = await setup(t)
    const binary = join(h.home, 'global', 'hapi')
    await fs.mkdir(join(h.home, 'global'))
    await fs.writeFile(binary, '#!/bin/sh\nexit 0\n', { mode: 0o700 })
    h.sandbox.binary = binary
    vm.runInContext('runnerExecutable = async () => binary; restartableExecutable = findExecutable', h.sandbox)
    await h.api.main()
    assert.equal(h.calls.find(call => call[0] === 'start')[1], binary)
    assert.equal(h.calls.some(call => call[0] === 'install'), false)
    await assert.rejects(fs.access(join(h.home, 'runner-cli')))
})

test('setup failure after code redemption can retry with the same consumed code', async t => {
    const h = await setup(t, { running: false, installed: false, saved: false })
    vm.runInContext(`installNpmRunner = async () => { throw new Error('download interrupted'); }`, h.sandbox)
    await assert.rejects(h.api.main(), /download interrupted/)
    const credentials = JSON.parse(await fs.readFile(join(h.home, 'runner-enrollment-auth.json')))
    assert.equal(credentials.hub, hub)
    assert.equal(credentials.accessToken, 'saved-token')
    assert.equal((await fs.stat(join(h.home, 'runner-enrollment-auth.json'))).mode & 0o777, 0o600)
    vm.runInContext(`installNpmRunner = async () => '/new/hapi';`, h.sandbox)
    await h.api.main()
    assert.equal(h.calls.filter(call => call[0] === 'request' && call[1].endsWith('/redeem')).length, 1)
})

test('supervised Runner is never stopped by the installer', async t => {
    const h = await setup(t)
    vm.runInContext('onlineMachine = async () => ({ metadata: { supervisedRestart: true } })', h.sandbox)
    await assert.rejects(h.api.main(), /supervised/)
    assert.ok(h.calls.every(call => call[0] === 'request'))
})

test('reports missing systemd arguments even if Hub metadata still shows the requested root', async t => {
    const h = await setup(t)
    vm.runInContext(`
        let checks = 0;
        runningRunner = async () => checks++ === 0 ? null : state;
        onlineMachine = async () => ({ metadata: { workspaceRoots: ['/new'] } });
    `, h.sandbox)
    await assert.rejects(h.sandbox.verifyStart('/existing/hapi', {
        hapiHome: h.home, settingsPath: join(h.home, 'settings.json'), hub, jwt: 'jwt', env: {},
    }, ['--workspace-root', '/new'], false, { start: async () => {} }), /without workspace roots .*new.*ExecStart/)
})

test('leaves a running service online when a custom command conflicts', async t => {
    const systemd = { owned: true, enabled: true, active: true, conflictingOverride: true }
    const h = await setup(t, { systemd })
    await assert.rejects(h.api.main(), /Custom systemd ExecStart/)
    assert.equal(h.calls.some(([action]) => action === 'service-stop' || action === 'service-install'), false)
})

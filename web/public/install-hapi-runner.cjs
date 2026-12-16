const { execFile, spawn } = require('node:child_process')
const { createHash, randomUUID } = require('node:crypto')
const { createReadStream, createWriteStream } = require('node:fs')
const fs = require('node:fs/promises')
const { createRequire } = require('node:module')
const { homedir } = require('node:os')
const { basename, delimiter, dirname, isAbsolute, join, relative, resolve } = require('node:path')
const { Readable, Transform } = require('node:stream')
const { pipeline } = require('node:stream/promises')
const { setTimeout: delay } = require('node:timers/promises')
const { promisify } = require('node:util')

const npmRegistry = 'https://registry.npmjs.org'
const lockStaleMs = 30_000
const customBuildPath = '/api/runner-builds/linux-x64'
const updateCapability = 'codex-agent-tool-updates'
const versionPattern = /^\d+\.\d+\.\d+$/
const execute = promisify(execFile)

const enrollmentUnitMarker = '# Managed by HAPI Runner enrollment'

function runnerEnrollmentUnitName(hapiHome) {
    const profile = createHash('sha256').update(resolve(hapiHome)).digest('hex').slice(0, 24)
    return 'hapi-runner-enrollment-' + profile + '.service'
}

function quoteRunnerUnitValue(value) {
    if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(value)) {
        throw new Error('Runner systemd settings cannot contain control characters.')
    }
    return '"' + value.replace(/[\\"]/g, '\\$&').replace(/%/g, '%%') + '"'
}

function runnerEnrollmentUnit({ hapiHome, runner, flags = [], pathEnv }) {
    if (!isAbsolute(hapiHome) || !isAbsolute(runner)) {
        throw new Error('Runner systemd paths must be absolute.')
    }
    // The systemd ":" modifier disables environment-variable substitution in argv.
    const command = [':' + runner, 'runner', 'start-sync', ...flags].map(quoteRunnerUnitValue).join(' ')
    return [
        enrollmentUnitMarker,
        '[Unit]',
        'Description=HAPI Runner',
        'After=network.target',
        '',
        '[Service]',
        'Type=simple',
        'KillMode=process',
        'Restart=always',
        'RestartSec=5',
        'WorkingDirectory=' + hapiHome.replace(/%/g, '%%') + '/.',
        'Environment=' + quoteRunnerUnitValue('HAPI_HOME=' + hapiHome),
        'Environment=' + quoteRunnerUnitValue('HAPI_CLI_EXECUTABLE=' + runner),
        ...(pathEnv ? ['Environment=' + quoteRunnerUnitValue('PATH=' + pathEnv)] : []),
        'Environment=HAPI_DISABLE_VERSION_HANDOFF=1',
        'Environment=HAPI_RUNNER_SUPERVISED=1',
        'UnsetEnvironment=CLI_API_TOKEN HAPI_API_URL HAPI_RUNNER_HANDOFF_FROM_PID',
        'ExecStart=' + command,
        '',
        '[Install]',
        'WantedBy=default.target',
        '',
    ].join('\n')
}

function createRunnerEnrollmentSystemd({
    runCommand = promisify(execFile),
    platform = process.platform,
    env = process.env,
    home = homedir(),
    uid = process.getuid?.(),
} = {}) {
    const config = env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : join(home, '.config')
    const units = join(config, 'systemd', 'user')
    const commandEnv = { ...env }
    if (!commandEnv.XDG_RUNTIME_DIR && Number.isInteger(uid)) commandEnv.XDG_RUNTIME_DIR = '/run/user/' + uid
    const command = (file, args) => runCommand(file, args, { env: commandEnv, timeout: 15_000, maxBuffer: 16_384 })
    const systemctl = (...args) => command('systemctl', ['--user', '--no-pager', '--no-ask-password', ...args])
    const loginctl = (...args) => command('loginctl', ['--no-pager', '--no-ask-password', ...args])

    async function available() {
        if (platform !== 'linux') return false
        try {
            const { stdout } = await systemctl('show', '--property=Version', '--value')
            return Boolean(stdout.trim())
        } catch {
            return false
        }
    }

    function unitPath(name) {
        return join(units, name)
    }

    async function readUnit(path) {
        try {
            if (!(await fs.lstat(path)).isFile()) throw new Error('Runner systemd unit is not a regular file.')
            return await fs.readFile(path, 'utf8')
        } catch (error) {
            if (error.code === 'ENOENT') return null
            throw error
        }
    }

    async function inspect(hapiHome) {
        if (!await available()) return null
        const name = runnerEnrollmentUnitName(hapiHome)
        const path = unitPath(name)
        const { stdout } = await systemctl('show', '--property=LoadState,ActiveState,MainPID,FragmentPath,UnitFileState', name)
        const properties = new Map(stdout.trim().split('\n').filter(Boolean).map((entry) => {
            const equals = entry.indexOf('=')
            return [entry.slice(0, equals), entry.slice(equals + 1)]
        }))
        const content = await readUnit(path)
        const fragment = properties.get('FragmentPath')
        const loaded = properties.get('LoadState') === 'loaded'
        const owned = content?.startsWith(enrollmentUnitMarker + '\n') === true && (!fragment || fragment === path)
        return {
            name, path, content, owned,
            conflict: Boolean((content !== null || loaded || fragment) && !owned),
            active: properties.get('ActiveState') === 'active',
            enabled: properties.get('UnitFileState') === 'enabled',
            pid: Number(properties.get('MainPID')) || null,
        }
    }

    async function writeUnit(path, content) {
        await fs.mkdir(units, { recursive: true, mode: 0o700 })
        const temporary = path + '.' + randomUUID() + '.tmp'
        try {
            await fs.writeFile(temporary, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
            await fs.rename(temporary, path)
        } finally {
            await fs.rm(temporary, { force: true })
        }
    }

    async function ensureBoot() {
        if (!Number.isInteger(uid)) return false
        const user = String(uid)
        const read = async () => (await loginctl('show-user', user, '--property=Linger', '--value')).stdout.trim() === 'yes'
        try {
            if (await read()) return true
        } catch {
            // A synthetic or newly configured account may not have a logind record yet.
        }
        try {
            await loginctl('enable-linger', user)
            return await read()
        } catch {
            return false
        }
    }

    // Only migrate standalone workspace commands in this profile's own drop-in
    // directory. Never rewrite shared policy, wrappers or mixed-purpose files.
    async function workspaceOverrides(info, config) {
        const dir = info.path + '.d'
        const stat = await fs.lstat(dir).catch(error => {
            if (error.code === 'ENOENT') return null
            throw error
        })
        if (!stat) return []
        if (!stat.isDirectory()) throw new Error('Expected a Runner drop-in directory: ' + dir)
        const entries = await fs.readdir(dir)
        const overrides = []
        const roots = workspaceRootsFromFlags(config.flags ?? [])
        for (const entry of entries) {
            if (!entry.endsWith('.conf') || entry.startsWith('.')) continue
            const path = join(dir, entry)
            const content = await readUnit(path)
            if (!content || !/^\s*ExecStart\s*=/m.test(content)) continue
            const lines = content.split(/\r?\n/).map(line => line.trim()).filter(line => line && !/^[#;]/.test(line))
            const command = lines.at(-1).replace(/^ExecStart\s*=\s*/, '')
            // Accept only literal tokens, including the quoted form generated by enrollment.
            const tokens = command.match(/"[^"\\]*"|[^\s"]+/g) ?? []
            const [binary, verb, action, ...flags] = tokens.map(token => token.replace(/^"(.*)"$/, '$1'))
            const executable = binary?.replace(/^:/, '')
            const options = flags.flatMap(flag => flag.startsWith('--workspace-root=')
                ? ['--workspace-root', flag.slice('--workspace-root='.length)] : [flag])
            if (!info.owned || lines.length !== 3 || lines[0] !== '[Service]' ||
                !/^ExecStart\s*=$/.test(lines[1]) || !/^ExecStart\s*=/.test(lines[2]) ||
                tokens.join(' ') !== command || /[\\%$']/.test(command) ||
                !(executable === config.runner || (executable?.startsWith(join(config.hapiHome, 'runner-cli') + '/') &&
                    resolve(executable) === executable && executable.endsWith('/hapi'))) ||
                verb !== 'runner' || action !== 'start-sync' || !options.length || options.length % 2 ||
                !options.every((flag, i) => i % 2 ? roots.includes(flag) : flag === '--workspace-root')) {
                throw new Error('Custom systemd ExecStart overrides Runner enrollment. Review ' + path + ' before retrying.')
            }
            overrides.push({ path, content })
        }
        return overrides
    }

    async function restoreOverrides(backups) {
        for (const { path, backup } of backups) {
            // Do not overwrite a file created by another writer during enrollment.
            await fs.link(backup, path)
            await fs.unlink(backup)
        }
    }

    async function install(config, prior) {
        const info = await inspect(config.hapiHome)
        if (!info) throw new Error('The systemd user manager is unavailable.')
        if (info.conflict) throw new Error('The Runner systemd unit name is already in use.')
        const content = runnerEnrollmentUnit({ pathEnv: env.PATH, ...config })
        const overrides = await workspaceOverrides(info, config)
        const changed = content !== info.content || overrides.length > 0
        const backups = []
        try {
            for (const { path, content } of overrides) {
                if (await readUnit(path) !== content) throw new Error('Runner override changed during setup: ' + path)
                const backup = path + '.' + randomUUID() + '.bak'
                await fs.rename(path, backup)
                backups.push({ path, backup })
            }
            if (content !== info.content) await writeUnit(info.path, content)
            if (changed) await systemctl('daemon-reload')
            if (!info.enabled) await systemctl('enable', info.name)
        } catch (error) {
            if (changed) {
                await restoreOverrides(backups)
                if (info.content === null) await fs.rm(info.path, { force: true })
                else await writeUnit(info.path, info.content)
                await systemctl('daemon-reload')
            }
            throw error
        }
        if (prior) prior.backups = backups
        for (const { backup } of backups) console.warn('Backed up old Runner workspace override: ' + backup)
        return { ...info, content, owned: true, enabled: true, changed }
    }

    async function manage(hapiHome, action) {
        const info = await inspect(hapiHome)
        if (!info?.owned || info.conflict) throw new Error('The Runner systemd unit was not created by enrollment.')
        await systemctl(action, info.name)
    }

    async function uninstall(hapiHome) {
        const info = await inspect(hapiHome)
        if (!info?.owned || info.conflict) throw new Error('The Runner systemd unit was not created by enrollment.')
        await systemctl('stop', info.name)
        if (info.enabled) await systemctl('disable', info.name)
        await fs.rm(info.path, { force: true })
        await systemctl('daemon-reload')
    }

    async function restore(hapiHome, prior) {
        const current = await inspect(hapiHome)
        if (!current || current.conflict || (prior && prior.name !== current.name)) {
            throw new Error('Could not confirm ownership of the Runner systemd unit to restore.')
        }
        if (!prior?.owned) {
            if (current.owned) await uninstall(hapiHome)
            return
        }
        const content = prior.content
        if (!content?.startsWith(enrollmentUnitMarker + '\n')) {
            throw new Error('Could not restore an unrecognized Runner systemd unit.')
        }
        if (current.owned) await systemctl('stop', current.name)
        if (prior.backups?.length) await restoreOverrides(prior.backups)
        if (content !== current.content) await writeUnit(current.path, content)
        if (content !== current.content || prior.backups?.length) await systemctl('daemon-reload')
        if (prior.enabled !== current.enabled) await systemctl(prior.enabled ? 'enable' : 'disable', current.name)
    }

    return {
        available, inspect, install, ensureBoot, uninstall, restore,
        checkOverrides: workspaceOverrides,
        start: (hapiHome) => manage(hapiHome, 'start'),
        stop: (hapiHome) => manage(hapiHome, 'stop'),
        restart: (hapiHome) => manage(hapiHome, 'restart'),
    }
}

function hubOrigin(value) {
    const url = new URL(value)
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
        url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
        throw new Error('Use the HTTPS address of your HAPI Hub.')
    }
    return url.origin
}

async function readOptionalFile(path) {
    try {
        return await fs.readFile(path, 'utf8')
    } catch (error) {
        if (error.code === 'ENOENT') return null
        throw error
    }
}

async function readSettings(path) {
    const contents = await readOptionalFile(path)
    if (contents === null) return {}
    try {
        const settings = JSON.parse(contents)
        if (settings && typeof settings === 'object' && !Array.isArray(settings)) return settings
    } catch {
        // Keep malformed settings available for the user to fix.
    }
    throw new Error(`Invalid HAPI settings file: ${path}`)
}

function namespaceForToken(token) {
    const value = token.trim()
    const separator = value.lastIndexOf(':')
    return separator === -1 ? 'default' : value.slice(separator + 1)
}

function checkExistingHub(settings, hub, accessToken) {
    const configuredHub = settings.apiUrl || settings.serverUrl
    if ((configuredHub && String(configuredHub).replace(/\/+$/, '') !== hub) ||
        (accessToken && settings.cliApiToken && settings.cliApiToken !== accessToken &&
            (settings.listenHost || settings.listenPort || settings.publicUrl))) {
        throw new Error('This HAPI profile is configured for another Hub. Use a separate HAPI_HOME to add this device.')
    }
    if (accessToken && settings.machineId && typeof settings.cliApiToken === 'string' &&
        namespaceForToken(settings.cliApiToken) !== namespaceForToken(accessToken)) {
        throw new Error('This HAPI profile is registered to a different namespace. Use a separate HAPI_HOME to add this device.')
    }
}

async function runningRunner(hapiHome) {
    const lock = await readOptionalFile(join(hapiHome, 'runner.state.json.lock'))
    let state
    try {
        state = JSON.parse(await readOptionalFile(join(hapiHome, 'runner.state.json')))
    } catch {
        // The lock still protects a starting runner while it writes its state.
    }
    for (const pid of [Number(lock), state?.pid]) {
        if (!Number.isSafeInteger(pid) || pid < 1) continue
        try {
            process.kill(pid, 0)
            return state ?? {}
        } catch (error) {
            if (error.code !== 'ESRCH') return state ?? {}
        }
    }
    return null
}

async function exclusive(path, work) {
    for (let attempt = 0; ; attempt += 1) {
        try {
            await fs.mkdir(path, { mode: 0o700 })
            break
        } catch (error) {
            if (error.code !== 'EEXIST') throw error
            try {
                const stat = await fs.stat(path)
                if (Date.now() - stat.mtimeMs > lockStaleMs) {
                    await fs.rmdir(path)
                    continue
                }
            } catch (statError) {
                if (statError.code === 'ENOENT') continue
                throw statError
            }
            if (attempt === 50) throw new Error('HAPI settings are busy. Close the other setup process and try again.')
            await delay(100)
        }
    }
    const keepLock = setInterval(() => {
        const now = new Date()
        void fs.utimes(path, now, now).catch(() => {})
    }, 10_000)
    try {
        return await work()
    } finally {
        clearInterval(keepLock)
        await fs.rmdir(path)
    }
}

async function saveSettings(hapiHome, path, hub, accessToken) {
    await exclusive(`${path}.hapi.lock`, async () => {
        const settings = await readSettings(path)
        checkExistingHub(settings, hub, accessToken)
        if (await runningRunner(hapiHome)) {
            throw new Error('A HAPI runner started while setup was in progress. Check the device from the Hub before retrying.')
        }
        const temp = `${path}.${randomUUID()}.tmp`
        try {
            await fs.writeFile(temp, JSON.stringify({ ...settings, apiUrl: hub, cliApiToken: accessToken }, null, 2) + '\n', {
                flag: 'wx',
                mode: 0o600
            })
            await fs.rename(temp, path)
        } finally {
            await fs.rm(temp, { force: true })
        }
    })
}

function readAccessToken() {
    const input = process.stdin
    if (!input.isTTY) throw new Error('Run this command in a terminal to enter the Hub access token.')
    return new Promise((onToken, onError) => {
        const previousRawMode = input.isRaw
        const characters = []
        function finish(error) {
            input.off('data', onData)
            input.setRawMode(previousRawMode)
            input.pause()
            process.stderr.write('\n')
            if (error) onError(error)
            else onToken(characters.join('').trim())
        }
        function onData(data) {
            for (const character of data) {
                if (character === '\r' || character === '\n') return finish()
                if (character === '\x03' || character === '\x04') return finish(new Error('Setup cancelled.'))
                if (character === '\x7f' || character === '\b') characters.pop()
                else if (character >= ' ') characters.push(character)
            }
        }
        input.setEncoding('utf8')
        input.setRawMode(true)
        process.stderr.write('HAPI Hub access token (hidden): ')
        input.on('data', onData)
        input.resume()
    })
}

async function request(hub, path, body, jwt) {
    const response = await fetch(hub + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: body !== undefined
            ? { 'Content-Type': 'application/json' }
            : jwt ? { Authorization: `Bearer ${jwt}` } : undefined,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(5000)
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return await response.json()
}

async function authenticate(hub, code, ...savedTokens) {
    for (const savedToken of new Set(savedTokens.filter(token => typeof token === 'string' && token))) {
        try {
            const { token: jwt } = await request(hub, '/api/auth', { accessToken: savedToken })
            if (typeof jwt === 'string' && jwt) return { accessToken: savedToken, jwt }
        } catch {
            // A fresh pairing code can recover expired saved credentials.
        }
    }
    let accessToken
    if (code) {
        try {
            accessToken = (await request(hub, '/api/runner-enrollment/redeem', { code })).accessToken
        } catch {
            throw new Error('Pairing code could not be used. Copy a new command from the HAPI Devices page and try again.')
        }
    } else {
        accessToken = await readAccessToken()
    }
    if (typeof accessToken !== 'string' || !accessToken) throw new Error('No HAPI Hub access token was provided.')
    try {
        const { token: jwt } = await request(hub, '/api/auth', { accessToken })
        if (typeof jwt === 'string' && jwt) return { accessToken, jwt }
    } catch {
        // Never include credentials or server response bodies in error output.
    }
    throw new Error('Could not sign in to the HAPI Hub. Check the Hub address and access token.')
}

async function onlineMachine(hub, jwt, machineId, runnerPid) {
    if (typeof machineId !== 'string' || !machineId || !Number.isSafeInteger(runnerPid)) return null
    try {
        const { machines } = await request(hub, '/api/machines', undefined, jwt)
        return machines.find((machine) => machine.id === machineId && machine.active &&
            machine.runnerState?.status === 'running' && machine.runnerState.pid === runnerPid) ?? null
    } catch {
        return null
    }
}

function supportsAgentUpdates(machine) {
    return machine?.metadata?.capabilities?.includes(updateCapability) === true
}

function run(command, args, env, timeout) {
    return new Promise((success, failure) => {
        const process = spawn(command, args, { env, stdio: 'inherit', timeout })
        process.once('error', failure)
        process.once('exit', (status, signal) => {
            if (status === 0) success()
            else failure(new Error(`${command} exited with ${signal || `status ${status}`}.`))
        })
    })
}

async function hubHealth(hub) {
    let health
    try {
        health = await request(hub, '/health')
    } catch {
        throw new Error('Could not reach the HAPI Hub. Check the Hub address and your network connection.')
    }
    if (typeof health.appVersion !== 'string' || !versionPattern.test(health.appVersion)) {
        throw new Error('This Hub does not advertise a supported HAPI CLI version.')
    }
    return health
}

async function installNpmRunner(prefix, version, env) {
    const runner = join(prefix, 'bin', 'hapi')
    const installedPackage = join(prefix, 'lib', 'node_modules', '@twsxtd', 'hapi', 'package.json')
    try {
        await fs.access(runner)
        const info = JSON.parse(await fs.readFile(installedPackage, 'utf8'))
        if (info.version === version) return runner
    } catch (error) {
        if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
    }
    console.log(`Installing HAPI CLI ${version}…`)
    await run('npm', [
        'install', '--global', '--prefix', prefix, '--registry', npmRegistry, '--no-audit', '--no-fund', `@twsxtd/hapi@${version}`
    ], env, 8 * 60_000)
    return runner
}

async function matchesBuild(runner, build) {
    try {
        if ((await fs.stat(runner)).size !== build.bytes) return false
        const hash = createHash('sha256')
        for await (const chunk of createReadStream(runner)) hash.update(chunk)
        return hash.digest('hex') === build.sha256
    } catch (error) {
        if (error.code === 'ENOENT') return false
        throw error
    }
}

async function readCustomRunnerBuild(hub, jwt, version) {
    const build = await request(hub, customBuildPath, undefined, jwt)
    if (build.version !== version || typeof build.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(build.sha256) ||
        !Number.isSafeInteger(build.bytes) || build.bytes <= 0 || build.bytes > 1024 ** 3) {
        throw new Error('The Hub returned an invalid custom Runner build.')
    }
    return build
}

async function installCustomRunner(prefix, hub, jwt, build) {
    const directory = join(prefix, 'builds', build.sha256)
    const runner = join(directory, 'hapi')
    if (await matchesBuild(runner, build)) return runner
    await fs.mkdir(directory, { mode: 0o700, recursive: true })

    console.log('Downloading the Hub’s custom HAPI Runner ' + build.version + '…')
    const download = await fetch(hub + customBuildPath + '/' + build.sha256, {
        headers: { Authorization: 'Bearer ' + jwt },
        redirect: 'error',
        signal: AbortSignal.timeout(15 * 60_000)
    })
    if (!download.ok || !download.body) throw new Error('Could not download the custom Runner (HTTP ' + download.status + ').')

    const hash = createHash('sha256')
    let bytes = 0
    const verify = new Transform({
        transform(chunk, _encoding, callback) {
            bytes += chunk.length
            if (bytes > build.bytes) {
                callback(new Error('The custom Runner download has the wrong size.'))
                return
            }
            hash.update(chunk)
            callback(null, chunk)
        }
    })
    const temporary = join(directory, randomUUID() + '.download')
    try {
        await pipeline(Readable.fromWeb(download.body), verify, createWriteStream(temporary, { flags: 'wx', mode: 0o600 }))
        if (bytes !== build.bytes || hash.digest('hex') !== build.sha256) {
            throw new Error('The custom Runner download failed verification.')
        }
        await fs.chmod(temporary, 0o755)
        await fs.rename(temporary, runner)
        return runner
    } finally {
        await fs.rm(temporary, { force: true })
    }
}

async function activateRunner(prefix, runner) {
    const directory = join(prefix, 'bin')
    const temp = join(directory, randomUUID() + '.link')
    await fs.mkdir(directory, { mode: 0o700, recursive: true })
    try {
        await fs.symlink(relative(directory, runner), temp)
        await fs.rename(temp, join(directory, 'hapi'))
    } finally {
        await fs.rm(temp, { force: true })
    }
}

function compareVersions(left, right) {
    const installed = left.split('.').map(Number)
    const target = right.split('.').map(Number)
    for (let index = 0; index < target.length; index += 1) {
        if (installed[index] !== target[index]) return Math.sign(installed[index] - target[index])
    }
    return 0
}

async function runnerVersion(runner, advertised, env) {
    if (typeof advertised === 'string' && versionPattern.test(advertised)) return advertised
    const { stdout } = await execute(runner, ['--version'], { env, timeout: 8000 })
    const version = /^hapi version:\s*(\d+\.\d+\.\d+)\s*$/i.exec(stdout)?.[1]
    if (!version) throw new Error('Could not determine the installed Runner version. Update it through its current installer.')
    return version
}

async function prepareRunner(prefix, { hub, jwt, env }, current, advertised) {
    const { appVersion: version, capabilities } = await hubHealth(hub)
    const provisionCodex = capabilities?.codexEnrollment === true
    const installed = current ? await runnerVersion(current, advertised, env) : null
    const newer = installed && compareVersions(installed, version) > 0
    if (newer) return { runner: current, version: installed, custom: false, activate: false, provisionCodex: false }

    const custom = capabilities?.customLinuxX64Runner === true && process.platform === 'linux' &&
        process.arch === 'x64' && Boolean(process.report?.getReport().header.glibcVersionRuntime)
    if (custom) {
        const build = await readCustomRunnerBuild(hub, jwt, version)
        if (current && await matchesBuild(current, build)) {
            return { runner: current, version, custom: false, activate: false, provisionCodex }
        }
        return { runner: await installCustomRunner(prefix, hub, jwt, build), version, custom, activate: true, provisionCodex }
    }
    if (current && installed === version) return { runner: current, version, custom: false, activate: false, provisionCodex }

    // Keep the currently installed executable intact until the candidate has connected.
    const npmPrefix = join(prefix, 'npm-builds', version)
    return { runner: await installNpmRunner(npmPrefix, version, env), version, custom: false, activate: true, provisionCodex }
}

async function runnerExecutable(pid) {
    try {
        return await fs.readlink('/proc/' + pid + '/exe')
    } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ESRCH') return null
        throw error
    }
}

async function nativeRunnerExecutable(runner) {
    const path = await fs.realpath(runner)
    if (basename(path) !== 'hapi.cjs') return path
    // npm's entry point launches its native platform package, which owns the actual Runner PID.
    const pkg = createRequire(path).resolve('@twsxtd/hapi-' + process.platform + '-' + process.arch + '/package.json')
    return await fs.realpath(join(dirname(pkg), 'bin', 'hapi'))
}

async function restartableExecutable(state, ownedService = false) {
    if (!state?.pid || (state.startedWithVersionHandoffDisabled && !ownedService)) return null
    const executable = await runnerExecutable(state.pid)
    if (!executable || basename(executable) !== 'hapi') return null
    // Match the actual process executable, including installs outside our managed prefix.
    try {
        await fs.access(executable, require('node:fs').constants.X_OK)
        return executable
    } catch (error) {
        if (error.code === 'ENOENT') return null
        throw error
    }
}

async function stopManagedRunner(hapiHome, state, executable) {
    const current = await runningRunner(hapiHome)
    if (current?.pid !== state.pid || await runnerExecutable(state.pid) !== executable ||
        !Number.isInteger(state.httpPort) || state.httpPort < 1 || state.httpPort > 65535) {
        throw new Error('The active Runner changed during setup. Copy a fresh command and retry.')
    }
    const response = await fetch('http://127.0.0.1:' + state.httpPort + '/stop', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000)
    })
    if (!response.ok || (await response.json()).status !== 'stopping') {
        throw new Error('The old Runner declined a graceful stop.')
    }
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline) {
        if (!await runningRunner(hapiHome)) return
        await delay(200)
    }
    throw new Error('The old Runner did not stop gracefully. Setup did not force it to stop.')
}

async function startAndVerify(runner, context, flags = [], custom = false, expected = {}) {
    const { hapiHome, hub, jwt, env, settingsPath } = context
    if (await runningRunner(hapiHome)) throw new Error('Another Runner started while setup was in progress.')

    const expectedExecutable = expected.version ? await nativeRunnerExecutable(runner) : null
    if (expected.start) await expected.start(expectedExecutable ?? runner, flags)
    else await run(runner, ['runner', 'start', ...flags], { ...env, HAPI_CLI_EXECUTABLE: expectedExecutable ?? runner }, 20_000)

    const roots = workspaceRootsFromFlags(flags)
    let missing = []
    const deadline = Date.now() + 45_000
    while (Date.now() < deadline) {
        const started = await runningRunner(hapiHome)
        const { machineId } = await readSettings(settingsPath)
        const machine = await onlineMachine(hub, jwt, machineId, started?.pid)
        if (machine && expected.start && Array.isArray(started?.startedWithArgv)) {
            const actual = workspaceRootsFromFlags(started.startedWithArgv.slice(2))
            const absent = roots.filter(root => !actual.includes(root))
            if (absent.length) throw new Error('Runner started without workspace roots ' + JSON.stringify(absent) +
                '. Check systemctl --user cat ' + runnerEnrollmentUnitName(hapiHome) + ' for ExecStart overrides.')
        }
        missing = machine ? roots.filter(root => !machine.metadata?.workspaceRoots?.includes(root)) : []
        if (machine && (!custom || supportsAgentUpdates(machine)) &&
            (!expected.machineId || machineId === expected.machineId) &&
            (!expected.version || machine.metadata?.happyCliVersion === expected.version) &&
            (!expectedExecutable || await runnerExecutable(started.pid) === expectedExecutable) &&
            !missing.length) return
        await delay(1000)
    }
    if (missing.length) throw new Error('Hub did not report Runner workspace roots ' + JSON.stringify(missing))
    throw new Error('The Runner did not register with the expected capabilities. Check ' + join(hapiHome, 'logs') + ' for details.')
}

async function savePrivateJson(path, value) {
    const temp = `${path}.${randomUUID()}.tmp`
    try {
        await fs.writeFile(temp, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 })
        await fs.rename(temp, path)
    } finally {
        await fs.rm(temp, { force: true })
    }
}

async function saveWorkspaceFlags(path, flags) {
    return savePrivateJson(path, { flags })
}

async function configureRunnerService({ systemd, previous }, hapiHome, runner, flags) {
    await systemd.install({ hapiHome, runner, flags }, previous)
    await systemd.start(hapiHome)
}

async function reportRunnerStartup(systemd, hapiHome, env) {
    const service = await systemd.inspect(hapiHome)
    if (!service?.owned || !service.enabled || !service.active) {
        console.warn('Runner is online, but automatic startup was not configured. A Linux systemd user manager is required.')
        return
    }
    if (!await systemd.ensureBoot()) {
        console.warn('Runner is enabled for your Linux session. To start it at boot before login, enable systemd lingering with loginctl enable-linger.')
        return
    }
    console.log(env.WSL_DISTRO_NAME
        ? 'Runner will start automatically when this Linux distribution starts.'
        : 'Runner will start automatically when Linux boots.')
}

async function restartRunner(previous, selected, state, context, directory, roots, prefix, startup) {
    const args = state.startedWithArgv
    if (!Array.isArray(args) || args[0] !== 'runner' || args[1] !== 'start-sync') {
        throw new Error('Could not preserve the existing Runner’s start options.')
    }
    const flags = args.slice(2)
    const { hapiHome, settingsPath, accessToken } = context
    const settings = await readSettings(settingsPath)
    if (settings.machineId !== state.startedWithMachineId || typeof settings.cliApiToken !== 'string' ||
        settings.cliApiToken.replace(/:default$/, '') !== accessToken.replace(/:default$/, '')) {
        throw new Error('The active Runner’s saved Hub credentials differ from this setup command.')
    }

    const nextFlags = workspaceFlags(flags, directory, roots)
    if (startup) {
        // Reject custom commands before disrupting a running service. Install
        // checks again after stopping in case the files changed.
        await startup.systemd.checkOverrides(startup.previous, { hapiHome, runner: selected.runner, flags: nextFlags })
    }
    if (startup?.previous.owned) await startup.systemd.stop(hapiHome)
    else await stopManagedRunner(hapiHome, state, previous)
    try {
        await startAndVerify(selected.runner, context, nextFlags, selected.custom, {
            machineId: state.startedWithMachineId,
            version: selected.version,
            start: startup && ((runner, options) => configureRunnerService(startup, hapiHome, runner, options)),
        })
        if (selected.activate) await activateRunner(prefix, selected.runner)
    } catch (error) {
        try {
            if (startup) await startup.systemd.restore(hapiHome, startup.previous)
            else await stopCandidate(hapiHome, selected.runner)
            await startAndVerify(previous, context, flags, false, {
                machineId: state.startedWithMachineId,
                start: startup?.previous.owned ? () => startup.systemd.start(hapiHome) : undefined,
            })
        } catch {
            throw new Error(error.message + ' The previous Runner could not be restarted automatically.')
        }
        throw new Error(error.message + ' The previous Runner was restored.')
    }
    return nextFlags
}

async function stopCandidate(hapiHome, runner) {
    const replacement = await runningRunner(hapiHome)
    if (!replacement) return
    const executable = await nativeRunnerExecutable(runner)
    if (await runnerExecutable(replacement.pid) !== executable) {
        throw new Error('The running process no longer matches the candidate Runner.')
    }
    await stopManagedRunner(hapiHome, replacement, executable)
}

function workspaceRootsFromFlags(flags) {
    const roots = []
    for (let i = 0; i < flags.length; i += 1) {
        if (flags[i] === '--workspace-root') roots.push(flags[++i])
        else if (flags[i].startsWith('--workspace-root=')) roots.push(flags[i].slice('--workspace-root='.length))
    }
    return roots
}

function workspaceFlags(flags, directory, roots = []) {
    const result = [...flags]
    for (const root of [...roots, directory]) {
        const inFlags = result.some((flag, index) => flag === '--workspace-root'
            ? result[index + 1] === root : flag === '--workspace-root=' + root)
        if (!inFlags) result.push('--workspace-root', root)
    }
    return result
}

async function installedRunner(prefix) {
    const runner = join(prefix, 'bin', 'hapi')
    try {
        await fs.access(runner, require('node:fs').constants.X_OK)
        return runner
    } catch (error) {
        if (error.code === 'ENOENT') return null
        throw error
    }
}

async function installCodex(selected, env) {
    if (!selected.provisionCodex) return
    console.log('Checking Codex…')
    try {
        await run(selected.runner, ['runner', 'install-codex'], env, 10 * 60_000)
    } catch {
        throw new Error('Could not prepare Codex. Check npm connectivity and available disk space, then run the setup command again.')
    }
}

async function waitForCodexSource({ hub, jwt, accessToken, settingsPath }) {
    if (namespaceForToken(accessToken) !== 'default') return
    const { machineId } = await readSettings(settingsPath)
    const deadline = Date.now() + 40_000
    while (Date.now() < deadline) {
        const state = await request(hub, '/api/codex-sources', undefined, jwt).catch(() => null)
        if (state?.active === null) {
            console.log('No Codex source has been synced on the Hub. This device will receive it when the owner syncs a source.')
            return
        }
        const device = Array.isArray(state?.devices) ? state.devices.find(item => item.id === machineId) : undefined
        if (state?.active && device?.online && device.supportsSync) {
            if (device.status === 'synced') {
                console.log('Codex source synced. New HAPI Codex sessions can use it now.')
                return
            }
            if (device.status === 'failed') {
                throw new Error('HAPI and Codex are installed. The device could not save the Codex source. Retry from Codex model sources on the Hub.')
            }
        }
        await delay(1000)
    }
    throw new Error('HAPI and Codex are installed, but the Codex source sync is still unconfirmed. Check the model sources page on the Hub.')
}

async function exposeRunnerCommand(prefix, hapiHome, env) {
    const runner = await installedRunner(prefix)
    if (!runner) return
    const localBin = join(homedir(), '.local', 'bin')
    const localCommand = join(localBin, 'hapi')
    const paths = (env.PATH || '').split(delimiter).filter(isAbsolute)
    const existing = await Promise.all(paths.map(path => fs.access(join(path, 'hapi'), require('node:fs').constants.X_OK)
        .then(() => true, () => false)))
    if (hapiHome === join(homedir(), '.hapi') && !existing.some(Boolean)) {
        await fs.mkdir(localBin, { recursive: true, mode: 0o755 })
        await fs.symlink(runner, localCommand).catch(error => {
            if (error.code !== 'EEXIST') throw error
        })
    }

    const quoted = "'" + runner.replaceAll("'", "'\\''") + "'"
    console.log('Start Codex with this installation: ' + quoted + ' codex')
}

async function main() {
    if (process.platform !== 'linux') throw new Error('One-click device enrollment supports Linux only.')
    if (Number(process.versions.node.split('.')[0]) < 18) throw new Error('Run the shell installer from the HAPI Devices page to prepare Node.js.')
    const [url, code] = process.argv.slice(2)
    if (!url) throw new Error('Provide the HAPI Hub URL. Copy the command from the HAPI Devices page.')
    const hub = hubOrigin(url)
    const hapiHome = resolve(process.env.HAPI_HOME?.replace(/^~/, homedir()) || join(homedir(), '.hapi'))
    const env = { ...process.env, HAPI_HOME: hapiHome }
    delete env.CLI_API_TOKEN
    delete env.HAPI_API_URL
    delete env.HAPI_CLI_EXECUTABLE
    delete env.HAPI_RUNNER_HANDOFF_FROM_PID

    const directory = await fs.realpath(process.cwd())
    const settingsPath = join(hapiHome, 'settings.json')
    const prefix = join(hapiHome, 'runner-cli')
    const workspacePath = join(hapiHome, 'runner-enrollment.json')
    const authPath = join(hapiHome, 'runner-enrollment-auth.json')
    checkExistingHub(await readSettings(settingsPath), hub)
    await fs.mkdir(hapiHome, { recursive: true, mode: 0o700 })
    await exclusive(join(hapiHome, 'runner-enrollment.lock'), async () => {
        const settings = await readSettings(settingsPath)
        checkExistingHub(settings, hub)
        const saved = await readSettings(workspacePath)
        if (saved.flags !== undefined && (!Array.isArray(saved.flags) || saved.flags.some(flag => typeof flag !== 'string'))) {
            throw new Error('Invalid saved Runner workspace options: ' + workspacePath)
        }
        const running = await runningRunner(hapiHome)
        if (running?.startedWithApiUrl && running.startedWithApiUrl !== hub) {
            throw new Error('A HAPI runner is already active for another Hub. Use a separate HAPI_HOME to add this device.')
        }
        const cached = await readSettings(authPath)
        const { accessToken, jwt } = await authenticate(hub, code, settings.cliApiToken, cached.hub === hub ? cached.accessToken : undefined)
        checkExistingHub(settings, hub, accessToken)
        // Redemption consumes a code. Retain credentials before installation/restart
        // so a later setup failure can be retried without redeeming the code again.
        if (settings.cliApiToken !== accessToken) await savePrivateJson(authPath, { hub, accessToken })
        const context = { hapiHome, hub, jwt, env, settingsPath, accessToken }
        const systemd = createRunnerEnrollmentSystemd({ runCommand: execute, env, platform: process.platform })
        const service = await systemd.inspect(hapiHome)
        if (service?.conflict) throw new Error('The Runner systemd unit name is already in use.')
        const startup = service ? { systemd, previous: service } : null
        let upgraded = false
        let provisionedCodex = false

        if (running) {
            const machine = await onlineMachine(hub, jwt, running.startedWithMachineId ?? settings.machineId, running.pid)
            if (!machine) throw new Error('A HAPI Runner is already active in this profile. Check its Hub before retrying.')
            const roots = machine.metadata?.workspaceRoots ?? []
            const resolvedRoots = await Promise.all(roots.map(root => fs.realpath(root).catch(() => root)))
            const existingIndex = resolvedRoots.indexOf(directory)
            const connected = existingIndex !== -1
            const workspace = connected ? roots[existingIndex] : directory
            const ownedService = service?.owned && service.active && service.pid === running.pid
            if (service?.active && !ownedService) throw new Error('Another Runner is already running in the enrollment service.')
            const runner = machine.metadata?.supervisedRestart && !ownedService ? null : await restartableExecutable(running, ownedService)
            if (!runner) {
                if (connected) {
                    console.log('This workspace directory is already connected: ' + directory)
                    console.log('Update this Runner through its existing service or start command.')
                    return
                }
                throw new Error('This Runner is supervised or cannot be restarted safely. Update it through its existing service or start command and add --workspace-root ' + JSON.stringify(directory) + ', preserving the other workspace roots.')
            }
            const selected = await prepareRunner(prefix, context, runner, running.startedWithCliVersion ?? machine.metadata?.happyCliVersion)
            await installCodex(selected, env)
            provisionedCodex = selected.provisionCodex
            if (connected && !selected.activate && (!startup || ownedService)) {
                const args = running.startedWithArgv
                if (Array.isArray(args) && args[0] === 'runner' && args[1] === 'start-sync') {
                    const flags = workspaceFlags(args.slice(2), workspace, roots)
                    if (ownedService && !service.enabled) await systemd.install({ hapiHome, runner, flags })
                    await saveWorkspaceFlags(workspacePath, flags)
                }
                console.log('This workspace directory is already connected: ' + directory)
                await reportRunnerStartup(systemd, hapiHome, env)
                if (provisionedCodex) {
                    await exposeRunnerCommand(prefix, hapiHome, env)
                    await waitForCodexSource(context)
                }
                return
            }
            const flags = await restartRunner(runner, selected, running, context, workspace, roots, prefix, startup)
            await saveWorkspaceFlags(workspacePath, flags)
            upgraded = selected.activate
        } else {
            const runner = await installedRunner(prefix)
            const previous = JSON.parse(await readOptionalFile(join(hapiHome, 'runner.state.json')) || 'null')
            const args = previous?.startedWithArgv
            const flags = Array.isArray(args) && args[0] === 'runner' && args[1] === 'start-sync' ? args.slice(2) : saved.flags ?? []
            // Older installers did not persist options after a graceful stop.
            let metadata
            if (settings.machineId) {
                const { machines } = await request(hub, '/api/machines?includeOffline=true', undefined, jwt)
                metadata = machines.find(machine => machine.id === settings.machineId)?.metadata
                if (metadata?.supervisedRestart && !service?.owned) {
                    throw new Error('Update and start this Runner through its existing service.')
                }
            }
            const selected = await prepareRunner(prefix, context, runner, previous?.startedWithCliVersion ?? metadata?.happyCliVersion)
            await installCodex(selected, env)
            provisionedCodex = selected.provisionCodex
            await saveSettings(hapiHome, settingsPath, hub, accessToken)
            const nextFlags = workspaceFlags(flags, directory, metadata?.workspaceRoots)
            try {
                await startAndVerify(selected.runner, context, nextFlags, selected.custom, {
                    machineId: settings.machineId,
                    version: selected.version,
                    start: startup && ((runner, options) => configureRunnerService(startup, hapiHome, runner, options)),
                })
                if (selected.activate) await activateRunner(prefix, selected.runner)
            } catch (error) {
                if (startup) await systemd.restore(hapiHome, service)
                else if (selected.activate) await stopCandidate(hapiHome, selected.runner)
                throw error
            }
            await saveWorkspaceFlags(workspacePath, nextFlags)
            upgraded = Boolean(runner && selected.activate)
        }

        console.log('HAPI device connected. It is now online in the Devices page.')
        console.log('Workspace directory: ' + directory)
        if (upgraded) console.log('Runner updated to the latest build available from this Hub.')
        await reportRunnerStartup(systemd, hapiHome, env)
        if (provisionedCodex) {
            await exposeRunnerCommand(prefix, hapiHome, env)
            await waitForCodexSource(context)
        }
    })
}

main().catch((error) => {
    console.error(`HAPI setup failed: ${error.message}`)
    process.exitCode = 1
})

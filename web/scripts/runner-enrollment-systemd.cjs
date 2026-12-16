const { execFile } = require('node:child_process')
const { createHash, randomUUID } = require('node:crypto')
const fs = require('node:fs/promises')
const { homedir } = require('node:os')
const { isAbsolute, join, resolve } = require('node:path')
const { promisify } = require('node:util')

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

function workspaceRootsFromFlags(flags) {
    const roots = []
    for (let i = 0; i < flags.length; i += 1) {
        if (flags[i] === '--workspace-root') roots.push(flags[++i])
        else if (flags[i].startsWith('--workspace-root=')) roots.push(flags[i].slice('--workspace-root='.length))
    }
    return roots
}

module.exports = { createRunnerEnrollmentSystemd, runnerEnrollmentUnit, runnerEnrollmentUnitName }

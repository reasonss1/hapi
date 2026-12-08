import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { CodexSourcesResponse } from '@hapi/protocol'
import { killProcessTreeByPid } from '@/utils/process'
import { record } from './gateway'

async function until<T>(label: string, read: () => Promise<T>, matches: (value: T) => boolean): Promise<T> {
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
        const value = await read()
        if (matches(value)) return value
        await new Promise(resolve => setTimeout(resolve, 100))
    }
    throw new Error(`Timed out waiting for ${label}`)
}

async function responsesSource(name: string, tool: boolean) {
    const apiKey = `fixture-${randomUUID()}`
    const requests: { prompt: string; model: unknown; authorized: boolean; toolOutput: string }[] = []
    const server = createServer(async (req, res) => {
        if (req.url !== '/v1/responses') {
            res.writeHead(404).end()
            return
        }
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(Buffer.from(chunk))
        const body = record(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        const items = Array.isArray(body.input) ? body.input.map(record) : []
        let lastUser = -1
        items.forEach((item, index) => {
            if (item.role === 'user') lastUser = index
        })
        const prompt = JSON.stringify(items[lastUser] ?? {})
        const toolOutput = JSON.stringify(items.slice(lastUser + 1).filter(item => item.type === 'function_call_output'))
        const authorized = req.headers.authorization === `Bearer ${apiKey}`
        requests.push({ prompt, model: body.model, authorized, toolOutput })
        if (!authorized) {
            res.writeHead(401).end()
            return
        }

        if (prompt.includes('CHECK_UPSTREAM_ERROR')) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: { message: `UPSTREAM_ERROR ${apiKey}`, type: 'invalid_request_error' } }))
            return
        }

        const id = randomUUID()
        const item = tool && prompt.includes('READ_FIXTURE') && toolOutput === '[]'
            ? { type: 'function_call', call_id: `call_${id}`, name: 'exec_command', arguments: JSON.stringify({
                cmd: 'if [ -n "$HAPI_MANAGED_CODEX_API_KEY" ]; then echo KEY_INHERITED; else echo KEY_EXCLUDED; fi; cat fixture.txt'
            }) }
            : { type: 'message', role: 'assistant', id: `msg_${id}`, content: [{ type: 'output_text', text: `DONE_${name}` }] }
        const events = [
            { type: 'response.created', response: { id } },
            { type: 'response.output_item.done', item },
            { type: 'response.completed', response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }
        ]
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''))
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`
    return { name, apiKey, baseUrl, requests, close: () => server.close() }
}

describe.skipIf(process.env.HAPI_RUN_SHARED_CODEX_TESTS !== '1' || process.platform === 'win32')('managed Codex source end to end', () => {
    it('routes two runners by source, pins old sessions, and recovers offline and failed saves', async () => {
        const root = await mkdtemp('/tmp/hapi-managed-source-')
        const gpt = await responsesSource('GPT', false)
        const gemini = await responsesSource('Gemini', true)
        const token = process.env.CLI_API_TOKEN!
        const base = process.env.HAPI_API_URL!
        const ttyLogs: Buffer[] = []
        const running = new Set<ChildProcess>()
        const sessions: string[] = []
        async function auth(accessToken: string) {
            const response = await fetch(`${base}/api/auth`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accessToken })
            })
            expect(response.status).toBe(200)
            return String(record(await response.json()).token)
        }
        const owner = await auth(token)
        async function api(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST', jwt = owner) {
            const response = await fetch(`${base}/api${path}`, {
                method, headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
                ...(body === undefined ? {} : { body: JSON.stringify(body) })
            })
            const raw = await response.text()
            expect(raw.includes(gpt.apiKey) || raw.includes(gemini.apiKey), 'credentials in a web API response').toBe(false)
            if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${raw}`)
            return JSON.parse(raw)
        }

        async function device(name: string) {
            const home = join(root, name), work = join(home, 'work'), codexHome = join(home, 'codex'), hapiHome = join(home, 'hapi')
            for (const path of [work, codexHome, hapiHome]) await mkdir(path, { recursive: true })
            await writeFile(join(work, 'fixture.txt'), `FILE_MARKER_${name}\n`)
            await writeFile(join(codexHome, 'config.toml'), [
                'approval_policy = "never"', 'sandbox_mode = "read-only"', 'check_for_update_on_startup = false',
                '[analytics]', 'enabled = false', '[feedback]', 'enabled = false',
                `[projects."${work}"]`, 'trust_level = "trusted"', ''
            ].join('\n'))
            const id = randomUUID()
            await writeFile(join(hapiHome, 'settings.json'), JSON.stringify({ machineId: id }), { mode: 0o600 })
            const env = {
                PATH: process.env.PATH, HOME: home, CODEX_HOME: codexHome, HAPI_HOME: hapiHome,
                HAPI_API_URL: base, CLI_API_TOKEN: token, HAPI_TEST_MARKER: process.env.HAPI_HOME,
                HAPI_INVOKED_CWD: work, DEBUG: '1'
            }
            const start = () => {
                const child = spawn(process.env.HAPI_BUN_EXEC!, ['--cwd', resolve('.'), resolve('src/index.ts'), 'runner', 'start-sync'], { cwd: work, env })
                child.stdout.on('data', data => ttyLogs.push(data))
                child.stderr.on('data', data => ttyLogs.push(data))
                running.add(child)
                return child
            }
            return { id, home, work, hapiHome, start }
        }

        const view = (): Promise<CodexSourcesResponse> => api('/codex-sources')
        const status = async (id: string, sync: string, online = true) =>
            until(`device ${id} ${sync}`, view, value => value.devices.some(item => item.id === id && item.online === online && item.status === sync))
        const startSession = async (target: Awaited<ReturnType<typeof device>>, model?: string) => {
            const result = await api(`/machines/${target.id}/spawn`, { directory: target.work, agent: 'codex', ...(model ? { model } : {}) })
            expect(result.type, JSON.stringify(result)).toBe('success')
            const id = String(result.sessionId)
            sessions.push(id)
            await until('session startup', () => api(`/sessions/${id}`),
                value => record(value.session).active === true && Boolean(record(record(value.session).metadata).codexSessionId))
            return id
        }
        async function turn(id: string, text: string, expected: string) {
            await api(`/sessions/${id}/messages`, { text, localId: randomUUID() })
            await until(`turn ${text}`, () => api(`/sessions/${id}/messages`),
                value => JSON.stringify(value).includes(`DONE_${expected}`))
        }

        try {
            const a = await device('A'), b = await device('B')
            a.start()
            const firstRunnerB = b.start()
            const foreign = await auth(`${token}:another-namespace`)
            await expect(api('/codex-sources', undefined, 'GET', foreign)).rejects.toThrow('403')
            await expect(api('/codex-sources', { name: 'foreign' }, 'POST', foreign)).rejects.toThrow('403')
            await status(a.id, 'pending')
            await status(b.id, 'pending')

            for (const source of [gpt, gemini]) {
                const { name, baseUrl, apiKey } = source
                await api('/codex-sources', { name, baseUrl, apiKey, defaultModel: 'shared-model' })
            }
            const [sourceA, sourceB] = (await view()).sources
            expect(sourceA.name).toBe('GPT')
            expect(sourceB.name).toBe('Gemini')
            await api(`/codex-sources/${sourceA.id}`, {
                name: sourceA.name, baseUrl: sourceA.baseUrl, defaultModel: sourceA.defaultModel
            }, 'PUT')
            await api('/codex-sources/sync', { sourceId: sourceA.id })
            await status(a.id, 'synced')
            await status(b.id, 'synced')

            const oldA = await startSession(a)
            const oldB = await startSession(b)
            await turn(oldA, 'GPT_BEFORE_SWITCH_A', 'GPT')
            await turn(oldB, 'GPT_BEFORE_SWITCH_B', 'GPT')

            await killProcessTreeByPid(firstRunnerB.pid!)
            running.delete(firstRunnerB)
            const blockedTmp = join(a.hapiHome, 'settings.json.tmp')
            await mkdir(blockedTmp)
            await api('/codex-sources/sync', { sourceId: sourceB.id })
            await status(b.id, 'pending', false)
            await status(a.id, 'failed')

            const fallback = await startSession(a)
            await turn(fallback, 'GPT_AFTER_FAILED_SAVE', 'GPT')
            await rm(blockedTmp, { recursive: true })
            await api(`/codex-sources/devices/${a.id}/retry`, {})
            b.start()
            await status(a.id, 'synced')
            const afterReconnect = await status(b.id, 'synced')
            expect(afterReconnect.active).toMatchObject({ version: 2, sourceId: sourceB.id })

            const newA = await startSession(a)
            const newB = await startSession(b, 'explicit-model')
            await turn(newA, 'READ_FIXTURE_A', 'Gemini')
            await turn(newB, 'READ_FIXTURE_B', 'Gemini')
            const oldCount = gpt.requests.length
            await api(`/sessions/${oldA}/messages`, { text: 'STILL_GPT', localId: randomUUID() })
            await until('original running session request', async () => gpt.requests.slice(oldCount),
                requests => requests.some(request => request.prompt.includes('STILL_GPT')))

            expect(gpt.requests.map(request => request.model)).toEqual(gpt.requests.map(() => 'shared-model'))
            expect(gpt.requests.some(request => /READ_FIXTURE/.test(request.prompt))).toBe(false)
            expect(gemini.requests.every(request => /READ_FIXTURE/.test(request.prompt))).toBe(true)
            expect(gemini.requests).toEqual(expect.arrayContaining([
                expect.objectContaining({ model: 'shared-model', toolOutput: expect.stringContaining('FILE_MARKER_A') }),
                expect.objectContaining({ model: 'explicit-model', toolOutput: expect.stringContaining('FILE_MARKER_B') })
            ]))
            const toolResults = gemini.requests.filter(request => request.toolOutput.includes('FILE_MARKER_'))
            expect(toolResults).toHaveLength(2)
            expect(toolResults.every(request => request.toolOutput.includes('KEY_EXCLUDED'))).toBe(true)

            await api(`/sessions/${newA}/messages`, { text: 'CHECK_UPSTREAM_ERROR', localId: randomUUID() })
            const failedTurn = await until('redacted upstream error', () => api(`/sessions/${newA}/messages`),
                value => JSON.stringify(value).includes('UPSTREAM_ERROR [redacted]'))
            expect(JSON.stringify(failedTurn)).not.toContain(gemini.apiKey)

            expect([...gpt.requests, ...gemini.requests].every(request => request.authorized)).toBe(true)
            const logDirs = [join(a.hapiHome, 'logs'), join(b.hapiHome, 'logs'), join(process.env.HAPI_HOME!, 'logs')]
            for (const directory of logDirs) {
                for (const file of await readdir(directory).catch(() => [])) {
                    const path = join(directory, file)
                    if (!(await stat(path)).isFile()) continue
                    const log = await readFile(path, 'utf8')
                    expect(log.includes(gpt.apiKey) || log.includes(gemini.apiKey), 'credentials in a device log').toBe(false)
                }
            }
            expect(Buffer.concat(ttyLogs).includes(gpt.apiKey) || Buffer.concat(ttyLogs).includes(gemini.apiKey)).toBe(false)
        } finally {
            for (const id of sessions) await api(`/sessions/${id}/abort`, {}).catch(() => {})
            for (const child of running) if (child.pid) await killProcessTreeByPid(child.pid)
            gpt.close()
            gemini.close()
            await rm(root, { recursive: true, force: true })
        }
    }, 100_000)
})

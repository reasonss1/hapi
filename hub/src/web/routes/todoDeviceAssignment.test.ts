import { describe, expect, it, mock } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { MACHINE_CAPABILITIES } from '@hapi/protocol'
import { Store } from '../../store'
import { todoWorkspaceScope } from '../../store/todoWorkspace'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { createTodoRoutes } from './todo'

const namespace = 'owner'
const route = '/api/todo/lists/list/tasks/task'

async function assigned(response: Response) {
    const payload = await response.json() as { assignment: { sessionId: string; phase: string } }
    return payload.assignment
}

function fixture() {
    const store = new Store(':memory:')
    const plan = { scope: 'Fix the flaky test', steps: 'Reproduce and fix', acceptance: 'Test passes on retry' }
    const confirmed = store.todoPlans.confirm([namespace, 'list', 'task'], 0, plan)!
    const liveSessions = new Map<string, { active: boolean; id: string; metadata: { machineId: string; flavor: string } }>()
    let spawnMode: 'success' | 'uncertain' | 'rejected' | 'preclaim-failure' = 'success'
    let rejectedPath: string | undefined
    const spawnSession = mock(async (...args: Parameters<SyncEngine['spawnSession']>) => {
        const reservation = args[17]
        if (!reservation) throw new Error('Expected trusted reservation')
        if (spawnMode === 'preclaim-failure') throw new Error('Simulate stopping before durable claim')
        expect(reservation.claim()).toBe(true)
        if (spawnMode === 'uncertain') return { type: 'error' as const, message: 'lost spawn reply' }
        if (spawnMode === 'rejected' || args[1] === rejectedPath) {
            return { type: 'error' as const, message: 'not spawned', childStarted: false as const }
        }
        awaken(reservation.sessionId)
        return { type: 'success' as const, sessionId: reservation.sessionId }
    })
    const sendMessage = mock(async (sessionId: string, { localId, text }: Parameters<SyncEngine['sendMessage']>[1]) => {
        if (typeof localId !== 'string') throw new Error('Expected stable message identity')
        store.sessions.getOrCreateSession('task-session:' + sessionId, null, null, namespace, undefined, undefined, undefined, sessionId)
        store.messages.addMessage(sessionId, { role: 'user', content: { type: 'text', text } }, localId)
    })
    const engine = {
        getMachineByNamespace: (machineId: string, authorized: string) => machineId !== 'device' || authorized !== namespace ? undefined : ({
            active: true,
            metadata: {
                platform: 'linux', homeDir: '/fallback', workspaceRoots: ['/project'],
                capabilities: [MACHINE_CAPABILITIES.AgentAvailability],
            },
        }),
        getSessionByNamespace: (id: string) => liveSessions.get(id),
        spawnSession,
        sendMessage,
    } as unknown as SyncEngine
    const getTask = mock(async () => ({
        id: 'task', title: 'Fix a test', status: 'notStarted', body: null,
        checklist: [], importance: null, dueDateTime: null,
    }))
    const connector = {
        listLists: async () => [],
        listTasks: async () => ({ tasks: [], nextCursor: null }),
        getTask,
        completeTask: async () => {},
    }
    function makeApp(userNamespace = namespace) {
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => { c.set('namespace', userNamespace); await next() })
        app.route('/api/todo', createTodoRoutes(store, () => engine, { namespace, connector }))
        return (path: string, data: unknown, method = 'POST') => app.request(route + path, {
            method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
        })
    }
    function awaken(sessionId: string) {
        liveSessions.set(sessionId, { id: sessionId, metadata: { machineId: 'device', flavor: 'codex' }, active: true })
    }
    return {
        store, makeApp, awaken, spawnSession, sendMessage, getTask, planId: confirmed.id,
        mode: (mode: typeof spawnMode) => { spawnMode = mode },
        rejectPath: (path?: string) => { rejectedPath = path },
    }
}

describe('assigning a Todo to a device', () => {
    it('uses the first workspace and fixed fresh Codex ID for duplicate clicks', async () => {
        const f = fixture()
        try {
            const post = f.makeApp()
            const body = { machineId: 'device', requestId: randomUUID(), planId: f.planId }
            const responses = await Promise.all([post('/assign', body), post('/assign', body)])
            const [one, two] = await Promise.all(responses.map(assigned))
            expect(responses.map((response) => response.status)).toEqual([200, 200])
            expect(one.sessionId).toBe(two.sessionId)
            expect(f.spawnSession).toHaveBeenCalledTimes(1)
            expect(f.spawnSession.mock.calls[0]?.slice(0, 3)).toEqual(['device', '/project', 'codex'])
            expect(f.sendMessage).toHaveBeenCalledTimes(1)
            expect(f.sendMessage.mock.calls[0]?.[0]).toBe(one.sessionId)
            expect(f.sendMessage.mock.calls[0]?.[1].text).toContain('Fix the flaky test')
        } finally { f.store.close() }
    })

    it('resumes only delivery after an uncertain spawn when the reserved session registers', async () => {
        const f = fixture()
        try {
            const body = { machineId: 'device', requestId: randomUUID(), path: '/project/custom', planId: f.planId }
            f.mode('uncertain')
            const first = await f.makeApp()('/assign', body)
            expect(first.status).toBe(200)
            const pending = await assigned(first)
            expect(pending.phase).toBe('indeterminate')
            const restarted = f.makeApp()
            const retry = await restarted('/assign', body)
            expect((await assigned(retry)).sessionId).toBe(pending.sessionId)
            f.awaken(pending.sessionId)
            expect((await restarted('/assign', body)).status).toBe(200)
            expect(f.spawnSession).toHaveBeenCalledTimes(1)
            expect(f.sendMessage).toHaveBeenCalledTimes(1)
        } finally { f.store.close() }
    })

    it('retries a pre-dispatch interruption with the same session ID after recreating the router', async () => {
        const f = fixture()
        try {
            const body = { machineId: 'device', requestId: randomUUID(), planId: f.planId }
            f.mode('preclaim-failure')
            expect((await f.makeApp()('/assign', body)).status).toBe(503)
            const pending = f.store.todoAssignments.byTask(namespace, 'list', 'task')
            if (!pending) throw new Error('Missing assignment')
            expect(pending.spawnDispatchedAt).toBeNull()
            f.mode('success')
            const retry = await f.makeApp()('/retry', {})
            expect(retry.status).toBe(200)
            expect((await assigned(retry)).sessionId).toBe(pending.sessionId)
            expect(f.spawnSession.mock.calls.map((args) => args[17]?.sessionId)).toEqual([pending.sessionId, pending.sessionId])
            expect(f.sendMessage).toHaveBeenCalledTimes(1)
        } finally { f.store.close() }
    })

    it('does not deliver a stale retry when the assignment is released during the task lookup', async () => {
        const f = fixture()
        try {
            const body = { machineId: 'device', requestId: randomUUID(), planId: f.planId }
            const post = f.makeApp()
            f.mode('uncertain')
            const initial = await assigned(await post('/assign', body))
            f.awaken(initial.sessionId)
            let unblock!: () => void
            let reading!: () => void
            const blocked = new Promise<void>((resolve) => { unblock = resolve })
            const started = new Promise<void>((resolve) => { reading = resolve })
            const source = await f.getTask()
            f.getTask.mockImplementation(async () => {
                reading()
                await blocked
                return source
            })
            const retry = post('/assign', body)
            await started
            const latest = f.store.todoAssignments.byTask(namespace, 'list', 'task')
            if (!latest) throw new Error('Missing assignment')
            expect(f.store.todoAssignments.release(latest)).not.toBeNull()
            unblock()
            expect((await assigned(await retry)).phase).toBe('released')
            expect(f.spawnSession).toHaveBeenCalledTimes(1)
            expect(f.sendMessage).not.toHaveBeenCalled()
        } finally { f.store.close() }
    })

    it('rejects initial session targets, inactive or unowned devices and relative paths before reading a task', async () => {
        const f = fixture()
        try {
            const post = f.makeApp()
            const request = { requestId: randomUUID(), planId: f.planId }
            expect((await post('/assign', { sessionId: 'old-session', ...request })).status).toBe(400)
            expect((await post('/assign', { machineId: 'device', sessionId: 'old-session', ...request })).status).toBe(400)
            expect((await post('/assign', { machineId: 'unknown', ...request })).status).toBe(409)
            expect((await post('/assign', { machineId: 'device', path: 'relative', ...request })).status).toBe(409)
            expect((await f.makeApp('neighbor')('/assign', { machineId: 'device', ...request })).status).toBe(404)
            expect(f.getTask).not.toHaveBeenCalled()
            expect(f.spawnSession).not.toHaveBeenCalled()
        } finally { f.store.close() }
    })

    it('binds the exact confirmed plan and rejects reuse with another plan version', async () => {
        const f = fixture()
        try {
            const post = f.makeApp()
            const request = { machineId: 'device', requestId: randomUUID() }
            expect((await post('/assign', request)).status).toBe(400)
            expect((await post('/assign', { ...request, planId: randomUUID() })).status).toBe(409)
            const plan = { scope: 'Second revision scope', steps: 'Second revision steps', acceptance: 'Second revision acceptance' }
            const updated = await post('/planning/confirm', { revision: 1, plan })
            const revised = await updated.json() as { id: string }
            expect(updated.status).toBe(200)
            expect((await post('/assign', { ...request, planId: f.planId })).status).toBe(200)
            expect((await post('/assign', { ...request, planId: revised.id })).status).toBe(409)
            expect(f.sendMessage).toHaveBeenCalledTimes(1)
            const deliveredText = f.sendMessage.mock.calls[0]?.[1].text
            expect(deliveredText).toContain('Fix the flaky test')
            expect(deliveredText).not.toContain(plan.scope)
        } finally { f.store.close() }
    })

    it('reserves one execution per role and retries a failed collaborator independently', async () => {
        const f = fixture()
        try {
            const scope = todoWorkspaceScope(namespace)
            const developer = f.store.todoWorkspace.createRole(scope, { name: 'Developer', description: 'Implement the change' })!
            const reviewer = f.store.todoWorkspace.createRole(scope, { name: 'Reviewer', description: 'Review the change' })!
            const body = {
                machineId: 'device', requestId: randomUUID(), planId: f.planId, primaryRoleId: developer.id,
                collaborators: [{ roleId: reviewer.id, machineId: 'device', path: '/project/review' }],
            }
            const post = f.makeApp()
            f.rejectPath('/project/review')
            const responses = await Promise.all([post('/assign', body), post('/assign', body)])
            expect(responses.map(({ status }) => status)).toEqual([200, 200])
            expect(f.spawnSession).toHaveBeenCalledTimes(2)
            expect(f.sendMessage).toHaveBeenCalledTimes(1)
            expect(f.sendMessage.mock.calls[0]?.[1].text).toContain('Primary role: Developer')
            const filled = f.store.todoAssignments.listCurrentForTask(namespace, 'list', 'task')
            expect(filled.map(({ roleId }) => roleId)).toEqual([developer.id, reviewer.id])
            expect(filled[0].sessionId).not.toBe(filled[1].sessionId)
            const changed = await post('/assign', { ...body, collaborators: [] })
            expect(changed.status).toBe(409)
            f.rejectPath()
            const retry = await post('/participants/' + filled[1].id + '/retry', {})
            expect(retry.status).toBe(200)
            const detail = await post('', undefined, 'GET')
            const data = await detail.json() as { participants: { sessionId: string; role: { name: string }; primary: boolean }[] }
            expect(data.participants.map((item) => [item.role.name, item.primary, item.sessionId])).toEqual([
                ['Developer', true, filled[0].sessionId], ['Reviewer', false, filled[1].sessionId],
            ])
            expect(f.sendMessage).toHaveBeenCalledTimes(2)
            expect(f.sendMessage.mock.calls[1]?.[1].text).toContain('Collaborator role: Reviewer')
            expect(f.sendMessage.mock.calls[1]?.[1].text).toContain('Fix the flaky test')
        } finally { f.store.close() }
    })

    it('reads draft edits after router recreation and rejects stale edits', async () => {
        const f = fixture()
        try {
            const plan = { scope: 'New scope', steps: '', acceptance: '' }
            const update = await f.makeApp()('/planning', { revision: 1, plan }, 'PUT')
            expect(update.status).toBe(200)
            const fresh = await f.makeApp()('/planning', undefined, 'GET')
            expect(await fresh.json()).toMatchObject({ revision: 2, plan, confirmed: null, messages: [], pending: false, failed: false })
            const stale = await f.makeApp()('/planning', { revision: 1, plan }, 'PUT')
            expect(stale.status).toBe(409)
            expect((await f.makeApp()('/planning/confirm', { revision: 2, plan })).status).toBe(400)
            expect((await f.makeApp('neighbor')('/planning', undefined, 'GET')).status).toBe(404)
        } finally { f.store.close() }
    })
})

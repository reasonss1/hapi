import { describe, expect, it, mock } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { MACHINE_CAPABILITIES } from '@hapi/protocol'
import { emptyTodoPlan, type TodoPlanChatRequest, type TodoPlanningState } from '@hapi/protocol/todoPlanning'
import { Hono } from 'hono'
import { Store } from '../../store'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { createTodoRoutes } from './todo'

const namespace = 'owner'
const route = '/api/todo/lists/list/tasks/task/planning'
const plannerMachineId = 'authorized-machine-fixture'
const exactName = 'Approved planning device fixture'
const preview = ' Fixture Todo title\n\nFixture Todo notes\n '
const manualPlan = { ...emptyTodoPlan, scope: 'Locally edited draft only' }

function fixture() {
    const store = new Store(':memory:')
    const machines = [
        {
            id: plannerMachineId, active: true, metadata: {
                displayName: exactName, platform: 'linux', workspaceRoots: ['/planning-workspace'],
                capabilities: [MACHINE_CAPABILITIES.AgentAvailability],
            },
        },
        {
            id: 'other-device', active: true, metadata: {
                displayName: 'Another fixture device', platform: 'linux', workspaceRoots: ['/other-workspace'],
                capabilities: [MACHINE_CAPABILITIES.AgentAvailability],
            },
        },
    ]
    const sessions = new Map<string, {
        id: string; active: boolean; thinking: boolean; permissionMode: string; collaborationMode: string
        metadata: { machineId: string; flavor: string; conversationHistoryTurns: Record<string, string> }
    }>()
    const actions: string[] = []
    const spawnSession = mock(async (...args: Parameters<SyncEngine['spawnSession']>) => {
        const reservation = args[19]
        if (!reservation || !reservation.claim()) throw new Error('Expected reserved planning session')
        const sessionId = reservation.sessionId
        store.sessions.getOrCreateSession(sessionId, null, null, namespace, undefined, undefined, undefined, sessionId)
        sessions.set(sessionId, {
            id: sessionId, active: true, thinking: false, permissionMode: args[10] ?? '', collaborationMode: args[13] ?? '',
            metadata: { machineId: args[0], flavor: args[2] ?? '', conversationHistoryTurns: {} },
        })
        return { type: 'success' as const, sessionId }
    })
    const renameSession = mock(async (_id: string, _name: string, _lock: boolean) => { actions.push('name') })
    const sendMessage = mock(async (sessionId: string, message: Parameters<SyncEngine['sendMessage']>[1]) => {
        actions.push('send')
        if (!message.localId) throw new Error('Expected durable planning prompt reference')
        store.messages.addMessage(sessionId, { role: 'user', content: { type: 'text', text: message.text } }, message.localId)
    })
    const engine = {
        getMachinesByNamespace: (value: string) => value === namespace ? machines : [],
        getMachineByNamespace: (id: string, value: string) => value === namespace ? machines.find((machine) => machine.id === id) : undefined,
        getSessionByNamespace: (id: string, value: string) => value === namespace ? sessions.get(id) : undefined,
        spawnSession,
        renameSession,
        sendMessage,
    } as unknown as SyncEngine
    const getTask = mock(async () => { throw new Error('Planning must not access the remote To Do API') })
    const connector = {
        listLists: async () => [],
        listTasks: async () => ({ tasks: [], nextCursor: null }),
        getTask,
        completeTask: async () => {},
    }
    function makeApp(authorNamespace = namespace, deviceName: string | null = exactName) {
        const app = new Hono<WebAppEnv>()
        app.use('*', async (context, next) => { context.set('namespace', authorNamespace); await next() })
        const key = 'HAPI_TODO_PLANNING_DEVICE_NAME'
        const previous = process.env[key]
        try {
            if (deviceName === null) delete process.env[key]
            else process.env[key] = deviceName
            app.route('/api/todo', createTodoRoutes(store, () => engine, { namespace, connector }))
        } finally {
            if (previous === undefined) delete process.env[key]
            else process.env[key] = previous
        }
        return {
            get: () => app.request(route),
            chat: async (body: unknown) => app.request(route + '/chat', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
            }),
        }
    }
    function respond(call: number, turnId: string, rows: Record<string, unknown>[]) {
        const [sessionId, message] = sendMessage.mock.calls[call]!
        const localId = message.localId!
        sessions.get(sessionId)!.metadata.conversationHistoryTurns[localId] = turnId
        store.messages.markMessagesInvoked(sessionId, [localId], Date.now())
        for (const data of rows) {
            store.messages.addMessage(sessionId, { role: 'agent', content: { type: 'codex', data: { turn_id: turnId, ...data } } })
        }
    }
    return { store, machines, spawnSession, renameSession, sendMessage, getTask, makeApp, respond, actions }
}

function message(revision = 0, fields: Partial<TodoPlanChatRequest> = {}): TodoPlanChatRequest {
    return { revision, context: preview, plan: manualPlan, deviceName: exactName, text: 'Clarify the fixture task.', intent: 'clarify', requestId: randomUUID(), ...fields }
}

async function state(response: Response): Promise<TodoPlanningState> {
    expect(response.status).toBe(200)
    return await response.json() as TodoPlanningState
}

describe('Todo AI planning', () => {
    it('sends the exact preview only on explicit chat and in a dedicated read-only Plan session', async () => {
        const f = fixture()
        try {
            const app = f.makeApp()
            expect(await state(await app.get())).toMatchObject({ pending: false, messages: [], deviceName: exactName })
            expect(f.spawnSession).not.toHaveBeenCalled()
            const body = message()
            const duplicate = await Promise.all([app.chat(body).then(state), app.chat(body).then(state)])
            expect(duplicate.map((result) => result.pending)).toEqual([true, true])
            expect(f.spawnSession).toHaveBeenCalledTimes(1)
            expect(f.sendMessage).toHaveBeenCalledTimes(1)
            expect(f.getTask).not.toHaveBeenCalled()
            const spawnArgs = f.spawnSession.mock.calls[0]!
            expect(spawnArgs.slice(0, 3)).toEqual([plannerMachineId, '/planning-workspace', 'codex'])
            expect(spawnArgs[10]).toBe('read-only')
            expect(spawnArgs[13]).toBe('plan')
            expect(spawnArgs[16]).toBe(namespace)
            const [sessionId, request] = f.sendMessage.mock.calls[0]!
            expect(sessionId).toBe(spawnArgs[19]!.sessionId)
            expect(f.renameSession).toHaveBeenCalledWith(sessionId, 'Todo planning', true)
            expect(f.actions).toEqual(['name', 'send'])
            const context = JSON.parse(request.text.split('\n').at(-1)!)
            expect(context).toEqual({
                approvedTodoContext: preview, recentConversation: [], message: body.text, intent: body.intent,
            })
            expect(request.text).not.toContain(manualPlan.scope)
        } finally { f.store.close() }
    })

    it('keeps multi-turn clarification and the native proposed draft after reopening', async () => {
        const f = fixture()
        try {
            const first = message()
            await state(await f.makeApp().chat(first))
            f.respond(0, 'fixture-turn-1', [
                { type: 'message', message: 'Unrelated reply', turn_id: 'other-activity' },
                { type: 'turn_duration', flavor: 'codex', turn_id: 'other-activity' },
            ])
            expect((await state(await f.makeApp().get())).pending).toBe(true)
            f.respond(0, 'fixture-turn-1', [
                { type: 'message', phase: 'final_answer', message: '{"reply":"Which test should pass?","plan":null}' },
                { type: 'message', phase: 'commentary', message: 'Late progress' },
                { type: 'turn_duration', flavor: 'codex' },
            ])
            const clarified = await state(await f.makeApp().get())
            expect(clarified.messages).toEqual([
                { role: 'user', content: first.text }, { role: 'assistant', content: 'Which test should pass?' },
            ])
            const second = message(clarified.revision, { intent: 'draft', text: '' })
            await state(await f.makeApp().chat(second))
            expect(f.spawnSession).toHaveBeenCalledTimes(1)
            expect(f.sendMessage).toHaveBeenCalledTimes(2)
            expect(f.sendMessage.mock.calls[1]?.[0]).toBe(f.sendMessage.mock.calls[0]?.[0])
            f.respond(1, 'fixture-turn-2', [
                { type: 'tool-call', name: 'ExitPlanMode', input: { plan: '## Scope\nRetry flow\n## Steps\nReproduce it\n## Acceptance criteria\nRetry passes' } },
                { type: 'turn_duration', flavor: 'codex' },
            ])
            const draft = await state(await f.makeApp().get())
            expect(draft).toMatchObject({
                pending: false, failed: false, confirmed: null,
                plan: { scope: 'Retry flow', steps: 'Reproduce it', acceptance: 'Retry passes' },
                messages: clarified.messages,
            })
        } finally { f.store.close() }
    })

    it('fails closed for a duplicate name, offline target, spoofed device, or foreign namespace', async () => {
        const f = fixture()
        try {
            const app = f.makeApp()
            const body = message()
            expect((await app.chat({ ...body, machineId: 'other-device' })).status).toBe(400)
            const changed = await app.chat({ ...body, deviceName: 'Another fixture device' })
            expect(changed.status).toBe(409)
            expect(await changed.json()).toMatchObject({ code: 'todo_plan_device_changed' })
            expect((await f.makeApp('neighbor').chat(body)).status).toBe(404)
            const unconfigured = f.makeApp(namespace, null)
            expect((await state(await unconfigured.get())).deviceName).toBeNull()
            expect((await unconfigured.chat(body)).status).toBe(503)
            f.machines[1]!.metadata.displayName = exactName
            expect((await app.chat(body)).status).toBe(503)
            f.machines[1]!.metadata.displayName = 'Another fixture device'
            f.machines[0]!.active = false
            expect((await app.chat(body)).status).toBe(503)
            expect(f.spawnSession).not.toHaveBeenCalled()
            expect(f.sendMessage).not.toHaveBeenCalled()
        } finally { f.store.close() }
    })

    it('clears stale requests without rerouting or repeating a send', async () => {
        const f = fixture()
        try {
            f.store.todoPlans.startTurn([namespace, 'list', 'task'], 0, manualPlan, 'Previous request', {
                sessionId: 'unknown-session', machineId: plannerMachineId, localId: 'stale-prompt',
                startedAt: Date.now() - 6 * 60 * 1000,
            })
            const expired = await state(await f.makeApp().get())
            expect(expired).toMatchObject({ pending: false, failed: true, plan: manualPlan })
            expect(f.spawnSession).not.toHaveBeenCalled()
            expect(f.sendMessage).not.toHaveBeenCalled()
        } finally { f.store.close() }
    })
})

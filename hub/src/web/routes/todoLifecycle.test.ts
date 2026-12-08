import { describe, expect, it, mock } from 'bun:test'
import { Hono } from 'hono'
import { Store } from '../../store'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { createTodoRoutes } from './todo'

const namespace = 'owner'
const taskPath = '/api/todo/lists/list/tasks/task'
const sessionId = 'session'
const turnId = 'todo-turn'
const collaboratorSessionId = 'collaborator-session'

function fixture(options: { collaborator?: boolean; initialStatus?: string } = {}) {
    const store = new Store(':memory:')
    store.sessions.getOrCreateSession('todo', null, null, namespace, undefined, undefined, undefined, sessionId)
    const role = { id: 'primary-role', name: 'Primary', description: '' }
    const collaboratorRole = { id: 'collaborator-role', name: 'Review', description: '' }
    const reserved = store.todoAssignments.reserve({
        namespace, listId: 'list', taskId: 'task', sessionId, requestId: 'request', text: 'Do the task',
        role: options.collaborator ? role : undefined,
    }, options.collaborator ? [{
        namespace, listId: 'list', taskId: 'task', sessionId: collaboratorSessionId, requestId: 'collaborator-request',
        text: 'Collaborate on the task', role: collaboratorRole,
    }] : [])
    if (reserved.status !== 'ok') throw new Error(reserved.status)
    const { localId } = reserved.assignment
    const [, collaborator] = store.todoAssignments.listCurrentForTask(namespace, 'list', 'task')
    function addUserMessage(id: string, target = sessionId) {
        return store.messages.addMessage(target, { role: 'user', content: { type: 'text', text: id } }, id)
    }
    addUserMessage(localId)
    if (collaborator) {
        store.sessions.getOrCreateSession('todo-collaborator', null, null, namespace, undefined, undefined, undefined, collaboratorSessionId)
        addUserMessage(collaborator.localId, collaboratorSessionId)
    }
    const effects: string[] = []
    const cancelQueuedMessage = mock(async (id: string, messageId: string) => {
        effects.push('cancel')
        return store.messages.cancelQueuedMessage(id, messageId)
    })
    const abortCodexTurn = mock(async (_id: string, _messageId: string, _turnId?: string) => {
        effects.push('abort')
        return true
    })
    const engine = {
        getSessionByNamespace: (id: string) => ({
            active: true, thinking: false,
            metadata: { conversationHistoryTurns: id === collaboratorSessionId && collaborator
                ? { [collaborator.localId]: 'collaborator-turn' } : { [localId]: turnId } },
        }),
        cancelQueuedMessage,
        abortCodexTurn,
    } as unknown as SyncEngine
    let status = options.initialStatus ?? 'notStarted'
    const completeTask = mock(async () => {
        effects.push('sync')
        status = 'completed'
    })
    const connector = {
        listLists: async () => [],
        listTasks: async () => ({ tasks: [], nextCursor: null }),
        getTask: async () => ({
            id: 'task', title: 'Do the task', status, body: null, checklist: [], dueDateTime: null, importance: null,
        }),
        completeTask,
    }
    const app = new Hono<WebAppEnv>()
    app.use('*', async (context, next) => { context.set('namespace', namespace); await next() })
    app.route('/api/todo', createTodoRoutes(store, () => engine, { namespace, connector }))
    const addAgentMessage = (data: Record<string, unknown>, target = sessionId) => store.messages.addMessage(target, {
        role: 'agent', content: { type: 'codex', data: { turn_id: turnId, ...data } },
    })
    return {
        store, assignment: reserved.assignment, collaborator, effects, cancelQueuedMessage, abortCodexTurn, completeTask,
        addAgentMessage, addUserMessage, localId,
        invoke: (record = reserved.assignment) => store.messages.markMessagesInvoked(record.sessionId, [record.localId], Date.now()),
        get: () => app.request(taskPath),
        complete: () => app.request(taskPath + '/complete', { method: 'POST' }),
        release: () => app.request(taskPath + '/release', { method: 'POST' }),
    }
}

describe('Todo execution lifecycle', () => {
    it('links the last reply from its own successful turn and preserves it across later reads', async () => {
        const f = fixture()
        try {
            f.invoke()
            f.addAgentMessage({ type: 'message', message: 'Still working' })
            f.addAgentMessage({ type: 'turn_duration', flavor: 'codex', turn_id: 'unrelated-turn' })
            f.addAgentMessage({ type: 'task_failed' })
            expect(await (await f.get()).json()).toMatchObject({ task: { assignment: { phase: 'assigned', result: null } } })

            const reply = f.addAgentMessage({ type: 'message', message: 'The final result', phase: 'final_answer' })
            f.addAgentMessage({ type: 'message', message: 'Late progress text', phase: 'commentary' })
            f.addAgentMessage({ type: 'turn_duration', flavor: 'codex' })
            for (let index = 0; index < 201; index++) {
                f.addAgentMessage({ type: 'message', message: 'Unrelated update', turn_id: 'unrelated-turn' })
            }
            expect(await (await f.get()).json()).toMatchObject({
                task: { status: 'notStarted', assignment: { phase: 'ready', result: 'The final result', resultMessageId: reply.id } },
            })
            expect(f.store.todoAssignments.byTask(namespace, 'list', 'task')?.resultMessageId).toBe(reply.id)
            expect((await f.complete()).status).toBe(200)
            expect(f.abortCodexTurn).not.toHaveBeenCalled()
            expect(f.effects).toEqual(['sync'])
        } finally { f.store.close() }
    })

    it('cancels just the queued Todo message before syncing completion', async () => {
        const f = fixture()
        try {
            f.addUserMessage('other-prompt')
            expect((await f.complete()).status).toBe(200)
            expect(f.cancelQueuedMessage).toHaveBeenCalledWith(sessionId, f.localId)
            expect(f.abortCodexTurn).not.toHaveBeenCalled()
            expect(f.store.messages.lookupQueuedMessage(sessionId, 'other-prompt').status).toBe('queued')
            expect(f.effects).toEqual(['cancel', 'sync'])
            expect((await f.complete()).status).toBe(200)
            expect(f.completeTask).toHaveBeenCalledTimes(1)
        } finally { f.store.close() }
    })

    it('scopes the interrupt by local ID and turn, and ignores a late successful reply', async () => {
        const f = fixture()
        try {
            f.invoke()
            f.addUserMessage('other-prompt')
            expect((await f.complete()).status).toBe(200)
            expect(f.abortCodexTurn).toHaveBeenCalledWith(sessionId, f.localId, turnId)
            expect(f.cancelQueuedMessage).not.toHaveBeenCalled()
            expect(f.effects).toEqual(['abort', 'sync'])

            f.addAgentMessage({ type: 'message', message: 'Late reply' })
            f.addAgentMessage({ type: 'turn_duration', flavor: 'codex' })
            expect(await (await f.get()).json()).toMatchObject({
                task: { status: 'completed', assignment: { phase: 'completed', result: null } },
            })
            expect(f.store.messages.lookupQueuedMessage(sessionId, 'other-prompt').status).toBe('queued')
        } finally { f.store.close() }
    })

    it('lets the user retry manual completion when the scoped interrupt was inconclusive', async () => {
        const f = fixture()
        try {
            f.invoke()
            f.abortCodexTurn.mockResolvedValueOnce(false)
            const rejected = await f.complete()
            expect(rejected.status).toBe(409)
            expect(await rejected.json()).toMatchObject({ code: 'todo_stop_unconfirmed' })
            expect(f.completeTask).not.toHaveBeenCalled()
            expect((await f.complete()).status).toBe(200)
            expect(f.completeTask).toHaveBeenCalledTimes(1)
        } finally { f.store.close() }
    })

    it('retries a failed Microsoft sync without cancelling the same queued delivery twice', async () => {
        const f = fixture()
        try {
            f.completeTask.mockRejectedValueOnce(new Error('Temporary provider failure'))
            expect((await f.complete()).status).toBe(503)
            expect(f.store.todoAssignments.byTask(namespace, 'list', 'task')?.completedAt).toBeNull()
            expect((await f.complete()).status).toBe(200)
            expect(f.cancelQueuedMessage).toHaveBeenCalledTimes(1)
            expect(f.completeTask).toHaveBeenCalledTimes(2)
        } finally { f.store.close() }
    })

    it('waits for every participant to stop before completing the group and syncing once', async () => {
        const f = fixture({ collaborator: true })
        try {
            f.invoke()
            f.addUserMessage('keep-me', collaboratorSessionId)
            const abortStarted = Promise.withResolvers<void>()
            const abortFinished = Promise.withResolvers<boolean>()
            f.abortCodexTurn.mockImplementationOnce(async () => {
                abortStarted.resolve()
                return await abortFinished.promise
            })
            const completion = f.complete()
            await abortStarted.promise
            expect((await f.complete()).status).toBe(409)
            expect(f.completeTask).not.toHaveBeenCalled()
            expect(f.store.todoAssignments.listCurrentForTask(namespace, 'list', 'task').every((row) => row.completedAt === null)).toBe(true)
            abortFinished.resolve(true)
            expect((await completion).status).toBe(200)
            expect(f.abortCodexTurn).toHaveBeenCalledWith(sessionId, f.localId, turnId)
            expect(f.cancelQueuedMessage).toHaveBeenCalledWith(collaboratorSessionId, f.collaborator.localId)
            expect(f.store.messages.lookupQueuedMessage(collaboratorSessionId, 'keep-me').status).toBe('queued')
            expect(f.completeTask).toHaveBeenCalledTimes(1)
            expect(f.store.todoAssignments.listCurrentForTask(namespace, 'list', 'task').every((row) => row.completedAt !== null)).toBe(true)
        } finally { f.store.close() }
    })

    it('preserves a completed collaborator result when finishing another participant manually', async () => {
        const f = fixture({ collaborator: true })
        try {
            f.invoke(f.collaborator)
            const reply = f.addAgentMessage({ turn_id: 'collaborator-turn', type: 'message', message: 'Review complete' }, collaboratorSessionId)
            f.addAgentMessage({ turn_id: 'collaborator-turn', type: 'turn_duration', flavor: 'codex' }, collaboratorSessionId)
            expect((await f.complete()).status).toBe(200)
            expect(f.cancelQueuedMessage).toHaveBeenCalledTimes(1)
            expect(f.abortCodexTurn).not.toHaveBeenCalled()
            const response = await (await f.get()).json()
            expect(response).toMatchObject({ participants: [
                { phase: 'completed', resultMessageId: null },
                { phase: 'completed', resultMessageId: reply.id, result: 'Review complete' },
            ] })
        } finally { f.store.close() }
    })

    it('releases all participants only after confirming their scoped stops', async () => {
        const f = fixture({ collaborator: true, initialStatus: 'completed' })
        try {
            f.invoke()
            f.abortCodexTurn.mockResolvedValueOnce(false)
            expect((await f.release()).status).toBe(409)
            expect(f.store.todoAssignments.listCurrentForTask(namespace, 'list', 'task').every((row) => row.releasedAt === null)).toBe(true)
            expect((await f.release()).status).toBe(200)
            expect(f.cancelQueuedMessage).toHaveBeenCalledWith(collaboratorSessionId, f.collaborator.localId)
            expect(f.completeTask).not.toHaveBeenCalled()
            expect(f.store.todoAssignments.listCurrentForTask(namespace, 'list', 'task').every((row) => row.releasedAt !== null)).toBe(true)
        } finally { f.store.close() }
    })
})

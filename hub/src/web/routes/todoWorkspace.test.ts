import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { Store } from '../../store'
import type { TodoKeyResult, TodoObjective, TodoRole } from '../../store/todoWorkspace'
import type { WebAppEnv } from '../middleware/auth'
import { TodoMcpError, type TodoSourceTask } from '../todoMcp'
import { createTodoRoutes } from './todo'

type Okr = ReturnType<Store['todoWorkspace']['okr']>
const root = '/api/todo'
const workspace = root + '/workspace'
const roles = workspace + '/roles'
const okr = workspace + '/okr'
const objectives = okr + '/objectives'
const taskRoute = (list: string, task: string) => root + '/lists/' + list + '/tasks/' + task + '/okr'

function task(id: string, title: string, status = 'notStarted'): TodoSourceTask {
    return { id, title, status, body: null, dueDateTime: null, importance: null, checklist: [] }
}

function fakeConnector() {
    const lists = [{ id: 'work', displayName: 'Work' }, { id: 'home', displayName: 'Home' }]
    const work = task('same', 'Work task')
    const home = task('same', 'Home task', 'completed')
    const calls: { listId: string; taskId: string; fresh?: boolean }[] = []
    const synced = new Map([['work', [work]], ['home', [home]]])
    return {
        calls,
        synced,
        listLists: async () => lists,
        listTasks: async (listId: string) => ({ tasks: synced.get(listId) ?? [], nextCursor: null }),
        getTask: async (listId: string, taskId: string, options?: { fresh?: boolean }) => {
            calls.push({ listId, taskId, fresh: options?.fresh })
            const found = synced.get(listId)?.find(({ id }) => id === taskId)
            if (!found) throw new TodoMcpError('todo_missing')
            return found
        },
        completeTask: async () => {},
    }
}

function appFor(store: Store, connector: ReturnType<typeof fakeConnector>, namespace = 'owner', accountKey?: string) {
    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', c.req.header('X-Test-Namespace') ?? namespace)
        c.set('userId', 1)
        await next()
    })
    return app.route(root, createTodoRoutes(store, () => null, { connector, namespace, accountKey }))
}

const json = (method: string, body: object) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

async function createObjective(app: ReturnType<typeof appFor>, title: string): Promise<TodoObjective> {
    const response = await app.request(objectives, json('POST', { title }))
    expect(response.status).toBe(201)
    return (await response.json() as { objective: TodoObjective }).objective
}

async function createKeyResult(app: ReturnType<typeof appFor>, objectiveId: string, title: string): Promise<TodoKeyResult> {
    const response = await app.request(objectives + '/' + objectiveId + '/key-results', json('POST', { title }))
    expect(response.status).toBe(201)
    return (await response.json() as { keyResult: TodoKeyResult }).keyResult
}

describe('Todo workspace roles and OKR', () => {
    it('persists roles and objectives by account and namespace across a Hub reopen', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-todo-workspace-'))
        const path = join(dir, 'hub.db')
        let store = new Store(path)
        try {
            const connector = fakeConnector()
            const owner = appFor(store, connector)
            const response = await owner.request(roles, json('POST', { name: ' Reviewer ', description: ' Check the result ' }))
            expect(response.status).toBe(201)
            const { role } = await response.json() as { role: TodoRole }
            expect(role).toMatchObject({ name: 'Reviewer', description: 'Check the result' })
            expect((await owner.request(roles, json('POST', { name: 'reviewer' }))).status).toBe(409)
            const objective = await createObjective(owner, 'Ship the next release')
            const kr = await createKeyResult(owner, objective.id, 'Complete release prep')
            expect((await owner.request(taskRoute('work', 'same'), json('PUT', { keyResultId: kr.id }))).status).toBe(200)

            const competing = [
                appFor(store, connector, 'owner', 'another-account'),
                appFor(store, connector, 'another-namespace'),
            ]
            for (const app of competing) {
                expect(await (await app.request(roles)).json()).toEqual({ roles: [] })
                expect(await (await app.request(okr)).json()).toEqual({ objectives: [], keyResults: [], links: [] })
                expect((await app.request(objectives + '/' + objective.id, json('PATCH', { title: 'Wrong account' }))).status).toBe(404)
                expect((await app.request(taskRoute('work', 'same'), json('PUT', { keyResultId: kr.id }))).status).toBe(404)
            }
            expect((await owner.request(okr, { headers: { 'X-Test-Namespace': 'outsider' } })).status).toBe(404)
            store.close()
            store = new Store(path)
            const reopened = appFor(store, connector)
            expect(await (await reopened.request(roles)).json()).toEqual({ roles: [role] })
            const data = await (await reopened.request(okr)).json() as Okr
            expect(data.objectives).toEqual([objective])
            expect(data.keyResults).toEqual([kr])
            expect(data.links).toEqual([{
                listId: 'work', taskId: 'same', keyResultId: kr.id, title: 'Work task', status: 'notStarted',
            }])
        } finally {
            store.close()
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('groups tasks from different lists under a KR, uses the synchronized status, and supports relinking and unlinking', async () => {
        const store = new Store(':memory:')
        try {
            const connector = fakeConnector()
            const app = appFor(store, connector, 'owner', 'account')
            const objective = await createObjective(app, 'Improve Pi integration')
            const first = await createKeyResult(app, objective.id, 'First milestone')
            const second = await createKeyResult(app, objective.id, 'Second milestone')
            const readOkr = async () => await (await app.request(okr)).json() as Okr
            const link = (listId: string, taskId: string, keyResultId: string | null) =>
                app.request(taskRoute(listId, taskId), json('PUT', { keyResultId }))

            expect((await link('work', 'malformed%20id', first.id)).status).toBe(400)
            expect((await link('work', 'same', 'invalid-kr')).status).toBe(400)
            expect((await link('work', 'missing', first.id)).status).toBe(404)
            expect((await link('work', 'same', first.id)).status).toBe(200)
            expect((await link('home', 'same', first.id)).status).toBe(200)
            expect(connector.calls).toEqual([
                { listId: 'work', taskId: 'missing', fresh: true },
                { listId: 'work', taskId: 'same', fresh: true },
                { listId: 'home', taskId: 'same', fresh: true },
            ])
            const linked = (await readOkr()).links
            expect(linked.map(({ keyResultId }) => keyResultId)).toEqual([first.id, first.id])
            expect(linked.filter(({ status }) => status === 'completed')).toHaveLength(1)

            connector.synced.set('work', [task('same', 'Renamed work task', 'completed')])
            connector.synced.set('home', [])
            expect((await app.request(root + '/overview/sync', { method: 'POST' })).status).toBe(200)
            const synced = (await readOkr()).links
            expect(synced).toEqual([
                { listId: 'home', taskId: 'same', keyResultId: first.id, title: 'Home task', status: 'completed' },
                { listId: 'work', taskId: 'same', keyResultId: first.id, title: 'Renamed work task', status: 'completed' },
            ])
            connector.synced.set('work', [])
            expect((await app.request(root + '/overview/sync', { method: 'POST' })).status).toBe(200)
            expect((await readOkr()).links).toEqual(synced)
            connector.synced.set('work', [task('same', 'Renamed work task', 'completed')])
            expect((await link('work', 'same', second.id)).status).toBe(200)
            const rerouted = (await readOkr()).links
            expect(rerouted.map(({ keyResultId }) => keyResultId).sort()).toEqual([first.id, second.id].sort())
            const providerCalls = connector.calls.length
            expect((await link('home', 'same', null)).status).toBe(200)
            expect(connector.calls).toHaveLength(providerCalls)
            expect((await readOkr()).links.map(({ listId, keyResultId }) => ({ listId, keyResultId })))
                .toEqual([{ listId: 'work', keyResultId: second.id }])
        } finally {
            store.close()
        }
    })
})

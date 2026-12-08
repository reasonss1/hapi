import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { Store } from '../../store'
import type { TodoListGroup, TodoSnapshot } from '../../store/todoOverview'
import type { WebAppEnv } from '../middleware/auth'
import type { TodoSourceTask } from '../todoMcp'
import { createTodoRoutes } from './todo'

const task = (id: string, status = 'notStarted'): TodoSourceTask => ({
    id, title: id, status, body: null, dueDateTime: null, importance: null, checklist: [],
})

function fakeConnector() {
    let failSecondPage = false
    const pages: string[] = []
    return {
        pages,
        fail: () => { failSecondPage = true },
        listLists: async () => [{ id: 'work', displayName: 'Work' }, { id: 'home', displayName: 'Home' }],
        listTasks: async (listId: string, cursor?: string) => {
            pages.push(listId + ':' + (cursor ?? 'start'))
            if (listId === 'home') return { tasks: [task('same')], nextCursor: null }
            if (!cursor) return { tasks: [task('same')], nextCursor: 'skip:30' }
            if (failSecondPage) throw new Error('second page unavailable')
            return { tasks: [task('last'), task('same', 'completed')], nextCursor: null }
        },
        getTask: async (_listId: string, taskId: string) => task(taskId),
        completeTask: async () => {},
    }
}

function makeApp(store: Store, connector: ReturnType<typeof fakeConnector>, accountKey = 'account') {
    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', c.req.header('X-Test-Namespace') ?? 'namespace')
        c.set('userId', 1)
        await next()
    })
    app.route('/api/todo', createTodoRoutes(store, () => null, { connector, accountKey, namespace: 'namespace' }))
    return app
}

const overviewUrl = '/api/todo/overview'
const syncUrl = overviewUrl + '/sync'
const groupsUrl = overviewUrl + '/groups'
const json = (method: string, body: object) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

describe('Todo overview', () => {
    it('coalesces concurrent syncs, follows every page, and retains the last full snapshot after a failure and restart', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-todo-overview-'))
        const path = join(dir, 'hub.db')
        let store = new Store(path)
        try {
            const connector = fakeConnector()
            let app = makeApp(store, connector)
            expect(await (await app.request(overviewUrl)).json()).toEqual({ snapshot: null })
            const [first, second] = await Promise.all([
                app.request(syncUrl, { method: 'POST' }),
                app.request(syncUrl, { method: 'POST' }),
            ])
            expect(first.status).toBe(200)
            expect(second.status).toBe(200)
            const result = await first.json() as { snapshot: TodoSnapshot }
            expect(await second.json()).toEqual(result)
            expect(connector.pages).toEqual(['work:start', 'home:start', 'work:skip:30'])
            expect(result.snapshot.tasks.work).toEqual([task('same', 'completed'), task('last')])
            expect(result.snapshot.tasks.home).toEqual([task('same')])
            connector.fail()
            expect((await app.request(syncUrl, { method: 'POST' })).status).toBe(503)
            store.close()
            store = new Store(path)
            app = makeApp(store, connector)
            expect(await (await app.request(overviewUrl)).json()).toEqual(result)
            expect(await (await makeApp(store, connector, 'other-account').request(overviewUrl)).json()).toEqual({ snapshot: null })
            expect((await app.request(overviewUrl, { headers: { 'X-Test-Namespace': 'other-namespace' } })).status).toBe(404)
        } finally {
            store.close()
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('persists groups, supports moving lists between groups, and keeps lists visible after deleting their group', async () => {
        const store = new Store(':memory:')
        try {
            const connector = fakeConnector()
            const app = makeApp(store, connector)
            expect((await app.request(syncUrl, { method: 'POST' })).status).toBe(200)
            const first = await (await app.request(groupsUrl, json('POST', { name: 'Projects' }))).json() as { groups: TodoListGroup[] }
            const second = await (await app.request(groupsUrl, json('POST', { name: 'Personal' }))).json() as { groups: TodoListGroup[] }
            const a = first.groups[0].id
            const b = second.groups[1].id
            const renamed = await app.request(groupsUrl + '/' + a, json('PATCH', { name: 'Work plans' }))
            expect(renamed.status).toBe(200)
            expect((await app.request(groupsUrl + '/lists/work', json('PUT', { groupId: a }))).status).toBe(200)
            const moved = await app.request(groupsUrl + '/lists/work', json('PUT', { groupId: b }))
            expect(moved.status).toBe(200)
            expect(await moved.json()).toEqual({ groups: [
                { id: a, name: 'Work plans', listIds: [] },
                { id: b, name: 'Personal', listIds: ['work'] },
            ] })
            expect(await (await makeApp(store, connector, 'other-account').request(groupsUrl)).json()).toEqual({ groups: [] })
            expect((await app.request(groupsUrl + '/' + b, { method: 'DELETE' })).status).toBe(200)
            const overview = await (await app.request(overviewUrl)).json() as { snapshot: TodoSnapshot }
            expect(overview.snapshot.lists).toHaveLength(2)
            expect(await (await app.request(groupsUrl)).json()).toEqual({ groups: [{ id: a, name: 'Work plans', listIds: [] }] })
        } finally {
            store.close()
        }
    })
})

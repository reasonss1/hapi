import type { Hono } from 'hono'
import { z } from 'zod'
import type { TodoOverviewStore, TodoSnapshot } from '../../store/todoOverview'
import type { WebAppEnv } from '../middleware/auth'
import { TodoMcpError, type TodoMcp, type TodoSourceTask } from '../todoMcp'

type Connector = Pick<TodoMcp, 'listLists' | 'listTasks'>
const groupName = z.object({ name: z.string().trim().min(1).max(100) }).strict()
const listGroup = z.object({ groupId: z.string().uuid().nullable() }).strict()

async function readList(connector: Connector, listId: string): Promise<TodoSourceTask[]> {
    const tasks = new Map<string, TodoSourceTask>()
    const seen = new Set<string>()
    let cursor: string | undefined
    do {
        const page = await connector.listTasks(listId, cursor, { fresh: true })
        for (const task of page.tasks) tasks.set(task.id, task)
        cursor = page.nextCursor ?? undefined
        if (cursor && seen.has(cursor)) throw new TodoMcpError('todo_unavailable')
        if (cursor) seen.add(cursor)
    } while (cursor)
    return [...tasks.values()]
}

export function registerTodoOverviewRoutes(
    app: Hono<WebAppEnv>,
    store: TodoOverviewStore,
    namespace: string,
    connector: Connector,
    accountKey: string
) {
    let inFlight: Promise<TodoSnapshot> | undefined
    let revision = 0
    const getSnapshot = () => store.getSnapshot(namespace, accountKey)
    const getGroups = () => store.listGroups(namespace, accountKey)

    async function collectSnapshot(): Promise<TodoSnapshot> {
        const lists = [...new Map((await connector.listLists({ fresh: true })).map((list) => [list.id, list])).values()]
        const entries: Array<[string, TodoSourceTask[]]> = []
        for (let index = 0; index < lists.length; index += 4) {
            const batch = await Promise.allSettled(lists.slice(index, index + 4)
                .map(async ({ id }) => [id, await readList(connector, id)] as const))
            for (const result of batch) {
                if (result.status === 'rejected') throw result.reason
                const [id, tasks] = result.value
                entries.push([id, tasks])
            }
        }
        return { lists, tasks: Object.fromEntries(entries), syncedAt: Date.now() }
    }

    async function syncSnapshot() {
        let snapshot: TodoSnapshot
        let readRevision: number
        do {
            readRevision = revision
            snapshot = await collectSnapshot()
        } while (readRevision !== revision)
        store.saveSnapshot(namespace, accountKey, snapshot)
        return snapshot
    }

    app.get('/overview', (c) => c.json({ snapshot: getSnapshot() }))
    app.post('/overview/sync', async (c) => {
        inFlight ??= syncSnapshot().finally(() => { inFlight = undefined })
        return c.json({ snapshot: await inFlight })
    })
    app.get('/overview/groups', (c) => c.json({ groups: getGroups() }))
    app.post('/overview/groups', async (c) => {
        const body = groupName.safeParse(await c.req.json().catch(() => null))
        if (!body.success) return c.json({ error: 'Invalid group name' }, 400)
        store.createGroup(namespace, accountKey, body.data.name)
        return c.json({ groups: getGroups() }, 201)
    })
    app.patch('/overview/groups/:groupId', async (c) => {
        const body = groupName.safeParse(await c.req.json().catch(() => null))
        if (!body.success) return c.json({ error: 'Invalid group name' }, 400)
        if (!store.renameGroup(namespace, accountKey, c.req.param('groupId'), body.data.name)) {
            return c.json({ error: 'Group not found' }, 404)
        }
        return c.json({ groups: getGroups() })
    })
    app.delete('/overview/groups/:groupId', (c) => {
        if (!store.deleteGroup(namespace, accountKey, c.req.param('groupId'))) return c.json({ error: 'Group not found' }, 404)
        return c.json({ groups: getGroups() })
    })
    app.put('/overview/groups/lists/:listId', async (c) => {
        const body = listGroup.safeParse(await c.req.json().catch(() => null))
        if (!body.success) return c.json({ error: 'Invalid group' }, 400)
        const listId = c.req.param('listId')
        if (!getSnapshot()?.lists.some((list) => list.id === listId)) return c.json({ error: 'List not found' }, 404)
        if (!store.moveList(namespace, accountKey, listId, body.data.groupId)) return c.json({ error: 'Group not found' }, 404)
        return c.json({ groups: getGroups() })
    })

    return (listId: string, taskId: string) => {
        revision += 1
        store.markTaskCompleted(namespace, accountKey, listId, taskId)
    }
}

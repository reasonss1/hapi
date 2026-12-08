import type { Hono } from 'hono'
import { z } from 'zod'
import type { Store } from '../../store'
import { todoWorkspaceScope } from '../../store/todoWorkspace'
import type { WebAppEnv } from '../middleware/auth'
import type { TodoMcp } from '../todoMcp'

const title = z.string().trim().min(1).max(200)
const id = z.string().uuid()
const titleBody = z.object({ title }).strict()
const roleBody = z.object({
    name: z.string().trim().min(1).max(80),
    description: z.string().trim().max(1200).default(''),
}).strict()
const linkBody = z.object({ keyResultId: id.nullable() }).strict()

export function registerTodoWorkspaceRoutes(app: Hono<WebAppEnv>, taskRoute: '/lists/:listId/tasks/:taskId', options: {
    store: Store
    namespace: string
    accountKey?: string
    connector: Pick<TodoMcp, 'getTask'>
}) {
    const { store, namespace, accountKey = 'default', connector } = options
    const workspace = store.todoWorkspace
    const scope = todoWorkspaceScope(namespace, accountKey)

    app.get('/workspace/roles', (c) => c.json({ roles: workspace.roles(scope) }))
    app.post('/workspace/roles', async (c) => {
        const body = roleBody.safeParse(await c.req.json().catch(() => null))
        if (!body.success) return c.json({ error: 'Invalid role' }, 400)
        const role = workspace.createRole(scope, body.data)
        return role ? c.json({ role }, 201) : c.json({ error: 'Role already exists', code: 'todo_duplicate_role' }, 409)
    })

    app.get('/workspace/okr', (c) => {
        const data = workspace.okr(scope)
        const snapshot = store.todoOverview.getSnapshot(namespace, accountKey)
        const tasks = new Map(Object.entries(snapshot?.tasks ?? {}).map(([listId, tasks]) => [
            listId, new Map(tasks.map((task) => [task.id, task])),
        ]))
        return c.json({
            ...data,
            links: data.links.map((link) => {
                const task = tasks.get(link.listId)?.get(link.taskId)
                return task ? { ...link, title: task.title, status: task.status } : link
            }),
        })
    })
    app.post('/workspace/okr/objectives', async (c) => {
        const body = titleBody.safeParse(await c.req.json().catch(() => null))
        return body.success
            ? c.json({ objective: workspace.createObjective(scope, body.data.title) }, 201)
            : c.json({ error: 'Invalid objective' }, 400)
    })
    app.patch('/workspace/okr/objectives/:id', async (c) => {
        const objectiveId = id.safeParse(c.req.param('id'))
        const body = titleBody.safeParse(await c.req.json().catch(() => null))
        if (!objectiveId.success || !body.success) return c.json({ error: 'Invalid objective' }, 400)
        if (!workspace.renameObjective(scope, objectiveId.data, body.data.title)) return c.json({ error: 'Objective unavailable' }, 404)
        return c.json({ ok: true })
    })
    app.post('/workspace/okr/objectives/:id/key-results', async (c) => {
        const objectiveId = id.safeParse(c.req.param('id'))
        const body = titleBody.safeParse(await c.req.json().catch(() => null))
        if (!objectiveId.success || !body.success) return c.json({ error: 'Invalid key result' }, 400)
        const keyResult = workspace.createKeyResult(scope, objectiveId.data, body.data.title)
        return keyResult ? c.json({ keyResult }, 201) : c.json({ error: 'Objective unavailable' }, 404)
    })
    app.patch('/workspace/okr/key-results/:id', async (c) => {
        const keyResultId = id.safeParse(c.req.param('id'))
        const body = titleBody.safeParse(await c.req.json().catch(() => null))
        if (!keyResultId.success || !body.success) return c.json({ error: 'Invalid key result' }, 400)
        if (!workspace.renameKeyResult(scope, keyResultId.data, body.data.title)) return c.json({ error: 'Key result unavailable' }, 404)
        return c.json({ ok: true })
    })
    app.put(`${taskRoute}/okr`, async (c) => {
        const { listId, taskId } = c.req.param()
        const body = linkBody.safeParse(await c.req.json().catch(() => null))
        if (!body.success) return c.json({ error: 'Invalid key result' }, 400)
        const { keyResultId } = body.data
        if (keyResultId === null) {
            workspace.unlinkTask(scope, listId, taskId)
        } else {
            const task = await connector.getTask(listId, taskId, { fresh: true })
            if (!workspace.linkTask(scope, { listId, taskId, keyResultId, title: task.title, status: task.status })) {
                return c.json({ error: 'Key result unavailable' }, 404)
            }
        }
        return c.json({ ok: true })
    })
}

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { isAbsolute } from 'node:path'
import { z } from 'zod'

const id = z.string().min(1).max(512).regex(/^[A-Za-z0-9_=+.-]+$/)
const task = z.object({
    id,
    title: z.string(),
    status: z.string(),
    body: z.object({ contentType: z.string().optional(), content: z.string().nullish() }).nullish(),
    dueDateTime: z.object({ dateTime: z.string(), timeZone: z.string() }).nullish(),
    importance: z.string().nullish(),
    checklistItems: z.array(z.object({ id, displayName: z.string(), isChecked: z.boolean().nullish() })).nullish(),
})
const list = z.object({ id, displayName: z.string() })
const collections = <T extends z.ZodType>(item: T) => z.object({
    value: z.array(item),
    '@odata.nextLink': z.string().optional(),
})

export class TodoMcpError extends Error {
    constructor(readonly code: 'todo_unavailable' | 'todo_missing' | 'todo_unauthorized') {
        super(code)
    }
}

function parseResult(result: Awaited<ReturnType<Client['callTool']>>) {
    let value: unknown = result.structuredContent
    const content = Array.isArray(result.content) ? result.content as Array<{ type: string; text?: string }> : []
    const raw = content.find((part) => part.type === 'text')?.text
    if (value === undefined && raw && raw.length < 2 * 1024 * 1024) {
        try { value = JSON.parse(raw) } catch { /* The provider can return a plain error. */ }
    }
    const error = value && typeof value === 'object' && 'error' in value ? value.error : null
    const status = Number(result._meta?.http_status)
    if (result.isError || error || status >= 400) {
        const hint = [raw, error && JSON.stringify(error)].join(' ')
        if (status === 404 || /ErrorItemNotFound|ResourceNotFound|HTTP (?:Error: )?404|\bitemNotFound\b/i.test(hint)) throw new TodoMcpError('todo_missing')
        if (status === 401 || /interaction_required|invalid_grant|not logged in|not authenticated|no accounts found/i.test(hint)) throw new TodoMcpError('todo_unauthorized')
        throw new TodoMcpError('todo_unavailable')
    }
    return value
}

type Tool = 'list-todo-task-lists' | 'list-todo-tasks' | 'get-todo-task' | 'update-todo-task'
export const AGENT_TODO_TOOLS = [
    'list-todo-task-lists', 'list-todo-tasks', 'get-todo-task',
] as const
const timeout = 10_000
const pageSize = 30

function nextPage(link: string | undefined, expectedPath: string): string | null {
    if (!link) return null
    const url = new URL(link)
    if (url.origin !== 'https://graph.microsoft.com' || url.username || url.password ||
        decodeURIComponent(url.pathname) !== expectedPath) throw new TodoMcpError('todo_unavailable')
    const token = url.searchParams.get('$skiptoken')
    if (token && token.length <= 3000) return 'token:' + token
    const skip = url.searchParams.get('$skip')
    if (skip && /^\d{1,7}$/.test(skip)) return 'skip:' + skip
    throw new TodoMcpError('todo_unavailable')
}

function pagination(cursor?: string) {
    if (cursor?.startsWith('token:') && cursor.length <= 3006 && cursor.length > 6) {
        return { skiptoken: cursor.slice(6) }
    }
    if (cursor && /^skip:\d{1,7}$/.test(cursor)) return { skip: Number(cursor.slice(5)) }
    return {}
}

function plainText(content: string) {
    return content.replace(/<(?:script|style)\b[^>]*>[\s\S]*?<\/(?:script|style)\s*>/gi, '')
        .replace(/<br\b[^>]*>|<\/(?:p|div|li)>/gi, '\n')
        .replace(/<[^>]*>/g, '')
        .replace(/&(amp|lt|gt|quot|apos|nbsp|#39);/g, (token) => ({
            '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&#39;': "'", '&nbsp;': ' ',
        })[token] ?? token)
}

function normalizeTask(value: z.infer<typeof task>) {
    const content = value.body?.content ?? ''
    return {
        id: value.id, title: value.title, status: value.status,
        body: (value.body?.contentType === 'html' ? plainText(content) : content).trim() || null,
        dueDateTime: value.dueDateTime ?? null, importance: value.importance ?? null,
        checklist: (value.checklistItems ?? []).map(({ id, displayName, isChecked }) => ({
            id, displayName, isChecked: isChecked === true,
        })),
    }
}

export type TodoSourceTask = ReturnType<typeof normalizeTask>

type TodoTaskPage = { tasks: TodoSourceTask[]; nextCursor: string | null }

class TodoReadCache<T> {
    private readonly entries = new Map<string, { value: Promise<T>; expiresAt: number }>()

    constructor(private readonly ttl: number, private readonly capacity: number) {}

    read(key: string, load: () => Promise<T>): Promise<T> {
        const cached = this.entries.get(key)
        if (cached && cached.expiresAt > performance.now()) return cached.value

        this.entries.delete(key)
        if (this.entries.size >= this.capacity) {
            const oldest = this.entries.keys().next()
            if (!oldest.done) this.entries.delete(oldest.value)
        }
        const entry = {
            value: load().then((result) => {
                entry.expiresAt = performance.now() + this.ttl
                return result
            }, (error) => {
                if (this.entries.get(key) === entry) this.entries.delete(key)
                throw error
            }),
            expiresAt: Infinity,
        }
        this.entries.set(key, entry)
        return entry.value
    }

    delete(key: string) {
        this.entries.delete(key)
    }

    deletePrefix(prefix: string) {
        for (const key of this.entries.keys()) {
            if (key.startsWith(prefix)) this.entries.delete(key)
        }
    }
}

export class TodoMcp {
    private client: Promise<Client> | undefined
    private readonly lists = new TodoReadCache<z.infer<typeof list>[]>(60_000, 1)
    private readonly taskPages = new TodoReadCache<TodoTaskPage>(20_000, 128)
    private readonly tasks = new TodoReadCache<TodoSourceTask>(15_000, 256)

    constructor(private readonly command: string) {
        if (!isAbsolute(command)) throw new Error('HAPI_TODO_MCP_COMMAND requires an absolute path')
    }

    async close() {
        const client = this.client
        this.client = undefined
        if (client) await (await client.catch(() => null))?.close()
    }

    private connect() {
        const client = new Client({ name: 'hapi-todo', version: '1.0.0' })
        const transport = new StdioClientTransport({ command: this.command, stderr: 'ignore' })
        client.onerror = () => {}
        const connected = client.connect(transport, { timeout }).then(() => client).catch(async () => {
            await client.close().catch(() => undefined)
            throw new TodoMcpError('todo_unavailable')
        })
        this.client = connected
        client.onclose = () => {
            if (this.client === connected) this.client = undefined
        }
        return connected
    }

    private async call(tool: Tool, args: Record<string, unknown>) {
        const client = await (this.client ?? this.connect())
        try {
            return parseResult(await client.callTool({ name: tool, arguments: args }, undefined, { timeout }))
        } catch (error) {
            if (error instanceof TodoMcpError) throw error
            await client.close().catch(() => undefined)
            throw new TodoMcpError('todo_unavailable')
        }
    }

    async listAgentTools() {
        const client = await (this.client ?? this.connect())
        const result = await client.listTools(undefined, { timeout })
        return { tools: result.tools.filter(tool => AGENT_TODO_TOOLS.some(name => name === tool.name)) }
    }

    async callAgentTool(tool: typeof AGENT_TODO_TOOLS[number], args: Record<string, unknown>) {
        if (!AGENT_TODO_TOOLS.includes(tool)) throw new TodoMcpError('todo_unavailable')
        const client = await (this.client ?? this.connect())
        return client.callTool({ name: tool, arguments: args }, undefined, { timeout })
    }

    listLists(options?: { fresh?: boolean }) {
        const load = async () => {
            const lists: z.infer<typeof list>[] = []
            const seen = new Set<string>()
            let cursor: string | undefined
            do {
                const result = collections(list).parse(await this.call('list-todo-task-lists', {
                    top: pageSize, ...pagination(cursor),
                }))
                lists.push(...result.value)
                const next = nextPage(result['@odata.nextLink'], '/v1.0/me/todo/lists')
                if (next && seen.has(next)) throw new TodoMcpError('todo_unavailable')
                if (next) seen.add(next)
                cursor = next ?? undefined
            } while (cursor)
            return lists
        }
        return options?.fresh ? load() : this.lists.read('lists', load)
    }

    async listTasks(listId: string, cursor?: string, options?: { fresh?: boolean }) {
        id.parse(listId)
        const page = pagination(cursor)
        const key = `${listId}:${JSON.stringify(page)}`
        const load = async () => {
            const result = collections(task).parse(await this.call('list-todo-tasks', {
                todoTaskListId: listId, top: pageSize, ...page,
            }))
            return {
                tasks: result.value.map(normalizeTask),
                nextCursor: nextPage(result['@odata.nextLink'], '/v1.0/me/todo/lists/' + listId + '/tasks'),
            }
        }
        return options?.fresh ? load() : this.taskPages.read(key, load)
    }

    async getTask(listId: string, taskId: string, options?: { fresh?: boolean }) {
        id.parse(listId)
        id.parse(taskId)
        const load = async () => normalizeTask(task.parse(await this.call('get-todo-task', {
            todoTaskListId: listId, todoTaskId: taskId, expand: ['checklistItems'],
        })))
        return options?.fresh ? load() : this.tasks.read(`${listId}:${taskId}`, load)
    }

    async completeTask(listId: string, taskId: string) {
        await this.call('update-todo-task', {
            todoTaskListId: id.parse(listId), todoTaskId: id.parse(taskId), body: { status: 'completed' },
        })
        this.tasks.delete(`${listId}:${taskId}`)
        this.taskPages.deletePrefix(`${listId}:`)
    }
}

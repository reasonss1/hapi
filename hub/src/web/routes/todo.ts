import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { randomUUID } from 'node:crypto'
import { posix, win32 } from 'node:path'
import { isObject, MACHINE_CAPABILITIES } from '@hapi/protocol'
import { extractAssistantPlainText, unwrapRoleWrappedRecordEnvelope } from '@hapi/protocol/messages'
import { resolvePeerSpawnConfig } from '@hapi/protocol/peerSpawnDefaults'
import type { TodoPlan } from '@hapi/protocol/todoPlanning'
import { z } from 'zod'
import { readPeerSpawnDefaults } from '../../config/peerSpawnDefaults'
import type { Store } from '../../store'
import type { TodoAssignmentRecord } from '../../store/todoAssignments'
import { todoWorkspaceScope, type TodoRole } from '../../store/todoWorkspace'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { TodoMcp, TodoMcpError, type TodoSourceTask } from '../todoMcp'
import { registerTodoOverviewRoutes } from './todoOverview'
import { registerTodoWorkspaceRoutes } from './todoWorkspace'
import { registerTodoPlanningRoutes } from './todoPlanning'

const delivery = z.object({
    requestId: z.string().uuid(),
    notes: z.string().trim().max(6000).optional(),
})
const assignmentTarget = z.object({
    machineId: z.string().min(1).max(128),
    path: z.string().trim().min(1).max(4096).refine((value) => !/[\u0000\r\n]/.test(value)).optional(),
})
const roleId = z.string().uuid()
const assignBody = delivery.extend({
    ...assignmentTarget.shape,
    planId: z.string().uuid(),
    primaryRoleId: roleId.optional(),
    collaborators: z.array(assignmentTarget.extend({ roleId }).strict()).max(8).default([]),
}).strict()
const continueBody = delivery.extend({ notes: z.string().trim().min(1).max(6000) }).strict()
const resultBody = z.object({ messageId: z.string().min(1).max(128) }).strict()
const externalId = z.string().min(1).max(512).regex(/^[A-Za-z0-9_=+.-]+$/)

type LaunchErrorCode = 'todo_device_unavailable' | 'todo_workspace_unavailable' | 'todo_spawn_failed'
class TodoLaunchError extends Error {
    constructor(readonly code: LaunchErrorCode) { super(code) }
}

type Phase = 'queued' | 'assigned' | 'running' | 'waiting' | 'ready' | 'offline' | 'indeterminate' | 'failed' | 'completed' | 'released'

function progressFrom(value: Record<string, unknown>, turn: string) {
    const input = isObject(value.input) ? value.input : null
    const plan = value.type === 'plan_update' ? value.plan : value.name === 'update_plan' ? input?.plan : null
    if (!Array.isArray(plan) || !plan.length ||
        value.turn_id !== turn && value.turnId !== turn && value.callId !== 'codex-plan-state:' + turn) return null
    const steps = plan.filter((step) => isObject(step) && typeof step.step === 'string')
    if (!steps.length) return null
    const current = steps.find((step) => step.status === 'in_progress')?.step
    return {
        completed: steps.filter((step) => step.status === 'completed').length,
        total: steps.length,
        current: typeof current === 'string' ? current.slice(0, 500) : null,
    }
}

function inspectAssignment(store: Store, engine: SyncEngine | null, assignment: TodoAssignmentRecord, includeResults = false) {
    const { sessionId, namespace, localId, updatedAt, completedAt, releasedAt, result, resultMessageId } = assignment
    const session = engine?.getSessionByNamespace(sessionId, namespace)
    const delivery = store.messages.lookupQueuedMessage(sessionId, localId)
    const message = delivery.status === 'invoked' ? delivery.message : null
    const invocation = message?.invokedAt
    const storedMetadata = session?.metadata ?? store.sessions.getSessionByNamespace(sessionId, namespace)?.metadata
    const turns = isObject(storedMetadata) ? storedMetadata.conversationHistoryTurns : null
    const turn = isObject(turns) && typeof turns[localId] === 'string' ? turns[localId] : undefined
    const results: Array<{ id: string; text: string; createdAt: number }> = []
    let latestProgress: ReturnType<typeof progressFrom> = null
    let progressAt = 0
    let replyAt = 0
    let successfulAt: number | null = null
    let latestReply: ((typeof results)[number] & { final: boolean }) | null = null

    if (turn && message && invocation != null) {
        const rows = (!resultMessageId && completedAt === null && releasedAt === null) || includeResults
            ? store.messages.getMessagesAfterSeq(sessionId, message.seq)
            : store.messages.getMessages(sessionId, 200)
        for (const row of rows) {
            if (row.seq <= message.seq) continue
            const envelope = unwrapRoleWrappedRecordEnvelope(row.content)
            if (envelope?.role !== 'agent' && envelope?.role !== 'assistant') continue
            const content = envelope.content
            if (!isObject(content) || content.type !== 'codex' || !isObject(content.data)) continue
            const data = content.data
            const progress = progressFrom(data, turn)
            if (progress && row.createdAt >= progressAt) {
                latestProgress = progress
                progressAt = row.createdAt
            }
            if (data.turn_id !== turn && data.turnId !== turn) continue
            // Both Codex launchers emit this only for a successfully completed live turn.
            if (data.type === 'turn_duration' && data.flavor === 'codex') {
                successfulAt = Math.max(successfulAt ?? 0, row.createdAt)
            }
            const text = extractAssistantPlainText(content)?.trim()
            if (text) {
                replyAt = Math.max(replyAt, row.createdAt)
                const reply = { id: row.id, text: text.slice(0, 12_000), createdAt: row.createdAt }
                if (includeResults) results.push(reply)
                const final = data.phase === 'final_answer'
                const interim = data.phase === 'commentary' || data.phase === 'partial_answer'
                if (final || !interim && !latestReply?.final) latestReply = { ...reply, final }
            }
        }
    }

    let phase: Phase = 'assigned'
    if (completedAt !== null) phase = 'completed'
    else if (releasedAt !== null) phase = 'released'
    else if (resultMessageId || successfulAt !== null) phase = 'ready'
    else if (assignment.spawnMachineId && delivery.status === 'absent' && !session?.active) {
        phase = assignment.spawnDispatchedAt == null ? 'failed' : session?.metadata?.hostPid ? 'offline' : 'indeterminate'
    }
    else if (!session?.active) phase = 'offline'
    else if (delivery.status === 'absent') phase = 'failed'
    else if (delivery.status === 'indeterminate' || delivery.status === 'dispatching') phase = 'indeterminate'
    else if (delivery.status === 'queued') phase = 'queued'
    else if (message && session.activeTurnStartedAt != null && invocation != null
        && session.activeTurnStartedAt >= message.createdAt && session.activeTurnStartedAt <= invocation) {
        const pending = Object.values(session.agentState?.requests ?? {}).some((request) => {
            return typeof request.createdAt === 'number' && request.createdAt >= invocation
        })
        if (pending) phase = 'waiting'
        else if (session.thinking) phase = 'running'
    }

    return {
        view: {
            id: assignment.id,
            sessionId,
            phase,
            updatedAt: Math.max(updatedAt, progressAt, replyAt, invocation ?? 0, successfulAt ?? 0),
            progress: latestProgress,
            result,
            resultMessageId,
        },
        results: results.sort((a, b) => b.createdAt - a.createdAt).slice(0, 10),
        successfulAt,
        latestReply: successfulAt !== null ? latestReply : null,
        turn,
    }
}

function messageFor(task: TodoSourceTask, notes?: string, plan?: TodoPlan) {
    const checklist = task.checklist.map((item) => (item.isChecked ? '[x] ' : '[ ] ') + item.displayName)
    return [
        'Please work on the following Microsoft To Do task in this session and report the result here.',
        'Leave the Microsoft To Do completion state for me to confirm.',
        'Task: ' + task.title.slice(0, 1000),
        task.body?.slice(0, 12_000),
        ...checklist.slice(0, 40).map((entry) => entry.slice(0, 500)),
        plan && `Confirmed work plan\n\nScope:\n${plan.scope}\n\nSteps:\n${plan.steps}\n\nAcceptance criteria:\n${plan.acceptance}`,
        notes && 'Additional instructions: ' + notes,
    ].filter(Boolean).join('\n\n')
}

export function createTodoRoutes(store: Store, getEngine: () => SyncEngine | null, config: {
    namespace: string
    connector: Pick<TodoMcp, 'listLists' | 'listTasks' | 'getTask' | 'completeTask'>
    accountKey?: string
    dataDir?: string
} | null) {
    const app = new Hono<WebAppEnv>()
    const assignments = store.todoAssignments
    const inFlight = new Map<string, Promise<void>>()
    const launching = new Map<string, Promise<void>>()
    const completing = new Set<string>()

    async function deliver(engine: SyncEngine, assignment: TodoAssignmentRecord) {
        const { id, sessionId, localId, text } = assignment
        const current = assignments.byId(namespace, id)
        if (!current || current.completedAt !== null || current.releasedAt !== null || completing.has(id)) return
        if (store.messages.getLocalMessageStates(sessionId, [localId]).length) return
        let work = inFlight.get(id)
        if (!work) {
            work = engine.sendMessage(sessionId, { localId, text, deliveryMode: 'queue', sentFrom: 'webapp' })
                .finally(() => inFlight.delete(id))
            inFlight.set(id, work)
        }
        try {
            await work
        } catch (error) {
            if (!store.messages.getLocalMessageStates(sessionId, [localId]).length) throw error
        }
    }

    app.get('/status', (c) => {
        c.header('Cache-Control', 'no-store')
        return c.json({ available: config !== null && c.get('namespace') === config.namespace })
    })
    if (!config) return app
    const { connector, namespace, dataDir } = config
    const workspaceScope = todoWorkspaceScope(namespace, config.accountKey)
    app.use('*', bodyLimit({ maxSize: 49_152 }), async (c, next) => {
        c.header('Cache-Control', 'no-store')
        if (c.get('namespace') !== namespace) return c.json({ error: 'Todo unavailable' }, 404)
        return await next()
    })
    app.onError((error, c) => {
        if (error instanceof TodoLaunchError) return c.json({ error: error.code, code: error.code }, 409)
        if (error instanceof TodoMcpError) {
            return c.json({ error: error.code, code: error.code }, error.code === 'todo_missing' ? 404 : 503)
        }
        return c.json({ error: 'Todo request failed', code: 'todo_unavailable' }, 503)
    })

    const markOverviewCompleted = registerTodoOverviewRoutes(app, store.todoOverview, namespace, connector, config.accountKey ?? 'default')

    const taskRoute = '/lists/:listId/tasks/:taskId'
    app.use('/lists/:listId/*', async (c, next) => {
        if (!externalId.safeParse(c.req.param('listId')).success) return c.json({ error: 'Invalid list ID' }, 400)
        return await next()
    })
    app.use(taskRoute, async (c, next) => {
        if (!externalId.safeParse(c.req.param('taskId')).success) return c.json({ error: 'Invalid task ID' }, 400)
        return await next()
    })
    app.use(taskRoute + '/*', async (c, next) => {
        if (!externalId.safeParse(c.req.param('taskId')).success) return c.json({ error: 'Invalid task ID' }, 400)
        return await next()
    })

    registerTodoPlanningRoutes(app, taskRoute, { store, namespace, getEngine, devicePath })

    registerTodoWorkspaceRoutes(app, taskRoute, { store, namespace, accountKey: config.accountKey, connector })

    function withAssignment(listId: string, task: TodoSourceTask) {
        return { ...task, assignment: inspectTaskAssignments(listId, task.id)?.view ?? null }
    }

    function inspectCurrentAssignment(record: TodoAssignmentRecord, includeResults = false) {
        const engine = getEngine()
        const detail = inspectAssignment(store, engine, record, includeResults)
        if (!detail.latestReply || record.resultMessageId || record.completedAt !== null || record.releasedAt !== null || completing.has(record.id)) {
            return detail
        }
        const reply = detail.latestReply
        const updated = assignments.linkResult(record, reply.id, reply.text)
        return updated ? { ...detail, view: { ...detail.view, result: reply.text, resultMessageId: reply.id, updatedAt: Math.max(detail.view.updatedAt, updated.updatedAt) } } : detail
    }

    function inspectParticipant(record: TodoAssignmentRecord, view = inspectCurrentAssignment(record).view) {
        return record.roleId && record.roleName ? {
            ...view, primary: record.primaryAssignment === 1,
            role: { id: record.roleId, name: record.roleName, description: record.roleDescription ?? '' },
        } : null
    }

    function inspectTaskAssignments(listId: string, taskId: string, includeResults = false) {
        const [primary, ...others] = assignments.listCurrentForTask(namespace, listId, taskId)
        if (!primary) return null
        const detail = inspectCurrentAssignment(primary, includeResults)
        const participants = [inspectParticipant(primary, detail.view), ...others.map((record) => inspectParticipant(record))]
            .filter((participant) => participant !== null)
        const inProgress: Phase[] = ['running', 'waiting', 'queued', 'assigned', 'indeterminate', 'failed', 'offline']
        const phase = detail.view.phase === 'completed' || detail.view.phase === 'released'
            ? detail.view.phase
            : inProgress.find((status) => participants.some(({ phase }) => phase === status)) ?? detail.view.phase
        return {
            ...detail, participants,
            view: { ...detail.view, phase, updatedAt: Math.max(detail.view.updatedAt, ...participants.map(({ updatedAt }) => updatedAt)) },
        }
    }

    app.get('/lists', async (c) => c.json({ lists: await connector.listLists() }))
    app.get('/assignments', (c) => c.json({
        assignments: assignments.list(namespace).map((record) => {
            const detail = inspectTaskAssignments(record.listId, record.taskId)
            return {
                listId: record.listId,
                taskId: record.taskId,
                ...(detail?.view ?? inspectCurrentAssignment(record).view),
                participantSessionIds: detail?.participants.map(({ sessionId }) => sessionId) ?? [],
            }
        }),
    }))
    app.get('/lists/:listId/tasks', async (c) => {
        const listId = c.req.param('listId')
        const cursor = c.req.query('cursor')
        if (cursor !== undefined && !/^(?:skip:\d{1,7}|token:.{1,3000})$/.test(cursor)) {
            return c.json({ error: 'Invalid cursor' }, 400)
        }
        const { tasks, nextCursor } = await connector.listTasks(listId, cursor)
        return c.json({ tasks: tasks.map((task) => withAssignment(listId, task)), nextCursor })
    })
    app.get(taskRoute, async (c) => {
        const { listId, taskId } = c.req.param()
        const task = await connector.getTask(listId, taskId)
        const detail = inspectTaskAssignments(listId, taskId, true)
        return c.json({ task: { ...task, assignment: detail?.view ?? null }, results: detail?.results ?? [], participants: detail?.participants ?? [] })
    })

    function getAvailableSession(engine: SyncEngine, sessionId: string, ignoreLocalId?: string) {
        const session = engine.getSessionByNamespace(sessionId, namespace)
        if (!session?.active || session.metadata?.flavor !== 'codex' || session.thinking
            || session.metadata.lifecycleState === 'archived' || session.metadata.supersededBySessionId
            || session.agentState?.controlledByUser === true
            || Object.keys(session.agentState?.requests ?? {}).length > 0) return null
        const queued = store.messages.getUninvokedLocalMessages(sessionId, { deliverableOnly: true })
        if (queued.some((message) => message.localId !== ignoreLocalId)) return null
        return session
    }

    function devicePath(engine: SyncEngine, machineId: string, requestedPath?: string): string {
        const machine = engine.getMachineByNamespace(machineId, namespace)
        if (!machine?.active || !machine.metadata?.capabilities?.includes(MACHINE_CAPABILITIES.AgentAvailability)) {
            throw new TodoLaunchError('todo_device_unavailable')
        }
        const metadata = machine.metadata
        const folder = requestedPath ?? metadata.workspaceRoots?.[0] ?? metadata.homeDir
        const isAbsolute = metadata.platform === 'win32' ? win32.isAbsolute : posix.isAbsolute
        if (!folder || !isAbsolute(folder) || /[\u0000\r\n]/.test(folder)) {
            throw new TodoLaunchError('todo_workspace_unavailable')
        }
        return folder
    }

    async function launch(engine: SyncEngine, assignment: TodoAssignmentRecord) {
        const current = assignments.byId(namespace, assignment.id)
        if (current?.id !== assignment.id || current.releasedAt || current.completedAt || completing.has(current.id)) return
        const { id, sessionId, localId, spawnMachineId, spawnPath } = current
        if (!spawnMachineId || !spawnPath || store.messages.getLocalMessageStates(sessionId, [localId]).length) return
        const existing = launching.get(id)
        if (existing) return await existing

        const work = (async () => {
            const session = engine.getSessionByNamespace(sessionId, namespace)
            if (session?.active) {
                if (session.metadata?.machineId !== spawnMachineId || !getAvailableSession(engine, sessionId, localId)) {
                    throw new TodoLaunchError('todo_spawn_failed')
                }
                await deliver(engine, current)
                return
            }
            if (current.spawnDispatchedAt != null) return
            const defaults = dataDir ? await readPeerSpawnDefaults(dataDir) : null
            devicePath(engine, spawnMachineId, spawnPath)
            const resolved = resolvePeerSpawnConfig({ agent: 'codex' }, defaults)
            let claimed = false
            const result = await engine.spawnSession(
                spawnMachineId, spawnPath, 'codex', resolved.model, undefined, undefined, 'simple', undefined,
                undefined, resolved.effort, resolved.permissionMode, undefined, undefined, undefined, undefined,
                'remote', namespace, undefined, undefined, {
                    sessionId,
                    claim: () => {
                        if (completing.has(id)) return false
                        claimed = assignments.claimSpawn(current)
                        return claimed
                    },
                },
            )
            if (result.type === 'success') {
                await deliver(engine, current)
            } else if (result.childStarted === false) {
                if (claimed) assignments.resetSpawn(current)
                throw new TodoLaunchError(result.code === 'outside_workspace_roots' ? 'todo_workspace_unavailable' : 'todo_spawn_failed')
            }
        })().finally(() => launching.delete(id))
        launching.set(id, work)
        await work
    }

    async function launchParticipants(engine: SyncEngine, listId: string, taskId: string) {
        const participants = assignments.listCurrentForTask(namespace, listId, taskId)
        if (participants.length === 1) {
            await launch(engine, participants[0])
        } else {
            await Promise.allSettled(participants.map((participant) => launch(engine, participant)))
        }
    }

    app.post(`${taskRoute}/assign`, async (c) => {
        const { listId, taskId } = c.req.param()
        const parsed = assignBody.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid assignment' }, 400)
        const engine = getEngine()
        if (!engine) return c.json({ error: 'Not connected' }, 503)
        if (completing.has(JSON.stringify([listId, taskId]))) return c.json({ error: 'Completion in progress' }, 409)
        const { machineId, path, requestId, notes, planId, primaryRoleId, collaborators } = parsed.data
        const roleIds = [...(primaryRoleId ? [primaryRoleId] : []), ...collaborators.map((item) => item.roleId)]
        if ((collaborators.length && !primaryRoleId) || new Set(roleIds).size !== roleIds.length) {
            return c.json({ error: 'Select a primary role and distinct collaborators' }, 400)
        }
        const groupFingerprint = roleIds.length ? JSON.stringify([primaryRoleId, collaborators]) : null
        const plan = store.todoPlans.confirmedById([namespace, listId, taskId], planId)
        if (!plan) return c.json({ error: 'Confirm a plan first', code: 'todo_plan_required' }, 409)
        const previous = assignments.byTask(namespace, listId, taskId)
        if (previous?.requestId === requestId) {
            if (previous.spawnMachineId !== machineId || previous.planId !== planId || previous.groupFingerprint !== groupFingerprint ||
                (path && previous.spawnPath !== path)) {
                return c.json({ error: 'request_conflict', code: 'request_conflict' }, 409)
            }
            if (!previous.completedAt && !previous.releasedAt && assignments.listCurrentForTask(namespace, listId, taskId).some(
                (entry) => !store.messages.getLocalMessageStates(entry.sessionId, [entry.localId]).length,
            )) {
                const source = await connector.getTask(listId, taskId, { fresh: true })
                if (source.status === 'completed') return c.json({ error: 'Task is complete' }, 409)
                await launchParticipants(engine, listId, taskId)
            }
            return c.json({ assignment: inspectTaskAssignments(listId, taskId)?.view ?? inspectAssignment(store, engine, previous).view })
        }
        const roles = new Map(store.todoWorkspace.roles(workspaceScope).map((role) => [role.id, role]))
        if (roleIds.some((id) => !roles.has(id))) return c.json({ error: 'Role unavailable' }, 409)
        const directory = devicePath(engine, machineId, path)
        const task = await connector.getTask(listId, taskId, { fresh: true })
        if (task.status === 'completed' || completing.has(JSON.stringify([listId, taskId]))) {
            return c.json({ error: 'Task is complete or syncing' }, 409)
        }
        devicePath(engine, machineId, directory)
        const primaryRole = primaryRoleId ? roles.get(primaryRoleId) : undefined
        const assignmentText = messageFor(task, notes, plan.plan)
        const textForRole = (role: TodoRole | undefined, primary: boolean) => role
            ? assignmentText + '\n\n' + (primary ? 'Primary role: ' : 'Collaborator role: ') + role.name + '\n' + role.description
            : assignmentText
        const secondary = collaborators.map((entry) => {
            const role = roles.get(entry.roleId)
            return {
                namespace, listId, taskId, sessionId: randomUUID(), requestId: randomUUID(), planId, role,
                text: textForRole(role, false), spawnMachineId: entry.machineId,
                spawnPath: devicePath(engine, entry.machineId, entry.path),
            }
        })
        const reserved = assignments.reserve({
            namespace, listId, taskId, sessionId: randomUUID(), requestId, planId,
            text: textForRole(primaryRole, true),
            spawnMachineId: machineId, spawnPath: directory, groupFingerprint, role: primaryRole,
        }, secondary)
        if (reserved.status !== 'ok') return c.json({ error: reserved.status, code: reserved.status }, 409)
        await launchParticipants(engine, listId, taskId)
        return c.json({ assignment: inspectTaskAssignments(listId, taskId)?.view ?? inspectAssignment(store, engine, reserved.assignment).view })
    })

    app.post(`${taskRoute}/result`, async (c) => {
        const { listId, taskId } = c.req.param()
        const parsed = resultBody.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid result' }, 400)
        const assignment = assignments.byTask(namespace, listId, taskId)
        if (!assignment) return c.json({ error: 'Assignment not found' }, 404)
        if (completing.has(assignment.id) || assignment.completedAt || assignment.releasedAt) return c.json({ error: 'Assignment unavailable' }, 409)
        const engine = getEngine()
        const { results } = inspectAssignment(store, engine, assignment, true)
        const selected = results.find(({ id }) => id === parsed.data.messageId)
        if (!selected) return c.json({ error: 'Reply does not belong to this assignment' }, 409)
        const updated = assignments.linkResult(assignment, selected.id, selected.text)
        if (!updated) return c.json({ error: 'Assignment changed' }, 409)
        return c.json({ assignment: inspectAssignment(store, engine, updated).view })
    })

    app.post(`${taskRoute}/continue`, async (c) => {
        const { listId, taskId } = c.req.param()
        const parsed = continueBody.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid instructions' }, 400)
        const engine = getEngine()
        if (!engine) return c.json({ error: 'Not connected' }, 503)
        const assignment = assignments.byTask(namespace, listId, taskId)
        if (!assignment) return c.json({ error: 'Assignment not found' }, 404)
        if (completing.has(assignment.id) || assignment.completedAt || assignment.releasedAt) return c.json({ error: 'Assignment unavailable' }, 409)
        if (assignment.requestId === parsed.data.requestId) {
            if (getAvailableSession(engine, assignment.sessionId, assignment.localId)) await deliver(engine, assignment)
            return c.json({ assignment: inspectAssignment(store, engine, assignment).view })
        }
        const phase = inspectAssignment(store, engine, assignment).view.phase
        if (!['assigned', 'ready'].includes(phase) || !getAvailableSession(engine, assignment.sessionId)) {
            return c.json({ error: 'Assignment is still running or unavailable' }, 409)
        }
        const task = await connector.getTask(listId, taskId, { fresh: true })
        if (task.status === 'completed' || completing.has(assignment.id) || !getAvailableSession(engine, assignment.sessionId)) {
            return c.json({ error: 'Task or session no longer available' }, 409)
        }
        const plan = assignment.planId ? store.todoPlans.confirmedById([namespace, listId, taskId], assignment.planId) : null
        const updated = assignments.continue(assignment, parsed.data.requestId, messageFor(task, parsed.data.notes, plan?.plan))
        if (updated.status !== 'ok') return c.json({ error: updated.status, code: updated.status }, 409)
        await deliver(engine, updated.assignment)
        return c.json({ assignment: inspectAssignment(store, engine, updated.assignment).view })
    })

    app.post(`${taskRoute}/participants/:assignmentId/retry`, async (c) => {
        const { listId, taskId, assignmentId } = c.req.param()
        const participant = assignments.byId(namespace, assignmentId)
        if (!participant || participant.listId !== listId || participant.taskId !== taskId || !participant.roleId) {
            return c.json({ error: 'Role assignment unavailable' }, 404)
        }
        const engine = getEngine()
        if (!engine) return c.json({ error: 'Not connected' }, 503)
        if (completing.has(participant.id) || inspectAssignment(store, engine, participant).view.phase !== 'failed') {
            return c.json({ error: 'Assignment cannot be retried' }, 409)
        }
        const task = await connector.getTask(listId, taskId, { fresh: true })
        if (task.status === 'completed' || completing.has(participant.id)) {
            return c.json({ error: 'Assignment cannot be retried' }, 409)
        }
        await launch(engine, participant)
        const current = assignments.byId(namespace, participant.id)
        return current ? c.json({ participant: inspectParticipant(current) }) : c.json({ error: 'Assignment changed' }, 409)
    })

    app.post(`${taskRoute}/retry`, async (c) => {
        const { listId, taskId } = c.req.param()
        const assignment = assignments.byTask(namespace, listId, taskId)
        if (!assignment) return c.json({ error: 'Assignment not found' }, 404)
        const engine = getEngine()
        if (!engine) return c.json({ error: 'Not connected' }, 503)
        if (assignment.releasedAt || assignment.completedAt || completing.has(assignment.id)) {
            return c.json({ error: 'Assignment unavailable' }, 409)
        }
        const current = inspectAssignment(store, engine, assignment).view
        if (current.phase === 'failed') {
            const source = await connector.getTask(listId, taskId, { fresh: true })
            const latest = assignments.byTask(namespace, listId, taskId)
            if (source.status === 'completed' || latest?.id !== assignment.id || latest.releasedAt || latest.completedAt) {
                return c.json({ error: 'Task or assignment changed' }, 409)
            }
            if (latest.spawnMachineId) {
                await launch(engine, latest)
            } else {
                if (!getAvailableSession(engine, latest.sessionId)) return c.json({ error: 'Session not available' }, 409)
                await deliver(engine, latest)
            }
        } else if (current.phase === 'offline' || current.phase === 'indeterminate') {
            return c.json({ error: 'Assignment cannot be retried' }, 409)
        }
        return c.json({ assignment: inspectAssignment(store, engine, assignments.byTask(namespace, listId, taskId) ?? assignment).view })
    })

    function lockTaskAssignments(listId: string, taskId: string) {
        const key = JSON.stringify([listId, taskId])
        if (completing.has(key)) return null
        const current = assignments.listCurrentForTask(namespace, listId, taskId)
        completing.add(key)
        for (const assignment of current) completing.add(assignment.id)
        return { current, unlock: () => {
            for (const assignment of current) completing.delete(assignment.id)
            completing.delete(key)
        } }
    }

    app.post(`${taskRoute}/release`, async (c) => {
        const { listId, taskId } = c.req.param()
        const group = lockTaskAssignments(listId, taskId)
        if (!group) return c.json({ error: 'Assignment update in progress' }, 409)
        try {
            const [assignment] = group.current
            if (!assignment) return c.json({ error: 'Assignment not found' }, 404)
            const engine = getEngine()
            if (!engine) return c.json({ error: 'Not connected' }, 503)
            const current = inspectAssignment(store, engine, assignment).view
            if (group.current.every((record) => record.releasedAt !== null)) return c.json({ assignment: current })
            if (assignment.completedAt !== null) return c.json({ error: 'Assignment unavailable' }, 409)
            const groupRelease = group.current.length > 1
            if (!groupRelease && (inFlight.has(assignment.id) || launching.has(assignment.id))) {
                return c.json({ error: 'Assignment unavailable' }, 409)
            }
            const terminalSource = await connector.getTask(listId, taskId, { fresh: true }).then((task) => task.status === 'completed', (error) => {
                if (error instanceof TodoMcpError && error.code === 'todo_missing') return true
                if (current.phase === 'failed' || current.phase === 'offline') return false
                throw error
            })
            const phase = inspectAssignment(store, engine, assignment).view.phase
            if (!terminalSource && !['failed', 'offline'].includes(phase)
                && !(assignment.spawnMachineId && phase === 'indeterminate')) {
                return c.json({ error: 'Assignment unavailable' }, 409)
            }
            if (groupRelease && !(await Promise.all(group.current.map(stopAssignment))).every(Boolean)) {
                return c.json({ error: 'Could not confirm the Todo execution has stopped', code: 'todo_stop_unconfirmed' }, 409)
            }
            if (!assignments.finishGroup(namespace, listId, taskId, group.current, 'release')) {
                return c.json({ error: 'Assignment changed' }, 409)
            }
            return c.json({ assignment: inspectTaskAssignments(listId, taskId)?.view })
        } finally {
            group.unlock()
        }
    })

    async function stopAssignment(assignment: TodoAssignmentRecord) {
        if (assignment.completedAt !== null || assignment.releasedAt !== null) return true
        await inFlight.get(assignment.id)?.catch(() => {})
        const { sessionId, localId } = assignment
        const engine = getEngine()
        const detail = inspectAssignment(store, engine, assignment, true)
        if (detail.successfulAt !== null) return true
        const queued = store.messages.lookupQueuedMessage(sessionId, localId)
        if (queued.status === 'absent') return true
        if (!engine) return false
        try {
            if (queued.status !== 'invoked') {
                let cancelled = await engine.cancelQueuedMessage(sessionId, localId)
                if (cancelled.status === 'busy' && queued.status === 'dispatching') {
                    cancelled = await engine.cancelQueuedMessage(sessionId, localId)
                }
                if (cancelled.status === 'cancelled') return true
                if (cancelled.status !== 'invoked') return false
            }
            return await engine.abortCodexTurn(sessionId, localId, detail.turn)
        } catch {
            return inspectAssignment(store, getEngine(), assignment, true).successfulAt !== null
        }
    }

    app.post(`${taskRoute}/complete`, async (c) => {
        const { listId, taskId } = c.req.param()
        const group = lockTaskAssignments(listId, taskId)
        if (!group) return c.json({ error: 'Assignment update in progress' }, 409)
        try {
            const task = await connector.getTask(listId, taskId, { fresh: true })
            if (!(await Promise.all(group.current.map(stopAssignment))).every(Boolean)) {
                return c.json({ error: 'Could not confirm the Todo execution has stopped', code: 'todo_stop_unconfirmed' }, 409)
            }
            const engine = getEngine()
            const current = group.current.map((record) => {
                if (record.resultMessageId || record.completedAt !== null || record.releasedAt !== null) return record
                const { latestReply } = inspectAssignment(store, engine, record, true)
                return latestReply ? assignments.linkResult(record, latestReply.id, latestReply.text) ?? record : record
            })
            if (task.status !== 'completed') await connector.completeTask(listId, taskId)
            const finished = assignments.finishGroup(namespace, listId, taskId, current, 'complete')
            markOverviewCompleted(listId, taskId)
            store.todoWorkspace.updateTask(workspaceScope, listId, taskId, 'completed')
            if (!finished) {
                return c.json({ error: 'Assignment changed' }, 409)
            }
            return c.json({ task: withAssignment(listId, { ...task, status: 'completed' }) })
        } finally {
            group.unlock()
        }
    })

    return app
}

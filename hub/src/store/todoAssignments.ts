import type { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import type { TodoRole } from './todoWorkspace'

type AssignmentInput = {
    namespace: string
    listId: string
    taskId: string
    sessionId: string
    requestId: string
    text: string
    spawnMachineId?: string | null
    spawnPath?: string | null
    planId?: string | null
    role?: TodoRole
    groupFingerprint?: string | null
}

export type TodoAssignmentRecord = Omit<AssignmentInput, 'spawnMachineId' | 'spawnPath' | 'planId' | 'role' | 'groupFingerprint'> & {
    spawnMachineId: string | null
    spawnPath: string | null
    planId: string | null
    groupFingerprint: string | null
    primaryAssignment: number
    roleId: string | null
    roleName: string | null
    roleDescription: string | null
    id: string
    localId: string
    createdAt: number
    updatedAt: number
    resultMessageId: string | null
    result: string | null
    completedAt: number | null
    releasedAt: number | null
    spawnDispatchedAt: number | null
}

type Outcome = { status: 'ok'; assignment: TodoAssignmentRecord }
    | { status: 'task_conflict' | 'session_conflict' | 'request_conflict' }

const columns = `id, namespace, list_id AS listId, task_id AS taskId, session_id AS sessionId,
    request_id AS requestId, local_id AS localId, text, created_at AS createdAt, updated_at AS updatedAt,
    result_message_id AS resultMessageId, result, completed_at AS completedAt, released_at AS releasedAt,
    spawn_machine_id AS spawnMachineId, spawn_path AS spawnPath, spawn_dispatched_at AS spawnDispatchedAt,
    plan_id AS planId, group_fingerprint AS groupFingerprint, primary_assignment AS primaryAssignment,
    role_id AS roleId, role_name AS roleName, role_description AS roleDescription`

export class TodoAssignmentStore {
    constructor(private readonly db: Database) {
        db.exec(`
            CREATE TABLE IF NOT EXISTS todo_assignments (
                id TEXT PRIMARY KEY,
                namespace TEXT NOT NULL,
                list_id TEXT NOT NULL,
                task_id TEXT NOT NULL,
                session_id TEXT NOT NULL,
                request_id TEXT NOT NULL,
                local_id TEXT NOT NULL,
                text TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                result_message_id TEXT,
                result TEXT,
                completed_at INTEGER,
                released_at INTEGER,
                spawn_machine_id TEXT,
                spawn_path TEXT,
                spawn_dispatched_at INTEGER,
                plan_id TEXT,
                current INTEGER NOT NULL DEFAULT 1,
                UNIQUE(namespace, request_id)
            );
            CREATE UNIQUE INDEX IF NOT EXISTS todo_assignment_session ON todo_assignments(namespace, session_id)
                WHERE current = 1 AND completed_at IS NULL AND released_at IS NULL;
        `)
        db.transaction(() => {
            const fields = new Set(db.query<{ name: string }, []>('PRAGMA table_info(todo_assignments)').all().map(({ name }) => name))
            for (const [name, type] of [
                ['spawn_machine_id', 'TEXT'], ['spawn_path', 'TEXT'], ['spawn_dispatched_at', 'INTEGER'], ['plan_id', 'TEXT'],
                ['group_fingerprint', 'TEXT'], ['primary_assignment', 'INTEGER NOT NULL DEFAULT 1'],
                ['role_id', 'TEXT'], ['role_name', 'TEXT'], ['role_description', 'TEXT'],
            ]) {
                if (!fields.has(name)) db.exec(`ALTER TABLE todo_assignments ADD COLUMN ${name} ${type}`)
            }
            // The old Hub sees only primary assignments, including after a binary rollback.
            db.exec(`
                UPDATE todo_assignments SET current = 2 WHERE current = 1 AND primary_assignment = 0;
                CREATE UNIQUE INDEX IF NOT EXISTS todo_assignment_task ON todo_assignments(namespace, list_id, task_id)
                    WHERE current = 1;
                CREATE UNIQUE INDEX IF NOT EXISTS todo_assignment_active_session ON todo_assignments(namespace, session_id)
                    WHERE current IN (1, 2) AND completed_at IS NULL AND released_at IS NULL;
                CREATE UNIQUE INDEX IF NOT EXISTS todo_assignment_active_role ON todo_assignments(namespace, list_id, task_id, role_id)
                    WHERE current IN (1, 2) AND role_id IS NOT NULL;
                DROP INDEX IF EXISTS todo_assignment_primary;
                DROP INDEX IF EXISTS todo_assignment_role;
            `)
        }).immediate()
    }

    byTask(namespace: string, listId: string, taskId: string): TodoAssignmentRecord | null {
        return this.db.query<TodoAssignmentRecord, [string, string, string]>(`
            SELECT ${columns} FROM todo_assignments
            WHERE namespace = ? AND list_id = ? AND task_id = ? AND current = 1 AND primary_assignment = 1
        `).get(namespace, listId, taskId)
    }

    byId(namespace: string, id: string): TodoAssignmentRecord | null {
        return this.db.query<TodoAssignmentRecord, [string, string]>(`
            SELECT ${columns} FROM todo_assignments WHERE namespace = ? AND id = ? AND current IN (1, 2)
        `).get(namespace, id)
    }

    listCurrentForTask(namespace: string, listId: string, taskId: string): TodoAssignmentRecord[] {
        return this.db.query<TodoAssignmentRecord, [string, string, string]>(`
            SELECT ${columns} FROM todo_assignments WHERE namespace = ? AND list_id = ? AND task_id = ? AND current IN (1, 2)
            ORDER BY primary_assignment DESC, rowid
        `).all(namespace, listId, taskId)
    }

    list(namespace: string): TodoAssignmentRecord[] {
        return this.db.query<TodoAssignmentRecord, [string]>(`
            SELECT ${columns} FROM todo_assignments WHERE namespace = ? AND current = 1 AND primary_assignment = 1 ORDER BY updated_at DESC
        `).all(namespace)
    }

    private prior(input: AssignmentInput): Outcome | null {
        const prior = this.db.query<TodoAssignmentRecord, [string, string]>(`
            SELECT ${columns} FROM todo_assignments WHERE namespace = ? AND request_id = ?
        `).get(input.namespace, input.requestId)
        if (!prior) return null
        const current = this.byTask(input.namespace, input.listId, input.taskId)
        const sameTarget = input.spawnMachineId
            ? prior.spawnMachineId === input.spawnMachineId && prior.spawnPath === input.spawnPath
            : !prior.spawnMachineId && prior.sessionId === input.sessionId
        return current?.id === prior.id && sameTarget && prior.text === input.text && prior.planId === (input.planId ?? null)
            && prior.groupFingerprint === (input.groupFingerprint ?? null) && prior.roleId === (input.role?.id ?? null)
            ? { status: 'ok', assignment: current }
            : { status: 'request_conflict' }
    }

    private insert(input: AssignmentInput, primaryAssignment = 1): Extract<Outcome, { status: 'ok' }> {
        const id = randomUUID()
        const localId = 'todo-assign:' + id
        const now = Date.now()
        const { role, ...rest } = input
        const roleId = role?.id ?? null
        const roleName = role?.name ?? null
        const roleDescription = role?.description ?? null
        const groupFingerprint = input.groupFingerprint ?? null
        this.db.query(`
            INSERT INTO todo_assignments (id, namespace, list_id, task_id, session_id, request_id, local_id, text,
                created_at, updated_at, spawn_machine_id, spawn_path, plan_id, group_fingerprint, primary_assignment,
                role_id, role_name, role_description, current)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, input.namespace, input.listId, input.taskId, input.sessionId, input.requestId, localId, input.text, now, now,
            input.spawnMachineId ?? null, input.spawnPath ?? null, input.planId ?? null, groupFingerprint, primaryAssignment,
            roleId, roleName, roleDescription, primaryAssignment ? 1 : 2)
        return { status: 'ok', assignment: {
            ...rest, id, localId, createdAt: now, updatedAt: now, resultMessageId: null, result: null, completedAt: null, releasedAt: null,
            spawnMachineId: input.spawnMachineId ?? null, spawnPath: input.spawnPath ?? null, spawnDispatchedAt: null,
            planId: input.planId ?? null, groupFingerprint, primaryAssignment, roleId, roleName, roleDescription,
        } }
    }

    claimSpawn(assignment: TodoAssignmentRecord): boolean {
        return this.db.query(`
            UPDATE todo_assignments SET spawn_dispatched_at = ? WHERE id = ? AND current IN (1, 2)
                AND completed_at IS NULL AND released_at IS NULL AND spawn_machine_id IS NOT NULL AND spawn_dispatched_at IS NULL
        `).run(Date.now(), assignment.id).changes > 0
    }

    resetSpawn(assignment: TodoAssignmentRecord): void {
        this.db.query('UPDATE todo_assignments SET spawn_dispatched_at = NULL WHERE id = ? AND current IN (1, 2)').run(assignment.id)
    }

    reserve(input: AssignmentInput, collaborators: AssignmentInput[] = []): Outcome {
        return this.db.transaction((): Outcome => {
            const prior = this.prior(input)
            if (prior) return prior
            const { namespace, listId, taskId } = input
            const current = this.listCurrentForTask(namespace, listId, taskId)
            if (current.some((row) => row.completedAt === null && row.releasedAt === null)) return { status: 'task_conflict' }
            const targets = [input, ...collaborators]
            if (new Set(targets.map(({ sessionId }) => sessionId)).size !== targets.length) return { status: 'session_conflict' }
            const occupied = this.db.query(`
                SELECT 1 FROM todo_assignments
                WHERE namespace = ? AND session_id = ? AND current IN (1, 2) AND completed_at IS NULL AND released_at IS NULL
            `)
            if (targets.some(({ sessionId }) => occupied.get(namespace, sessionId))) return { status: 'session_conflict' }
            if (current.length) this.db.query(`
                UPDATE todo_assignments SET current = 0 WHERE namespace = ? AND list_id = ? AND task_id = ? AND current IN (1, 2)
            `).run(namespace, listId, taskId)
            const primary = this.insert(input)
            for (const collaborator of collaborators) this.insert(collaborator, 0)
            return primary
        }).immediate()
    }

    continue(assignment: TodoAssignmentRecord, requestId: string, text: string): Outcome {
        const { namespace, listId, taskId, sessionId } = assignment
        const input = {
            namespace, listId, taskId, sessionId, requestId, text, planId: assignment.planId,
            groupFingerprint: assignment.groupFingerprint,
            role: assignment.roleId && assignment.roleName
                ? { id: assignment.roleId, name: assignment.roleName, description: assignment.roleDescription ?? '' }
                : undefined,
        }
        return this.db.transaction((): Outcome => {
            const prior = this.prior(input)
            if (prior) return prior
            const replaced = this.db.query(`
                UPDATE todo_assignments SET current = 0
                WHERE id = ? AND current = 1 AND completed_at IS NULL AND released_at IS NULL AND updated_at = ?
            `).run(assignment.id, assignment.updatedAt)
            if (!replaced.changes) return { status: 'task_conflict' }
            return this.insert(input)
        }).immediate()
    }

    linkResult(assignment: TodoAssignmentRecord, messageId: string, text: string): TodoAssignmentRecord | null {
        const updatedAt = Math.max(Date.now(), assignment.updatedAt + 1)
        const changed = this.db.query(`
            UPDATE todo_assignments SET result_message_id = ?, result = ?, updated_at = ?
            WHERE id = ? AND current IN (1, 2) AND completed_at IS NULL AND released_at IS NULL AND updated_at = ?
        `).run(messageId, text, updatedAt, assignment.id, assignment.updatedAt)
        return changed.changes ? { ...assignment, resultMessageId: messageId, result: text, updatedAt } : null
    }

    complete(assignment: TodoAssignmentRecord): TodoAssignmentRecord | null {
        const completedAt = Math.max(Date.now(), assignment.updatedAt + 1)
        const changed = this.db.query(`
            UPDATE todo_assignments SET completed_at = ?, updated_at = ?
            WHERE id = ? AND current IN (1, 2) AND completed_at IS NULL AND updated_at = ?
        `).run(completedAt, completedAt, assignment.id, assignment.updatedAt)
        return changed.changes ? { ...assignment, completedAt, updatedAt: completedAt } : null
    }

    release(assignment: TodoAssignmentRecord): TodoAssignmentRecord | null {
        if (assignment.releasedAt !== null) return assignment
        const releasedAt = Math.max(Date.now(), assignment.updatedAt + 1)
        const changed = this.db.query(`
            UPDATE todo_assignments SET released_at = ?, updated_at = ?
            WHERE id = ? AND current IN (1, 2) AND completed_at IS NULL AND released_at IS NULL AND updated_at = ?
        `).run(releasedAt, releasedAt, assignment.id, assignment.updatedAt)
        return changed.changes ? { ...assignment, releasedAt, updatedAt: releasedAt } : null
    }

    finishGroup(
        namespace: string,
        listId: string,
        taskId: string,
        expected: TodoAssignmentRecord[],
        action: 'complete' | 'release'
    ): boolean {
        return this.db.transaction(() => {
            const current = this.listCurrentForTask(namespace, listId, taskId)
            if (current.length !== expected.length || current.some((record, index) =>
                record.id !== expected[index].id || record.updatedAt !== expected[index].updatedAt)) return false
            for (const record of current) {
                if (record.completedAt !== null) continue
                const updated = action === 'complete' ? this.complete(record) : this.release(record)
                if (!updated) throw new Error('Todo assignment changed during group update')
            }
            return true
        }).immediate()
    }
}

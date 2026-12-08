import { Database } from 'bun:sqlite'
import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TodoAssignmentStore } from './todoAssignments'

const task = {
    namespace: 'owner', listId: 'list', taskId: 'task', sessionId: 'session',
    requestId: 'original', text: 'Do the original task',
}

const legacyAssignmentIndexes = `
    CREATE UNIQUE INDEX IF NOT EXISTS todo_assignment_task ON todo_assignments(namespace, list_id, task_id) WHERE current = 1;
    CREATE UNIQUE INDEX IF NOT EXISTS todo_assignment_session ON todo_assignments(namespace, session_id)
        WHERE current = 1 AND completed_at IS NULL AND released_at IS NULL;
`

describe('Todo assignment persistence', () => {
    it('keeps an existing single assignment as the primary when upgrading the published schema', () => {
        const db = new Database(':memory:')
        try {
            db.exec(`
                CREATE TABLE todo_assignments (
                    id TEXT PRIMARY KEY, namespace TEXT NOT NULL, list_id TEXT NOT NULL, task_id TEXT NOT NULL,
                    session_id TEXT NOT NULL, request_id TEXT NOT NULL, local_id TEXT NOT NULL, text TEXT NOT NULL,
                    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, result_message_id TEXT, result TEXT,
                    completed_at INTEGER, released_at INTEGER, spawn_machine_id TEXT, spawn_path TEXT,
                    spawn_dispatched_at INTEGER, current INTEGER NOT NULL DEFAULT 1, UNIQUE (namespace, request_id)
                );
                CREATE UNIQUE INDEX todo_assignment_task ON todo_assignments(namespace, list_id, task_id) WHERE current = 1;
                INSERT INTO todo_assignments (id, namespace, list_id, task_id, session_id, request_id, local_id, text, created_at, updated_at)
                VALUES ('original-id', 'owner', 'list', 'task', 'session', 'original', 'todo-assign:original-id', 'Do the original task', 1, 2);
            `)
            const store = new TodoAssignmentStore(db)
            const previous = store.byTask('owner', 'list', 'task')
            expect(previous).toMatchObject({ id: 'original-id', primaryAssignment: 1, roleId: null, localId: 'todo-assign:original-id' })
            if (!previous) throw new Error('Existing assignment was lost')
            expect(store.reserve(task)).toEqual({ status: 'ok', assignment: previous })
            expect(store.release(previous)).not.toBeNull()
            const primaryRole = { id: 'developer', name: 'Developer', description: '' }
            const collaboratorRole = { id: 'reviewer', name: 'Reviewer', description: '' }
            expect(store.reserve({ ...task, requestId: 'next', role: primaryRole }, [
                { ...task, sessionId: 'review', requestId: 'review', role: collaboratorRole },
            ]).status).toBe('ok')
            expect(new TodoAssignmentStore(db).listCurrentForTask('owner', 'list', 'task').map((record) => [record.primaryAssignment, record.roleId]))
                .toEqual([[1, 'developer'], [0, 'reviewer']])
        } finally { db.close() }
    })

    it('rejects a stale group completion before updating any participant', () => {
        const db = new Database(':memory:')
        try {
            const store = new TodoAssignmentStore(db)
            const reserved = store.reserve(task, [{ ...task, sessionId: 'review-session', requestId: 'review' }])
            expect(reserved.status).toBe('ok')
            const original = store.listCurrentForTask(task.namespace, task.listId, task.taskId)
            expect(store.linkResult(original[1], 'reply', 'Review result')).not.toBeNull()
            expect(store.finishGroup(task.namespace, task.listId, task.taskId, original, 'complete')).toBe(false)
            const current = store.listCurrentForTask(task.namespace, task.listId, task.taskId)
            expect(current.map(({ completedAt }) => completedAt)).toEqual([null, null])
            expect(store.finishGroup(task.namespace, task.listId, task.taskId, current, 'complete')).toBe(true)
            expect(store.listCurrentForTask(task.namespace, task.listId, task.taskId).every((record) => record.completedAt !== null)).toBe(true)
        } finally { db.close() }
    })

    it('allows the old Hub to rebuild its unique indexes after assigning and completing a group', () => {
        const db = new Database(':memory:')
        try {
            const store = new TodoAssignmentStore(db)
            const primaryRole = { id: 'developer', name: 'Developer', description: '' }
            const collaboratorRole = { id: 'reviewer', name: 'Reviewer', description: '' }
            const review = {
                ...task, sessionId: 'review', requestId: 'review', role: collaboratorRole,
                spawnMachineId: 'runner', spawnPath: '/project',
            }
            const reserved = store.reserve({ ...task, role: primaryRole }, [review])
            if (reserved.status !== 'ok') throw new Error(reserved.status)
            const group = store.listCurrentForTask(task.namespace, task.listId, task.taskId)
            const collaborator = group[1]
            expect(group).toHaveLength(2)
            expect(store.byId(task.namespace, collaborator.id)?.sessionId).toBe(review.sessionId)
            expect(store.claimSpawn(collaborator)).toBe(true)
            store.resetSpawn(collaborator)
            expect(store.byId(task.namespace, collaborator.id)?.spawnDispatchedAt).toBeNull()
            expect(store.reserve({ ...review, taskId: 'new', requestId: 'new' }).status).toBe('session_conflict')
            expect(store.finishGroup(task.namespace, task.listId, task.taskId, group, 'complete')).toBe(true)

            db.exec('DROP INDEX todo_assignment_task; DROP INDEX todo_assignment_session')
            expect(() => db.exec(legacyAssignmentIndexes)).not.toThrow()
            const legacyVisible = db.query<{ id: string }, []>('SELECT id FROM todo_assignments WHERE current = 1').all()
            expect(legacyVisible).toEqual([{ id: reserved.assignment.id }])
            const upgraded = new TodoAssignmentStore(db)
            expect(upgraded.listCurrentForTask(task.namespace, task.listId, task.taskId).map(({ primaryAssignment, completedAt }) => ({
                primaryAssignment, completed: completedAt !== null,
            }))).toEqual([{ primaryAssignment: 1, completed: true }, { primaryAssignment: 0, completed: true }])
            expect(upgraded.reserve({ ...task, requestId: 'new' }).status).toBe('ok')
            expect(upgraded.byId(task.namespace, collaborator.id)).toBeNull()
        } finally { db.close() }
    })

    it('migrates collaborators stored as current primary rows before rebuilding the legacy task index', () => {
        const db = new Database(':memory:')
        try {
            const store = new TodoAssignmentStore(db)
            const result = store.reserve(task, [{ ...task, sessionId: 'review', requestId: 'review' }])
            expect(result.status).toBe('ok')
            db.exec(`
                DROP INDEX todo_assignment_task;
                UPDATE todo_assignments SET current = 1 WHERE primary_assignment = 0;
            `)
            const upgraded = new TodoAssignmentStore(db)
            expect(upgraded.listCurrentForTask(task.namespace, task.listId, task.taskId)).toHaveLength(2)
            expect(db.query<{ current: number }, []>('SELECT current FROM todo_assignments ORDER BY primary_assignment DESC').all())
                .toEqual([{ current: 1 }, { current: 2 }])
            expect(() => db.exec(legacyAssignmentIndexes)).not.toThrow()
        } finally { db.close() }
    })

    it('preserves the original delivery key on restart and rejects stale or occupied assignments', () => {
        const directory = mkdtempSync(join(tmpdir(), 'hapi-todo-store-'))
        let db: Database | undefined
        try {
            const path = join(directory, 'db')
            db = new Database(path)
            const initial = new TodoAssignmentStore(db).reserve(task)
            if (initial.status !== 'ok') throw new Error(initial.status)
            db.close()

            db = new Database(path)
            const store = new TodoAssignmentStore(db)
            expect(store.reserve(task)).toEqual(initial)
            expect(store.reserve({ ...task, text: 'Changed text' }).status).toBe('request_conflict')
            expect(store.reserve({ ...task, taskId: 'other', requestId: 'another' }).status).toBe('session_conflict')
            expect(store.list('other')).toEqual([])

            const continued = store.continue(initial.assignment, 'followup', 'New instructions')
            if (continued.status !== 'ok') throw new Error(continued.status)
            expect(continued.assignment.localId).not.toBe(initial.assignment.localId)
            expect(store.byTask('owner', 'list', 'task')).toEqual(continued.assignment)
            expect(store.reserve(task).status).toBe('request_conflict')
            expect(store.linkResult(initial.assignment, 'old-reply', 'stale')).toBeNull()
            expect(store.release(continued.assignment)?.completedAt).toBeNull()
            expect(store.reserve({ ...task, taskId: 'other', requestId: 'another' }).status).toBe('ok')
        } finally {
            db?.close()
            rmSync(directory, { recursive: true, force: true })
        }
    })
})

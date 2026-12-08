import type { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import type { TodoSnapshot } from './todoOverview'

export type TodoRole = { id: string; name: string; description: string }
export type TodoObjective = { id: string; title: string }
export type TodoKeyResult = { id: string; objectiveId: string; title: string }
type TodoKeyResultTask = {
    listId: string
    taskId: string
    keyResultId: string
    title: string
    status: string
}

export function todoWorkspaceScope(namespace: string, accountKey?: string): string {
    return JSON.stringify([namespace, accountKey ?? 'default'])
}

export function recordTodoTaskObservations(db: Database, scope: string, tasks: TodoSnapshot['tasks']): void {
    const links = db.query<Pick<TodoKeyResultTask, 'listId' | 'taskId' | 'title' | 'status'>, [string]>(`
        SELECT list_id AS listId, task_id AS taskId, title, status FROM todo_key_result_tasks WHERE scope = ?
    `).all(scope)
    if (!links.length) return
    const byList = new Map(Object.entries(tasks).map(([listId, entries]) => [
        listId, new Map(entries.map((task) => [task.id, task])),
    ]))
    const update = db.query(`
        UPDATE todo_key_result_tasks SET title = ?, status = ? WHERE scope = ? AND list_id = ? AND task_id = ?
    `)
    for (const link of links) {
        const task = byList.get(link.listId)?.get(link.taskId)
        if (!task || (task.title === link.title && task.status === link.status)) continue
        update.run(task.title, task.status, scope, link.listId, link.taskId)
    }
}

export class TodoWorkspaceStore {
    constructor(private readonly db: Database) {
        db.exec(`
            CREATE TABLE IF NOT EXISTS todo_roles (
                scope TEXT NOT NULL,
                id TEXT NOT NULL,
                name TEXT NOT NULL COLLATE NOCASE,
                description TEXT NOT NULL,
                PRIMARY KEY (scope, id),
                UNIQUE (scope, name)
            );
            CREATE TABLE IF NOT EXISTS todo_objectives (
                scope TEXT NOT NULL,
                id TEXT NOT NULL,
                title TEXT NOT NULL,
                PRIMARY KEY (scope, id)
            );
            CREATE TABLE IF NOT EXISTS todo_key_results (
                scope TEXT NOT NULL,
                id TEXT NOT NULL,
                objective_id TEXT NOT NULL,
                title TEXT NOT NULL,
                PRIMARY KEY (scope, id),
                FOREIGN KEY (scope, objective_id) REFERENCES todo_objectives(scope, id)
            );
            CREATE TABLE IF NOT EXISTS todo_key_result_tasks (
                scope TEXT NOT NULL,
                list_id TEXT NOT NULL,
                task_id TEXT NOT NULL,
                key_result_id TEXT NOT NULL,
                title TEXT NOT NULL,
                status TEXT NOT NULL,
                PRIMARY KEY (scope, list_id, task_id),
                FOREIGN KEY (scope, key_result_id) REFERENCES todo_key_results(scope, id)
            );
        `)
    }

    roles(scope: string): TodoRole[] {
        return this.db.query<TodoRole, [string]>(`
            SELECT id, name, description FROM todo_roles WHERE scope = ? ORDER BY name, id
        `).all(scope)
    }

    createRole(scope: string, input: Omit<TodoRole, 'id'>): TodoRole | null {
        const role = { id: randomUUID(), ...input }
        const result = this.db.query(`
            INSERT INTO todo_roles (scope, id, name, description) VALUES (?, ?, ?, ?)
            ON CONFLICT (scope, name) DO NOTHING
        `).run(scope, role.id, role.name, role.description)
        return result.changes ? role : null
    }

    okr(scope: string) {
        const objectives = this.db.query<TodoObjective, [string]>(`
            SELECT id, title FROM todo_objectives WHERE scope = ? ORDER BY title, id
        `).all(scope)
        const keyResults = this.db.query<TodoKeyResult, [string]>(`
            SELECT id, objective_id AS objectiveId, title FROM todo_key_results WHERE scope = ? ORDER BY title, id
        `).all(scope)
        const links = this.db.query<TodoKeyResultTask, [string]>(`
            SELECT list_id AS listId, task_id AS taskId, key_result_id AS keyResultId, title, status
            FROM todo_key_result_tasks WHERE scope = ? ORDER BY title, list_id, task_id
        `).all(scope)
        return { objectives, keyResults, links }
    }

    createObjective(scope: string, title: string): TodoObjective {
        const id = randomUUID()
        this.db.query('INSERT INTO todo_objectives (scope, id, title) VALUES (?, ?, ?)').run(scope, id, title)
        return { id, title }
    }

    renameObjective(scope: string, id: string, title: string): boolean {
        return Boolean(this.db.query('UPDATE todo_objectives SET title = ? WHERE scope = ? AND id = ?').run(title, scope, id).changes)
    }

    createKeyResult(scope: string, objectiveId: string, title: string): TodoKeyResult | null {
        const id = randomUUID()
        const inserted = this.db.query(`
            INSERT INTO todo_key_results (scope, id, objective_id, title)
            SELECT scope, ?, id, ? FROM todo_objectives WHERE scope = ? AND id = ?
        `).run(id, title, scope, objectiveId)
        return inserted.changes ? { id, objectiveId, title } : null
    }

    renameKeyResult(scope: string, id: string, title: string): boolean {
        return Boolean(this.db.query('UPDATE todo_key_results SET title = ? WHERE scope = ? AND id = ?').run(title, scope, id).changes)
    }

    linkTask(scope: string, task: TodoKeyResultTask): boolean {
        const { listId, taskId, keyResultId, title, status } = task
        return Boolean(this.db.query(`
            INSERT INTO todo_key_result_tasks (scope, list_id, task_id, key_result_id, title, status)
            SELECT scope, ?, ?, id, ?, ? FROM todo_key_results WHERE scope = ? AND id = ?
            ON CONFLICT (scope, list_id, task_id) DO UPDATE SET
                key_result_id = excluded.key_result_id, title = excluded.title, status = excluded.status
        `).run(listId, taskId, title, status, scope, keyResultId).changes)
    }

    unlinkTask(scope: string, listId: string, taskId: string): void {
        this.db.query('DELETE FROM todo_key_result_tasks WHERE scope = ? AND list_id = ? AND task_id = ?').run(scope, listId, taskId)
    }

    updateTask(scope: string, listId: string, taskId: string, status: string): void {
        this.db.query('UPDATE todo_key_result_tasks SET status = ? WHERE scope = ? AND list_id = ? AND task_id = ?')
            .run(status, scope, listId, taskId)
    }
}

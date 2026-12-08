import type { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import type { TodoSourceTask } from '../web/todoMcp'
import { recordTodoTaskObservations, todoWorkspaceScope } from './todoWorkspace'

export type TodoSnapshot = {
    syncedAt: number
    lists: { id: string; displayName: string }[]
    tasks: Record<string, TodoSourceTask[]>
}

export type TodoListGroup = { id: string; name: string; listIds: string[] }

export class TodoOverviewStore {
    constructor(private readonly db: Database) {
        db.exec(`
            CREATE TABLE IF NOT EXISTS todo_snapshots (
                namespace TEXT NOT NULL,
                account_key TEXT NOT NULL,
                snapshot TEXT NOT NULL,
                PRIMARY KEY (namespace, account_key)
            );
            CREATE TABLE IF NOT EXISTS todo_list_groups (
                namespace TEXT NOT NULL,
                account_key TEXT NOT NULL,
                group_id TEXT NOT NULL,
                name TEXT NOT NULL,
                PRIMARY KEY (namespace, account_key, group_id)
            );
            CREATE TABLE IF NOT EXISTS todo_list_group_members (
                namespace TEXT NOT NULL,
                account_key TEXT NOT NULL,
                list_id TEXT NOT NULL,
                group_id TEXT NOT NULL,
                PRIMARY KEY (namespace, account_key, list_id),
                FOREIGN KEY (namespace, account_key, group_id)
                    REFERENCES todo_list_groups(namespace, account_key, group_id) ON DELETE CASCADE
            );
        `)
    }

    getSnapshot(namespace: string, accountKey: string): TodoSnapshot | null {
        const row = this.db.query<{ snapshot: string }, [string, string]>(`
            SELECT snapshot FROM todo_snapshots WHERE namespace = ? AND account_key = ?
        `).get(namespace, accountKey)
        return row ? JSON.parse(row.snapshot) as TodoSnapshot : null
    }

    saveSnapshot(namespace: string, accountKey: string, snapshot: TodoSnapshot): void {
        this.db.transaction(() => {
            this.writeSnapshot(namespace, accountKey, snapshot)
            recordTodoTaskObservations(this.db, todoWorkspaceScope(namespace, accountKey), snapshot.tasks)
        })()
    }

    markTaskCompleted(namespace: string, accountKey: string, listId: string, taskId: string): void {
        const snapshot = this.getSnapshot(namespace, accountKey)
        const tasks = snapshot && Object.hasOwn(snapshot.tasks, listId) ? snapshot.tasks[listId] : undefined
        const task = tasks?.find(({ id }) => id === taskId)
        if (snapshot && task && task.status !== 'completed') {
            task.status = 'completed'
            this.writeSnapshot(namespace, accountKey, snapshot)
        }
    }

    private writeSnapshot(namespace: string, accountKey: string, snapshot: TodoSnapshot): void {
        this.db.query(`
            INSERT INTO todo_snapshots (namespace, account_key, snapshot) VALUES (?, ?, ?)
            ON CONFLICT (namespace, account_key) DO UPDATE SET snapshot = excluded.snapshot
        `).run(namespace, accountKey, JSON.stringify(snapshot))
    }

    listGroups(namespace: string, accountKey: string): TodoListGroup[] {
        const rows = this.db.query<{ id: string; name: string; listId: string | null }, [string, string]>(`
            SELECT g.group_id AS id, g.name, m.list_id AS listId
            FROM todo_list_groups g
            LEFT JOIN todo_list_group_members m USING (namespace, account_key, group_id)
            WHERE g.namespace = ? AND g.account_key = ?
            ORDER BY g.rowid, m.rowid
        `).all(namespace, accountKey)
        const groups = new Map<string, TodoListGroup>()
        for (const row of rows) {
            let group = groups.get(row.id)
            if (!group) {
                group = { id: row.id, name: row.name, listIds: [] }
                groups.set(row.id, group)
            }
            if (row.listId !== null) group.listIds.push(row.listId)
        }
        return [...groups.values()]
    }

    createGroup(namespace: string, accountKey: string, name: string): void {
        this.db.query('INSERT INTO todo_list_groups VALUES (?, ?, ?, ?)').run(namespace, accountKey, randomUUID(), name)
    }

    renameGroup(namespace: string, accountKey: string, id: string, name: string): boolean {
        return this.db.query(`
            UPDATE todo_list_groups SET name = ? WHERE namespace = ? AND account_key = ? AND group_id = ?
        `).run(name, namespace, accountKey, id).changes > 0
    }

    deleteGroup(namespace: string, accountKey: string, id: string): boolean {
        return this.db.query(`
            DELETE FROM todo_list_groups WHERE namespace = ? AND account_key = ? AND group_id = ?
        `).run(namespace, accountKey, id).changes > 0
    }

    moveList(namespace: string, accountKey: string, listId: string, groupId: string | null): boolean {
        if (groupId === null) {
            this.db.query(`
                DELETE FROM todo_list_group_members WHERE namespace = ? AND account_key = ? AND list_id = ?
            `).run(namespace, accountKey, listId)
            return true
        }
        return this.db.query(`
            INSERT INTO todo_list_group_members (namespace, account_key, list_id, group_id)
            SELECT namespace, account_key, ?, group_id FROM todo_list_groups
            WHERE namespace = ? AND account_key = ? AND group_id = ?
            ON CONFLICT (namespace, account_key, list_id) DO UPDATE SET group_id = excluded.group_id
        `).run(listId, namespace, accountKey, groupId).changes > 0
    }
}

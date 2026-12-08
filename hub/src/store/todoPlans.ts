import type { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { emptyTodoPlan, type TodoConfirmedPlan, type TodoPlan, type TodoPlanningMessage } from '@hapi/protocol/todoPlanning'

export type TodoPlanKey = [namespace: string, listId: string, taskId: string]
export type TodoPlanningWorker = { sessionId: string; machineId: string }
export type TodoPlanningTurn = TodoPlanningWorker & { localId: string; startedAt: number }
type Conversation = {
    messages: TodoPlanningMessage[]
    worker: TodoPlanningWorker | null
    pending: TodoPlanningTurn | null
    failed: boolean
}
type Draft = Conversation & { revision: number; plan: TodoPlan }
type DraftRow = { revision: number; plan: string; conversation: string }
type ConfirmedRow = { id: string; revision: number; plan: string }
const emptyConversation: Conversation = { messages: [], worker: null, pending: null, failed: false }
const conversationLimit = 60

function confirmedFrom(row: ConfirmedRow | null): TodoConfirmedPlan | null {
    return row && { ...row, plan: JSON.parse(row.plan) }
}

export class TodoPlanStore {
    constructor(private readonly db: Database) {
        db.exec(`
            CREATE TABLE IF NOT EXISTS todo_plan_drafts (
                namespace TEXT NOT NULL,
                list_id TEXT NOT NULL,
                task_id TEXT NOT NULL,
                revision INTEGER NOT NULL,
                plan TEXT NOT NULL,
                conversation TEXT NOT NULL DEFAULT '{}',
                PRIMARY KEY (namespace, list_id, task_id)
            );
            CREATE TABLE IF NOT EXISTS todo_confirmed_plans (
                id TEXT PRIMARY KEY,
                namespace TEXT NOT NULL,
                list_id TEXT NOT NULL,
                task_id TEXT NOT NULL,
                revision INTEGER NOT NULL,
                plan TEXT NOT NULL,
                UNIQUE (namespace, list_id, task_id, revision)
            );
        `)
        const fields = db.query<{ name: string }, []>('PRAGMA table_info(todo_plan_drafts)').all()
        if (!fields.some(({ name }) => name === 'conversation')) {
            db.exec("ALTER TABLE todo_plan_drafts ADD COLUMN conversation TEXT NOT NULL DEFAULT '{}'")
        }
    }

    draft(key: TodoPlanKey): Draft {
        const row = this.db.query<DraftRow, TodoPlanKey>(`
            SELECT revision, plan, conversation FROM todo_plan_drafts
            WHERE namespace = ? AND list_id = ? AND task_id = ?
        `).get(...key)
        return row
            ? { ...emptyConversation, ...JSON.parse(row.conversation), revision: row.revision, plan: JSON.parse(row.plan) }
            : { ...emptyConversation, revision: 0, plan: emptyTodoPlan }
    }

    confirmedAt(key: TodoPlanKey, revision: number): TodoConfirmedPlan | null {
        return confirmedFrom(this.db.query<ConfirmedRow, [...TodoPlanKey, number]>(`
            SELECT id, revision, plan FROM todo_confirmed_plans
            WHERE namespace = ? AND list_id = ? AND task_id = ? AND revision = ?
        `).get(...key, revision))
    }

    confirmedById(key: TodoPlanKey, id: string): TodoConfirmedPlan | null {
        return confirmedFrom(this.db.query<ConfirmedRow, [...TodoPlanKey, string]>(`
            SELECT id, revision, plan FROM todo_confirmed_plans
            WHERE namespace = ? AND list_id = ? AND task_id = ? AND id = ?
        `).get(...key, id))
    }

    saveDraft(key: TodoPlanKey, revision: number, plan: TodoPlan): Draft | null {
        return this.db.transaction(() => {
            const current = this.draft(key)
            if (current.revision !== revision || current.pending) return null
            return this.writeDraft(key, current, { ...current, plan })
        }).immediate()
    }

    confirm(key: TodoPlanKey, revision: number, plan: TodoPlan): TodoConfirmedPlan | null {
        return this.db.transaction(() => {
            const current = this.draft(key)
            if (current.revision !== revision || current.pending) return null
            const next = this.writeDraft(key, current, { ...current, plan })
            const existing = this.confirmedAt(key, next.revision)
            if (existing) return existing
            const id = randomUUID()
            this.db.query(`
                INSERT INTO todo_confirmed_plans (id, namespace, list_id, task_id, revision, plan)
                VALUES (?, ?, ?, ?, ?, ?)
            `).run(id, ...key, next.revision, JSON.stringify(plan))
            return { id, revision: next.revision, plan }
        }).immediate()
    }

    startTurn(key: TodoPlanKey, revision: number, plan: TodoPlan, message: string, pending: TodoPlanningTurn): Draft | null {
        return this.db.transaction(() => {
            const current = this.draft(key)
            if (current.revision !== revision || current.pending) return null
            return this.writeDraft(key, current, {
                ...current, plan, pending, failed: false,
                worker: { sessionId: pending.sessionId, machineId: pending.machineId },
                messages: message ? [...current.messages.slice(1 - conversationLimit), { role: 'user', content: message }] : current.messages,
            })
        }).immediate()
    }

    finishTurn(key: TodoPlanKey, localId: string, response: { reply: string | null; plan: TodoPlan | null } | null): Draft {
        return this.db.transaction(() => {
            const current = this.draft(key)
            if (current.pending?.localId !== localId) return current
            return this.writeDraft(key, current, {
                ...current,
                plan: response?.plan ?? current.plan,
                messages: response?.reply
                    ? [...current.messages.slice(1 - conversationLimit), { role: 'assistant', content: response.reply }]
                    : current.messages,
                worker: response ? current.worker : null,
                pending: null,
                failed: !response,
            })
        }).immediate()
    }

    private writeDraft(key: TodoPlanKey, current: Draft, next: Draft): Draft {
        if (JSON.stringify(current) === JSON.stringify(next)) return current
        const { plan, messages, pending, worker, failed } = next
        const revision = current.revision + 1

        this.db.query(`
            INSERT INTO todo_plan_drafts (namespace, list_id, task_id, revision, plan, conversation)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(namespace, list_id, task_id) DO UPDATE SET
                revision = excluded.revision, plan = excluded.plan, conversation = excluded.conversation
        `).run(...key, revision, JSON.stringify(plan), JSON.stringify({ messages, pending, worker, failed }))
        return { ...next, revision }
    }
}

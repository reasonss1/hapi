import { z } from 'zod'

export const TODO_PLAN_FIELD_LIMIT = 2500
export const TODO_PLAN_CONTEXT_LIMIT = 6000
export const TODO_PLAN_MESSAGE_LIMIT = 2000

export const todoPlanSchema = z.object({
    scope: z.string().trim().max(TODO_PLAN_FIELD_LIMIT),
    steps: z.string().trim().max(TODO_PLAN_FIELD_LIMIT),
    acceptance: z.string().trim().max(TODO_PLAN_FIELD_LIMIT),
}).strict()

export type TodoPlan = z.infer<typeof todoPlanSchema>
export const emptyTodoPlan: TodoPlan = { scope: '', steps: '', acceptance: '' }

export type TodoConfirmedPlan = { id: string; revision: number; plan: TodoPlan }

export type TodoPlanningMessage = { role: 'user' | 'assistant'; content: string }

export type TodoPlanningState = {
    revision: number
    plan: TodoPlan
    confirmed: TodoConfirmedPlan | null
    messages: TodoPlanningMessage[]
    pending: boolean
    failed: boolean
    deviceName: string | null
}

export type TodoPlanChatRequest = {
    revision: number
    plan: TodoPlan
    requestId: string
    deviceName: string
    context: string
    text: string
    intent: 'clarify' | 'draft'
}

export function isTodoPlanComplete(plan: TodoPlan): boolean {
    return Boolean(plan.scope.trim() && plan.steps.trim() && plan.acceptance.trim())
}

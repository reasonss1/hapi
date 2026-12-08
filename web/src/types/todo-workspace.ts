import type { TodoAssignment } from './todo'

export type TodoRole = { id: string; name: string; description: string }
export type TodoRoleTarget = { roleId: string; machineId: string; path?: string }
export type TodoRoleSelection = { primaryRoleId?: string; collaborators: TodoRoleTarget[] }
export type TodoRoleAssignment = TodoAssignment & { role: TodoRole; primary: boolean }
export type TodoObjective = { id: string; title: string }
export type TodoKeyResult = { id: string; objectiveId: string; title: string }
export type TodoOkrTask = { listId: string; taskId: string; keyResultId: string; title: string; status: string }
export type TodoOkr = { objectives: TodoObjective[]; keyResults: TodoKeyResult[]; links: TodoOkrTask[] }

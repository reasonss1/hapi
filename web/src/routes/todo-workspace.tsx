import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import type { ApiClient } from '@/api/client'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { useTranslation } from '@/lib/use-translation'
import type { TodoRoleAssignment, TodoRoleSelection, TodoRoleTarget } from '@/types/todo-workspace'

const field = 'block w-full rounded-md border border-[var(--app-border)] bg-[var(--app-bg)] px-2 py-2 text-sm'
const errorClass = 'text-sm text-red-600'
const keyFor = (api: ApiClient, feature: 'roles' | 'okr') => ['todo', 'workspace', feature, api.getReadStateScope?.()] as const

function RoleLibrary({ api }: { api: ApiClient }) {
    const { t } = useTranslation()
    const queryClient = useQueryClient()
    const key = keyFor(api, 'roles')
    const roles = useQuery({ queryKey: key, queryFn: ({ signal }) => api.getTodoRoles(signal) })
    const [name, setName] = useState('')
    const [description, setDescription] = useState('')
    const create = useMutation({
        mutationFn: () => api.createTodoRole({ name, description }),
        onSuccess: () => {
            setName('')
            setDescription('')
            return queryClient.invalidateQueries({ queryKey: key })
        },
    })
    return (
        <div className="space-y-4">
            <ul className="space-y-2 text-sm">
                {roles.data?.roles.map((role) => (
                    <li key={role.id}>
                        <p className="font-medium">{role.name}</p>
                        {role.description ? <p className="whitespace-pre-wrap text-[var(--app-hint)]">{role.description}</p> : null}
                    </li>
                ))}
            </ul>
            <form className="space-y-2" onSubmit={(event) => {
                event.preventDefault()
                event.stopPropagation()
                if (name.trim() && !create.isPending) create.mutate()
            }}>
                <label className="block space-y-1 text-sm">
                    <span>{t('todo.roleName')}</span>
                    <input className={field} value={name} onChange={(event) => setName(event.target.value)} maxLength={80} />
                </label>
                <label className="block space-y-1 text-sm">
                    <span>{t('todo.roleDescription')}</span>
                    <textarea className={field} value={description} onChange={(event) => setDescription(event.target.value)} maxLength={1200} rows={3} />
                </label>
                <Button type="submit" disabled={!name.trim() || create.isPending}>{t('todo.createRole')}</Button>
                {roles.isError || create.isError ? <p role="alert" className={errorClass}>{t('todo.actionFailed')}</p> : null}
            </form>
        </div>
    )
}

export function TodoRolePicker({ api, devices, value, onChange }: {
    api: ApiClient
    devices: { id: string; label: string }[]
    value: TodoRoleSelection
    onChange: (value: TodoRoleSelection) => void
}) {
    const { t } = useTranslation()
    const roles = useQuery({ queryKey: keyFor(api, 'roles'), queryFn: ({ signal }) => api.getTodoRoles(signal) })
    const [manage, setManage] = useState(false)
    const options = roles.data?.roles ?? []
    const unused = options.find((role) => role.id !== value.primaryRoleId && !value.collaborators.some(({ roleId }) => roleId === role.id))

    function update(index: number, change: Partial<TodoRoleTarget>) {
        onChange({ ...value, collaborators: value.collaborators.map((target, i) => i === index ? { ...target, ...change } : target) })
    }

    return (
        <fieldset className="space-y-3 border-t border-[var(--app-border)] pt-3">
            <div className="flex items-center justify-between">
                <span className="text-sm font-medium">{t('todo.roles')}</span>
                <Button size="sm" variant="outline" type="button" onClick={() => setManage(true)}>{t('todo.manageRoles')}</Button>
            </div>
            {options.length ? (
                <label className="block space-y-1 text-sm">
                    <span>{t('todo.primaryRole')}</span>
                    <select className={field} value={value.primaryRoleId ?? ''} onChange={(event) => {
                        const primaryRoleId = event.target.value || undefined
                        onChange({ primaryRoleId, collaborators: primaryRoleId ? value.collaborators : [] })
                    }}>
                        <option value="">{t('todo.noRole')}</option>
                        {options.filter((role) => !value.collaborators.some(({ roleId }) => roleId === role.id)).map((role) => (
                            <option key={role.id} value={role.id}>{role.name}</option>
                        ))}
                    </select>
                </label>
            ) : null}
            {value.collaborators.map((target, index) => (
                <div key={index} className="space-y-2 rounded-md border border-[var(--app-border)] p-2">
                    <label className="block space-y-1 text-sm">
                        <span>{t('todo.collaboratorRole')}</span>
                        <select className={field} value={target.roleId} onChange={(event) => update(index, { roleId: event.target.value })}>
                            {options.filter((role) => role.id !== value.primaryRoleId && !value.collaborators.some(
                                (other, i) => i !== index && other.roleId === role.id,
                            )).map((role) => <option key={role.id} value={role.id}>{role.name}</option>)}
                        </select>
                    </label>
                    <label className="block space-y-1 text-sm">
                        <span>{t('todo.roleAgent')}</span>
                        <select className={field} value={target.machineId} onChange={(event) => update(index, { machineId: event.target.value, path: '' })}>
                            <option value="" disabled>{t('todo.selectDevice')}</option>
                            {devices.map((device) => <option key={device.id} value={device.id}>{device.label} · Codex</option>)}
                        </select>
                    </label>
                    <label className="block space-y-1 text-sm">
                        <span>{t('todo.directory')}</span>
                        <input className={field} value={target.path ?? ''} placeholder={t('todo.defaultDirectory')}
                            onChange={(event) => update(index, { path: event.target.value })} />
                    </label>
                    <Button type="button" variant="outline" size="sm" onClick={() => onChange({
                        ...value, collaborators: value.collaborators.filter((_, i) => index !== i),
                    })}>{t('todo.removeRole')}</Button>
                </div>
            ))}
            {value.primaryRoleId && unused && devices.length && value.collaborators.length < 8 ? (
                <Button type="button" size="sm" variant="outline" onClick={() => onChange({
                    ...value, collaborators: [...value.collaborators, { roleId: unused.id, machineId: devices[0].id }],
                })}>{t('todo.addCollaborator')}</Button>
            ) : null}
            <Dialog open={manage} onOpenChange={setManage}>
                <DialogContent className="max-h-[85vh] overflow-auto">
                    <DialogTitle>{t('todo.manageRoles')}</DialogTitle>
                    <RoleLibrary api={api} />
                </DialogContent>
            </Dialog>
        </fieldset>
    )
}

export function TodoRoleProgress({ api, listId, taskId, participants, refresh }: {
    api: ApiClient
    listId: string
    taskId: string
    participants: TodoRoleAssignment[]
    refresh: () => Promise<void>
}) {
    const { t } = useTranslation()
    const retry = useMutation({
        mutationFn: (id: string) => api.retryTodoRoleAssignment(listId, taskId, id),
        onSettled: refresh,
    })
    if (!participants.length) return null
    return (
        <section className="space-y-2 border-t border-[var(--app-border)] pt-3">
            <h3 className="text-sm font-semibold">{t('todo.roleProgress')}</h3>
            {participants.map((participant) => (
                <div key={participant.id} className="space-y-1 rounded-md border border-[var(--app-border)] p-2 text-sm">
                    <p className="font-medium">
                        {participant.role.name} · {t(participant.primary ? 'todo.primaryRole' : 'todo.collaboratorRole')}
                    </p>
                    {participant.role.description ? <p className="whitespace-pre-wrap">{participant.role.description}</p> : null}
                    <p>{t(`todo.phase.${participant.phase}`)}</p>
                    {participant.progress ? <p>{t('todo.progress', { completed: participant.progress.completed, total: participant.progress.total })} {participant.progress.current}</p> : null}
                    {participant.result ? <p className="whitespace-pre-wrap break-words">{participant.result}</p> : null}
                    <Link to="/sessions/$sessionId" params={{ sessionId: participant.sessionId }} className="text-[var(--app-link)] hover:underline">
                        {t('todo.openSession')}
                    </Link>
                    {participant.phase === 'failed' ? (
                        <Button type="button" size="sm" variant="outline" className="ml-2" disabled={retry.isPending}
                            onClick={() => retry.mutate(participant.id)}>{t('todo.retryDelivery')}</Button>
                    ) : null}
                </div>
            ))}
            {retry.isError ? <p role="alert" className={errorClass}>{t('todo.actionFailed')}</p> : null}
        </section>
    )
}

function OkrTitleForm({ label, initial = '', save, done }: {
    label: string
    initial?: string
    save: (title: string) => Promise<unknown>
    done: () => void
}) {
    const { t } = useTranslation()
    const [title, setTitle] = useState(initial)
    const mutation = useMutation({ mutationFn: () => save(title), onSuccess: () => { setTitle(''); done() } })
    return (
        <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => { event.preventDefault(); if (title.trim() && !mutation.isPending) mutation.mutate() }}>
            <label className="min-w-32 flex-1 text-sm">
                <span>{label}</span>
                <input className={field} maxLength={200} value={title} onChange={(event) => setTitle(event.target.value)} />
            </label>
            <Button size="sm" type="submit" disabled={!title.trim() || mutation.isPending}>{t('todo.save')}</Button>
            {mutation.isError ? <p role="alert" className={errorClass}>{t('todo.actionFailed')}</p> : null}
        </form>
    )
}

function OkrContents({ api, onNavigate, focus }: { api: ApiClient; onNavigate: () => void; focus?: string }) {
    const { t } = useTranslation()
    const queryClient = useQueryClient()
    const queryKey = keyFor(api, 'okr')
    const { data, isError } = useQuery({ queryKey, queryFn: ({ signal }) => api.getTodoOkr(signal) })
    const [editor, setEditor] = useState<string | null>(null)
    const result = data?.keyResults.find((item) => item.id === focus)
    const refresh = () => {
        setEditor(null)
        void queryClient.invalidateQueries({ queryKey })
    }
    return (
        <div className="space-y-4">
            {isError ? <p role="alert" className={errorClass}>{t('todo.actionFailed')}</p> : null}
            {data?.objectives.filter((objective) => !result || objective.id === result.objectiveId).map((objective) => (
                <section key={objective.id} className="space-y-2 rounded-lg border border-[var(--app-border)] p-3">
                    <div className="flex items-center justify-between gap-2">
                        <h3 className="break-words font-semibold">{objective.title}</h3>
                        <Button type="button" size="sm" variant="outline" onClick={() => setEditor(objective.id)}>{t('todo.edit')}</Button>
                    </div>
                    {editor === objective.id ? <OkrTitleForm label={t('todo.objective')} initial={objective.title}
                        save={(title) => api.saveTodoObjective(title, objective.id)} done={refresh} /> : null}
                    {data.keyResults.filter((item) => item.objectiveId === objective.id && (!result || item.id === result.id)).map((item) => {
                        const tasks = data.links.filter((link) => link.keyResultId === item.id)
                        return (
                            <div key={item.id} className="space-y-2 border-t border-[var(--app-border)] pt-2">
                                <div className="flex items-center justify-between gap-2 text-sm">
                                    <h4 className="break-words font-medium">{item.title}</h4>
                                    <Button type="button" size="sm" variant="outline" onClick={() => setEditor(item.id)}>{t('todo.edit')}</Button>
                                </div>
                                {editor === item.id ? <OkrTitleForm label={t('todo.keyResult')} initial={item.title}
                                    save={(title) => api.saveTodoKeyResult(objective.id, title, item.id)} done={refresh} /> : null}
                                <p className="text-xs text-[var(--app-hint)]">
                                    {t('todo.okrTaskCount', { completed: tasks.filter((task) => task.status === 'completed').length, total: tasks.length })}
                                </p>
                                <ul className="space-y-1 text-sm">
                                    {tasks.map((task) => (
                                        <li key={JSON.stringify([task.listId, task.taskId])}>
                                            <Link to="/todos" search={{ list: task.listId, task: task.taskId, filter: task.status === 'completed' ? 'completed' : undefined }}
                                                onClick={onNavigate} className="text-[var(--app-link)] hover:underline">{task.title}</Link>
                                            {task.status === 'completed' ? <span className="ml-2 text-[var(--app-hint)]">{t('todo.phase.completed')}</span> : null}
                                        </li>
                                    ))}
                                </ul>
                            </div>
                        )
                    })}
                    {!focus ? <OkrTitleForm label={t('todo.newKeyResult')} save={(title) => api.saveTodoKeyResult(objective.id, title)} done={refresh} /> : null}
                </section>
            ))}
            {!focus ? <OkrTitleForm label={t('todo.newObjective')} save={(title) => api.saveTodoObjective(title)} done={refresh} /> : null}
        </div>
    )
}

function OkrDialog({ api, open, onOpenChange, focus }: { api: ApiClient; open: boolean; onOpenChange: (open: boolean) => void; focus?: string }) {
    const { t } = useTranslation()
    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="max-h-[85vh] overflow-auto">
                <DialogTitle>{t('todo.okr')}</DialogTitle>
                <OkrContents api={api} focus={focus} onNavigate={() => onOpenChange(false)} />
            </DialogContent>
        </Dialog>
    )
}

export function TodoWorkspaceActions({ api }: { api: ApiClient }) {
    const { t } = useTranslation()
    const [dialog, setDialog] = useState<'roles' | 'okr' | null>(null)
    return (
        <div className="flex gap-1">
            <Button type="button" size="sm" variant="outline" onClick={() => setDialog('roles')}>{t('todo.roles')}</Button>
            <Button type="button" size="sm" variant="outline" onClick={() => setDialog('okr')}>{t('todo.okr')}</Button>
            <Dialog open={dialog === 'roles'} onOpenChange={(open) => { if (!open) setDialog(null) }}>
                <DialogContent className="max-h-[85vh] overflow-auto">
                    <DialogTitle>{t('todo.manageRoles')}</DialogTitle>
                    <RoleLibrary api={api} />
                </DialogContent>
            </Dialog>
            <OkrDialog api={api} open={dialog === 'okr'} onOpenChange={(open) => { if (!open) setDialog(null) }} />
        </div>
    )
}

export function TodoOkrLink({ api, listId, taskId }: { api: ApiClient; listId: string; taskId: string }) {
    const { t } = useTranslation()
    const queryClient = useQueryClient()
    const queryKey = keyFor(api, 'okr')
    const { data, isError } = useQuery({ queryKey, queryFn: ({ signal }) => api.getTodoOkr(signal) })
    const [open, setOpen] = useState(false)
    const link = data?.links.find((item) => item.listId === listId && item.taskId === taskId)
    const mutation = useMutation({
        mutationFn: (keyResultId: string | null) => api.linkTodoKeyResult(listId, taskId, keyResultId),
        onSuccess: () => queryClient.invalidateQueries({ queryKey }),
    })
    return (
        <section className="flex flex-wrap items-end gap-2 border-t border-[var(--app-border)] pt-3">
            <label className="min-w-40 flex-1 text-sm">
                <span>{t('todo.keyResult')}</span>
                <select className={field} value={link?.keyResultId ?? ''} disabled={!data || mutation.isPending}
                    onChange={(event) => mutation.mutate(event.target.value || null)}>
                    <option value="">{t('todo.noKeyResult')}</option>
                    {data?.objectives.map((objective) => (
                        <optgroup key={objective.id} label={objective.title}>
                            {data.keyResults.filter((item) => item.objectiveId === objective.id).map((item) => (
                                <option key={item.id} value={item.id}>{item.title}</option>
                            ))}
                        </optgroup>
                    ))}
                </select>
            </label>
            <Button size="sm" type="button" variant="outline" onClick={() => setOpen(true)}>{t('todo.okr')}</Button>
            {isError || mutation.isError ? <p role="alert" className={errorClass}>{t('todo.actionFailed')}</p> : null}
            <OkrDialog api={api} open={open} onOpenChange={setOpen} focus={link?.keyResultId} />
        </section>
    )
}

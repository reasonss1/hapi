import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import { TaskListIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { queryKeys } from '@/lib/query-keys'
import { useTranslation } from '@/lib/use-translation'
import type { TodoList, TodoListGroup } from '@/types/todo'

export function useTodoOverview(api: ApiClient, scope: string | null, enabled: boolean) {
    const queryClient = useQueryClient()
    const overviewKey = queryKeys.todoOverview(scope)
    const overview = useQuery({
        queryKey: overviewKey,
        queryFn: ({ signal }) => api.getTodoOverview(signal),
        enabled,
        retry: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
    })
    const groups = useQuery({
        queryKey: queryKeys.todoListGroups(scope),
        queryFn: ({ signal }) => api.getTodoListGroups(signal),
        enabled,
        retry: false,
    })
    const { mutate, ...sync } = useMutation({
        mutationFn: ({ api: source }: { api: ApiClient; scope: string | null }) => source.syncTodoOverview(),
        onSuccess: async (data, source) => {
            const key = queryKeys.todoOverview(source.scope)
            await queryClient.cancelQueries({ queryKey: key })
            queryClient.setQueryData(key, data)
        },
    })
    const opened = useRef<{ scope: string | null } | null>(null)
    useEffect(() => {
        if (!enabled || opened.current?.scope === scope) return
        opened.current = { scope }
        mutate({ api, scope })
    }, [api, enabled, mutate, scope])
    return { overview, groups, sync: { ...sync, retry: () => mutate({ api, scope }) } }
}

export function TodoListNavigation({ lists, groups, listId, onSelect }: {
    lists: TodoList[]
    groups: TodoListGroup[]
    listId?: string
    onSelect: (listId?: string) => void
}) {
    const { t } = useTranslation()
    const byId = new Map(lists.map((list) => [list.id, list]))
    const grouped = new Set(groups.flatMap((group) => group.listIds))

    function listButton(label: string, id?: string) {
        return <button type="button" key={id ?? ''} aria-current={id === listId ? 'page' : undefined}
            onClick={() => onSelect(id)}
            className="flex w-full items-center gap-3 rounded-md px-3 py-2 text-left text-sm hover:bg-[var(--app-secondary-bg)] aria-current:bg-[var(--app-secondary-bg)] aria-current:font-medium">
            <TaskListIcon className="h-5 w-5 shrink-0 text-[var(--app-link)]" />
            <span className="min-w-0 truncate">{label}</span>
        </button>
    }

    return <>
        {listButton(t('todo.allTasks'))}
        {groups.map((group) => (
            <details key={group.id} open={listId !== undefined && group.listIds.includes(listId) || undefined}>
                <summary className="cursor-pointer break-words rounded-md px-3 py-2 text-sm font-medium hover:bg-[var(--app-secondary-bg)]">{group.name}</summary>
                <div className="pl-3">
                    {group.listIds.flatMap((id) => {
                        const list = byId.get(id)
                        return list ? [listButton(list.displayName, list.id)] : []
                    })}
                </div>
            </details>
        ))}
        {lists.filter((list) => !grouped.has(list.id)).map((list) => listButton(list.displayName, list.id))}
    </>
}

type GroupEdit =
    | { type: 'create'; name: string }
    | { type: 'rename'; id: string; name: string }
    | { type: 'delete'; id: string }
    | { type: 'move'; id: string; groupId: string | null }

const inputClass = 'min-w-0 flex-1 rounded-md border border-[var(--app-border)] bg-[var(--app-bg)] px-2 py-1.5 text-sm'

function GroupNameEditor({ group, busy, update }: {
    group: TodoListGroup
    busy: boolean
    update: (edit: GroupEdit) => void
}) {
    const { t } = useTranslation()
    const [name, setName] = useState(group.name)
    const changed = name.trim() && name.trim() !== group.name
    return <form className="flex items-center gap-2" onSubmit={(event) => {
        event.preventDefault()
        if (changed) update({ type: 'rename', id: group.id, name: name.trim() })
    }}>
        <input className={inputClass} aria-label={t('todo.renameGroup', { name: group.name })}
            value={name} maxLength={100} onChange={(event) => setName(event.target.value)} />
        <Button type="submit" size="sm" variant="outline" disabled={busy || !changed}>{t('todo.saveGroup')}</Button>
        <Button type="button" size="sm" variant="outline" disabled={busy}
            aria-label={t('todo.deleteGroup', { name: group.name })} onClick={() => update({ type: 'delete', id: group.id })}>
            {t('todo.removeGroup')}
        </Button>
    </form>
}

export function TodoGroupEditor({ api, scope, groups, lists }: {
    api: ApiClient
    scope: string | null
    groups: TodoListGroup[]
    lists: TodoList[]
}) {
    const { t } = useTranslation()
    const [name, setName] = useState('')
    const queryClient = useQueryClient()
    const groupsKey = queryKeys.todoListGroups(scope)
    const edit = useMutation({
        mutationFn: (action: GroupEdit) => {
            switch (action.type) {
                case 'create': return api.createTodoListGroup(action.name)
                case 'rename': return api.renameTodoListGroup(action.id, action.name)
                case 'delete': return api.deleteTodoListGroup(action.id)
                case 'move': return api.moveTodoListToGroup(action.id, action.groupId)
            }
        },
        onSuccess: async (data, action) => {
            await queryClient.cancelQueries({ queryKey: groupsKey })
            queryClient.setQueryData(groupsKey, data)
            if (action.type === 'create') setName('')
        },
    })
    const groupByList = new Map(groups.flatMap((group) => group.listIds.map((id) => [id, group.id] as const)))

    return <Dialog>
        <DialogTrigger asChild>
            <Button size="sm" variant="outline">{t('todo.manageGroups')}</Button>
        </DialogTrigger>
        <DialogContent className="app-scroll-y max-h-[calc(100dvh-2rem)]">
            <DialogHeader>
                <DialogTitle>{t('todo.manageGroups')}</DialogTitle>
                <DialogDescription>{t('todo.groupDescription')}</DialogDescription>
            </DialogHeader>
            <div className="space-y-3 pt-3">
                <form className="flex items-center gap-2" onSubmit={(event) => {
                    event.preventDefault()
                    if (name.trim()) edit.mutate({ type: 'create', name: name.trim() })
                }}>
                    <input className={inputClass} aria-label={t('todo.newGroupName')} placeholder={t('todo.newGroupName')}
                        value={name} maxLength={100} onChange={(event) => setName(event.target.value)} />
                    <Button type="submit" size="sm" disabled={edit.isPending || !name.trim()}>{t('todo.addGroup')}</Button>
                </form>
                {groups.map((group) => <GroupNameEditor key={JSON.stringify([group.id, group.name])} group={group}
                    busy={edit.isPending} update={edit.mutate} />)}
                {groups.length && lists.length ? <div className="space-y-2 border-t border-[var(--app-border)] pt-3">
                    {lists.map((list) => (
                        <label key={list.id} className="flex items-center gap-3 text-sm">
                            <span className="min-w-0 flex-1 break-words">{list.displayName}</span>
                            <select className={inputClass} disabled={edit.isPending} value={groupByList.get(list.id) ?? ''}
                                aria-label={t('todo.groupForList', { list: list.displayName })}
                                onChange={(event) => edit.mutate({ type: 'move', id: list.id, groupId: event.target.value || null })}>
                                <option value="">{t('todo.ungrouped')}</option>
                                {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
                            </select>
                        </label>
                    ))}
                </div> : null}
                {edit.isError ? <p role="alert" className="text-sm">{t('todo.groupSaveFailed')}</p> : null}
            </div>
        </DialogContent>
    </Dialog>
}

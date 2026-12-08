import { useEffect, useRef, useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import {
    isTodoPlanComplete,
    TODO_PLAN_CONTEXT_LIMIT,
    TODO_PLAN_FIELD_LIMIT,
    TODO_PLAN_MESSAGE_LIMIT,
    type TodoPlanChatRequest,
    type TodoPlanningState,
} from '@hapi/protocol/todoPlanning'
import { ApiError, type ApiClient } from '@/api/client'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { randomId } from '@/lib/randomId'
import { useTranslation } from '@/lib/use-translation'

const fields = ['scope', 'steps', 'acceptance'] as const
const inputClass = 'block w-full rounded-md border border-[var(--app-border)] bg-[var(--app-bg)] p-2'

export function TodoPlanDialog({ api, listId, taskId, title, notes, initial, onSaved, onClose }: {
    api: ApiClient
    listId: string
    taskId: string
    title: string
    notes: string | null
    initial: TodoPlanningState
    onSaved: (state: TodoPlanningState) => void
    onClose: () => void
}) {
    const { t } = useTranslation()
    const [saved, setSaved] = useState(initial)
    const [draft, setDraft] = useState(initial.plan)
    const [message, setMessage] = useState('')
    const [pollFailed, setPollFailed] = useState(false)
    const request = useRef<{ id: string; fingerprint: string } | null>(null)
    const context = [title, notes].filter(Boolean).join('\n\n').slice(0, TODO_PLAN_CONTEXT_LIMIT)
    const deviceName = saved.deviceName
    const dirty = fields.some((field) => draft[field] !== saved.plan[field])
    const pending = saved.pending === true

    useEffect(() => {
        if (!pending) return
        const abort = new AbortController()
        let timer: ReturnType<typeof setTimeout>
        async function poll() {
            try {
                const state = await api.getTodoPlanning(listId, taskId, abort.signal)
                if (abort.signal.aborted) return
                setPollFailed(false)
                if (!state.pending) {
                    setSaved(state)
                    setDraft(state.plan)
                    onSaved(state)
                    return
                }
            } catch {
                if (abort.signal.aborted) return
                setPollFailed(true)
            }
            timer = setTimeout(() => void poll(), 1000)
        }
        timer = setTimeout(() => void poll(), 1000)
        return () => {
            abort.abort()
            clearTimeout(timer)
        }
    }, [api, listId, onSaved, pending, taskId])

    const operation = useMutation({
        mutationFn: async (mode: 'save' | 'close' | 'confirm' | 'reload') => {
            if (mode === 'reload') return await api.getTodoPlanning(listId, taskId)
            if (mode === 'confirm') {
                const confirmed = await api.confirmTodoPlan(listId, taskId, saved.revision, draft)
                return { ...saved, ...confirmed, confirmed }
            }
            return await api.saveTodoPlan(listId, taskId, saved.revision, draft)
        },
        onSuccess: (state, mode) => {
            setSaved(state)
            setDraft(state.plan)
            onSaved(state)
            if (mode === 'close' || mode === 'confirm') onClose()
        },
    })
    const chat = useMutation({
        mutationFn: (body: TodoPlanChatRequest) => api.chatTodoPlan(listId, taskId, body),
        onSuccess: (state) => {
            request.current = null
            setPollFailed(false)
            setMessage('')
            setSaved(state)
            setDraft(state.plan)
            onSaved(state)
        },
    })
    const busy = pending || chat.isPending || operation.isPending
    const deviceChanged = chat.error instanceof ApiError && chat.error.code === 'todo_plan_device_changed'
    const conflict = deviceChanged || [operation.error, chat.error].some((error) => error instanceof ApiError && error.code === 'todo_plan_changed')
    const unavailable = chat.error instanceof ApiError && chat.error.code === 'todo_plan_worker_unavailable'

    function send(intent: 'clarify' | 'draft') {
        const text = message.trim()
        if (busy || !deviceName || deviceChanged || (intent === 'clarify' && !text)) return
        const fingerprint = JSON.stringify([intent, deviceName, context, text, saved.revision, draft])
        if (request.current?.fingerprint !== fingerprint) request.current = { id: randomId(), fingerprint }
        chat.mutate({ revision: saved.revision, plan: draft, requestId: request.current.id, deviceName, context, text, intent })
    }

    function close() {
        if (operation.isPending || chat.isPending) return
        if (dirty) operation.mutate('close')
        else onClose()
    }

    return (
        <Dialog open onOpenChange={(open) => { if (!open) close() }}>
            <DialogContent className="flex max-h-[calc(100dvh-32px)] max-w-xl flex-col overflow-hidden">
                <DialogHeader>
                    <DialogTitle>{t('todo.plan.title')}</DialogTitle>
                    <DialogDescription>{t('todo.plan.description', { title })}</DialogDescription>
                </DialogHeader>
                <div className="space-y-3 overflow-y-auto px-0.5 pb-0.5">
                    <section className="space-y-2 rounded-lg border border-[var(--app-border)] p-3 text-sm">
                        <p>{deviceName ? t('todo.plan.chatDescription', { device: deviceName }) : t('todo.plan.deviceUnconfigured')}</p>
                        <div className="space-y-1">
                            <h3 className="font-medium">{t('todo.plan.contextPreview')}</h3>
                            <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-words rounded-md bg-[var(--app-subtle-bg)] p-2 font-sans">{context}</pre>
                        </div>
                        {saved.messages?.length ? (
                            <ol className="max-h-60 space-y-2 overflow-auto" aria-live="polite">
                                {saved.messages.map((entry, index) => (
                                    <li key={index} className="rounded-md border border-[var(--app-border)] p-2">
                                        <p className="text-xs font-medium">{t(entry.role === 'user' ? 'todo.plan.you' : 'todo.plan.codex')}</p>
                                        <p className="whitespace-pre-wrap break-words">{entry.content}</p>
                                    </li>
                                ))}
                            </ol>
                        ) : null}
                        <label className="block space-y-1">
                            <span>{t('todo.plan.message')}</span>
                            <textarea value={message} maxLength={TODO_PLAN_MESSAGE_LIMIT} rows={2} disabled={busy || !deviceName}
                                className={inputClass} onChange={(event) => setMessage(event.target.value)} />
                        </label>
                        <div className="flex flex-wrap items-center gap-2">
                            <Button type="button" size="sm" variant="outline" disabled={busy || !deviceName || deviceChanged || !message.trim()} onClick={() => send('clarify')}>
                                {t('todo.plan.ask')}
                            </Button>
                            <Button type="button" size="sm" variant="outline" disabled={busy || !deviceName || deviceChanged} onClick={() => send('draft')}>
                                {t('todo.plan.draft')}
                            </Button>
                            {pending || chat.isPending ? <p role="status">{t(pollFailed ? 'todo.plan.pollFailed' : 'todo.plan.waiting')}</p> : null}
                        </div>
                        {deviceName && (unavailable || saved.failed || (chat.isError && !conflict)) ? (
                            <p role="alert" className="text-red-600">
                                {t(unavailable ? 'todo.plan.workerUnavailable' : 'todo.plan.chatFailed', { device: deviceName })}
                            </p>
                        ) : null}
                    </section>
                    {fields.map((field) => (
                        <label key={field} className="block space-y-1 text-sm">
                            <span>{t(`todo.plan.field.${field}`)}</span>
                            <textarea value={draft[field]} rows={3} maxLength={TODO_PLAN_FIELD_LIMIT} disabled={busy}
                                className={inputClass}
                                onChange={(event) => setDraft({ ...draft, [field]: event.target.value })} />
                        </label>
                    ))}
                    {operation.isError || conflict ? (
                        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-red-600">
                            <span>{t(deviceChanged ? 'todo.plan.deviceChanged' : conflict ? 'todo.plan.conflict' : 'todo.plan.saveFailed')}</span>
                            {conflict ? (
                                <Button size="sm" variant="outline" type="button" disabled={busy} onClick={() => {
                                    chat.reset()
                                    operation.mutate('reload')
                                }}>
                                    {t('todo.plan.reload')}
                                </Button>
                            ) : null}
                        </div>
                    ) : null}
                </div>
                <div className="flex flex-wrap justify-end gap-2">
                    <Button type="button" variant="outline" disabled={!dirty || busy} onClick={() => operation.mutate('save')}>
                        {t('todo.plan.save')}
                    </Button>
                    <Button type="button" disabled={!isTodoPlanComplete(draft) || busy} onClick={() => operation.mutate('confirm')}>
                        {t('todo.plan.confirm')}
                    </Button>
                </div>
            </DialogContent>
        </Dialog>
    )
}

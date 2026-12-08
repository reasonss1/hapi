import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TodoPlanningState } from '@hapi/protocol/todoPlanning'
import type { ApiClient } from '@/api/client'
import { TodoPlanDialog } from '@/components/TodoPlanDialog'
import { I18nProvider } from '@/lib/i18n-context'

const title = 'Review login retry'
const notes = 'Check the retry case before scheduling development.'
const context = title + '\n\n' + notes
const deviceName = 'Approved planning device fixture'
const state: TodoPlanningState = {
    revision: 2,
    plan: { scope: 'Login and retry', steps: 'Reproduce the failed login', acceptance: 'Retry succeeds' },
    confirmed: null,
    messages: [],
    pending: false,
    failed: false,
    deviceName,
}

function mount(initial = state) {
    const chatTodoPlan = vi.fn()
    const getTodoPlanning = vi.fn()
    const saveTodoPlan = vi.fn()
    const confirmTodoPlan = vi.fn()
    const onSaved = vi.fn()
    const api = { chatTodoPlan, getTodoPlanning, saveTodoPlan, confirmTodoPlan } as unknown as ApiClient
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    render(<QueryClientProvider client={client}><I18nProvider>
        <TodoPlanDialog api={api} listId="list" taskId="task" title={title} notes={notes}
            initial={initial} onSaved={onSaved} onClose={vi.fn()} />
    </I18nProvider></QueryClientProvider>)
    return { chatTodoPlan, getTodoPlanning, saveTodoPlan, confirmTodoPlan, onSaved }
}

describe('Todo AI plan dialog', () => {
    beforeEach(() => localStorage.setItem('hapi-lang', 'en'))
    afterEach(cleanup)

    it('does not call the planner when opening or editing the dialog', () => {
        const { chatTodoPlan, getTodoPlanning, saveTodoPlan, confirmTodoPlan } = mount()
        const dialog = screen.getByRole('dialog', { name: 'Work plan' })
        fireEvent.change(within(dialog).getByRole('textbox', { name: 'Scope' }), { target: { value: 'Retry after expiry' } })
        fireEvent.change(within(dialog).getByRole('textbox', { name: 'Message' }), { target: { value: 'Which login paths are covered?' } })
        expect(chatTodoPlan).not.toHaveBeenCalled()
        expect(getTodoPlanning).not.toHaveBeenCalled()
        expect(saveTodoPlan).not.toHaveBeenCalled()
        expect(confirmTodoPlan).not.toHaveBeenCalled()
    })

    it('sends the visible preview, message and draft only when the user clicks Ask Codex', async () => {
        const { chatTodoPlan } = mount()
        const text = 'Which login paths are covered?'
        chatTodoPlan.mockResolvedValue({ ...state, messages: [{ role: 'user', content: text }] })
        const dialog = screen.getByRole('dialog', { name: 'Work plan' })
        const plan = { ...state.plan, scope: 'Retry after expiry' }
        fireEvent.change(within(dialog).getByRole('textbox', { name: 'Scope' }), { target: { value: plan.scope } })
        fireEvent.change(within(dialog).getByRole('textbox', { name: 'Message' }), { target: { value: text } })
        expect(chatTodoPlan).not.toHaveBeenCalled()
        expect(within(dialog).getByText(/Approved planning device fixture/)).toBeInTheDocument()
        expect(within(dialog).getByRole('heading', { name: 'Task context to send' })).toBeInTheDocument()
        expect(within(dialog).getByText((_, node) => node?.tagName === 'PRE' && node.textContent === context)).toBeInTheDocument()
        fireEvent.click(within(dialog).getByRole('button', { name: 'Ask Codex' }))
        await waitFor(() => expect(chatTodoPlan).toHaveBeenCalledExactlyOnceWith('list', 'task', {
            revision: state.revision, plan, requestId: expect.any(String), deviceName, context, text, intent: 'clarify',
        }))
    })

    it('renders the conversation and refreshes the draft after the pending reply finishes', async () => {
        const { chatTodoPlan, getTodoPlanning, saveTodoPlan, confirmTodoPlan, onSaved } = mount()
        const text = 'Include the session-expiry condition.'
        const reply = 'I included the session-expiry check in the regression plan.'
        const pending: TodoPlanningState = {
            ...state, revision: 3, pending: true, messages: [{ role: 'user', content: text }],
        }
        const complete: TodoPlanningState = {
            ...pending,
            revision: 4,
            pending: false,
            messages: [...pending.messages, { role: 'assistant', content: reply }],
            plan: {
                scope: 'Login errors after session expiry',
                steps: 'Expire the session and verify the retry',
                acceptance: 'The expired session is renewed before retry',
            },
        }
        chatTodoPlan.mockResolvedValue(pending)
        getTodoPlanning.mockResolvedValueOnce(pending).mockResolvedValue(complete)

        const dialog = screen.getByRole('dialog', { name: 'Work plan' })
        fireEvent.change(within(dialog).getByRole('textbox', { name: 'Message' }), { target: { value: text } })
        expect(chatTodoPlan).not.toHaveBeenCalled()
        fireEvent.click(within(dialog).getByRole('button', { name: 'Draft plan' }))
        expect(await within(dialog).findByText(text)).toBeInTheDocument()
        expect(within(dialog).getByRole('status')).toHaveTextContent('Waiting for Codex…')
        expect(within(dialog).getByRole('button', { name: 'Confirm plan' })).toBeDisabled()
        expect(await within(dialog).findByText(reply, {}, { timeout: 5000 })).toBeInTheDocument()
        expect(within(dialog).getByRole('textbox', { name: 'Scope' })).toHaveValue(complete.plan.scope)
        expect(within(dialog).getByRole('textbox', { name: 'Steps' })).toHaveValue(complete.plan.steps)
        expect(within(dialog).getByRole('textbox', { name: 'Acceptance criteria' })).toHaveValue(complete.plan.acceptance)
        expect(chatTodoPlan).toHaveBeenCalledExactlyOnceWith('list', 'task', {
            revision: state.revision, plan: state.plan, requestId: expect.any(String), deviceName, context, text, intent: 'draft',
        })
        expect(getTodoPlanning).toHaveBeenCalledTimes(2)
        expect(getTodoPlanning.mock.calls[0].slice(0, 2)).toEqual(['list', 'task'])
        expect(onSaved).toHaveBeenLastCalledWith(complete)
        expect(saveTodoPlan).not.toHaveBeenCalled()
        expect(confirmTodoPlan).not.toHaveBeenCalled()
    }, 8000)

    it('keeps manual editing available when no planning device is configured', () => {
        const { chatTodoPlan } = mount({ ...state, deviceName: null })
        const dialog = screen.getByRole('dialog', { name: 'Work plan' })
        expect(within(dialog).getByText(/No AI planning device is configured/)).toBeInTheDocument()
        expect(within(dialog).getByRole('button', { name: 'Ask Codex' })).toBeDisabled()
        expect(within(dialog).getByRole('button', { name: 'Draft plan' })).toBeDisabled()
        expect(within(dialog).getByRole('textbox', { name: 'Scope' })).toBeEnabled()
        expect(chatTodoPlan).not.toHaveBeenCalled()
    })
})

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import { I18nProvider } from '@/lib/i18n-context'
import type { TodoOkr, TodoRoleSelection } from '@/types/todo-workspace'
import { TodoOkrLink, TodoRolePicker, TodoWorkspaceActions } from './todo-workspace'

vi.mock('@tanstack/react-router', () => ({
    Link: ({ children }: { children: ReactNode }) => <a href="#task">{children}</a>,
}))

function mount(view: ReactNode) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    return render(view, {
        wrapper: ({ children }) => <QueryClientProvider client={client}><I18nProvider>{children}</I18nProvider></QueryClientProvider>,
    })
}

describe('Todo workspace panels', () => {
    beforeEach(() => localStorage.setItem('hapi-lang', 'en'))
    afterEach(cleanup)

    it('creates a role and binds primary and collaborator roles to separate device assignments', async () => {
        let roles = [{ id: 'lead', name: 'Lead', description: 'Implement the changes' }]
        const createTodoRole = vi.fn(async (input: { name: string; description: string }) => {
            const role = { id: 'reviewer', ...input }
            roles = [...roles, role]
            return { role }
        })
        const api = {
            getReadStateScope: () => 'workspace-test',
            getTodoRoles: async () => ({ roles }),
            createTodoRole,
        } as unknown as ApiClient
        const picked = vi.fn()
        function Fixture() {
            const [selection, setSelection] = useState<TodoRoleSelection>({ collaborators: [] })
            return <>
                <TodoWorkspaceActions api={api} />
                <TodoRolePicker api={api} devices={[{ id: 'one', label: 'Office' }, { id: 'two', label: 'Home' }]}
                    value={selection} onChange={(value) => { setSelection(value); picked(value) }} />
            </>
        }
        mount(<Fixture />)

        fireEvent.click(screen.getByRole('button', { name: 'Roles' }))
        const dialog = screen.getByRole('dialog')
        fireEvent.change(within(dialog).getByRole('textbox', { name: 'Role name' }), { target: { value: 'Reviewer' } })
        fireEvent.change(within(dialog).getByRole('textbox', { name: 'Responsibility' }), { target: { value: 'Verify the result' } })
        fireEvent.click(within(dialog).getByRole('button', { name: 'Create role' }))
        expect(await within(dialog).findByText('Reviewer')).toBeInTheDocument()
        expect(createTodoRole).toHaveBeenCalledWith({ name: 'Reviewer', description: 'Verify the result' })
        fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))

        fireEvent.change(screen.getByRole('combobox', { name: 'Primary role' }), { target: { value: 'lead' } })
        fireEvent.click(screen.getByRole('button', { name: 'Add collaborator' }))
        const collaborator = screen.getByRole('combobox', { name: 'Collaborator role' })
        expect(within(collaborator).queryByRole('option', { name: 'Lead' })).toBeNull()
        expect(collaborator).toHaveValue('reviewer')
        fireEvent.change(screen.getByRole('combobox', { name: 'Agent device' }), { target: { value: 'two' } })
        fireEvent.change(screen.getByRole('textbox', { name: 'Working directory (optional)' }), { target: { value: '/work/review' } })
        expect(picked).toHaveBeenLastCalledWith({
            primaryRoleId: 'lead',
            collaborators: [{ roleId: 'reviewer', machineId: 'two', path: '/work/review' }],
        })
    })

    it('links a task to a key result and shows its completion count alongside the other linked tasks', async () => {
        let data: TodoOkr = {
            objectives: [{ id: 'objective', title: 'Ship release' }],
            keyResults: [{ id: 'kr', objectiveId: 'objective', title: 'Prepare release' }],
            links: [{ listId: 'other', taskId: 'same', keyResultId: 'kr', title: 'Completed check', status: 'completed' }],
        }
        const linkTodoKeyResult = vi.fn(async (listId: string, taskId: string, keyResultId: string | null) => {
            data = {
                ...data,
                links: [
                    ...data.links.filter((link) => link.listId !== listId || link.taskId !== taskId),
                    ...keyResultId ? [{ listId, taskId, keyResultId, title: 'Collect release notes', status: 'notStarted' }] : [],
                ],
            }
            return { ok: true }
        })
        const api = {
            getReadStateScope: () => 'workspace-test',
            getTodoOkr: async () => data,
            linkTodoKeyResult,
        } as unknown as ApiClient
        mount(<TodoOkrLink api={api} listId="work" taskId="same" />)

        const keyResult = screen.getByRole('combobox', { name: 'Key result' })
        await waitFor(() => expect(keyResult).toBeEnabled())
        fireEvent.change(keyResult, { target: { value: 'kr' } })
        await waitFor(() => expect(keyResult).toHaveValue('kr'))
        expect(linkTodoKeyResult).toHaveBeenCalledWith('work', 'same', 'kr')

        fireEvent.click(screen.getByRole('button', { name: 'OKR' }))
        const dialog = screen.getByRole('dialog')
        expect(await within(dialog).findByText('1/2 linked tasks completed')).toBeInTheDocument()
        expect(within(dialog).getByRole('link', { name: 'Completed check' })).toBeInTheDocument()
        expect(within(dialog).getByRole('link', { name: 'Collect release notes' })).toBeInTheDocument()
        fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
        fireEvent.change(keyResult, { target: { value: '' } })
        await waitFor(() => expect(keyResult).toHaveValue(''))
        expect(linkTodoKeyResult).toHaveBeenLastCalledWith('work', 'same', null)
    })
})

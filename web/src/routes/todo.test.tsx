import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import { I18nProvider } from '@/lib/i18n-context'
import type { TodoDetailResponse, TodoTask } from '@/types/todo'
import TodoPage from './todo'
import TodoDetail, { type TodoDevice } from './todo-detail'

const mocks = vi.hoisted(() => ({
    navigate: vi.fn(),
    getTodoStatus: vi.fn(),
    getTodoOverview: vi.fn(),
    syncTodoOverview: vi.fn(),
    getTodoListGroups: vi.fn(),
    createTodoListGroup: vi.fn(),
    moveTodoListToGroup: vi.fn(),
    getTodoAssignments: vi.fn(),
    getReadStateScope: vi.fn(() => 'https://example.test:default'),
    getTodoPlanning: vi.fn(),
    saveTodoPlan: vi.fn(),
    confirmTodoPlan: vi.fn(),
    assignTodoTask: vi.fn(),
    completeTodoTask: vi.fn(),
    releaseTodoAssignment: vi.fn(),
    retryTodoAssignment: vi.fn(),
}))

vi.mock('@tanstack/react-router', async (importOriginal) => ({
    ...await importOriginal<typeof import('@tanstack/react-router')>(),
    useNavigate: () => mocks.navigate,
    Link: ({ children }: { children: React.ReactNode }) => <a href="#session">{children}</a>,
}))
vi.mock('@/lib/app-context', () => ({ useAppContext: () => ({ api: mocks, baseUrl: 'https://example.test' }) }))
vi.mock('@/hooks/queries/useSessions', () => ({ useSessions: () => ({ sessions: [] }) }))
vi.mock('@/hooks/queries/useMachines', () => ({ useMachines: () => ({ machines: [] }) }))
vi.mock('@/hooks/useMachineLabels', () => ({ useMachineLabels: () => ({}) }))

const task: TodoTask = {
    id: 'task', title: 'Review the login flow', body: 'Check the retry case', checklist: [],
    dueDateTime: null, importance: null, status: 'notStarted', assignment: null,
}

const plan = { scope: 'Login retry', steps: 'Reproduce the retry', acceptance: 'Retry passes' }
const confirmed = { id: 'plan-id', revision: 1, plan }

const overview = {
    snapshot: {
        syncedAt: 1,
        lists: [{ id: 'list', displayName: 'Work' }, { id: 'other', displayName: 'Personal' }],
        tasks: {
            list: [task],
            other: [{ ...task, title: 'Buy a notebook' }],
        },
    },
}

function mount(view: React.ReactNode) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    return render(view, { wrapper: ({ children }) => <QueryClientProvider client={client}><I18nProvider>{children}</I18nProvider></QueryClientProvider> })
}

const defaultDevices: TodoDevice[] = [{ id: 'device-1', label: 'Office' }, { id: 'device-2', label: 'Home' }]
function renderDetail(data: TodoDetailResponse) {
    const refresh = vi.fn().mockResolvedValue(undefined)
    const view = (devices: TodoDevice[]) => (
        <TodoDetail api={mocks as unknown as ApiClient} listId="list" data={data}
            search={{ assign: true }} devices={devices} refresh={refresh} />
    )
    const mounted = mount(view(defaultDevices))
    return { ...mounted, setDevices: (devices: TodoDevice[]) => mounted.rerender(view(devices)) }
}

describe('Todo Web page', () => {
    beforeEach(() => {
        vi.resetAllMocks()
        mocks.getReadStateScope.mockReturnValue('https://example.test:default')
        mocks.getTodoStatus.mockResolvedValue({ available: true })
        mocks.getTodoOverview.mockResolvedValue(overview)
        mocks.syncTodoOverview.mockResolvedValue(overview)
        mocks.getTodoListGroups.mockResolvedValue({ groups: [] })
        mocks.getTodoAssignments.mockResolvedValue({ assignments: [] })
        mocks.getTodoPlanning.mockResolvedValue({ revision: 1, plan, confirmed })
        localStorage.setItem('hapi-lang', 'en')
        localStorage.removeItem('hapi:todo:lastDevice:https://example.test:default')
        localStorage.removeItem('hapi:todo:lastList:https://example.test:default')
    })
    afterEach(cleanup)

    it('opens a task in assignment mode from its row', async () => {
        mount(<TodoPage search={{}} />)

        fireEvent.click(await screen.findByRole('button', { name: 'Assign: Review the login flow' }))
        expect(mocks.navigate).toHaveBeenCalledWith({ to: '/todos', search: { list: 'list', task: 'task', filter: 'open', view: 'all', assign: true } })
    })

    it('aggregates tasks with the same task ID and keeps the correct source when opening completion', async () => {
        mount(<TodoPage search={{}} />)
        expect(await screen.findByRole('button', { name: 'Review the login flow Work' })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Buy a notebook Personal' })).toBeInTheDocument()
        fireEvent.click(screen.getByRole('checkbox', { name: 'Mark complete: Buy a notebook' }))
        expect(mocks.navigate).toHaveBeenCalledWith({ to: '/todos', search: {
            list: 'other', task: 'task', filter: 'open', view: 'all', complete: true,
        } })
    })

    it('retries with the same device, working directory, and delivery identifier', async () => {
        mocks.assignTodoTask
            .mockRejectedValueOnce(new Error('network'))
            .mockResolvedValueOnce({ assignment: {} })
        renderDetail({ task })

        expect(screen.queryByRole('combobox', { name: 'Agent session' })).toBeNull()
        fireEvent.change(await screen.findByRole('combobox', { name: 'Device' }), { target: { value: 'device-2' } })
        fireEvent.change(screen.getByRole('textbox', { name: 'Working directory (optional)' }), { target: { value: '/workspace/project' } })
        fireEvent.change(screen.getByRole('textbox', { name: 'Additional instructions' }), { target: { value: 'Check Linux' } })
        fireEvent.click(screen.getByRole('button', { name: 'Start task' }))
        await screen.findByRole('alert')
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
        await waitFor(() => expect(mocks.assignTodoTask).toHaveBeenCalledTimes(2))
        const firstCall = mocks.assignTodoTask.mock.calls[0]
        expect(firstCall).toEqual(['list', 'task', expect.objectContaining({
            requestId: expect.any(String), notes: 'Check Linux', machineId: 'device-2',
            path: '/workspace/project', planId: confirmed.id,
        })])
        expect(mocks.assignTodoTask.mock.calls[1]).toEqual(firstCall)
        await waitFor(() => expect(localStorage.getItem('hapi:todo:lastDevice:https://example.test:default')).toBe('device-2'))
    })

    it('requires reselecting a device when the explicitly selected device goes offline', async () => {
        const { setDevices } = renderDetail({ task })
        const select = await screen.findByRole('combobox', { name: 'Device' })
        fireEvent.change(select, { target: { value: 'device-2' } })
        setDevices([defaultDevices[0]])
        expect(select).toHaveValue('')
        expect(screen.getByRole('button', { name: 'Start task' })).toBeDisabled()
        fireEvent.change(select, { target: { value: 'device-1' } })
        expect(screen.getByRole('button', { name: 'Start task' })).toBeEnabled()
    })

    it('restores a saved draft and dispatches its newly confirmed edits', async () => {
        const empty = { scope: '', steps: '', acceptance: '' }
        mocks.getTodoPlanning.mockResolvedValue({ revision: 0, plan: empty, confirmed: null })
        mocks.saveTodoPlan.mockImplementation(async (_listId, _taskId, revision, draft) => ({
            revision: revision + 1, plan: draft, confirmed: null,
        }))
        mocks.confirmTodoPlan.mockImplementation(async (_listId, _taskId, revision, draft) => ({
            id: 'edited-plan', revision: revision + 1, plan: draft,
        }))
        mocks.assignTodoTask.mockResolvedValue({ assignment: {} })
        renderDetail({ task })
        const dialog = await screen.findByRole('dialog', { name: 'Work plan' })
        expect(screen.queryByRole('button', { name: 'Start task' })).toBeNull()
        fireEvent.change(within(dialog).getByRole('textbox', { name: 'Scope' }), { target: { value: plan.scope } })
        fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
        await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Work plan' })).toBeNull())
        expect(mocks.saveTodoPlan).toHaveBeenCalledWith('list', 'task', 0, { ...empty, scope: plan.scope })
        fireEvent.click(screen.getByRole('button', { name: 'Work plan' }))
        const reopened = await screen.findByRole('dialog')
        expect(within(reopened).getByRole('textbox', { name: 'Scope' })).toHaveValue(plan.scope)
        fireEvent.change(within(reopened).getByRole('textbox', { name: 'Steps' }), { target: { value: plan.steps } })
        fireEvent.change(within(reopened).getByRole('textbox', { name: 'Acceptance criteria' }), { target: { value: plan.acceptance } })
        fireEvent.click(within(reopened).getByRole('button', { name: 'Confirm plan' }))
        fireEvent.click(await screen.findByRole('button', { name: 'Start task' }))
        expect(mocks.confirmTodoPlan).toHaveBeenCalledWith('list', 'task', 1, plan)
        await waitFor(() => expect(mocks.assignTodoTask).toHaveBeenCalledWith(
            'list', 'task', expect.objectContaining({ planId: 'edited-plan' }),
        ))
    })

    it('shows the remembered list from its snapshot before the background sync finishes', async () => {
        localStorage.setItem('hapi:todo:lastList:https://example.test:default', 'list')
        mocks.getTodoStatus.mockImplementation(() => new Promise(() => {}))
        mocks.syncTodoOverview.mockImplementation(() => new Promise(() => {}))
        const { rerender } = mount(<TodoPage search={{}} />)
        expect(await screen.findByRole('button', { name: task.title })).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: /Buy a notebook/ })).toBeNull()
        rerender(<TodoPage search={{ list: 'other' }} />)
        expect(await screen.findByRole('button', { name: 'Buy a notebook' })).toBeInTheDocument()
        expect(mocks.getTodoOverview).toHaveBeenCalledTimes(1)
        expect(mocks.syncTodoOverview).toHaveBeenCalledTimes(1)
    })

    it('retains cached tasks when sync fails and lets the user retry', async () => {
        mocks.syncTodoOverview.mockRejectedValueOnce(new Error('Microsoft To Do is unavailable'))
        mount(<TodoPage search={{ view: 'all' }} />)
        expect(await screen.findByRole('alert')).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Review the login flow Work' })).toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
        await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
        expect(mocks.syncTodoOverview).toHaveBeenCalledTimes(2)
    })

    it('lets the user put a Microsoft list in a collapsible HAPI group', async () => {
        mocks.createTodoListGroup.mockResolvedValue({ groups: [{ id: 'group', name: 'Projects', listIds: [] }] })
        mocks.moveTodoListToGroup.mockResolvedValue({ groups: [{ id: 'group', name: 'Projects', listIds: ['list'] }] })
        mount(<TodoPage search={{ view: 'all' }} />)
        fireEvent.click(await screen.findByRole('button', { name: 'Manage groups' }))
        const dialog = screen.getByRole('dialog')
        fireEvent.change(within(dialog).getByRole('textbox', { name: 'New group name' }), { target: { value: 'Projects' } })
        fireEvent.click(within(dialog).getByRole('button', { name: 'Add group' }))
        const select = await within(dialog).findByRole('combobox', { name: 'Group for Work' })
        fireEvent.change(select, { target: { value: 'group' } })
        await waitFor(() => expect(select).toHaveValue('group'))
        expect(mocks.moveTodoListToGroup).toHaveBeenCalledWith('list', 'group')
        fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
        const nav = screen.getByRole('navigation', { name: 'Task list' })
        const summary = within(nav).getByText('Projects')
        expect(summary.parentElement).not.toHaveAttribute('open')
        fireEvent.click(summary)
        expect(summary.parentElement).toHaveAttribute('open')
        fireEvent.click(within(nav).getByRole('button', { name: 'Work' }))
        expect(mocks.navigate).toHaveBeenCalledWith({ to: '/todos', search: { list: 'list', filter: 'open' } })
    })

    it('allows manual completion while the assigned reply has not been selected', async () => {
        mocks.completeTodoTask.mockResolvedValue({ task: { ...task, status: 'completed' } })
        renderDetail({
            task: { ...task, assignment: { id: 'assignment', sessionId: 'idle', phase: 'indeterminate', updatedAt: 1 } },
            results: [{ id: 'reply', text: 'The retry passed', createdAt: 2 }],
        })

        expect(screen.getByRole('button', { name: 'Use as result' })).toBeEnabled()
        expect(screen.queryByRole('button', { name: 'Release assignment' })).toBeNull()
        expect(screen.queryByRole('button', { name: 'Continue task' })).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: 'Confirm completion' }))
        const dialog = screen.getByRole('dialog')
        expect(within(dialog).getByText(/queued or running work for this task will stop first/i)).toBeInTheDocument()
        fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm completion' }))
        await waitFor(() => expect(mocks.completeTodoTask).toHaveBeenCalledWith('list', 'task'))
    })

    it('retries the original failed delivery and asks for confirmation before releasing it', async () => {
        mocks.retryTodoAssignment.mockResolvedValue({ assignment: {} })
        mocks.releaseTodoAssignment.mockRejectedValueOnce(new Error('network'))
        renderDetail({ task: { ...task, assignment: { id: 'assignment', sessionId: 'idle', phase: 'failed', updatedAt: 1 } } })

        fireEvent.click(screen.getByRole('button', { name: 'Retry delivery' }))
        await waitFor(() => expect(mocks.retryTodoAssignment).toHaveBeenCalledWith('list', 'task'))
        const release = screen.getByRole('button', { name: 'Release assignment' })
        await waitFor(() => expect(release).toBeEnabled())
        fireEvent.click(release)
        const dialog = screen.getByRole('dialog')
        expect(within(dialog).getByText(/work already started.*may continue/i)).toBeInTheDocument()
        fireEvent.click(within(dialog).getByRole('button', { name: 'Release assignment' }))
        expect(await within(dialog).findByText('Could not release the assignment. Try again.')).toBeInTheDocument()
        expect(screen.getAllByRole('dialog')).toHaveLength(1)
    })

    it('permits a new assignment after release', async () => {
        renderDetail({ task: { ...task, assignment: { id: 'assignment', sessionId: 'idle', phase: 'released', updatedAt: 1 } } })
        expect(await screen.findByRole('button', { name: 'Start task' })).toBeEnabled()
        expect(screen.getByText('Assignment released')).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: 'Retry delivery' })).toBeNull()
    })
})

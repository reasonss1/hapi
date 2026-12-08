import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import {
    CodexSourceConfigSchema, CodexSourceReceiptSchema, CodexSourceSchema,
    type CodexSourceConfig, type CodexSourceInput, type CodexSourcesResponse
} from '@hapi/protocol'
import { z } from 'zod'
import type { Store } from '../store'
import type { CliSocketWithData } from '../socket/socketTypes'
import { readSettingsOrThrowCached, updateSettings, type Settings } from './settings'

const OWNER_NAMESPACE = 'default'
const StateSchema = z.object({
    sources: z.array(CodexSourceSchema),
    active: CodexSourceConfigSchema.nullable(),
    receipts: z.record(z.string(), CodexSourceReceiptSchema)
})

function readState(settings: Settings): z.infer<typeof StateSchema> {
    return settings.codexModelSources === undefined
        ? { sources: [], active: null, receipts: {} }
        : StateSchema.parse(settings.codexModelSources)
}

type Connection = { socket: CliSocketWithData; supported: boolean; attempt?: CodexSourceConfig }

export class CodexSourceSync {
    private readonly file: string
    private readonly connections = new Map<string, Connection>()

    constructor(dataDir: string, private readonly machines: Store['machines']) {
        this.file = join(dataDir, 'codex-model-sources.json')
    }

    async view(): Promise<CodexSourcesResponse> {
        const { sources, active, receipts } = readState(await readSettingsOrThrowCached(this.file))
        return {
            sources: sources.map(({ apiKey: _key, ...source }) => source),
            active: active && {
                version: active.version, sourceId: active.source.id,
                name: active.source.name, defaultModel: active.source.defaultModel
            },
            devices: this.machines.getMachinesByNamespace(OWNER_NAMESPACE).map(machine => {
                const connection = this.connections.get(machine.id)
                const meta = machine.metadata as { displayName?: string; host?: string } | null
                const receipt = Object.hasOwn(receipts, machine.id) ? receipts[machine.id] : undefined
                const status = !active || connection?.attempt?.version === active.version ? 'pending'
                    : connection && !connection.supported ? 'failed'
                    : receipt?.version === active.version ? receipt.status : 'pending'
                return {
                    id: machine.id, label: meta?.displayName || meta?.host || machine.id,
                    online: Boolean(connection), supportsSync: connection?.supported ?? null,
                    canRetry: Boolean(connection?.supported) && status === 'failed', status
                }
            })
        }
    }

    async save(input: CodexSourceInput, id?: string): Promise<boolean> {
        return updateSettings(this.file, settings => {
            const state = readState(settings)
            const existing = state.sources.find(source => source.id === id)
            const apiKey = input.apiKey ?? existing?.apiKey
            if ((id && !existing) || !apiKey) return { settings, result: false, write: false }
            const source = { ...input, id: existing?.id ?? randomUUID(), apiKey }
            state.sources = existing ? state.sources.map(item => item.id === id ? source : item) : [...state.sources, source]
            return { settings: { codexModelSources: state }, result: true }
        })
    }

    async activate(sourceId: string): Promise<boolean> {
        const snapshot = await updateSettings(this.file, settings => {
            const state = readState(settings)
            const source = state.sources.find(item => item.id === sourceId)
            if (!source) return { settings, result: null, write: false }
            const active = { version: (state.active?.version ?? 0) + 1, source }
            return { settings: { codexModelSources: { ...state, active, receipts: {} } }, result: active }
        })
        if (!snapshot) return false
        for (const [id, connection] of this.connections) this.deliver(id, connection, snapshot)
        return true
    }

    connect(socket: CliSocketWithData, id: string, supported: boolean): void {
        if (socket.data.namespace !== OWNER_NAMESPACE) return
        const connection: Connection = { socket, supported }
        this.connections.set(id, connection)
        socket.once('disconnect', () => {
            if (this.connections.get(id) === connection) this.connections.delete(id)
        })
        void this.retry(id).catch(() => console.error('[Codex sources] Failed to load configuration for sync'))
    }

    async retry(id: string): Promise<boolean> {
        const connection = this.connections.get(id)
        if (!connection?.supported || !this.machines.getMachineByNamespace(id, OWNER_NAMESPACE)) return false
        const { active } = readState(await readSettingsOrThrowCached(this.file))
        if (!active || this.connections.get(id) !== connection) return false
        this.deliver(id, connection, active)
        return true
    }

    private deliver(id: string, connection: Connection, snapshot: CodexSourceConfig): void {
        if (!connection.supported || !connection.socket.connected
            || (connection.attempt && connection.attempt.version >= snapshot.version)
            || !this.machines.getMachineByNamespace(id, OWNER_NAMESPACE)) return
        connection.attempt = snapshot
        void (async () => {
            try {
                const raw: unknown = await connection.socket.timeout(10_000).emitWithAck('codex-source:sync', snapshot)
                    .catch(() => null)
                const parsed = CodexSourceReceiptSchema.safeParse(raw)
                const status = parsed.success && parsed.data.version === snapshot.version ? parsed.data.status : 'failed'
                await updateSettings(this.file, settings => {
                    const state = readState(settings)
                    if (state.active?.version !== snapshot.version || this.connections.get(id) !== connection
                        || !this.machines.getMachineByNamespace(id, OWNER_NAMESPACE)) {
                        return { settings, result: undefined, write: false }
                    }
                    const result = { version: snapshot.version, status }
                    const previous = Object.hasOwn(state.receipts, id) ? state.receipts[id] : undefined
                    if (previous?.status === status) return { settings, result: undefined, write: false }
                    state.receipts = { ...state.receipts, [id]: result }
                    return {
                        settings: { codexModelSources: state }, result: undefined,
                        afterCommit: () => console.info('[Codex sources]', snapshot.source.id, status)
                    }
                })
            } catch {
                console.error('[Codex sources]', snapshot.source.id, 'failed to record sync result')
            } finally {
                if (connection.attempt === snapshot) connection.attempt = undefined
            }
        })()
    }
}

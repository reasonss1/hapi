import { createHash } from 'node:crypto'
import { CodexSourceConfigSchema, type CodexSourceConfig, type CodexSourceReceipt } from '@hapi/protocol'
import { configuration } from '@/configuration'
import { readSettings, updateSettings } from '@/persistence'
import { logger } from '@/ui/logger'

export const MANAGED_CODEX_KEY = 'HAPI_MANAGED_CODEX_API_KEY'
export const MANAGED_CODEX_SHELL_FILTER = `shell_environment_policy.filters.${MANAGED_CODEX_KEY}`

export function createManagedCodexMessageParser(apiKey: string): (line: string) => unknown {
    const encodedKey = JSON.stringify(apiKey).slice(1, -1)
    return line => {
        if (!line.includes(encodedKey)) return JSON.parse(line)
        return JSON.parse(line, (_name: string, value: unknown) => (
            typeof value === 'string' ? value.replaceAll(apiKey, '[redacted]') : value
        ))
    }
}

function sourceScope(machineId: string, token: string): string {
    return createHash('sha256').update(JSON.stringify([configuration.apiUrl.replace(/\/+$/, ''), token, machineId])).digest('hex')
}

export async function readManagedCodexSource(): Promise<CodexSourceConfig | undefined> {
    const settings = await readSettings()
    const entry = settings.codexModelSource
    if (!settings.machineId || !entry || entry.scope !== sourceScope(settings.machineId, configuration.cliApiToken)) return
    const parsed = CodexSourceConfigSchema.safeParse(entry.config)
    return parsed.success ? parsed.data : undefined
}

export async function applyManagedCodexSource(machineId: string, token: string, input: unknown): Promise<CodexSourceReceipt> {
    const parsed = CodexSourceConfigSchema.safeParse(input)
    if (!parsed.success) return { version: 0, status: 'failed' }
    const config = parsed.data
    const scope = sourceScope(machineId, token)
    let status: CodexSourceReceipt['status'] = 'failed'
    try {
        await updateSettings(settings => {
            if (settings.machineId !== machineId) return settings
            const previous = settings.codexModelSource
            if (previous?.scope === scope) {
                const parsed = CodexSourceConfigSchema.safeParse(previous.config)
                if (parsed.success && parsed.data.version >= config.version) {
                    if (JSON.stringify(parsed.data) === JSON.stringify(config)) status = 'synced'
                    return settings
                }
            }
            status = 'synced'
            return { ...settings, codexModelSource: { scope, config } }
        })
    } catch {
        status = 'failed'
    }
    logger.debug('[Codex sources] Sync result', { sourceId: config.source.id, status })
    return { version: config.version, status }
}

export function managedCodexProvider(source: CodexSourceConfig['source']) {
    return {
        id: `hapi_managed_${source.id.replaceAll('-', '_')}`,
        options: {
            name: 'HAPI',
            base_url: source.baseUrl,
            wire_api: 'responses',
            env_key: MANAGED_CODEX_KEY,
            requires_openai_auth: false,
            supports_websockets: false
        }
    }
}

import { z } from 'zod'

const sourceId = z.uuid()
const version = z.number().int().positive()
const apiKey = z.string().trim().min(1).max(4096).regex(/^[\x21-\x7e]+$/)
const sourceFields = z.object({
    name: z.string().trim().min(1).max(120),
    baseUrl: z.string().trim().max(2048).transform((input, ctx) => {
        const url = URL.parse(input)
        if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password
            || input.includes('?') || input.includes('#')) {
            ctx.addIssue({ code: 'custom', message: 'Expected an HTTP(S) API base URL without credentials, query or fragment' })
            return z.NEVER
        }
        return url.href.replace(/\/+$/, '')
    }),
    defaultModel: z.string().trim().min(1).max(200).regex(/^[^\x00-\x1f\x7f]+$/)
})

export const CodexSourceInputSchema = sourceFields.extend({ apiKey: apiKey.optional() })
export const CodexSourceSchema = sourceFields.extend({ id: sourceId, apiKey })
export const CodexSourceConfigSchema = z.object({ version, source: CodexSourceSchema })
export const CodexSourceReceiptSchema = z.object({ version, status: z.enum(['synced', 'failed']) })
export const CodexSourceSyncSchema = z.object({ sourceId })

export type CodexSourceInput = z.infer<typeof CodexSourceInputSchema>
export type CodexSourceConfig = z.infer<typeof CodexSourceConfigSchema>
export type CodexSourceReceipt = z.infer<typeof CodexSourceReceiptSchema>
type CodexSource = z.infer<typeof CodexSourceSchema>
export type PublicCodexSource = Omit<CodexSource, 'apiKey'>

export type CodexSourcesResponse = {
    sources: PublicCodexSource[]
    active: { version: number; sourceId: string; name: string; defaultModel: string } | null
    devices: { id: string; label: string; online: boolean; supportsSync: boolean | null; canRetry: boolean; status: 'pending' | 'synced' | 'failed' }[]
}

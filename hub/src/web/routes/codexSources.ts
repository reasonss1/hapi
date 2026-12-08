import { Hono } from 'hono'
import { CodexSourceInputSchema, CodexSourceSyncSchema } from '@hapi/protocol'
import type { CodexSourceSync } from '../../config/codexSources'
import type { WebAppEnv } from '../middleware/auth'

export function createCodexSourceRoutes(sync: CodexSourceSync): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()
    app.use('/codex-sources/*', async (c, next) => {
        c.header('Cache-Control', 'no-store')
        if (c.get('namespace') !== 'default') return c.json({ error: 'Hub owner required' }, 403)
        return await next()
    })
    app.onError((_error, c) => c.json({ error: 'Codex source operation failed' }, 500))

    app.get('/codex-sources', async c => c.json(await sync.view()))
    app.post('/codex-sources', async c => {
        const parsed = CodexSourceInputSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success || !parsed.data.apiKey) return c.json({ error: 'Invalid Codex source' }, 400)
        await sync.save(parsed.data)
        return c.json(await sync.view(), 201)
    })
    app.put('/codex-sources/:id', async c => {
        const parsed = CodexSourceInputSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid Codex source' }, 400)
        if (!await sync.save(parsed.data, c.req.param('id'))) return c.json({ error: 'Codex source not found' }, 404)
        return c.json(await sync.view())
    })
    app.post('/codex-sources/sync', async c => {
        const parsed = CodexSourceSyncSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid Codex source' }, 400)
        if (!await sync.activate(parsed.data.sourceId)) return c.json({ error: 'Codex source not found' }, 404)
        return c.json(await sync.view())
    })
    app.post('/codex-sources/devices/:id/retry', async c => {
        if (!await sync.retry(c.req.param('id'))) return c.json({ error: 'Device unavailable for sync' }, 409)
        return c.json(await sync.view())
    })
    return app
}

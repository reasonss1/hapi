import { describe, expect, it } from 'vitest'
import { buildPluginMcpConfigArgs } from './codexMcpConfig'

describe('Codex plugin launch arguments', () => {
    it('keeps the default MCP startup behavior when no plugins are enabled', () => {
        expect(buildPluginMcpConfigArgs({})).toEqual([])
    })

    it('passes plugin transports and To Do environment names as TOML overrides', () => {
        expect(buildPluginMcpConfigArgs({
            'hapi-todo': { command: '/opt/My App/hapi', args: ['todo-mcp', 'a"b'], env_vars: ['HAPI_API_URL'] },
            'hapi-plugin-demo': { url: 'https://example.test/mcp' }
        })).toEqual([
            '-c', 'mcp_optional_startup_grace_ms=0',
            '-c', String.raw`mcp_servers.hapi-todo={ command = "/opt/My App/hapi", args = ["todo-mcp", "a\"b"] }`,
            '-c', 'mcp_servers.hapi-todo.env_vars=["HAPI_API_URL"]',
            '-c', 'mcp_servers.hapi-plugin-demo={ url = "https://example.test/mcp" }'
        ])
    })
})

it('only adds discovery guidance when the runtime has MCP plugins', async () => {
    const { getCodexSystemPrompt } = await import('./systemPrompt')
    expect(getCodexSystemPrompt({})).not.toContain('ALL_TOOLS')
    expect(getCodexSystemPrompt({}, true)).toContain('ALL_TOOLS')
    expect(getCodexSystemPrompt({}, true)).toContain('hapi-todo')
})

import { expect, it } from 'bun:test'
import { RPC_METHODS } from '@hapi/protocol/rpcMethods'
import { RpcRegistry } from '../../rpcRegistry'
import type { CliSocketWithData } from '../../socketTypes'
import { registerRpcHandlers } from './rpcHandlers'

it('only lets the authenticated runner register for its plugin operations', () => {
    const registry = new RpcRegistry()
    const connect = (id: string, machine: string | null) => {
        const events = new Map<string, (data: unknown) => void>()
        const socket = { id, on: (event: string, callback: (data: unknown) => void) => events.set(event, callback) }
        registerRpcHandlers(socket as unknown as CliSocketWithData, registry, machine)
        return (method: string) => events.get('rpc-register')!({ method })
    }
    const method = `selected:${RPC_METHODS.ManagePlugins}`
    connect('runner-socket', 'selected')(method)
    connect('other-machine-socket', 'other')(method)
    connect('session-socket', null)(method)
    expect(registry.getSocketIdForMethod(method)).toBe('runner-socket')
})

it('only lets the authenticated machine-scoped socket register its own Ping handler', () => {
    const registry = new RpcRegistry()
    function register(id: string, machineId: string | null, machineScoped: boolean) {
        const socket = {
            id,
            on: (event: string, callback: (data: unknown) => void) => {
                if (event === 'rpc-register') callback({ method: `selected:${RPC_METHODS.PingMachine}` })
            }
        }
        registerRpcHandlers(socket as unknown as CliSocketWithData, registry, machineId, machineScoped)
    }
    register('selected-runner', 'selected', true)
    register('wrong-machine', 'different', true)
    register('wrong-scope', 'selected', false)
    register('no-machine', null, true)
    expect(registry.getSocketIdForMethod(`selected:${RPC_METHODS.PingMachine}`)).toBe('selected-runner')
})

import { RPC_METHODS } from '@hapi/protocol/rpcMethods'
import { z } from 'zod'
import type { RpcRegistry } from '../../rpcRegistry'
import type { CliSocketWithData } from '../../socketTypes'

const rpcRegisterSchema = z.object({
    method: z.string().min(1)
})

const rpcUnregisterSchema = z.object({
    method: z.string().min(1)
})

export function registerRpcHandlers(
    socket: CliSocketWithData,
    rpcRegistry: RpcRegistry,
    authorizedMachineId: string | null,
    machineScoped = false
): void {
    socket.on('rpc-register', (data: unknown) => {
        const parsed = rpcRegisterSchema.safeParse(data)
        if (!parsed.success) {
            return
        }
        // Only the authenticated target machine may receive uploaded Skills and
        // MCP configuration. A socket in another namespace cannot claim the RPC.
        const method = parsed.data.method
        const pluginSuffix = `:${RPC_METHODS.ManagePlugins}`
        if (method.endsWith(pluginSuffix)
            && (!authorizedMachineId || method !== `${authorizedMachineId}${pluginSuffix}`)) return
        const pingSuffix = [`:${RPC_METHODS.PingMachine}`, `:${RPC_METHODS.PingCarriers}`]
            .find(suffix => method.endsWith(suffix))
        if (pingSuffix
            && (!machineScoped || !authorizedMachineId || method !== `${authorizedMachineId}${pingSuffix}`)) return
        rpcRegistry.register(socket, method)
    })

    socket.on('rpc-unregister', (data: unknown) => {
        const parsed = rpcUnregisterSchema.safeParse(data)
        if (!parsed.success) {
            return
        }
        rpcRegistry.unregister(socket, parsed.data.method)
    })
}

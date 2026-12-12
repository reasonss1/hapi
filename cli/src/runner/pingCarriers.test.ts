import { execFile, type ChildProcess } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CARRIER_PING_TARGETS } from '@hapi/protocol'
import { pingCarriers } from './pingCarriers'

vi.mock('node:child_process', async (importOriginal) => ({
    ...await importOriginal<typeof import('node:child_process')>(),
    execFile: vi.fn(),
}))

const mockExecFile = vi.mocked(execFile)
const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
const noReplies = [null, null, null, null, null]

beforeEach(() => {
    Object.defineProperty(process, 'platform', { ...originalPlatform, value: 'linux' })
    mockExecFile.mockReset()
})

afterEach(() => {
    Object.defineProperty(process, 'platform', originalPlatform)
})

describe('pingCarriers', () => {
    it('shares an in-flight run and starts fresh after it finishes', async () => {
        mockExecFile.mockImplementation((_cmd, _args, _options, callback) => {
            callback?.(null, '', '')
            return {} as ChildProcess
        })

        const first = pingCarriers()
        expect(pingCarriers()).toBe(first)
        expect(mockExecFile).toHaveBeenCalledTimes(3)
        await first
        await pingCarriers()
        expect(mockExecFile).toHaveBeenCalledTimes(6)
    })

    it('probes only the three built-in addresses and counts partial replies without duplicates', async () => {
        mockExecFile.mockImplementation((cmd, args, _options, callback) => {
            const ip = args?.at(-1)
            callback?.(Object.assign(new Error('some replies timed out'), { cmd, code: 1 }), [
                `64 bytes from ${ip}: icmp_seq=1 ttl=53 time=42.1 ms`,
                `64 bytes from ${ip}: icmp_seq=1 ttl=53 time=42.6 ms (DUP!)`,
                'From 192.0.2.1 icmp_seq=3 Destination Host Unreachable',
                `64 bytes from ${ip}: icmp_seq=4 ttl=53 time=44.2 ms`,
                '5 packets transmitted, 2 received, 60% packet loss, time 4054ms',
            ].join('\n'), '')
            return {} as ChildProcess
        })

        expect((await pingCarriers()).results).toEqual(Object.keys(CARRIER_PING_TARGETS).map(carrier => ({
            carrier,
            samples: [42.1, 44.2, null, null, null],
        })))
        expect(mockExecFile).toHaveBeenCalledTimes(3)
        for (const host of Object.values(CARRIER_PING_TARGETS)) {
            expect(mockExecFile).toHaveBeenCalledWith(
                'ping', ['-n', '-c', '5', '-W', '2', '-w', '7', host],
                expect.objectContaining({ timeout: 8500, killSignal: 'SIGKILL' }), expect.any(Function),
            )
        }
    })

    it('distinguishes total reply loss from a missing binary or missing permission', async () => {
        mockExecFile.mockImplementation((cmd, args, _options, callback) => {
            const ip = args?.at(-1)
            if (ip === CARRIER_PING_TARGETS.mobile) {
                callback?.(Object.assign(new Error('ping exit'), { cmd, code: 1 }), '5 packets transmitted, 0 received, 100% packet loss', '')
            } else if (ip === CARRIER_PING_TARGETS.unicom) {
                callback?.(Object.assign(new Error('spawn ping ENOENT'), { cmd, code: 'ENOENT' }), '', '')
            } else {
                callback?.(Object.assign(new Error('ping exit'), { cmd, code: 2 }), '', 'ping: socktype: Operation not permitted')
            }
            return {} as ChildProcess
        })

        expect((await pingCarriers()).results).toEqual([
            { carrier: 'mobile', samples: noReplies },
            { carrier: 'unicom', samples: noReplies, error: 'unavailable' },
            { carrier: 'telecom', samples: noReplies, error: 'permission_denied' },
        ])
    })

    it('extracts replies from localized Windows output', async () => {
        Object.defineProperty(process, 'platform', { ...originalPlatform, value: 'win32' })
        mockExecFile.mockImplementation((_file, args, _options, callback) => {
            const ip = args?.at(-1)
            callback?.(null, [
                `来自 ${ip} 的回复: 字节=32 时间<1ms TTL=52`,
                `来自 ${ip} 的回复: 字节=32 时间=217ms TTL=52`,
                '请求超时。',
                '最短 = 0ms，最长 = 217ms，平均 = 108ms',
            ].join('\r\n'), '')
            return {} as ChildProcess
        })

        expect((await pingCarriers()).results.map(result => result.samples))
            .toEqual(Array(3).fill([1, 217, null, null, null]))
        expect(mockExecFile).toHaveBeenCalledWith(
            expect.stringMatching(/System32[\\/]ping\.exe$/),
            ['-4', '-n', '5', '-w', '1000', CARRIER_PING_TARGETS.mobile],
            expect.objectContaining({ timeout: 10_000, windowsHide: true }), expect.any(Function),
        )
    })
})

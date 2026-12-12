import { execFile, type ExecFileException } from 'node:child_process'
import { join } from 'node:path'
import {
    CARRIER_PING_SAMPLES,
    CARRIER_PING_TARGETS,
    type CarrierPingCarrier,
    type CarrierPingProbeResponse,
} from '@hapi/protocol'

type ProbeResult = CarrierPingProbeResponse['results'][number]

function readSamples(output: string): ProbeResult['samples'] {
    const samples: ProbeResult['samples'] = []
    for (const line of output.split(/\r?\n/)) {
        // Echo replies have a TTL. Network errors and summary lines do not.
        // This also works when Windows localizes the label before the duration.
        if (!/\bttl\s*=\s*\d+\b/i.test(line) || /\bDUP\b/i.test(line)) continue
        const duration = /[=<]\s*(\d+(?:[.,]\d+)?)\s*ms\b/i.exec(line)
        if (!duration) continue
        const ms = Number(duration[1].replace(',', '.'))
        if (!Number.isFinite(ms)) continue
        samples.push(ms)
        if (samples.length === CARRIER_PING_SAMPLES) break
    }
    // Preserve successful readings and counts across utilities with different sequence output.
    return samples.concat(Array<null>(CARRIER_PING_SAMPLES - samples.length).fill(null))
}

function getProbeError(
    error: ExecFileException | null,
    stdout: string,
    stderr: string,
    host: string,
    samples: ProbeResult['samples'],
): ProbeResult['error'] {
    if (!error) return undefined
    if (error.code === 'ENOENT') return 'unavailable'
    if (error.code === 'EACCES' || error.code === 'EPERM'
        || /operation not permitted|permission denied|access is denied/i.test(stderr)) {
        return 'permission_denied'
    }
    // A native ping may exit nonzero for a valid measurement with lost replies.
    if (samples.some(sample => sample !== null)) return undefined
    if (process.platform === 'win32') {
        if (error.code === 1 && stdout.includes(host) && !/general failure/i.test(stdout)) return undefined
    } else if (!stderr.trim() && /\b[1-9]\d* packets transmitted\b/.test(stdout)) {
        return undefined
    }
    return 'probe_failed'
}

async function probeCarrier(carrier: CarrierPingCarrier): Promise<ProbeResult> {
    const host = CARRIER_PING_TARGETS[carrier]
    const count = String(CARRIER_PING_SAMPLES)
    let command: string
    let args: string[]
    switch (process.platform) {
        case 'linux':
            command = 'ping'
            args = ['-n', '-c', count, '-W', '2', '-w', '7', host]
            break
        case 'darwin':
            command = '/sbin/ping'
            args = ['-n', '-c', count, '-W', '1500', '-t', '7', host]
            break
        case 'win32':
            command = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'ping.exe')
            args = ['-4', '-n', count, '-w', '1000', host]
            break
        default:
            return { carrier, samples: readSamples(''), error: 'unavailable' }
    }

    return await new Promise(resolve => {
        execFile(command, args, {
            env: { ...process.env, LC_ALL: 'C' },
            timeout: process.platform === 'win32' ? 10_000 : 8_500,
            killSignal: 'SIGKILL',
            maxBuffer: 16 * 1024,
            windowsHide: true,
        }, (error, stdout, stderr) => {
            const samples = readSamples(stdout)
            const probeError = getProbeError(error, stdout, stderr, host, samples)
            resolve({ carrier, samples, ...(probeError ? { error: probeError } : {}) })
        })
    })
}

let pendingProbes: Promise<CarrierPingProbeResponse> | undefined

export function pingCarriers(): Promise<CarrierPingProbeResponse> {
    if (!pendingProbes) {
        const carriers = Object.keys(CARRIER_PING_TARGETS) as CarrierPingCarrier[]
        pendingProbes = Promise.all(carriers.map(probeCarrier))
            .then(results => ({ results }))
            .finally(() => { pendingProbes = undefined })
    }
    return pendingProbes
}

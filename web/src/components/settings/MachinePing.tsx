import { useMutation } from '@tanstack/react-query'
import type { CarrierPingResponse } from '@hapi/protocol'
import { ApiError, type ApiClient } from '@/api/client'
import { Button } from '@/components/ui/button'
import { useOnlineStatus } from '@/hooks/useOnlineStatus'
import { useTranslation } from '@/lib/use-translation'
import type { Machine } from '@/types/api'

function CarrierResult({ result }: { result: CarrierPingResponse['results'][number] }) {
    const { locale, t } = useTranslation()
    const name = t(`settings.machines.ping.carrier.${result.carrier}`)
    const format = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 })
    const milliseconds = (value: number | null) => value === null
        ? '—'
        : t('settings.machines.ping.ms', { value: format.format(value) })
    const metrics = [
        { label: t('settings.machines.ping.average'), value: milliseconds(result.averageMs) },
        {
            label: t('settings.machines.ping.range'),
            value: result.minMs === null || result.maxMs === null ? '—' : t('settings.machines.ping.rangeMs', {
                min: format.format(result.minMs),
                max: format.format(result.maxMs),
            }),
        },
        { label: t('settings.machines.ping.jitter'), value: milliseconds(result.jitterMs) },
        {
            label: t('settings.machines.ping.loss'),
            value: `${format.format(result.samples.filter(sample => sample === null).length)}/${format.format(result.samples.length)}`,
        },
    ]

    return (
        <section aria-label={name} className="space-y-2 rounded-md border border-[var(--app-border)] p-2.5">
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <h4 className="font-medium text-[var(--app-fg)]">{name}</h4>
                <code className="break-all">{result.host}</code>
            </div>
            {result.error ? (
                <p>{t(`settings.machines.ping.probeError.${result.error}`)}</p>
            ) : (
                <dl className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-4">
                    {metrics.map(({ label, value }) => (
                        <div key={label}>
                            <dt>{label}</dt>
                            <dd className="tabular-nums text-[var(--app-fg)]">{value}</dd>
                        </div>
                    ))}
                </dl>
            )}
        </section>
    )
}

export function MachinePing({ api, machine }: { api: ApiClient | null; machine: Machine }) {
    const { t } = useTranslation()
    const online = useOnlineStatus()
    const ping = useMutation({
        mutationFn: async () => {
            if (!api) throw new Error('API unavailable')
            return await api.pingCarriers(machine.id)
        },
        retry: false,
    })

    const error = ping.error
    const errorKey = error instanceof ApiError && error.status === 409
        ? 'settings.machines.ping.unsupported'
        : error instanceof ApiError && error.status === 503
            ? 'settings.machines.ping.offline'
            : 'settings.machines.ping.failed'

    return (
        <section aria-label={t('settings.machines.ping.title')} className="space-y-2 border-t border-[var(--app-border)] pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="font-medium text-[var(--app-fg)]">{t('settings.machines.ping.title')}</h3>
                <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!api || !online || !machine.active || ping.isPending}
                    onClick={() => ping.mutate()}
                >
                    {t(ping.isPending ? 'settings.machines.ping.running' : 'settings.machines.ping.action')}
                </Button>
            </div>
            <p className="text-[var(--app-hint)]">{t('settings.machines.ping.description')}</p>
            <div role="status" className="space-y-2 text-[var(--app-hint)]">
                {ping.data?.results.map(result => <CarrierResult key={result.carrier} result={result} />)}
            </div>
            {error ? <p role="alert" className="text-red-600 dark:text-red-400">{t(errorKey)}</p> : null}
        </section>
    )
}

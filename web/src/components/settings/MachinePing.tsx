import { useMutation } from '@tanstack/react-query'
import { ApiError, type ApiClient } from '@/api/client'
import { Button } from '@/components/ui/button'
import { useOnlineStatus } from '@/hooks/useOnlineStatus'
import { useTranslation } from '@/lib/use-translation'
import type { Machine } from '@/types/api'

export function MachinePing({ api, machine }: { api: ApiClient | null; machine: Machine }) {
    const { locale, t } = useTranslation()
    const online = useOnlineStatus()
    const ping = useMutation({
        mutationFn: async () => {
            if (!api) throw new Error('API unavailable')
            return await api.pingMachine(machine.id)
        },
        retry: false,
    })

    const result = ping.data
    const format = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 })
    const milliseconds = (value: number | null) => value === null
        ? '—'
        : t('settings.machines.ping.ms', { value: format.format(value) })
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
            <div role="status" className="text-[var(--app-hint)]">
                {result ? (
                    <dl className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-4">
                        <div>
                            <dt>{t('settings.machines.ping.average')}</dt>
                            <dd className="tabular-nums text-[var(--app-fg)]">{milliseconds(result.averageMs)}</dd>
                        </div>
                        <div>
                            <dt>{t('settings.machines.ping.range')}</dt>
                            <dd className="tabular-nums text-[var(--app-fg)]">
                                {result.minMs === null || result.maxMs === null ? '—' : t('settings.machines.ping.rangeMs', {
                                    min: format.format(result.minMs),
                                    max: format.format(result.maxMs),
                                })}
                            </dd>
                        </div>
                        <div>
                            <dt>{t('settings.machines.ping.jitter')}</dt>
                            <dd className="tabular-nums text-[var(--app-fg)]">{milliseconds(result.jitterMs)}</dd>
                        </div>
                        <div>
                            <dt>{t('settings.machines.ping.timeouts')}</dt>
                            <dd className="tabular-nums text-[var(--app-fg)]">
                                {format.format(result.samples.filter(sample => sample === null).length)}/{format.format(result.samples.length)}
                            </dd>
                        </div>
                    </dl>
                ) : null}
            </div>
            {error ? <p role="alert" className="text-red-600 dark:text-red-400">{t(errorKey)}</p> : null}
        </section>
    )
}

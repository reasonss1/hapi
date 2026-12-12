import type { ReactNode } from 'react'
import type { Machine } from '@/types/api'
import { MACHINE_HEALTH_BAR_FILL_CLASS, presentMachineHealth } from '@/lib/machineHealth'
import { useTranslation } from '@/lib/use-translation'

function directoryKey(path: string, windows: boolean): string {
    return windows ? path.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase() : path.replace(/\/+$/, '')
}

export function MachineDetails({ machine, children }: { machine: Machine; children?: ReactNode }) {
    const { t, locale } = useTranslation()
    const health = machine.health
    const presentation = presentMachineHealth(health, machine.metadata?.platform)
    const windows = machine.metadata?.platform === 'win32'
    const roots = new Map<string, string>()
    for (const root of machine.metadata?.workspaceRoots ?? []) {
        const key = directoryKey(root, windows)
        if (root.trim() && !roots.has(key)) roots.set(key, root)
    }
    const workingDirectory = machine.metadata?.runnerWorkingDirectory
    const workingDirectoryKey = workingDirectory?.trim() ? directoryKey(workingDirectory, windows) : null
    const runnerDirectoryLabel = t('settings.machines.runnerWorkingDirectory')
    const reportedAt = health ? new Date(health.collectedAt) : null
    const hasTimestamp = reportedAt && Number.isFinite(reportedAt.getTime())
    const hasMetrics = Boolean(presentation?.metrics.length || health?.cpuCount || presentation?.loadDetail || presentation?.uptimeDetail)

    return (
        <div className="mt-3 space-y-3 rounded-lg border border-[var(--app-border)] bg-[var(--app-subtle-bg)]/50 p-3 text-xs">
            <section aria-label={t('settings.machines.performance')}>
                <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                    <h3 className="font-medium text-[var(--app-fg)]">{t('settings.machines.performance')}</h3>
                    {hasTimestamp ? (
                        <span className="text-[var(--app-hint)]">
                            {t(machine.active ? 'settings.machines.lastReported' : 'settings.machines.offlineReport')}{' '}
                            <time dateTime={reportedAt.toISOString()}>{reportedAt.toLocaleString(locale)}</time>
                        </span>
                    ) : null}
                </div>
                {hasMetrics ? (
                    <>
                        <div className="grid gap-x-5 gap-y-2 sm:grid-cols-2">
                            {presentation?.metrics.map(metric => (
                                <div key={metric.id}>
                                    <div className="mb-1 flex justify-between gap-2">
                                        <span className="text-[var(--app-hint)]">{t(`machine.health.metric.${metric.id}`)}</span>
                                        <span className="tabular-nums text-[var(--app-fg)]">{metric.percent}%</span>
                                    </div>
                                    <div
                                        role="meter"
                                        aria-label={t(`machine.health.metric.${metric.id}`)}
                                        aria-valuemin={0}
                                        aria-valuemax={100}
                                        aria-valuenow={metric.percent}
                                        className="h-1.5 overflow-hidden rounded-full bg-[var(--app-border)]"
                                    >
                                        <div className={`h-full rounded-full ${MACHINE_HEALTH_BAR_FILL_CLASS[metric.tone]}`} style={{ width: `${metric.percent}%` }} />
                                    </div>
                                </div>
                            ))}
                        </div>
                        <dl className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-[var(--app-hint)]">
                            {health?.cpuCount ? (
                                <div className="flex gap-2">
                                    <dt>{t('settings.machines.cpuCores')}</dt>
                                    <dd className="tabular-nums text-[var(--app-fg)]">{health.cpuCount}</dd>
                                </div>
                            ) : null}
                            {presentation?.loadDetail ? (
                                <div className="flex gap-2">
                                    <dt>{t('machine.health.tooltip.loadShort')}</dt>
                                    <dd className="tabular-nums text-[var(--app-fg)]">{presentation.loadDetail}</dd>
                                </div>
                            ) : null}
                            {presentation?.uptimeDetail ? (
                                <div className="flex gap-2">
                                    <dt>{t('machine.health.tooltip.uptimeShort')}</dt>
                                    <dd className="tabular-nums text-[var(--app-fg)]">{presentation.uptimeDetail}</dd>
                                </div>
                            ) : null}
                        </dl>
                    </>
                ) : <p className="text-[var(--app-hint)]">{t('settings.machines.noPerformance')}</p>}
            </section>
            <section aria-label={t('settings.machines.workspaces')} className="border-t border-[var(--app-border)] pt-3">
                <h3 className="mb-2 font-medium text-[var(--app-fg)]">
                    {t('settings.machines.workspaces')}{roots.size > 0 ? ` (${roots.size})` : ''}
                </h3>
                {roots.size > 0 ? (
                    <ul className="space-y-1.5">
                        {[...roots].map(([key, root]) => (
                            <li key={key} className="flex flex-wrap items-baseline gap-x-2">
                                <code className="break-all text-[var(--app-fg)]">{root}</code>
                                {key === workingDirectoryKey ? <span className="text-[var(--app-hint)]">{runnerDirectoryLabel}</span> : null}
                            </li>
                        ))}
                    </ul>
                ) : <p className="text-[var(--app-hint)]">{t('settings.machines.noWorkspaces')}</p>}
                {workingDirectoryKey !== null && !roots.has(workingDirectoryKey) ? (
                    <dl className="mt-2">
                        <dt className="mb-0.5 text-[var(--app-hint)]">{runnerDirectoryLabel}</dt>
                        <dd><code className="break-all text-[var(--app-fg)]">{workingDirectory}</code></dd>
                    </dl>
                ) : null}
            </section>
            {children}
        </div>
    )
}

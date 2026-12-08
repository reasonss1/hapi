import { useState, type FormEvent } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { CodexSourcesResponse, PublicCodexSource } from '@hapi/protocol'
import { SettingsPageContent, SettingsSection } from '@/components/settings/SettingsPrimitives'
import { getNamespaceFromToken } from '@/components/settings/SettingsNav'
import { useAppContext } from '@/lib/app-context'
import { queryKeys } from '@/lib/query-keys'
import { useTranslation } from '@/lib/use-translation'

const field = 'w-full rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] px-3 py-2 text-sm'
const button = 'rounded-lg border border-[var(--app-border)] px-3 py-2 text-sm font-medium disabled:opacity-50'
const primary = 'rounded-lg bg-[var(--app-button)] px-3 py-2 text-sm font-medium text-[var(--app-button-text)] disabled:opacity-50'

export default function SettingsCodexSourcesPage() {
    const { t } = useTranslation()
    const { api, token } = useAppContext()
    const owner = getNamespaceFromToken(token) === 'default'
    const queryClient = useQueryClient()
    const query = useQuery({
        queryKey: queryKeys.codexSources,
        queryFn: () => api!.getCodexSources(),
        enabled: owner && Boolean(api),
        refetchInterval: 2500,
        retry: false
    })
    const [selectedId, setSelectedId] = useState<string>()
    const [editor, setEditor] = useState<PublicCodexSource | 'new' | null>(null)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState(false)

    if (!owner) return <SettingsPageContent description={t('settings.codexSources.ownerOnly')}>{null}</SettingsPageContent>
    if (!query.data || !api) {
        return <SettingsPageContent description={t(query.isError ? 'settings.codexSources.loadError' : 'misc.loading')}>{null}</SettingsPageContent>
    }

    const { sources, active, devices } = query.data
    const selected = sources.find(item => item.id === selectedId)
        ?? sources.find(item => item.id === active?.sourceId)
        ?? sources[0]
    const edited = editor === 'new' ? null : editor

    async function update(action: () => Promise<CodexSourcesResponse>, after?: () => void) {
        if (busy) return
        setBusy(true)
        setError(false)
        try {
            await queryClient.cancelQueries({ queryKey: queryKeys.codexSources })
            queryClient.setQueryData(queryKeys.codexSources, await action())
            after?.()
        } catch {
            setError(true)
        } finally {
            setBusy(false)
        }
    }

    function save(event: FormEvent<HTMLFormElement>) {
        event.preventDefault()
        const values = new FormData(event.currentTarget)
        const apiKey = String(values.get('apiKey') ?? '').trim()
        void update(() => api!.saveCodexSource({
            name: String(values.get('name') ?? ''),
            baseUrl: String(values.get('baseUrl') ?? ''),
            defaultModel: String(values.get('defaultModel') ?? ''),
            ...(apiKey ? { apiKey } : {})
        }, edited?.id), () => setEditor(null))
    }

    return (
        <SettingsPageContent description={t('settings.codexSources.description')}>
            <SettingsSection title={t('settings.codexSources.sources')}>
                <div className="space-y-3 p-3">
                    <p className="text-sm text-[var(--app-hint)]">
                        {active ? t('settings.codexSources.active', { name: active.name, model: active.defaultModel, version: active.version }) : t('settings.codexSources.inactive')}
                    </p>
                    {selected && (
                        <div className="space-y-1 text-sm">
                            <label htmlFor="codex-source-selection">{t('settings.codexSources.source')}</label>
                            <select id="codex-source-selection" className={field} value={selected.id} disabled={busy || Boolean(editor)} onChange={event => setSelectedId(event.target.value)}>
                                {sources.map(source => <option key={source.id} value={source.id}>{source.name}</option>)}
                            </select>
                        </div>
                    )}
                    <div className="flex flex-wrap gap-2">
                        {selected && (
                            <>
                                <button type="button" className={primary} disabled={busy || Boolean(editor)} onClick={() => void update(() => api.syncCodexSource(selected.id))}>
                                    {t('settings.codexSources.sync')}
                                </button>
                                <button type="button" className={button} disabled={busy || Boolean(editor)} onClick={() => setEditor(selected)}>
                                    {t('settings.codexSources.edit')}
                                </button>
                            </>
                        )}
                        <button type="button" className={button} disabled={busy || Boolean(editor)} onClick={() => setEditor('new')}>
                            {t('settings.codexSources.add')}
                        </button>
                    </div>
                </div>
                {editor && (
                    <form key={edited?.id ?? 'new'} className="space-y-3 p-3" onSubmit={save} autoComplete="off">
                        <label className="block space-y-1 text-sm">
                            <span>{t('settings.codexSources.name')}</span>
                            <input name="name" className={field} defaultValue={edited?.name} maxLength={120} required />
                        </label>
                        <label className="block space-y-1 text-sm">
                            <span>{t('settings.codexSources.url')}</span>
                            <input name="baseUrl" type="url" className={field} defaultValue={edited?.baseUrl} maxLength={2048} placeholder="https://api.example.com/v1" required />
                        </label>
                        <label className="block space-y-1 text-sm">
                            <span>{t('settings.codexSources.model')}</span>
                            <input name="defaultModel" className={field} defaultValue={edited?.defaultModel} maxLength={200} required />
                        </label>
                        <label className="block space-y-1 text-sm">
                            <span>{t('settings.codexSources.key')}{edited && ' · ••••••••'}</span>
                            <input name="apiKey" type="password" autoComplete="new-password" className={field} required={!edited} maxLength={4096}
                                placeholder={edited ? t('settings.codexSources.keyPlaceholder') : undefined} />
                        </label>
                        <div className="flex gap-2">
                            <button type="submit" className={primary} disabled={busy}>{t('button.save')}</button>
                            <button type="button" className={button} disabled={busy} onClick={() => setEditor(null)}>{t('button.cancel')}</button>
                        </div>
                    </form>
                )}
            </SettingsSection>
            {error && <p role="alert" className="text-sm text-[var(--app-danger)]">{t('settings.codexSources.error')}</p>}
            <SettingsSection title={t('settings.codexSources.devices')}>
                {devices.length === 0 && <p className="p-3 text-sm text-[var(--app-hint)]">{t('settings.codexSources.noDevices')}</p>}
                {devices.map(device => (
                    <div key={device.id} className="flex items-center justify-between gap-3 p-3 text-sm">
                        <span className="min-w-0 break-words font-medium">{device.label}</span>
                        <div className="flex shrink-0 items-center gap-2">
                            <span className="text-[var(--app-hint)]">
                                {active && t(`settings.codexSources.${device.status}`)}
                                {!device.online && `${active ? ' · ' : ''}${t('settings.codexSources.offline')}`}
                            </span>
                            {device.canRetry && (
                                <button type="button" className={button} disabled={busy} onClick={() => void update(() => api.retryCodexSourceSync(device.id))}>
                                    {t('settings.codexSources.retry')}
                                </button>
                            )}
                        </div>
                    </div>
                ))}
            </SettingsSection>
        </SettingsPageContent>
    )
}

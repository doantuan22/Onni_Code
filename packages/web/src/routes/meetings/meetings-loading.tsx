import { LoadingSplash } from '@/components/loading-splash'
import { useI18n } from '@/lib/i18n'
export function MeetingsLoading() { const { t } = useI18n(); return <div data-route="meetings" className="flex min-h-full flex-col"><LoadingSplash as="span" wordmark={false} title={t('Loading meetings…')} /></div> }

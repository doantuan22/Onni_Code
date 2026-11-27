import { LoadingSplash } from '@/components/loading-splash'
export function MeetingsLoading() { return <div data-route="meetings" className="flex min-h-full flex-col"><LoadingSplash as="span" wordmark={false} title="Loading meetings…" /></div> }

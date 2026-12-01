import { useMemo } from 'react'
import { ChevronDownIcon, CircleAlertIcon, UserRoundIcon, WrenchIcon } from 'lucide-react'
import type { MeetingMessage, MeetingParticipant } from './meeting-types'
import { Streamdown } from 'streamdown'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Badge } from '@/components/ui/badge'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'

export type MeetingTimelineProps = {
  messages: readonly MeetingMessage[]
  participants: readonly MeetingParticipant[]
  liveDeltas?: Readonly<Record<string, string>>
}

const colors = ['bg-sky-500', 'bg-violet-500', 'bg-emerald-500', 'bg-amber-500', 'bg-rose-500', 'bg-cyan-500']

export function MeetingTimeline({ messages, participants, liveDeltas = {} }: MeetingTimelineProps) {
  const { t } = useI18n()
  const participantById = useMemo(() => new Map(participants.map((participant) => [participant.id, participant])), [participants])
  const liveMessages = Object.entries(liveDeltas).filter(([, text]) => text)
  return (
    <div data-testid="meeting-timeline" className="flex flex-col gap-5 p-4 md:p-6">
      {messages.length === 0 && liveMessages.length === 0 ? (
        <div className="rounded-lg border border-dashed p-8 text-center text-sm text-muted-foreground">{t('No messages yet. Start the discussion.')}</div>
      ) : null}
      {messages.map((message) => {
        const participant = message.participantId ? participantById.get(message.participantId) : undefined
        const colorIndex = participant ? participants.findIndex((item) => item.id === participant.id) : -1
        return <TimelineMessage key={message.id} message={message} participant={participant} participants={participants} color={colors[Math.max(0, colorIndex) % colors.length] ?? colors[0]!} />
      })}
      {liveMessages.map(([participantId, content]) => {
        const participant = participantById.get(participantId)
        return (
          <div key={`live-${participantId}`} data-testid="live-turn" className="flex gap-3">
            <Avatar name={participant?.displayName ?? t('Agent')} color={colors[Math.max(0, participants.findIndex((item) => item.id === participantId)) % colors.length] ?? colors[0]!} />
            <div className="min-w-0 flex-1 rounded-lg border border-primary/30 bg-primary/5 p-3">
              <div className="mb-1 flex items-center gap-2 text-xs font-semibold"><span>{participant?.displayName ?? t('Agent')}</span><span className="text-muted-foreground">{t('thinking…')}</span></div>
              <div className="thread-markdown text-sm"><Streamdown>{content}</Streamdown></div>
            </div>
          </div>
        )
      })}
    </div>
  )
}

function TimelineMessage({ message, participant, participants, color }: { message: MeetingMessage; participant?: MeetingParticipant; participants: readonly MeetingParticipant[]; color: string }) {
  const { t, tn, language } = useI18n()
  const addressed = (message.mentions ?? []).map((id) => participants.find((item) => item.id === id)?.displayName).filter((name): name is string => Boolean(name))
  const tools = message.toolSummary ?? []
  return (
    <div data-testid="timeline-message" className="flex gap-3">
      <Avatar name={message.displayName} color={color} type={message.authorType} />
      <div className="min-w-0 flex-1">
        <div className="mb-1 flex flex-wrap items-center gap-2 text-xs">
          <span className="font-semibold">{message.displayName}</span>
          {participant?.role ? <Badge variant="outline" className="h-5 text-[10px]">{participant.role}</Badge> : null}
          {addressed.length ? <span data-testid="message-addressees" className="text-muted-foreground">{t('To: {names}', { names: addressed.map((name) => `@${name}`).join(', ') })}</span> : null}
          <span className="text-muted-foreground">{new Date(message.createdAt).toLocaleTimeString(language, { hour: 'numeric', minute: '2-digit' })}</span>
        </div>
        <div className={cn('rounded-lg border p-3', message.authorType === 'user' ? 'bg-muted/50' : 'bg-card')}>
          <div className="thread-markdown text-sm"><Streamdown>{message.content}</Streamdown></div>
          {tools.length ? (
            <Collapsible className="mt-3 border-t pt-2">
              <CollapsibleTrigger className="flex items-center gap-1 text-xs text-muted-foreground"><ChevronDownIcon className="size-3" /> <WrenchIcon className="size-3" /> {tn(tools.length, '{count} tool call', '{count} tool calls')}</CollapsibleTrigger>
              <CollapsibleContent className="mt-2 space-y-1 text-xs text-muted-foreground">{tools.map((tool) => <div key={tool}>{tool}</div>)}</CollapsibleContent>
            </Collapsible>
          ) : null}
        </div>
      </div>
    </div>
  )
}

function Avatar({ name, color, type = 'agent' }: { name: string; color: string; type?: MeetingMessage['authorType'] }) {
  return <div aria-hidden="true" className={cn('flex size-8 shrink-0 items-center justify-center rounded-full text-xs font-semibold text-[oklch(1_0_0)]', color)}>{type === 'user' ? <UserRoundIcon className="size-4" /> : type === 'system' ? <CircleAlertIcon className="size-4" /> : name.slice(0, 1).toUpperCase()}</div>
}

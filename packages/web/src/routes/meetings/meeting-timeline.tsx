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

const colors = ['bg-primary', 'bg-info', 'bg-success', 'bg-warning', 'bg-conflict']

export function MeetingTimeline({ messages, participants, liveDeltas = {} }: MeetingTimelineProps) {
  const { t } = useI18n()
  const participantById = useMemo(() => new Map(participants.map((participant) => [participant.id, participant])), [participants])
  const liveMessages = Object.entries(liveDeltas).filter(([, text]) => text)
  return (
    <div data-testid="meeting-timeline" className="mx-auto flex w-full max-w-[var(--chat-measure)] flex-col gap-5 px-4 py-5 md:px-6 md:py-6">
      {messages.length === 0 && liveMessages.length === 0 ? (
        <div className="mx-auto my-8 w-full max-w-md rounded-lg border border-dashed border-border/70 p-8 text-center text-sm text-muted-foreground">{t('No messages yet. Start the discussion.')}</div>
      ) : null}
      {messages.map((message) => {
        const participant = message.participantId ? participantById.get(message.participantId) : undefined
        const colorIndex = participant ? participants.findIndex((item) => item.id === participant.id) : -1
        return <TimelineMessage key={message.id} message={message} participant={participant} participants={participants} color={colors[Math.max(0, colorIndex) % colors.length] ?? colors[0]!} />
      })}
      {liveMessages.map(([participantId, content]) => {
        const participant = participantById.get(participantId)
        return (
          <div key={`live-${participantId}`} data-testid="live-turn" className="flex max-w-[92%] items-start gap-3 md:max-w-[85%]">
            <Avatar name={participant?.displayName ?? t('Agent')} color={colors[Math.max(0, participants.findIndex((item) => item.id === participantId)) % colors.length] ?? colors[0]!} />
            <div className="min-w-0 flex-1 rounded-lg rounded-tl-sm border border-primary/25 bg-primary/5 px-4 py-3">
              <div className="mb-1 flex items-center gap-2 text-xs font-semibold"><span>{participant?.displayName ?? t('Agent')}</span><span className="text-muted-foreground">{t('thinking…')}</span></div>
              <div className="thread-markdown text-sm leading-relaxed"><Streamdown>{content}</Streamdown></div>
            </div>
          </div>
        )
      })}
    </div>
  )
}

function TimelineMessage({ message, participant, participants, color }: { message: MeetingMessage; participant?: MeetingParticipant; participants: readonly MeetingParticipant[]; color: string }) {
  const { t, tn, language } = useI18n()
  const isUser = message.authorType === 'user'
  const addressed = (message.mentions ?? []).map((id) => participants.find((item) => item.id === id)?.displayName).filter((name): name is string => Boolean(name))
  const tools = message.toolSummary ?? []
  return (
    <div data-testid="timeline-message" data-author-type={message.authorType} className={cn('flex items-start gap-3', isUser ? 'ml-auto max-w-[85%] flex-row-reverse md:max-w-[75%]' : 'max-w-[92%] md:max-w-[85%]')}>
      <Avatar name={message.displayName} color={color} type={message.authorType} />
      <div className={cn('min-w-0', isUser ? 'flex flex-col items-end' : 'flex-1')}>
        <div className={cn('mb-1.5 flex flex-wrap items-center gap-2 text-xs', isUser && 'justify-end')}>
          <span className="font-semibold">{message.displayName}</span>
          {participant?.role ? <Badge variant="outline" className="h-5 text-[10px]">{participant.role}</Badge> : null}
          {addressed.length ? <span data-testid="message-addressees" className="text-muted-foreground">{t('To: {names}', { names: addressed.map((name) => `@${name}`).join(', ') })}</span> : null}
          <span className="text-muted-foreground">{new Date(message.createdAt).toLocaleTimeString(language, { hour: 'numeric', minute: '2-digit' })}</span>
        </div>
        <div className={cn('w-fit max-w-full rounded-lg border px-4 py-3 text-left', isUser ? 'rounded-tr-sm border-border/50 bg-muted/60 py-2.5' : 'rounded-tl-sm border-border/70 bg-card/90')}>
          <div className="thread-markdown text-sm leading-relaxed"><Streamdown>{message.content}</Streamdown></div>
          {tools.length ? (
            <Collapsible className="mt-3 border-t pt-2">
              <CollapsibleTrigger className="group flex items-center gap-1 rounded-sm text-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/50"><ChevronDownIcon className="size-3 shrink-0 transition-transform duration-micro motion-reduce:transition-none group-data-[state=open]:rotate-180" aria-hidden="true" /> <WrenchIcon className="size-3" /> {tn(tools.length, '{count} tool call', '{count} tool calls')}</CollapsibleTrigger>
              <CollapsibleContent className="mt-2 space-y-1 text-xs text-muted-foreground">{tools.map((tool) => <div key={tool}>{tool}</div>)}</CollapsibleContent>
            </Collapsible>
          ) : null}
        </div>
      </div>
    </div>
  )
}

function Avatar({ name, color, type = 'agent' }: { name: string; color: string; type?: MeetingMessage['authorType'] }) {
  return <div aria-hidden="true" className={cn('flex size-8 shrink-0 items-center justify-center rounded-full text-xs font-semibold text-background', color)}>{type === 'user' ? <UserRoundIcon className="size-4" /> : type === 'system' ? <CircleAlertIcon className="size-4" /> : name.slice(0, 1).toUpperCase()}</div>
}

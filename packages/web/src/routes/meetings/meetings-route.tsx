import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate, useParams } from 'react-router'
import { ArrowLeftIcon, ChevronDownIcon, LoaderCircleIcon, DownloadIcon, MessagesSquareIcon, MoreHorizontalIcon, PauseIcon, PlayIcon, PlusIcon, SendIcon, SquareIcon, Trash2Icon, UsersIcon, XIcon } from 'lucide-react'
import type { ProjectListEntry, Runner } from '@onni/api-client'
import type { CreateMeetingBody, MeetingDetail, MeetingDecisionBody, MeetingParticipant, MeetingProjectInput, MeetingStatus, MeetingSummary } from './meeting-types'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { AppSelect } from '@/components/ui/app-select'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet'
import { CenteredState } from '@/components/centered-state'
import { LoadingSplash } from '@/components/loading-splash'
import { Input } from '@/components/ui/input'
import { ModelPickerField } from '@/components/model-picker-field'
import { Textarea } from '@/components/ui/textarea'
import { toast } from '@/components/ui/toaster'
import { useProjects } from '@/api/queries'
import { subscribeTopic } from '@/api/ws'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { applyMention, extractMentions, mentionCandidates, type MentionCandidate } from './mention'
import { controlMeeting, createMeeting, decideMeeting, deleteMeeting, exportMeetingSummary, getMeeting, listMeetings, patchMeeting, postMeetingMessage } from './meetings-api'
import { MeetingTimeline } from './meeting-timeline'
import { readDraft, writeDraft } from '../new-task-draft'

const meetingKeys = { list: ['meetings'] as const, detail: (id: string) => ['meetings', id] as const }
const runners: Runner[] = ['claude', 'codex', 'opencode', 'cursor', 'copilot', 'cline', 'antigravity', 'commandcode']

export function MeetingsRoute({ room = false }: { room?: boolean }) {
  return room ? <MeetingRoom /> : <MeetingsList />
}

function MeetingsList() {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { t } = useI18n()
  const [createOpen, setCreateOpen] = useState(false)
  const meetings = useQuery({ queryKey: meetingKeys.list, queryFn: listMeetings })
  useEffect(() => subscribeTopic('meetings', () => { void queryClient.invalidateQueries({ queryKey: meetingKeys.list }) }), [queryClient])
  return (
    <div data-route="meetings" className="flex min-h-full flex-col">
      <header className="sticky top-0 z-10 flex min-h-12 shrink-0 items-center justify-between gap-3 border-b border-border bg-background/95 px-4 py-3 backdrop-blur md:px-6">
        <div><h1 className="text-[14px] font-semibold tracking-tight">{t('Meetings')}</h1><p className="text-xs text-muted-foreground">{t('Collaborate with multiple agents in one room.')}</p></div>
        <Button onClick={() => setCreateOpen(true)}><PlusIcon /> {t('New Meeting')}</Button>
      </header>
      <main className="flex-1 p-4 md:p-6">
        {meetings.isPending ? <LoadingSplash wordmark={false} title={t('Loading meetings…')} /> : meetings.error ? <CenteredState icon={<MessagesSquareIcon />} tone="danger" heading="h2" title={t('Could not load meetings')} subtitle={meetings.error.message} /> : meetings.data?.meetings.length ? <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">{meetings.data.meetings.map((meeting) => <MeetingCard key={meeting.id} meeting={meeting} onOpen={() => navigate(`/meetings/${encodeURIComponent(meeting.id)}`)} />)}</div> : <EmptyMeetings onCreate={() => setCreateOpen(true)} />}
      </main>
      <CreateMeetingDialog open={createOpen} onOpenChange={setCreateOpen} onCreated={(id) => navigate(`/meetings/${encodeURIComponent(id)}`)} />
    </div>
  )
}

function MeetingCard({ meeting, onOpen }: { meeting: MeetingSummary; onOpen: () => void }) {
  const { t, tn, language } = useI18n()
  return <div className="relative"><button type="button" onClick={onOpen} className="h-full w-full rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50"><Card className="h-full transition-colors duration-micro motion-reduce:transition-none hover:border-primary/60"><CardHeader className="gap-2"><div className="flex items-start justify-between gap-3"><CardTitle className="line-clamp-2 text-base">{meeting.title}</CardTitle><StatusBadge status={meeting.status} /></div><div className="text-xs text-muted-foreground">{t('Updated {time}', { time: new Date(meeting.lastActivityAt).toLocaleString(language) })}</div></CardHeader><CardContent className="space-y-3 pb-8 text-xs text-muted-foreground"><div className="flex flex-wrap gap-1.5"><Badge variant="secondary"><UsersIcon /> {tn(meeting.participants.length, '{count} member', '{count} members')}</Badge>{meeting.projects.map((project) => <Badge key={`${meeting.id}-${project.root}`} variant="outline">{project.name}</Badge>)}</div><div className="flex items-center gap-2"><MessagesSquareIcon className="size-3.5" /> {tn(meeting.messageCount, '{count} message', '{count} messages')}</div></CardContent></Card></button><div className="absolute bottom-2 right-2"><DeleteMeetingButton meeting={meeting} /></div></div>
}

/** Deletion is permanent, so the trigger only opens the confirm step. */
function DeleteMeetingButton({ meeting, onDeleted }: { meeting: { id: string; title: string }; onDeleted?: () => void }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const remove = useMutation({
    mutationFn: () => deleteMeeting(meeting.id),
    onSuccess: () => {
      onDeleted?.()
      queryClient.removeQueries({ queryKey: meetingKeys.detail(meeting.id) })
      void queryClient.invalidateQueries({ queryKey: meetingKeys.list, exact: true })
      toast(t('Meeting deleted'))
    },
    onError: (error: Error) => toast(`${t('Could not delete the meeting')}: ${error.message}`, { tone: 'danger' }),
  })
  return <><Button variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-destructive" aria-label={t('Delete meeting')} title={t('Delete meeting')} disabled={remove.isPending} aria-busy={remove.isPending} onClick={() => setOpen(true)}>{remove.isPending ? <LoaderCircleIcon className="motion-safe:animate-spin" /> : <Trash2Icon />}</Button><AlertDialog open={open} onOpenChange={setOpen}><AlertDialogContent><AlertDialogHeader><AlertDialogTitle>{t('Delete the meeting “{title}”?', { title: meeting.title })}</AlertDialogTitle><AlertDialogDescription>{t('Messages, decisions, notes, the summary, workspace files and agent session transcripts are permanently deleted. This cannot be undone.')}</AlertDialogDescription></AlertDialogHeader><AlertDialogFooter><AlertDialogCancel>{t('Cancel')}</AlertDialogCancel><AlertDialogAction className="bg-danger text-danger-foreground hover:brightness-[0.96]" onClick={() => remove.mutate()}>{t('Delete permanently')}</AlertDialogAction></AlertDialogFooter></AlertDialogContent></AlertDialog></>
}

const statusLabels = { idle: 'Idle', discussing: 'Discussing', waiting_user: 'Waiting for you', paused: 'Paused', concluded: 'Concluded', thinking: 'Thinking', error: 'Error', proposed: 'Proposed', accepted: 'Accepted', rejected: 'Rejected' } as const

function StatusBadge({ status }: { status: MeetingStatus }) { const { t } = useI18n(); return <Badge variant={status === 'concluded' ? 'secondary' : status === 'discussing' ? 'default' : 'outline'}>{t(statusLabels[status])}</Badge> }
function EmptyMeetings({ onCreate }: { onCreate: () => void }) {
  const { t } = useI18n()
  return <CenteredState icon={<MessagesSquareIcon />} heading="h2" title={t('No meetings yet')} subtitle={t('Bring agents together to explore ideas, review work, and capture decisions.')} actions={<Button onClick={onCreate}><PlusIcon />{t('New Meeting')}</Button>} />
}

function CreateMeetingDialog({ open, onOpenChange, onCreated }: { open: boolean; onOpenChange: (open: boolean) => void; onCreated: (id: string) => void }) {
  const queryClient = useQueryClient()
  const { t } = useI18n()
  const projects = useProjects().data?.projects ?? []
  const [title, setTitle] = useState('')
  const [selectedProjects, setSelectedProjects] = useState<string[]>([])
  const [participants, setParticipants] = useState<MeetingParticipant[]>([{ id: 'agent-1', displayName: t('Agent {count}', { count: 1 }), runner: 'claude', model: '', role: t('Facilitator') }])
  const mutation = useMutation({ mutationFn: (body: CreateMeetingBody) => createMeeting(body), onSuccess: (meeting) => { void queryClient.invalidateQueries({ queryKey: meetingKeys.list }); onOpenChange(false); onCreated(meeting.id) } })
  const toggleProject = (project: ProjectListEntry) => setSelectedProjects((current) => current.includes(project.id) ? current.filter((id) => id !== project.id) : [...current, project.id])
  const updateParticipant = (index: number, patch: Partial<MeetingParticipant>) => setParticipants((current) => current.map((participant, itemIndex) => itemIndex === index ? { ...participant, ...patch } : participant))
  const submit = () => {
    const projectsInput: MeetingProjectInput[] = selectedProjects.map((projectId) => { const project = projects.find((item) => item.id === projectId); return { projectId, name: project?.name, root: project?.root } })
    mutation.mutate({ title: title.trim() || t('New meeting'), participants, projects: projectsInput })
  }
  return <Dialog open={open} onOpenChange={onOpenChange}><DialogContent className="overflow-y-auto sm:max-w-4xl"><DialogHeader><DialogTitle>{t('New Meeting')}</DialogTitle></DialogHeader><div className="space-y-5"><label className="grid gap-1.5 text-sm font-medium">{t('Title')}<Input value={title} onChange={(event) => setTitle(event.target.value)} placeholder={t('What should the agents discuss?')} /></label><section className="space-y-3"><div className="flex items-center justify-between"><h3 className="text-[13.5px] font-semibold">{t('Agents')}</h3><Button type="button" size="sm" variant="outline" onClick={() => setParticipants((current) => [...current, { id: `agent-${current.length + 1}`, displayName: t('Agent {count}', { count: current.length + 1 }), runner: 'claude', model: '', role: '' }])}><PlusIcon /> {t('Add agent')}</Button></div>{participants.map((participant, index) => <div key={participant.id} className="grid gap-4 rounded-lg border bg-muted/20 p-4 sm:grid-cols-2"><label className="grid gap-1.5 text-sm font-medium">{t('Display name')}<Input aria-label={t('Display name')} value={participant.displayName} onChange={(event) => updateParticipant(index, { displayName: event.target.value })} /></label><label className="grid gap-1.5 text-sm font-medium">{t('Runner')}<AppSelect aria-label={t('Runner')} className="w-full" value={participant.runner} onChange={(event) => updateParticipant(index, { runner: event.target.value as Runner, model: '' })}>{runners.map((runner) => <option key={runner} value={runner}>{runner}</option>)}</AppSelect></label><div className="grid gap-1.5 text-sm font-medium"><span>{t('Model')}</span><ModelPickerField ariaLabel={t('Model')} runner={participant.runner} value={participant.model ?? ''} onChange={(model) => updateParticipant(index, { model })} /></div><label className="grid gap-1.5 text-sm font-medium">{t('Role')}<Input aria-label={t('Role')} value={participant.role ?? ''} onChange={(event) => updateParticipant(index, { role: event.target.value })} placeholder={t('Role')} /></label></div>)}</section><section className="space-y-2"><h3 className="text-sm font-medium">{t('Projects')}</h3><div className="grid gap-2 sm:grid-cols-2">{projects.map((project) => <label key={project.id} className="flex items-center gap-2 rounded border p-2 text-xs"><input type="checkbox" checked={selectedProjects.includes(project.id)} onChange={() => toggleProject(project)} /><span className="truncate">{project.name}</span></label>)}</div>{projects.length === 0 ? <p className="text-xs text-muted-foreground">{t('No registered projects found.')}</p> : null}</section>{mutation.error ? <MutationError title={t('Could not create the meeting')} error={mutation.error} /> : null}</div><DialogFooter><Button variant="outline" onClick={() => onOpenChange(false)}>{t('Cancel')}</Button><Button onClick={submit} disabled={mutation.isPending || !participants.length}>{mutation.isPending ? t('Creating…') : t('Create meeting')}</Button></DialogFooter></DialogContent></Dialog>
}

function MeetingRoom() {
  const { t } = useI18n()
  const { meetingId = '' } = useParams()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const detail = useQuery({ queryKey: meetingKeys.detail(meetingId), queryFn: () => getMeeting(meetingId), enabled: Boolean(meetingId) })
  const [liveDeltas, setLiveDeltas] = useState<Record<string, string>>({})
  useEffect(() => subscribeTopic(`meeting:${meetingId}`, (raw) => {
    if (!raw || typeof raw !== 'object') return
    const event = raw as { type?: string; participantId?: string; text?: string }
    if (event.type === 'turn_delta' && event.participantId && event.text) setLiveDeltas((current) => ({ ...current, [event.participantId!]: `${current[event.participantId!] ?? ''}${event.text}` }))
    else if (event.type === 'turn_completed' && event.participantId) setLiveDeltas((current) => { const next = { ...current }; delete next[event.participantId!]; return next })
    else void queryClient.invalidateQueries({ queryKey: meetingKeys.detail(meetingId) })
  }), [meetingId, queryClient])
  if (detail.isPending) return <LoadingSplash wordmark={false} title={t('Loading meeting…')} />
  if (detail.error || !detail.data) return <CenteredState icon={<MessagesSquareIcon />} tone="danger" title={t('Could not load the meeting')} subtitle={detail.error?.message ?? t('Meeting not found')} actions={<Button variant="outline" onClick={() => navigate('/meetings')}><ArrowLeftIcon />{t('Back to meetings')}</Button>} />
  const data = detail.data
  return <MeetingRoomView data={data} liveDeltas={liveDeltas} onBack={() => navigate('/meetings')} onRefresh={() => void queryClient.invalidateQueries({ queryKey: meetingKeys.detail(meetingId) })} />
}

function MeetingRoomView({ data, liveDeltas, onBack, onRefresh }: { data: MeetingDetail; liveDeltas: Readonly<Record<string, string>>; onBack: () => void; onRefresh: () => void }) {
  const { t } = useI18n()
  const { meeting, messages } = data
  const desktop = useDesktopDetails()
  const [drawer, setDrawer] = useState(true)
  const [mobileDrawer, setMobileDrawer] = useState(false)
  useEffect(() => { if (desktop) setMobileDrawer(false) }, [desktop])
  const [content, setContent] = useState('')
  const [caret, setCaret] = useState(0)
  const [mentionOpen, setMentionOpen] = useState(false)
  const composerRef = useRef<HTMLTextAreaElement>(null)
  const send = useMutation({ mutationFn: () => postMeetingMessage(meeting.id, { content: content.trim(), mentions: extractMentions(content, meeting.participants) }), onSuccess: () => { setContent(''); onRefresh() } })
  const control = useMutation({ mutationFn: (action: 'pause' | 'resume' | 'stop_turn' | 'conclude') => controlMeeting(meeting.id, { action }), onSuccess: onRefresh })
  const decision = useMutation({ mutationFn: (body: MeetingDecisionBody) => decideMeeting(meeting.id, body), onSuccess: onRefresh })
  const notes = useMutation({ mutationFn: (value: string) => patchMeeting(meeting.id, { notes: value }), onSuccess: onRefresh })
  const concluded = meeting.status === 'concluded'
  const targets = extractMentions(content, meeting.participants)
  const targetNames = targets.map((id) => meeting.participants.find((participant) => participant.id === id)?.displayName ?? id).join(', ')
  const suggestions = mentionCandidates(content, caret, meeting.participants)
  const submit = (event?: React.FormEvent) => { event?.preventDefault(); if (content.trim() && !send.isPending) send.mutate() }
  const selectMention = (participant: MentionCandidate) => { const next = applyMention(content, caret, participant); setContent(next.value); setCaret(next.caret); setMentionOpen(false); requestAnimationFrame(() => { composerRef.current?.focus(); composerRef.current?.setSelectionRange(next.caret, next.caret) }) }
  return <div data-route="meeting-room" className="flex h-full min-h-0 flex-col overflow-hidden"><header className="relative z-10 flex min-h-12 shrink-0 flex-wrap items-center gap-2 border-b bg-background/95 px-3 py-2 backdrop-blur md:px-5"><Button variant="ghost" size="icon-sm" aria-label={t('Back to meetings')} onClick={onBack}><ArrowLeftIcon /></Button><div className="min-w-0 flex-1"><h1 className="truncate text-sm font-semibold">{meeting.title}</h1><div className="flex flex-wrap gap-1.5">{meeting.projects.map((project) => <Badge key={project.root} variant="outline">{project.name}</Badge>)}</div></div><Button variant="outline" size="sm" disabled={control.isPending || concluded} aria-busy={control.isPending} onClick={() => control.mutate(meeting.status === 'paused' ? 'resume' : 'pause')}>{control.isPending ? <LoaderCircleIcon className="motion-safe:animate-spin" /> : meeting.status === 'paused' ? <PlayIcon /> : <PauseIcon />}{meeting.status === 'paused' ? t('Resume') : t('Pause')}</Button><Button variant="outline" size="sm" disabled={control.isPending || concluded} aria-busy={control.isPending} onClick={() => control.mutate('stop_turn')}><SquareIcon /> {t('Stop turn')}</Button><Button variant="outline" size="sm" disabled={control.isPending || concluded} aria-busy={control.isPending} onClick={() => control.mutate('conclude')}>{control.isPending && control.variables === 'conclude' ? <LoaderCircleIcon className="motion-safe:animate-spin" /> : <XIcon />} {concluded ? t('Meeting ended') : t('End meeting')}</Button><DeleteMeetingButton meeting={meeting} onDeleted={onBack} />{desktop ? <Button variant="ghost" size="icon-sm" aria-label={t('Toggle details')} aria-expanded={drawer} onClick={() => setDrawer((value) => !value)}><MoreHorizontalIcon /></Button> : <Sheet open={mobileDrawer} onOpenChange={setMobileDrawer}><SheetTrigger asChild><Button variant="ghost" size="icon-sm" aria-label={t('Toggle details')}><MoreHorizontalIcon /></Button></SheetTrigger><SheetContent className="overflow-y-auto" aria-describedby={undefined}><SheetHeader><SheetTitle>{t('Meeting details')}</SheetTitle></SheetHeader><MeetingDrawer data={data} onDecision={(body) => decision.mutate(body)} decisionPending={decision.isPending} decisionError={decision.error} onSaveNotes={(value) => notes.mutate(value)} notesPending={notes.isPending} notesError={notes.error} /></SheetContent></Sheet>}</header><div className={cn('grid min-h-0 flex-1 overflow-hidden', desktop && drawer && 'lg:grid-cols-[minmax(0,1fr)_19rem] xl:grid-cols-[minmax(0,1fr)_21rem]')}><section className="flex min-h-0 flex-col overflow-hidden"><div data-testid="meeting-chat-scroll" className="min-h-0 flex-1 overflow-y-auto overscroll-contain"><MeetingTimeline messages={messages} participants={meeting.participants} liveDeltas={liveDeltas} /></div>{control.error ? <MutationError title={t('Could not update the meeting')} error={control.error} /> : null}<form onSubmit={submit} className="shrink-0 border-t bg-background/95 px-4 py-3 md:px-6 md:py-4"><div className="relative mx-auto w-full max-w-[var(--chat-measure)]"><p data-testid="mention-hint" className="mb-1.5 text-xs text-muted-foreground">{targets.length ? t('Asking only: {names}', { names: targetNames }) : t('No @mention: the whole room may reply')}</p><div className="flex items-end gap-2"><Textarea ref={composerRef} value={content} onChange={(event) => { setContent(event.target.value); setCaret(event.target.selectionStart); setMentionOpen(true) }} onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); submit() } }} onSelect={(event) => setCaret(event.currentTarget.selectionStart)} placeholder={concluded ? t('This meeting has ended') : t('Message the room… Use @ to mention an agent')} rows={2} disabled={concluded} /><Button type="submit" size="icon" aria-label={t('Send message')} aria-busy={send.isPending} disabled={concluded || !content.trim() || send.isPending}>{send.isPending ? <LoaderCircleIcon className="motion-safe:animate-spin" /> : <SendIcon />}</Button></div>{mentionOpen && suggestions.length ? <div className="absolute bottom-full left-0 right-0 z-20 mb-2 rounded-md border bg-popover p-1 shadow-lg">{suggestions.map((participant) => <button type="button" key={participant.id} className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-muted" onMouseDown={(event) => event.preventDefault()} onClick={() => selectMention(participant)}>{participant.displayName}<span className="text-muted-foreground">{participant.role}</span></button>)}</div> : null}{send.error ? <MutationError title={t('Could not send the message')} error={send.error} /> : null}</div></form></section>{desktop && drawer ? <MeetingDrawer className="min-h-0 overflow-y-auto overscroll-contain border-l" data={data} onDecision={(body) => decision.mutate(body)} decisionPending={decision.isPending} decisionError={decision.error} onSaveNotes={(value) => notes.mutate(value)} notesPending={notes.isPending} notesError={notes.error} /> : null}</div></div>
}

function MeetingDrawer({ className, data, onDecision, decisionPending, decisionError, onSaveNotes, notesPending, notesError }: { className?: string; data: MeetingDetail; onDecision: (body: MeetingDecisionBody) => void; decisionPending: boolean; decisionError: Error | null; onSaveNotes: (notes: string) => void; notesPending: boolean; notesError: Error | null }) {
  const { t, tn, language } = useI18n()
  const navigate = useNavigate()
  // An accepted decision becomes a task: the composer opens with its text, nothing starts by itself.
  const createTask = (item: { title: string; detail: string }) => {
    writeDraft({ ...readDraft(), text: [item.title, item.detail].filter(Boolean).join('\n\n') })
    void navigate('/new')
  }
  const { meeting, participantStates, decisions, sandboxWarnings } = data
  const stateByParticipant = new Map(participantStates.map((state) => [state.participantId, state]))
  const exportSummary = useMutation({ mutationFn: async () => { const result = await exportMeetingSummary(meeting.id); const blob = new Blob([result.markdown], { type: 'text/markdown' }); const url = URL.createObjectURL(blob); const anchor = document.createElement('a'); anchor.href = url; anchor.download = `${meeting.title.replace(/[^a-z0-9]+/gi, '-').toLowerCase() || 'meeting'}-summary.md`; anchor.click(); URL.revokeObjectURL(url) } })
  return <aside className={cn('bg-muted/10 p-4', className)}><Collapsible defaultOpen><CollapsibleTrigger className="group flex w-full items-center justify-between rounded-sm text-sm font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring/50"><span className="flex items-center gap-2"><UsersIcon className="size-4" /> {t('Participants')}</span><ChevronDownIcon className="size-4 shrink-0 text-soft-foreground transition-transform duration-micro motion-reduce:transition-none group-data-[state=open]:rotate-180" aria-hidden="true" /></CollapsibleTrigger><CollapsibleContent className="mt-3 space-y-2">{meeting.participants.map((participant) => { const state = stateByParticipant.get(participant.id); const warning = sandboxWarnings.find((item) => item.participantId === participant.id); return <div key={participant.id} className="rounded-md border p-2 text-xs"><div className="flex items-center justify-between gap-2"><span className="font-medium">{participant.displayName}</span><Badge variant={state?.state === 'error' ? 'destructive' : 'outline'}>{t(statusLabels[state?.state ?? 'idle'])}</Badge></div><div className="mt-1 text-muted-foreground">{participant.runner}{participant.model ? ` · ${participant.model}` : ''}{state?.tokensUsed ? ` · ${tn(state.tokensUsed, '{count} token', '{count} tokens', { count: state.tokensUsed.toLocaleString(language) })}` : ''}{state?.costUsd !== undefined ? ` · $${state.costUsd.toFixed(2)}` : ''}</div>{warning ? <div className="mt-1 text-pending-strong">{t('Sandbox warning: {reason}', { reason: warning.reason })}</div> : null}</div> })}</CollapsibleContent></Collapsible><Collapsible defaultOpen className="mt-5"><CollapsibleTrigger className="group flex w-full items-center justify-between rounded-sm text-sm font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring/50">{t('Decisions')} <ChevronDownIcon className="size-4 shrink-0 text-soft-foreground transition-transform duration-micro motion-reduce:transition-none group-data-[state=open]:rotate-180" aria-hidden="true" /></CollapsibleTrigger><CollapsibleContent className="mt-3 space-y-2">{decisions.length ? decisions.map((item) => <div key={item.id} className="rounded-md border p-2 text-xs"><div className="font-medium">{item.title}</div><p className="mt-1 whitespace-pre-wrap text-muted-foreground">{item.detail}</p>{item.note ? <p className="mt-1 whitespace-pre-wrap">{item.note}</p> : null}<p className="mt-1 text-[10px] text-muted-foreground">{item.proposedBy === 'user' ? t('You') : proposerName(meeting.participants, item.proposedBy)}</p><Badge variant={item.status === 'accepted' ? 'default' : item.status === 'rejected' ? 'destructive' : 'outline'}>{t(statusLabels[item.status])}</Badge>{item.status === 'accepted' ? <Button size="xs" variant="outline" className="mt-2 w-full" data-slot="decision-create-task" onClick={() => createTask(item)}>{t('Create task')}</Button> : null}{item.status === 'proposed' ? <div className="mt-2 flex gap-2"><Button disabled={decisionPending} aria-busy={decisionPending} size="xs" onClick={() => onDecision({ action: 'accept', decisionId: item.id })}>{decisionPending ? <LoaderCircleIcon className="motion-safe:animate-spin" /> : null}{t('Accept')}</Button><Button disabled={decisionPending} aria-busy={decisionPending} size="xs" variant="outline" onClick={() => onDecision({ action: 'reject', decisionId: item.id })}>{t('Reject')}</Button></div> : null}</div>) : <p className="text-xs text-muted-foreground">{t('No decisions yet.')}</p>}{decisionError ? <MutationError title={t('Could not update the decision')} error={decisionError} /> : null}<RecordDecision pending={decisionPending} onRecord={(title, detail) => onDecision({ action: 'create', title, detail, status: 'accepted' })} />{exportSummary.error ? <MutationError title={t('Could not export the summary')} error={exportSummary.error} /> : null}<Button disabled={exportSummary.isPending} aria-busy={exportSummary.isPending} className="mt-2 w-full" size="sm" variant="outline" onClick={() => exportSummary.mutate()}>{exportSummary.isPending ? <LoaderCircleIcon className="motion-safe:animate-spin" /> : <DownloadIcon />} {t('Export summary')}</Button></CollapsibleContent></Collapsible><Collapsible defaultOpen className="mt-5"><CollapsibleTrigger className="group flex w-full items-center justify-between rounded-sm text-sm font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring/50">{t('Notes')} <ChevronDownIcon className="size-4 shrink-0 text-soft-foreground transition-transform duration-micro motion-reduce:transition-none group-data-[state=open]:rotate-180" aria-hidden="true" /></CollapsibleTrigger><CollapsibleContent><NotesBox key={meeting.notes ?? ''} initial={meeting.notes ?? ''} pending={notesPending} error={notesError} onSave={onSaveNotes} /></CollapsibleContent></Collapsible></aside>
}

function proposerName(participants: readonly MeetingParticipant[], id: string): string { return participants.find((participant) => participant.id === id)?.displayName ?? id }

function NotesBox({ initial, pending, error, onSave }: { initial: string; pending: boolean; error: Error | null; onSave: (notes: string) => void }) {
  const { t } = useI18n()
  const [value, setValue] = useState(initial)
  return <div className="mt-3 space-y-2"><Textarea value={value} onChange={(event) => setValue(event.target.value)} rows={5} maxLength={20000} aria-label={t('Meeting notes')} placeholder={t('Write context, constraints or conclusions for the room…')} />{error ? <MutationError title={t('Could not save the notes')} error={error} /> : null}<Button size="sm" variant="outline" className="w-full" disabled={pending || value === initial} aria-busy={pending} onClick={() => onSave(value)}>{pending ? <LoaderCircleIcon className="motion-safe:animate-spin" /> : null}{t('Save notes')}</Button></div>
}

function RecordDecision({ pending, onRecord }: { pending: boolean; onRecord: (title: string, detail: string) => void }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [title, setTitle] = useState('')
  const [detail, setDetail] = useState('')
  if (!open) return <Button size="sm" variant="outline" className="w-full" onClick={() => setOpen(true)}><PlusIcon /> {t('Record a decision')}</Button>
  const submit = () => { if (!title.trim()) return; onRecord(title.trim(), detail.trim()); setTitle(''); setDetail(''); setOpen(false) }
  return <div className="space-y-2 rounded-md border p-2"><Input value={title} onChange={(event) => setTitle(event.target.value)} maxLength={300} aria-label={t('Decision')} placeholder={t('What was decided?')} /><Textarea value={detail} onChange={(event) => setDetail(event.target.value)} rows={3} aria-label={t('Reason or details')} placeholder={t('Why, who owns it, what happens next…')} /><div className="flex gap-2"><Button size="xs" disabled={pending || !title.trim()} aria-busy={pending} onClick={submit}>{t('Save decision')}</Button><Button size="xs" variant="outline" onClick={() => setOpen(false)}>{t('Cancel')}</Button></div></div>
}

function MutationError({ title, error }: { title: string; error: Error }) {
  return <p role="alert" className="p-3 text-sm text-destructive">{title}: {error.message}</p>
}

function useDesktopDetails() {
  const [desktop, setDesktop] = useState(() => window.matchMedia?.('(min-width: 1024px)').matches ?? true)
  useEffect(() => {
    const query = window.matchMedia?.('(min-width: 1024px)')
    if (!query) return
    const update = () => setDesktop(query.matches)
    update()
    query.addEventListener('change', update)
    return () => query.removeEventListener('change', update)
  }, [])
  return desktop
}

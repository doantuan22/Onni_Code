import { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useParams } from 'react-router'
import { ArrowLeftIcon, DownloadIcon, MessagesSquareIcon, MoreHorizontalIcon, PauseIcon, PlayIcon, PlusIcon, SendIcon, SquareIcon, UsersIcon, XIcon } from 'lucide-react'
import type { ProjectListEntry, Runner } from '@onni/api-client'
import type { CreateMeetingBody, MeetingDetail, MeetingDecisionBody, MeetingParticipant, MeetingProjectInput, MeetingStatus, MeetingSummary } from './meeting-types'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { useProjects } from '@/api/queries'
import { subscribeTopic } from '@/api/ws'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { applyMention, mentionCandidates, type MentionCandidate } from './mention'
import { controlMeeting, createMeeting, decideMeeting, exportMeetingSummary, getMeeting, listMeetings, postMeetingMessage } from './meetings-api'
import { MeetingTimeline } from './meeting-timeline'

const meetingKeys = { list: ['meetings'] as const, detail: (id: string) => ['meetings', id] as const }
const runners: Runner[] = ['claude', 'codex', 'opencode', 'cursor', 'pi', 'junie', 'copilot', 'cline', 'antigravity']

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
        <div><h1 className="text-[14px] font-semibold tracking-tight">Meetings</h1><p className="text-xs text-muted-foreground">Collaborate with multiple agents in one room.</p></div>
        <Button onClick={() => setCreateOpen(true)}><PlusIcon /> New Meeting</Button>
      </header>
      <main className="flex-1 p-4 md:p-6">
        {meetings.isPending ? <div className="rounded-lg border border-dashed p-10 text-center text-sm text-muted-foreground">Loading meetings…</div> : meetings.error ? <div className="rounded-lg border border-destructive/40 p-6 text-sm text-destructive">{String(meetings.error)}</div> : meetings.data?.meetings.length ? <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">{meetings.data.meetings.map((meeting) => <MeetingCard key={meeting.id} meeting={meeting} onOpen={() => navigate(`/meetings/${encodeURIComponent(meeting.id)}`)} />)}</div> : <EmptyMeetings onCreate={() => setCreateOpen(true)} />}
      </main>
      <CreateMeetingDialog open={createOpen} onOpenChange={setCreateOpen} onCreated={(id) => navigate(`/meetings/${encodeURIComponent(id)}`)} />
    </div>
  )
}

function MeetingCard({ meeting, onOpen }: { meeting: MeetingSummary; onOpen: () => void }) {
  return <button type="button" onClick={onOpen} className="text-left"><Card className="h-full transition-colors hover:border-primary/60"><CardHeader className="gap-2"><div className="flex items-start justify-between gap-3"><CardTitle className="line-clamp-2 text-base">{meeting.title}</CardTitle><StatusBadge status={meeting.status} /></div><div className="text-xs text-muted-foreground">Updated {new Date(meeting.lastActivityAt).toLocaleString()}</div></CardHeader><CardContent className="space-y-3 text-xs text-muted-foreground"><div className="flex flex-wrap gap-1.5"><Badge variant="secondary"><UsersIcon /> {meeting.participants.length} members</Badge>{meeting.projects.map((project) => <Badge key={`${meeting.id}-${project.root}`} variant="outline">{project.name}</Badge>)}</div><div className="flex items-center gap-2"><MessagesSquareIcon className="size-3.5" /> {meeting.messageCount} messages</div></CardContent></Card></button>
}

function StatusBadge({ status }: { status: MeetingStatus }) { return <Badge variant={status === 'concluded' ? 'secondary' : status === 'discussing' ? 'default' : 'outline'}>{status.replace('_', ' ')}</Badge> }
function EmptyMeetings({ onCreate }: { onCreate: () => void }) { return <div className="flex min-h-[50vh] flex-col items-center justify-center gap-3 text-center"><MessagesSquareIcon className="size-10 text-muted-foreground/50" /><h2 className="text-lg font-semibold">No meetings yet</h2><p className="max-w-md text-sm text-muted-foreground">Bring agents together to explore ideas, review work, and capture decisions.</p><Button onClick={onCreate}><PlusIcon /> New Meeting</Button></div> }

function CreateMeetingDialog({ open, onOpenChange, onCreated }: { open: boolean; onOpenChange: (open: boolean) => void; onCreated: (id: string) => void }) {
  const queryClient = useQueryClient()
  const projects = useProjects().data?.projects ?? []
  const [title, setTitle] = useState('')
  const [selectedProjects, setSelectedProjects] = useState<string[]>([])
  const [participants, setParticipants] = useState<MeetingParticipant[]>([{ id: 'agent-1', displayName: 'Agent 1', runner: 'claude', model: '', role: 'Facilitator' }])
  const mutation = useMutation({ mutationFn: (body: CreateMeetingBody) => createMeeting(body), onSuccess: (meeting) => { void queryClient.invalidateQueries({ queryKey: meetingKeys.list }); onOpenChange(false); onCreated(meeting.id) } })
  const toggleProject = (project: ProjectListEntry) => setSelectedProjects((current) => current.includes(project.id) ? current.filter((id) => id !== project.id) : [...current, project.id])
  const updateParticipant = (index: number, patch: Partial<MeetingParticipant>) => setParticipants((current) => current.map((participant, itemIndex) => itemIndex === index ? { ...participant, ...patch } : participant))
  const submit = () => {
    const projectsInput: MeetingProjectInput[] = selectedProjects.map((projectId) => { const project = projects.find((item) => item.id === projectId); return { projectId, name: project?.name, root: project?.root } })
    mutation.mutate({ title: title.trim() || 'New meeting', participants, projects: projectsInput })
  }
  return <Dialog open={open} onOpenChange={onOpenChange}><DialogContent className="max-w-2xl"><DialogHeader><DialogTitle>New Meeting</DialogTitle></DialogHeader><div className="space-y-5"><label className="grid gap-1.5 text-sm font-medium">Title<Input value={title} onChange={(event) => setTitle(event.target.value)} placeholder="What should the agents discuss?" /></label><section className="space-y-2"><div className="flex items-center justify-between"><h3 className="text-sm font-medium">Agents</h3><Button type="button" size="sm" variant="outline" onClick={() => setParticipants((current) => [...current, { id: `agent-${current.length + 1}`, displayName: `Agent ${current.length + 1}`, runner: 'claude', model: '', role: '' }])}><PlusIcon /> Add agent</Button></div>{participants.map((participant, index) => <div key={participant.id} className="grid gap-2 rounded-md border p-3 md:grid-cols-4"><Input aria-label="Display name" value={participant.displayName} onChange={(event) => updateParticipant(index, { displayName: event.target.value })} /><select aria-label="Runner" className="h-8 rounded-sm border bg-background px-2 text-xs" value={participant.runner} onChange={(event) => updateParticipant(index, { runner: event.target.value as Runner })}>{runners.map((runner) => <option key={runner}>{runner}</option>)}</select><Input aria-label="Model" value={participant.model ?? ''} onChange={(event) => updateParticipant(index, { model: event.target.value })} placeholder="Model" /><Input aria-label="Role" value={participant.role ?? ''} onChange={(event) => updateParticipant(index, { role: event.target.value })} placeholder="Role" /></div>)}</section><section className="space-y-2"><h3 className="text-sm font-medium">Projects</h3><div className="grid gap-2 sm:grid-cols-2">{projects.map((project) => <label key={project.id} className="flex items-center gap-2 rounded border p-2 text-xs"><input type="checkbox" checked={selectedProjects.includes(project.id)} onChange={() => toggleProject(project)} /><span className="truncate">{project.name}</span></label>)}</div>{projects.length === 0 ? <p className="text-xs text-muted-foreground">No registered projects found.</p> : null}</section>{mutation.error ? <p className="text-sm text-destructive">{String(mutation.error)}</p> : null}</div><DialogFooter><Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button><Button onClick={submit} disabled={mutation.isPending || !participants.length}>{mutation.isPending ? 'Creating…' : 'Create meeting'}</Button></DialogFooter></DialogContent></Dialog>
}

function MeetingRoom() {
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
  if (detail.isPending) return <div className="p-6 text-sm text-muted-foreground">Loading meeting…</div>
  if (detail.error || !detail.data) return <div className="p-6"><Button variant="outline" onClick={() => navigate('/meetings')}><ArrowLeftIcon /> Back to meetings</Button><p className="mt-6 text-sm text-destructive">{String(detail.error ?? 'Meeting not found')}</p></div>
  const data = detail.data
  return <MeetingRoomView data={data} liveDeltas={liveDeltas} onBack={() => navigate('/meetings')} onRefresh={() => void queryClient.invalidateQueries({ queryKey: meetingKeys.detail(meetingId) })} />
}

function MeetingRoomView({ data, liveDeltas, onBack, onRefresh }: { data: MeetingDetail; liveDeltas: Readonly<Record<string, string>>; onBack: () => void; onRefresh: () => void }) {
  const { meeting, messages, decisions, participantStates, sandboxWarnings } = data
  const [drawer, setDrawer] = useState(true)
  const [content, setContent] = useState('')
  const [caret, setCaret] = useState(0)
  const [mentionOpen, setMentionOpen] = useState(false)
  const composerRef = useRef<HTMLTextAreaElement>(null)
  const queryClient = useQueryClient()
  const send = useMutation({ mutationFn: () => postMeetingMessage(meeting.id, { content: content.trim(), mentions: extractMentions(content, meeting.participants) }), onSuccess: () => { setContent(''); onRefresh() } })
  const control = useMutation({ mutationFn: (action: 'pause' | 'resume' | 'stop_turn' | 'conclude') => controlMeeting(meeting.id, { action }), onSuccess: onRefresh })
  const decision = useMutation({ mutationFn: (body: MeetingDecisionBody) => decideMeeting(meeting.id, body), onSuccess: onRefresh })
  const suggestions = mentionCandidates(content, caret, meeting.participants)
  const submit = (event?: React.FormEvent) => { event?.preventDefault(); if (content.trim() && !send.isPending) send.mutate() }
  const selectMention = (participant: MentionCandidate) => { const next = applyMention(content, caret, participant); setContent(next.value); setCaret(next.caret); setMentionOpen(false); requestAnimationFrame(() => { composerRef.current?.focus(); composerRef.current?.setSelectionRange(next.caret, next.caret) }) }
  return <div data-route="meeting-room" className="flex min-h-full flex-col"><header className="sticky top-0 z-10 flex min-h-12 flex-wrap items-center gap-2 border-b bg-background/95 px-3 py-2 backdrop-blur md:px-5"><Button variant="ghost" size="icon-sm" aria-label="Back to meetings" onClick={onBack}><ArrowLeftIcon /></Button><div className="min-w-0 flex-1"><h1 className="truncate text-sm font-semibold">{meeting.title}</h1><div className="flex flex-wrap gap-1.5">{meeting.projects.map((project) => <Badge key={project.root} variant="outline">{project.name}</Badge>)}</div></div><Button variant="outline" size="sm" onClick={() => control.mutate(meeting.status === 'paused' ? 'resume' : 'pause')}>{meeting.status === 'paused' ? <PlayIcon /> : <PauseIcon />}{meeting.status === 'paused' ? 'Resume' : 'Pause'}</Button><Button variant="outline" size="sm" onClick={() => control.mutate('stop_turn')}><SquareIcon /> Stop turn</Button><Button variant="outline" size="sm" onClick={() => control.mutate('conclude')}><XIcon /> End meeting</Button><Button variant="ghost" size="icon-sm" aria-label="Toggle details" onClick={() => setDrawer((value) => !value)}><MoreHorizontalIcon /></Button></header><div className="grid min-h-0 flex-1 lg:grid-cols-[minmax(0,1fr)_19rem]"><section className="flex min-h-0 flex-col"><div className="min-h-0 flex-1 overflow-y-auto"><MeetingTimeline messages={messages} participants={meeting.participants} liveDeltas={liveDeltas} /></div><form onSubmit={submit} className="relative border-t bg-background p-3 md:p-4"><div className="mx-auto flex max-w-4xl items-end gap-2"><Textarea ref={composerRef} value={content} onChange={(event) => { setContent(event.target.value); setCaret(event.target.selectionStart); setMentionOpen(true) }} onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); submit() } }} onSelect={(event) => setCaret(event.currentTarget.selectionStart)} placeholder="Message the room… Use @ to mention an agent" rows={2} /><Button type="submit" size="icon" aria-label="Send message" disabled={!content.trim() || send.isPending}><SendIcon /></Button></div>{mentionOpen && suggestions.length ? <div className="absolute bottom-full left-3 right-3 z-20 mb-1 rounded-md border bg-popover p-1 shadow-lg md:left-4 md:right-4">{suggestions.map((participant) => <button type="button" key={participant.id} className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-muted" onMouseDown={(event) => event.preventDefault()} onClick={() => selectMention(participant)}>{participant.displayName}<span className="text-muted-foreground">{participant.role}</span></button>)}</div> : null}</form></section>{drawer ? <MeetingDrawer data={data} onDecision={(body) => decision.mutate(body)} /> : null}</div></div>
}

function MeetingDrawer({ data, onDecision }: { data: MeetingDetail; onDecision: (body: MeetingDecisionBody) => void }) {
  const { meeting, participantStates, decisions, sandboxWarnings } = data
  const stateByParticipant = new Map(participantStates.map((state) => [state.participantId, state]))
  const exportSummary = async () => { const result = await exportMeetingSummary(meeting.id); const blob = new Blob([result.markdown], { type: 'text/markdown' }); const url = URL.createObjectURL(blob); const anchor = document.createElement('a'); anchor.href = url; anchor.download = `${meeting.title.replace(/[^a-z0-9]+/gi, '-').toLowerCase() || 'meeting'}-summary.md`; anchor.click(); URL.revokeObjectURL(url) }
  return <aside className="hidden border-l bg-muted/10 p-4 lg:block"><Collapsible defaultOpen><CollapsibleTrigger className="flex w-full items-center justify-between text-sm font-semibold"><span className="flex items-center gap-2"><UsersIcon className="size-4" /> Participants</span><span>⌄</span></CollapsibleTrigger><CollapsibleContent className="mt-3 space-y-2">{meeting.participants.map((participant) => { const state = stateByParticipant.get(participant.id); const warning = sandboxWarnings.find((item) => item.participantId === participant.id); return <div key={participant.id} className="rounded-md border p-2 text-xs"><div className="flex items-center justify-between gap-2"><span className="font-medium">{participant.displayName}</span><Badge variant={state?.state === 'error' ? 'destructive' : 'outline'}>{state?.state ?? 'idle'}</Badge></div><div className="mt-1 text-muted-foreground">{participant.runner}{participant.model ? ` · ${participant.model}` : ''}{state?.tokensUsed ? ` · ${state.tokensUsed.toLocaleString()} tokens` : ''}{state?.costUsd !== undefined ? ` · $${state.costUsd.toFixed(2)}` : ''}</div>{warning ? <div className="mt-1 text-amber-600">Sandbox warning: {warning.reason}</div> : null}</div> })}</CollapsibleContent></Collapsible><Collapsible defaultOpen className="mt-5"><CollapsibleTrigger className="flex w-full items-center justify-between text-sm font-semibold">Decisions <span>⌄</span></CollapsibleTrigger><CollapsibleContent className="mt-3 space-y-2">{decisions.length ? decisions.map((item) => <div key={item.id} className="rounded-md border p-2 text-xs"><div className="font-medium">{item.title}</div><p className="mt-1 text-muted-foreground">{item.detail}</p><Badge variant={item.status === 'accepted' ? 'default' : item.status === 'rejected' ? 'destructive' : 'outline'}>{item.status}</Badge>{item.status === 'proposed' ? <div className="mt-2 flex gap-2"><Button size="xs" onClick={() => onDecision({ action: 'accept', decisionId: item.id })}>Accept</Button><Button size="xs" variant="outline" onClick={() => onDecision({ action: 'reject', decisionId: item.id })}>Reject</Button></div> : null}</div>) : <p className="text-xs text-muted-foreground">No decisions yet.</p>}<Button className="mt-2 w-full" size="sm" variant="outline" onClick={exportSummary}><DownloadIcon /> Export summary</Button></CollapsibleContent></Collapsible></aside>
}

function extractMentions(content: string, participants: readonly MeetingParticipant[]): string[] { const lower = content.toLocaleLowerCase(); return participants.filter((participant) => lower.includes(`@${participant.displayName.toLocaleLowerCase()}`)).map((participant) => participant.id) }

import type { Meeting, MeetingDecision, MeetingMessage, MeetingParticipant } from '@onni/contract';

export function formatUnseenTranscript(messages: MeetingMessage[]): string {
  return messages.map((message) => `[${message.authorType === 'user' ? 'User' : message.displayName}]: ${message.content}`).join('\n\n');
}

export function meetingSystemPrompt(meeting: Meeting, participant: MeetingParticipant, workspaceDir: string, decisions: readonly MeetingDecision[] = []): string {
  const members = meeting.participants
    .filter((member) => member.id !== participant.id)
    .map((member) => `- ${member.displayName} (@${member.id})${member.role ? ` — ${member.role}` : ''}`);
  const projects = meeting.projects.map((project) => `- ${project.name}: ${project.root}`);
  const settled = decisions.filter((decision) => decision.status !== 'proposed');
  const notes = meeting.notes?.trim();
  return [
    `You are ${participant.displayName}${participant.role ? `, ${participant.role}` : ''} in the meeting “${meeting.title}”.`,
    'Other participants you may address by @mention:',
    ...(members.length ? members : ['- No other agents.']),
    'Allowed project roots (absolute paths):',
    ...(projects.length ? projects : ['- No project roots are attached.']),
    `Shared meeting workspace: ${workspaceDir}`,
    'Only read and analyze project files by default. Modify project files only when the user explicitly requests changes by naming them. You may write meeting drafts and notes in the shared workspace.',
    'Reply rules (they matter more than being thorough):',
    '- Answer only what was asked, conclusion first. Normally 3-6 short lines; never restate the question or what others already said.',
    '- Give reasoning only when asked "why", when you disagree, or when you propose a decision. Then keep it to the 2-3 points that decide it.',
    '- Do not list options, caveats or next steps nobody asked for. Put long drafts in the shared workspace and name the file.',
    '- If the newest user message has no @mention it is addressed to the whole room: reply only if you add something others will not, otherwise respond with exactly [PASS].',
    '- If it @mentions only other participants, respond with exactly [PASS]. If it @mentions you, or another agent @mentions you, answer that directly.',
    'When proposing a decision, wrap its title and rationale in [DECISION] ... [/DECISION]. Propose one only when the user is choosing between options, and never re-propose a settled decision.',
    'Address the user directly when you need input. Use @participant-id to invite another agent to respond.',
    ...(settled.length ? ['Settled decisions (follow them):', ...settled.map((decision) => `- [${decision.status}] ${decision.title}${decision.note ? ` — user note: ${decision.note}` : ''}`)] : []),
    ...(notes ? ['Meeting notes written by the user:', notes] : []),
  ].join('\n');
}

import type { Meeting, MeetingMessage, MeetingParticipant } from '@onni/contract';

export function formatUnseenTranscript(messages: MeetingMessage[]): string {
  return messages.map((message) => `[${message.authorType === 'user' ? 'User' : message.displayName}]: ${message.content}`).join('\n\n');
}

export function meetingSystemPrompt(meeting: Meeting, participant: MeetingParticipant, workspaceDir: string): string {
  const members = meeting.participants
    .filter((member) => member.id !== participant.id)
    .map((member) => `- ${member.displayName} (@${member.id})${member.role ? ` — ${member.role}` : ''}`);
  const projects = meeting.projects.map((project) => `- ${project.name}: ${project.root}`);
  return [
    `You are ${participant.displayName}${participant.role ? `, ${participant.role}` : ''} in the meeting “${meeting.title}”.`,
    'Other participants you may address by @mention:',
    ...(members.length ? members : ['- No other agents.']),
    'Allowed project roots (absolute paths):',
    ...(projects.length ? projects : ['- No project roots are attached.']),
    `Shared meeting workspace: ${workspaceDir}`,
    'Only read and analyze project files by default. Modify project files only when the user explicitly requests changes by naming them. You may write meeting drafts and notes in the shared workspace.',
    'When proposing a decision, wrap its title and rationale in [DECISION] ... [/DECISION]. If you have nothing useful to add, respond with [PASS].',
    'Address the user directly when you need input. Use @participant-id to invite another agent to respond.',
  ].join('\n');
}

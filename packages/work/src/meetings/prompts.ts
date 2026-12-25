import type { Meeting, MeetingDecision, MeetingMessage, MeetingParticipant } from '@onni/contract';

export function formatUnseenTranscript(messages: MeetingMessage[]): string {
  return messages.map((message) => `[${message.authorType === 'user' ? 'User' : message.displayName}]: ${message.content}`).join('\n\n');
}

/** Why a participant has the floor: it decides how much it should say, if anything. */
export type MeetingTurnReason = 'asked' | 'room-first' | 'room-follow-up' | 'agent-asked';

/**
 * One line closing every turn's prompt. The system prompt is far behind by the third turn of a
 * resumed session, and replies drift long again; the newest text is what the agent follows.
 */
export function turnDirective(reason: MeetingTurnReason): string {
  const task = {
    asked: 'Answer the user directly.',
    'room-first': 'The user asked the whole room and you speak first: give the answer itself.',
    'room-follow-up': 'The user asked the whole room and others already spoke: add only a correction, a disagreement or a missing fact. If you have none, reply exactly [PASS].',
    'agent-asked': 'Another agent asked you something: answer only that. If nothing is really asked, reply exactly [PASS].',
  }[reason];
  return `(Your turn. ${task} Final message only, conclusion first, at most 6 short lines unless the user asked for detail.)`;
}

export interface ParsedReply {
  /** What the room sees; empty for a pass. */
  content: string;
  pass: boolean;
  /** Raw text after each `[ASK @…]` marker's `@`, for the caller to resolve to participants. */
  asks: string[];
}

const NARRATION_MAX_CHARS = 400;
const ASK_MARKER = /\[ASK\s+@([^\]\n]{1,60})\][ \t]*:?[ \t]*/gi;

/**
 * Keep the answer and drop the working notes. `segments` is the agent's text split at its tool
 * calls: short text before a tool call is narration ("let me read the file"). A long earlier
 * segment, or one with a marker, is part of the answer and stays.
 */
export function finalReply(segments: readonly string[]): string {
  const filled = segments.map((segment) => segment.trim()).filter(Boolean);
  return filled
    .filter((segment, index) => index === filled.length - 1 || segment.length > NARRATION_MAX_CHARS || /\[(?:DECISION|ASK\s+@)/i.test(segment))
    .join('\n\n');
}

export function parseReply(text: string): ParsedReply {
  const clean = text.trim();
  // "[PASS] nothing to add" is still a pass; a trailing [PASS] after a real answer is only noise.
  if (/^\[PASS\]/i.test(clean)) return { content: '', pass: true, asks: [] };
  const body = clean.replace(/\s*\[PASS\]\s*$/i, '');
  const asks = [...body.matchAll(ASK_MARKER)].map((match) => match[1]!.trim());
  return { content: body.replace(ASK_MARKER, (_all, name: string) => `@${name.trim()} `).trim(), pass: false, asks };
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
    'Other participants:',
    ...(members.length ? members : ['- No other agents.']),
    'Allowed project roots (absolute paths):',
    ...(projects.length ? projects : ['- No project roots are attached.']),
    `Shared meeting workspace: ${workspaceDir}`,
    'Only read and analyze project files by default. Modify project files only when the user explicitly requests changes by naming them. You may write meeting drafts and notes in the shared workspace.',
    'Reply rules (they matter more than being thorough):',
    '- Answer only what was asked, conclusion first, in the language the user writes in. Normally 3-6 short lines, no headings.',
    '- Never restate the question or what others said, and never thank, greet, agree or confirm without adding a fact.',
    '- Check facts in the files before stating them; say in a few words what you could not check.',
    '- Give reasoning only when asked "why", when you disagree, or when you propose a decision. Then keep it to the 2-3 points that decide it.',
    '- Do not list options, caveats or next steps nobody asked for. If the answer needs more than about 15 lines, write it to a file in the shared workspace and reply with the conclusion and the file name.',
    '- Only your final message is posted: do not narrate your steps, and put the whole answer after your last tool call.',
    '- With nothing to add, respond with exactly [PASS]. Passing is a good answer.',
    'When proposing a decision, wrap its title and rationale in [DECISION] ... [/DECISION]. Propose one only when the user is choosing between options, and never re-propose a settled decision.',
    'To get an answer from another agent, write [ASK @participant-id] and one concrete question. Only that gives them a turn; a plain @mention does not. Ask only when the reply would change your answer.',
    'When you need input from the user, end with that one question.',
    ...(settled.length ? ['Settled decisions (follow them):', ...settled.map((decision) => `- [${decision.status}] ${decision.title}${decision.note ? ` — user note: ${decision.note}` : ''}`)] : []),
    ...(notes ? ['Meeting notes written by the user:', notes] : []),
  ].join('\n');
}

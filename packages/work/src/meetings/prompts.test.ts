import { describe, expect, it } from 'vitest';
import type { Meeting, MeetingDecision } from '@onni/contract';
import { mentionsInText } from './orchestrator.ts';
import { finalReply, meetingSystemPrompt, parseReply } from './prompts.ts';

const participants = [
  { id: 'claude', displayName: 'Claude', runner: 'claude' as const },
  { id: 'claude-code', displayName: 'Claude Code', runner: 'claude' as const },
  { id: 'ada', displayName: 'Ada Lovelace', runner: 'codex' as const },
];
const meeting: Meeting = {
  id: 'm1', title: 'Plan', status: 'idle', participants, projects: [], maxAutoTurns: 4,
  createdAt: 't', updatedAt: 't', lastActivityAt: 't',
};

describe('meetingSystemPrompt', () => {
  it('asks for short, on-topic replies and a [PASS] when not addressed', () => {
    const prompt = meetingSystemPrompt(meeting, participants[0]!, '/ws');
    expect(prompt).toContain('conclusion first');
    expect(prompt).toContain('exactly [PASS]');
    expect(prompt).not.toContain('Settled decisions');
    expect(prompt).not.toContain('Meeting notes');
  });

  it('carries user notes and settled decisions but not merely proposed ones', () => {
    const decisions = [
      { id: 'a', title: 'Use REST', detail: '', proposedBy: 'user', status: 'accepted', note: 'owner: Ada', createdAt: 't' },
      { id: 'b', title: 'Use RPC', detail: '', proposedBy: 'ada', status: 'proposed', createdAt: 't' },
    ] satisfies MeetingDecision[];
    const prompt = meetingSystemPrompt({ ...meeting, notes: ' Keep v1 small. ' }, participants[0]!, '/ws', decisions);
    expect(prompt).toContain('[accepted] Use REST — user note: owner: Ada');
    expect(prompt).not.toContain('Use RPC');
    expect(prompt).toContain('Keep v1 small.');
  });
});

describe('reply parsing', () => {
  it('drops narration written before tool calls but keeps long or marked text', () => {
    expect(finalReply(['Let me read the file.', ' ', 'It is on line 12.'])).toBe('It is on line 12.');
    const answer = 'x'.repeat(500);
    expect(finalReply([answer, 'Done.'])).toBe(`${answer}\n\nDone.`);
    expect(finalReply(['[DECISION]Ship it[/DECISION]', 'Done.'])).toContain('Ship it');
    expect(finalReply(['Only text', ''])).toBe('Only text');
  });

  it('treats an explained pass as a pass and strips a stray one', () => {
    expect(parseReply('[PASS] nothing to add')).toEqual({ content: '', pass: true, asks: [] });
    expect(parseReply('Port is 4321.\n[PASS]')).toEqual({ content: 'Port is 4321.', pass: false, asks: [] });
  });

  it('reads asks and shows them as plain mentions', () => {
    expect(parseReply('Use REST.\n[ASK @ada] Is v1 frozen?')).toEqual({ content: 'Use REST.\n@ada Is v1 frozen?', pass: false, asks: ['ada'] });
  });
});

describe('mentionsInText', () => {
  it('matches ids, spaced display names and prefers the longest name', () => {
    expect(mentionsInText('@Ada Lovelace thoughts?', participants)).toEqual(['ada']);
    expect(mentionsInText('@Claude Code please', participants)).toEqual(['claude-code']);
    expect(mentionsInText('@Claude and @ada', participants)).toEqual(['claude', 'ada']);
    expect(mentionsInText('no tags here, email a@b.com', participants)).toEqual([]);
  });
});

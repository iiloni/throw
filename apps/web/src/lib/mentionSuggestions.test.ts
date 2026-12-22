import type { Mentionable } from '@throw/shared';
import { describe, expect, it, vi } from 'vitest';
import { isSelf, mentionSuggestions } from './mentionSuggestions';

vi.mock('./collections', () => ({ signedInUserId: 'me' }));

const person = (name: string, id: string): Mentionable => ({
  kind: 'person',
  id,
  name,
  connected: true,
});
const agent = (name: string, connected = true): Mentionable => ({
  kind: 'agent',
  id: name.toLowerCase(),
  name,
  connected,
});
const everyone = [
  person('Itai', 'me'),
  person('Sam Throwe', 'sam'),
  agent('Throw'),
  agent('Throw Orchestrator'),
  agent('T3 Code'),
  agent('Release bot'),
  agent('Retired bot', false),
  { ...agent('Paused bot'), paused: true },
];
const names = (query: string) => mentionSuggestions(everyone, query).map(({ name }) => name);

describe('mentionSuggestions', () => {
  it('offers everyone but the writer and agents with no token or paused, people first', () => {
    expect(names('')).toEqual([
      'Sam Throwe',
      'Release bot',
      'T3 Code',
      'Throw',
      'Throw Orchestrator',
    ]);
  });

  it('ranks names that start with the query, then words, then anything that holds it', () => {
    expect(names('thr')).toEqual(['Throw', 'Throw Orchestrator', 'Sam Throwe']);
    expect(names('BOT')).toEqual(['Release bot']);
    expect(names('chest')).toEqual(['Throw Orchestrator']);
  });

  it('keeps offering a longer name past a shorter one, until nothing holds the query', () => {
    expect(names('Throw O')).toEqual(['Throw Orchestrator']);
    expect(names('Throw Orchestrator thanks')).toEqual([]);
    expect(names(' ')).toEqual([]);
  });

  it('knows the writer only as a person with their account', () => {
    expect(isSelf(person('Itai', 'me'))).toBe(true);
    expect(isSelf(person('Itai', 'other'))).toBe(false);
    expect(isSelf({ kind: 'agent', id: 'me' })).toBe(false);
  });
});

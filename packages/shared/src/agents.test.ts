import { expect, test } from 'vitest';
import { agentNameSchema, agentOptionSchema, agentSubtitleSchema } from './agents';

test('names and roles are one line', () => {
  expect(agentNameSchema.parse('  Reviewer ')).toBe('Reviewer');
  expect(agentSubtitleSchema.parse('  ')).toBeNull();
  for (const breaker of ['\n', ' ', ' ', '​']) {
    expect(agentNameSchema.safeParse(`Re${breaker}viewer`).success).toBe(false);
    expect(agentSubtitleSchema.safeParse(`Reviews${breaker}specs`).success).toBe(false);
  }
});

test('an option from a server that lists no tokens for it has none', () => {
  const option = agentOptionSchema.parse({
    id: '0199a0a0-0000-7000-8000-0000000000a1',
    workspaceId: '0199a0a0-0000-7000-8000-000000000001',
    name: 'Reviewer',
    subtitle: null,
    color: null,
    icon: null,
    paused: false,
  });
  expect(option.tokenIds).toEqual([]);
});

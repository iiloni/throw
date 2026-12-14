import { z } from 'zod';

/** The maximum length of workspace, project and agent role instructions, in characters. */
export const MAX_INSTRUCTIONS_LENGTH = 8_000;

/** Instructions as they are stored: without surrounding space, and null when that leaves nothing. */
export function normalizeInstructions(text: string | null) {
  return text?.trim() || null;
}

/**
 * How the people here work, in Markdown or plain text, for the agents connected over MCP
 * (ADR 0014). A project's are read after its workspace's and add to them.
 */
export const instructionsSchema = z
  .string()
  .trim()
  .max(MAX_INSTRUCTIONS_LENGTH)
  .nullable()
  .transform(normalizeInstructions);

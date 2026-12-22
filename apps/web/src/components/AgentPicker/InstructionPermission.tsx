import { useMcpInstructionWritesSupport } from '@/lib/compatibility';

/** The same permission on OAuth consent and both kinds of connection in Settings. */
export function InstructionPermission() {
  return useMcpInstructionWritesSupport()
    ? 'Agents with Full access can also edit workflow and role instructions within their scope.'
    : null;
}

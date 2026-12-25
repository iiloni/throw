import { useMcpInstructionWritesSupport, useMcpSettingWritesSupport } from '@/lib/compatibility';

/** The same permission on OAuth consent and both kinds of connection in Settings. */
export function InstructionPermission() {
  const instructions = useMcpInstructionWritesSupport();
  const settings = useMcpSettingWritesSupport();
  if (!instructions) return null;
  return settings
    ? 'Agents with Full access can also edit workflow and role instructions, what webhooks send, and agents’ names and looks, within their scope.'
    : 'Agents with Full access can also edit workflow and role instructions within their scope.';
}

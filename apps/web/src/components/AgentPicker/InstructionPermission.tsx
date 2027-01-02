import { useMcpInstructionWritesSupport, useMcpSettingWritesSupport } from '@/lib/compatibility';

/** The same permission on OAuth consent and both kinds of connection in Settings. */
export function InstructionPermission() {
  const instructions = useMcpInstructionWritesSupport();
  const settings = useMcpSettingWritesSupport();
  if (!instructions) return null;
  return settings
    ? 'Full-access agents can also edit instructions, webhook delivery settings and agents’ names and looks within their scope.'
    : 'Full-access agents can also edit instructions within their scope.';
}

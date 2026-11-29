import { createFileRoute } from '@tanstack/react-router';
import { ConnectedApps } from '@/components/ConnectedApps/ConnectedApps';
import { McpTokens } from '@/components/McpTokens/McpTokens';

export const Route = createFileRoute('/_app/settings/mcp')({ component: McpAccess });

function McpAccess() {
  return (
    <div className="flex flex-col gap-6">
      <ConnectedApps />
      <McpTokens />
    </div>
  );
}

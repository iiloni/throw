import type { Agent } from '@throw/shared';
import { Plus, Webhook as WebhookIcon } from 'lucide-react';
import { useContext, useState } from 'react';
import { SettingsRow } from '@/components/SettingsSection/SettingsSection';
import { Button } from '@/components/ui/button';
import { WebhookSettingsContext } from '@/lib/webhookSettings';
import { WebhookChanges } from './WebhookChanges';
import { rowSummary, type Surface, scopeOf, WebhookSurfaces } from './Webhooks';

/**
 * The webhooks linked to an agent, on its card in Settings → Agents (THR-252): each with what it
 * follows and why it may send less, editable in place, and a way to add one already linked. Shown
 * only once the account's webhooks are loaded from a server that links them to agents.
 */
export function AgentWebhooks({ agent }: { agent: Pick<Agent, 'id' | 'name' | 'workspaceId'> }) {
  const settings = useContext(WebhookSettingsContext);
  const [surface, setSurface] = useState<Surface | null>(null);
  if (settings?.state.status !== 'ready' || !settings.state.inventory.mentionTargets) return null;
  const { inventory } = settings.state;
  const linked = inventory.webhooks.filter(({ mentionAgentId }) => mentionAgentId === agent.id);
  const add = () =>
    setSurface({
      kind: 'create',
      preset: { workspaceId: agent.workspaceId, mentionAgentId: agent.id, agentName: agent.name },
    });

  return (
    <>
      {linked.length === 0 ? (
        <SettingsRow
          icon={WebhookIcon}
          label="No webhooks"
          description="A webhook can wake it when it is mentioned or replied to, or when its project changes."
        >
          <Button
            type="button"
            variant="ghost"
            className="min-h-11 shrink-0"
            aria-label={`Add a webhook for ${agent.name}`}
            onClick={add}
          >
            Add
          </Button>
        </SettingsRow>
      ) : (
        <>
          {linked.map((webhook) => {
            const scope = scopeOf(webhook, inventory.workspaces, { withWorkspace: false });
            return (
              <SettingsRow
                key={webhook.id}
                icon={WebhookIcon}
                label={<span className="break-all">{webhook.name}</span>}
                description={scope ? rowSummary(webhook, scope.label) : undefined}
                below={
                  webhook.agentChanges.length > 0 ? (
                    <WebhookChanges
                      webhook={webhook}
                      workspaces={inventory.workspaces}
                      onChange={settings.replaced}
                    />
                  ) : undefined
                }
              >
                <Button
                  type="button"
                  variant="ghost"
                  className="min-h-11 shrink-0"
                  aria-label={`Edit webhook ${webhook.name}`}
                  onClick={() => setSurface({ kind: 'edit', id: webhook.id })}
                >
                  Edit
                </Button>
              </SettingsRow>
            );
          })}
          <div className="px-4 py-2">
            <Button
              type="button"
              variant="ghost"
              className="min-h-11 px-0"
              aria-label={`Add a webhook for ${agent.name}`}
              onClick={add}
            >
              <Plus aria-hidden /> Add webhook
            </Button>
          </div>
        </>
      )}
      <WebhookSurfaces
        surface={surface}
        onSurface={setSurface}
        inventory={inventory}
        settings={settings}
      />
    </>
  );
}

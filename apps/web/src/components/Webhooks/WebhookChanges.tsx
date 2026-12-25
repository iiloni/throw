import {
  mentionsOnly,
  updateWebhookSchema,
  WEBHOOK_CHANGE_TYPES,
  type Webhook,
  type WebhooksResponse,
} from '@throw/shared';
import {
  AgentChanges,
  type SettingWords,
  undoFields,
} from '@/components/AgentChanges/AgentChanges';
import { api } from '@/lib/api';
import { CHANGE_TYPE_LABELS, quietWindowLabel } from './WebhookFilters';

type Status = WebhooksResponse['workspaces'][number]['projects'][number]['statuses'][number];

const onOff = (value: unknown) => (value === true ? 'On' : 'Off');

/** `statuses`: the workspace's, as the webhook may have followed another project at the time. */
const wordsFor = (statuses: readonly Status[]): SettingWords => ({
  name: { label: 'Name', say: String },
  changeTypes: {
    label: 'Kinds of change',
    say: (value) =>
      Array.isArray(value)
        ? WEBHOOK_CHANGE_TYPES.filter((type) => value.includes(type))
            .map((type) => CHANGE_TYPE_LABELS[type])
            .join(', ')
        : 'Every kind of change',
  },
  statusIds: {
    label: 'Status changes',
    say: (value) => {
      if (!Array.isArray(value)) return 'Any status';
      if (value.length === 0) return 'No status changes';
      const names = statuses.filter(({ id }) => value.includes(id)).map(({ name }) => name);
      // Deleted, or of a project in the trash, which the page does not list.
      const missing = value.length - names.length;
      if (missing) names.push(missing === 1 ? 'a missing status' : `${missing} missing statuses`);
      return names.join(', ');
    },
  },
  ignoreTokenWrites: { label: 'Ignore agent writes', say: onOff },
  ignoreIntegrationWrites: { label: 'Ignore GitHub writes', say: onOff },
  quietWindowSeconds: {
    label: 'Quiet window',
    say: (value) =>
      typeof value === 'number' && value > 0 ? quietWindowLabel(value) : 'Send at once',
  },
  enabled: { label: 'Deliveries', say: onOff },
});

/** What agents changed about a webhook (THR-332), under its row wherever Settings lists it. */
export function WebhookChanges({
  webhook,
  workspaces,
  onChange,
}: {
  webhook: Webhook;
  workspaces: WebhooksResponse['workspaces'];
  onChange: (webhook: Webhook) => void;
}) {
  const projects = workspaces.find(({ id }) => id === webhook.workspaceId)?.projects ?? [];
  const statuses = projects.find(({ id }) => id === webhook.projectId)?.statuses ?? [];
  return (
    <AgentChanges
      changes={webhook.agentChanges}
      words={wordsFor(projects.flatMap((project) => project.statuses))}
      undo={(change) => {
        const body = updateWebhookSchema.safeParse(undoFields(change, webhook));
        // A status that is gone, or is another project's, cannot be chosen again, and an agent's
        // mentions alone take no filters.
        if (
          !body.success ||
          (mentionsOnly(webhook) && (body.data.changeTypes || body.data.statusIds)) ||
          body.data.statusIds?.some((id) => !statuses.some((status) => status.id === id))
        )
          return null;
        return async () => onChange((await api.updateWebhook(webhook.id, body.data)).webhook);
      }}
    />
  );
}

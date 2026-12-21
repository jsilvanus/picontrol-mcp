import { z } from 'zod';
import { defineTool, requireClient, type DomainModule } from '../mcp/registry.js';
import { cast, json } from './util.js';

const read = { domain: 'rules', level: 'read' } as const;
const write = { domain: 'rules', level: 'write' } as const;

/**
 * Event rules run in pigateway. Reads are resources (like the rest of the
 * server). Tools can dry-run a rule and enable or disable one. MCP cannot
 * create, edit or delete rules, and cannot turn rule actions on: that stays
 * with the gateway's own switches.
 */
export const rulesDomain: DomainModule = {
  resources: [
    {
      name: 'rules-list', uri: 'pi://rules', title: 'Event rules and their runtime state',
      description: 'pigateway event rules with enabled, dry/live and armed state, and last fired times.',
      permission: read, upstream: 'pigateway',
      read: async ctx => json(await requireClient(ctx, 'pigateway').listRules()),
    },
    {
      name: 'rules-log', uri: 'pi://rules/log', title: 'Rules audit log',
      description: 'Rules audit log, newest first (last 100 entries).',
      permission: read, upstream: 'pigateway',
      read: async ctx => json(await requireClient(ctx, 'pigateway').getRuleLog()),
    },
    {
      name: 'rule-state', uri: 'pi://rules/{id}/state', title: 'One rule state',
      description: 'Condition state, pending timers, last fired and cooldown of one event rule.',
      permission: read, upstream: 'pigateway',
      read: async (ctx, vars) => json(await requireClient(ctx, 'pigateway').getRuleState(cast(vars.id))),
    },
  ],

  tools: [
    defineTool({
      name: 'rules_validate',
      title: 'Validate a rule document',
      description: 'Check a rule document against the schema and safety rules. Nothing is saved.',
      permission: write,
      upstream: 'pigateway',
      effect: 'read',
      input: { rule: z.record(z.unknown()).describe('Rule document') },
      run: async ({ rule }, ctx) => requireClient(ctx, 'pigateway').validateRule(rule),
    }),

    defineTool({
      name: 'rules_test',
      title: 'Dry-run a saved rule',
      description: 'Dry run of a saved rule against one sample event, or a replay of the recent bus. Nothing fires.',
      permission: write,
      upstream: 'pigateway',
      effect: 'read',
      input: {
        id: z.string().min(1).max(64),
        event: z.object({ type: z.string().min(1), data: z.unknown().optional() }).optional(),
        replay: z.literal(true).optional(),
        sinceMs: z.number().int().min(0).optional(),
      },
      run: async ({ id, ...body }, ctx) => requireClient(ctx, 'pigateway').testRule(id, body),
    }),

    defineTool({
      name: 'rules_enable',
      title: 'Enable an event rule',
      description: 'Enable one event rule. Whether it acts is still decided by the gateway switches.',
      permission: write,
      upstream: 'pigateway',
      effect: 'change',
      idempotent: true,
      input: { id: z.string().min(1).max(64) },
      run: async ({ id }, ctx) => requireClient(ctx, 'pigateway').enableRule(id),
    }),

    defineTool({
      name: 'rules_disable',
      title: 'Disable an event rule',
      description: 'Disable one event rule, optionally for a while (for: "30m") or until a time.',
      permission: write,
      upstream: 'pigateway',
      effect: 'change',
      idempotent: true,
      input: {
        id: z.string().min(1).max(64),
        for: z.string().max(16).optional(),
        until: z.string().datetime().optional(),
      },
      run: async ({ id, ...body }, ctx) => requireClient(ctx, 'pigateway').disableRule(id, body),
    }),
  ],
};

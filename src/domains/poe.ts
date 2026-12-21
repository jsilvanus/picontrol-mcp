import { requireClient, type DomainModule } from '../mcp/registry.js';
import { cast, json } from './util.js';

const read = { domain: 'poe', level: 'read' } as const;

/**
 * PoE switch status (pipoe), read only. Power cycling and cable tests are not
 * exposed to MCP.
 */
export const poeDomain: DomainModule = {
  resources: [
    {
      name: 'poe-status', uri: 'pi://poe', title: 'PoE switch ports',
      description: 'PoE budget and per-port power state of the PLANET switch, read by pipoe.',
      permission: read, upstream: 'pipoe',
      read: async ctx => json(await requireClient(ctx, 'pipoe').getPoe()),
    },
    {
      name: 'poe-port', uri: 'pi://poe/ports/{port}', title: 'One PoE port',
      description: 'One PoE port by number or name: power draw and state.',
      permission: read, upstream: 'pipoe',
      read: async (ctx, vars) => json(await requireClient(ctx, 'pipoe').getPort(cast(vars.port))),
    },
  ],
  tools: [],
};

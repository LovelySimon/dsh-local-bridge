import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LocalBridge, resolvePort } from './src/bridge.js';
import { OWNER_ROUTE_PREFIX } from './src/constants.js';
import { createOwnerRoutes } from './src/owner-routes.js';

export const inject = ['agents', 'webServer'];

/**
 * Host half of the local session bridge. It reuses live DSH Agents (the same
 * sessions the desktop UI has open); it never creates or resumes a Session.
 */
export async function apply(ctx, config = {}) {
  const pluginDir = dirname(fileURLToPath(import.meta.url));
  const configuredPort = config.port ?? process.env.DSH_LOCAL_BRIDGE_PORT ?? 48761;
  const port = resolvePort(configuredPort);
  const configuredData = config.dataDir ?? process.env.DSH_LOCAL_BRIDGE_DATA;
  const dataDir = configuredData
    ? (isAbsolute(configuredData) ? configuredData : resolve(pluginDir, configuredData))
    : join(pluginDir, 'data');

  const bridge = new LocalBridge({
    agents: ctx.agents,
    port,
    dataDir,
    titleOf: session => {
      try { return ctx.get('sessionTitle')?.get(session)?.title ?? null; }
      catch { return null; }
    },
    logger: console,
  });

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'prefix',
      path: OWNER_ROUTE_PREFIX,
      auth: 'required',
      handler: createOwnerRoutes(bridge),
    }),
    'dsh-local-bridge: owner-authenticated desktop panel routes',
  );

  ctx.on('agent/created', payload => bridge.onAgentCreated(payload));
  ctx.on('session/event', (session, event) => bridge.onSessionEvent(session, event));
  ctx.on('agent/inbox/discarded', payload => bridge.onInboxDiscarded(payload));
  ctx.on('agent/disposed', payload => bridge.onAgentDisposed(payload));
  ctx.on('session/disposed', session => bridge.onSessionDisposed(session));

  ctx.effect(() => () => bridge.dispose(), 'dsh-local-bridge: stop loopback API and flush task ledger');
  await bridge.start();
}

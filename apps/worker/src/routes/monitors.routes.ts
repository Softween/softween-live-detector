import { Hono } from 'hono';
import { createMonitorSchema, updateMonitorSchema } from 'shared';
import type { PingAnswer } from 'shared';
import {
  listMonitors,
  getMonitor,
  createMonitor,
  updateMonitor,
  deleteMonitor,
  toggleMonitor,
  isInMaintenanceWindow,
} from '../services/monitor.service';
import { announceChanges, recordChecks } from '../services/check.service';
import { pingMonitor } from '../services/ping.service';
import { authMiddleware } from '../middleware/auth';
import type { Env } from '../env';

type AuthEnv = {
  Bindings: Env;
  Variables: { userId: string; userEmail: string };
};

const monitors = new Hono<AuthEnv>();

monitors.use('*', authMiddleware);

monitors.get('/', async (c) => {
  const userId = c.get('userId');
  const result = await listMonitors(c.env, userId);
  return c.json(result);
});

monitors.post('/', async (c) => {
  const userId = c.get('userId');
  const body = await c.req.json();
  const parsed = createMonitorSchema.safeParse(body);

  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0].message }, 400);
  }

  try {
    const monitor = await createMonitor(c.env, userId, parsed.data);
    return c.json(monitor, 201);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Monitor could not be created';
    return c.json({ error: message }, 400);
  }
});

monitors.get('/:id', async (c) => {
  const userId = c.get('userId');
  const monitorId = c.req.param('id');
  const monitor = await getMonitor(c.env, monitorId, userId);

  if (!monitor) {
    return c.json({ error: 'Monitor not found' }, 404);
  }

  return c.json(monitor);
});

monitors.put('/:id', async (c) => {
  const userId = c.get('userId');
  const monitorId = c.req.param('id');
  const body = await c.req.json();
  const parsed = updateMonitorSchema.safeParse(body);

  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0].message }, 400);
  }

  const monitor = await updateMonitor(c.env, monitorId, userId, parsed.data);
  if (!monitor) {
    return c.json({ error: 'Monitor not found' }, 404);
  }

  return c.json(monitor);
});

monitors.delete('/:id', async (c) => {
  const userId = c.get('userId');
  const monitorId = c.req.param('id');
  const deleted = await deleteMonitor(c.env, monitorId, userId);

  if (!deleted) {
    return c.json({ error: 'Monitor not found' }, 404);
  }

  return c.json({ success: true });
});

monitors.post('/:id/pause', async (c) => {
  const userId = c.get('userId');
  const monitorId = c.req.param('id');
  const monitor = await toggleMonitor(c.env, monitorId, userId, false);

  if (!monitor) {
    return c.json({ error: 'Monitor not found' }, 404);
  }

  return c.json(monitor);
});

monitors.post('/:id/resume', async (c) => {
  const userId = c.get('userId');
  const monitorId = c.req.param('id');
  const monitor = await toggleMonitor(c.env, monitorId, userId, true);

  if (!monitor) {
    return c.json({ error: 'Monitor not found' }, 404);
  }

  return c.json(monitor);
});

// Manual ping endpoint
monitors.post('/:id/ping', async (c) => {
  const userId = c.get('userId');
  const monitorId = c.req.param('id');
  const monitor = await getMonitor(c.env, monitorId, userId);

  if (!monitor) {
    return c.json({ error: 'Monitor not found' }, 404);
  }

  const result = await pingMonitor(monitor, c.env.SRE_PROBE_HEADER_SECRET);

  // Paused or in maintenance: the answer is shown, it is no check and opens nothing
  if (monitor.is_active && !isInMaintenanceWindow(monitor)) {
    c.executionCtx.waitUntil(announceChanges(c.env, await recordChecks(c.env, [result])));
  }

  return c.json<PingAnswer>({
    id: result.id,
    monitor_id: result.monitorId,
    status: result.status,
    status_code: result.statusCode,
    response_time_ms: result.responseTime,
    error_message: result.error,
    region: null,
    checked_at: new Date().toISOString().slice(0, 19).replace('T', ' '),
  });
});

export { monitors as monitorRoutes };

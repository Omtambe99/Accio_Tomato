import { Redis, type RedisOptions } from 'ioredis';
import { logger } from '../common/logger.js';
import { env } from './env.js';

function createClient(name: string, options: RedisOptions = {}): Redis {
  const client = new Redis(env.REDIS_URL, { connectionName: `tomato-${name}`, ...options });
  client.on('error', (err) => logger.error({ err, client: name }, 'redis connection error'));
  return client;
}

// Requests must not hang on Redis: these clients give up quickly.
const failFast: RedisOptions = { maxRetriesPerRequest: 1, commandTimeout: 2_000 };

/** General commands: GEO, heartbeats, rate limits. */
export const redis = createClient('main', failFast);
export const redisPub = createClient('pub', failFast);
/** A subscribed connection cannot run other commands, so it is separate. */
export const redisSub = createClient('sub', { maxRetriesPerRequest: null });
/** Queue producer. BullMQ workers need their own blocking connection: use `.duplicate()`. */
export const redisBullmq = createClient('bullmq', { maxRetriesPerRequest: null });

export async function closeRedis(): Promise<void> {
  await Promise.allSettled([redis, redisPub, redisSub, redisBullmq].map((c) => c.quit()));
}

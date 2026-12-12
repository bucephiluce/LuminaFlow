// 诊断 Redis 连接
import 'dotenv/config';
import { createRequire } from 'node:module';
const require = createRequire(new URL('../packages/server/package.json', import.meta.url));
const Redis = require('ioredis');

const host = process.env.REDIS_HOST;
const port = Number(process.env.REDIS_PORT || 6379);
console.log(`目标: ${host}:${port} tls=${process.env.REDIS_TLS}`);

const r = new Redis({
  host, port,
  username: process.env.REDIS_USERNAME || undefined,
  password: process.env.REDIS_PASSWORD || undefined,
  tls: process.env.REDIS_TLS === 'true' ? {} : undefined,
  connectTimeout: 8000,
  lazyConnect: true,
  maxRetriesPerRequest: 1,
});
try {
  await r.connect();
  const pong = await r.ping();
  const info = await r.info('server');
  const ver = info.match(/redis_version:([^\r\n]+)/)?.[1];
  const policy = (await r.config('GET', 'maxmemory-policy').catch(() => null));
  console.log(`[Redis] 连接成功 PING=${pong} version=${ver} maxmemory-policy=${policy ? policy[1] : '读取失败'}`);
} catch (e) {
  console.log(`[Redis] 失败: ${e.message}`);
} finally {
  r.disconnect();
}

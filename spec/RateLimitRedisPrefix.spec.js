const redis = require('redis');
const Parse = require('parse/node');
require('../lib/index');
const Config = require('../lib/Config');
const { addRateLimit, getRateLimitRedisPrefix } = require('../lib/middlewares');

/**
 * In-memory fake Redis client implementing the SCRIPT LOAD / EVALSHA commands
 * used by rate-limit-redis, preserving first-write TTL semantics.
 */
function createFakeRedisBackend() {
  const entries = new Map(); // key -> { count, ttlMs }
  let scriptCounter = 0;

  const makeClient = () => ({
    isOpen: true,
    on: () => {},
    connect: async () => {},
    sendCommand: async args => {
      const cmd = String(args[0]).toUpperCase();
      if (cmd === 'SCRIPT' && String(args[1]).toUpperCase() === 'LOAD') {
        return `sha-${++scriptCounter}`;
      }
      if (cmd === 'EVALSHA') {
        const key = args[3];
        const resetExpiryOnChange = args[4] === '1';
        const windowMs = Number(args[5]);
        const existing = entries.get(key);
        if (!existing) {
          entries.set(key, { count: 1, ttlMs: windowMs });
          return [1, windowMs];
        }
        existing.count += 1;
        if (resetExpiryOnChange) {
          existing.ttlMs = windowMs;
        }
        return [existing.count, existing.ttlMs];
      }
      throw new Error(`Unexpected Redis command: ${args.join(' ')}`);
    },
  });

  return { entries, makeClient };
}

function invokeRateLimitMiddleware(handler, req) {
  return new Promise((resolve, reject) => {
    const res = {
      setHeader: () => {},
      getHeader: () => undefined,
      status: () => res,
      send: () => resolve('sent'),
    };
    try {
      const maybePromise = handler(req, res, err => {
        if (err) {
          reject(err);
        } else {
          resolve('next');
        }
      });
      if (maybePromise && typeof maybePromise.catch === 'function') {
        maybePromise.catch(reject);
      }
    } catch (err) {
      reject(err);
    }
  });
}

describe('rate limit Redis key scoping', () => {
  it('generates deterministic prefixes for equivalent rules', () => {
    const rule1 = {
      requestPath: '/functions/a',
      requestMethods: ['POST', 'GET'],
      requestTimeWindow: 60000,
      requestCount: 10,
      zone: 'ip',
    };
    const rule2 = {
      requestPath: '/functions/a',
      requestMethods: ['GET', 'POST'],
      requestTimeWindow: 60000,
      requestCount: 10,
    };

    const prefix1 = getRateLimitRedisPrefix(rule1, 'app1');
    const prefix2 = getRateLimitRedisPrefix(rule2, 'app1');
    expect(prefix1).toMatch(/^rl:[0-9a-f]{16}:$/);
    expect(prefix1).toBe(prefix2);
  });

  it('produces distinct prefixes when path, methods, zone, window, count, or appId differ', () => {
    const base = {
      requestPath: '/functions/a',
      requestMethods: ['POST'],
      requestTimeWindow: 60000,
      requestCount: 10,
      zone: 'user',
    };
    const variants = [
      { route: base, appId: 'app1' },
      { route: { ...base, requestPath: '/functions/b' }, appId: 'app1' },
      { route: { ...base, requestMethods: ['GET'] }, appId: 'app1' },
      { route: { ...base, requestMethods: /^POST$/ }, appId: 'app1' },
      { route: { ...base, requestMethods: /^GET$/ }, appId: 'app1' },
      { route: { ...base, zone: 'session' }, appId: 'app1' },
      { route: { ...base, requestTimeWindow: 3600000 }, appId: 'app1' },
      { route: { ...base, requestCount: 5 }, appId: 'app1' },
      { route: { ...base, includeMasterKey: true }, appId: 'app1' },
      { route: { ...base, includeInternalRequests: true }, appId: 'app1' },
      { route: base, appId: 'app2' },
    ];

    const prefixes = variants.map(({ route, appId }) => getRateLimitRedisPrefix(route, appId));
    expect(new Set(prefixes).size).toBe(variants.length);
  });

  it('isolates Redis counters and TTLs across rules sharing a Redis instance', async () => {
    const backend = createFakeRedisBackend();
    spyOn(redis, 'createClient').and.callFake(backend.makeClient);
    spyOn(Config, 'put').and.stub();

    const appId = 'isolationApp';
    const config = {
      appId,
      rateLimits: [],
      loggerController: { error: () => {} },
    };

    const ruleA = {
      requestPath: '/functions/a',
      requestMethods: ['POST'],
      requestTimeWindow: 30 * 24 * 60 * 60 * 1000,
      requestCount: 10,
      zone: 'user',
      includeInternalRequests: true,
      redisUrl: 'redis://localhost:6379',
    };
    const ruleB = {
      requestPath: '/functions/b',
      requestMethods: ['POST'],
      requestTimeWindow: 60 * 60 * 1000,
      requestCount: 5,
      zone: 'user',
      includeInternalRequests: true,
      redisUrl: 'redis://localhost:6379',
    };

    addRateLimit(ruleA, config);
    addRateLimit(ruleB, config);

    const makeReq = path => ({
      method: 'POST',
      path,
      headers: {},
      socket: { remoteAddress: '203.0.113.10' },
      info: { sessionToken: 'r:tok1' },
      auth: { user: { id: 'user123' }, isMaster: false },
      config: { appId, ip: '203.0.113.10' },
    });

    const [limitA, limitB] = config.rateLimits;

    // 3 requests on /functions/a should not affect /functions/b.
    for (let i = 0; i < 3; i++) {
      expect(await invokeRateLimitMiddleware(limitA.handler, makeReq('/functions/a'))).toBe('next');
    }

    // All 5 allowed requests on /functions/b should succeed; the 6th should be rejected.
    for (let i = 0; i < 5; i++) {
      expect(await invokeRateLimitMiddleware(limitB.handler, makeReq('/functions/b'))).toBe('next');
    }
    await expectAsync(
      invokeRateLimitMiddleware(limitB.handler, makeReq('/functions/b'))
    ).toBeRejectedWith(
      jasmine.objectContaining({
        code: Parse.Error.CONNECTION_FAILED,
      })
    );

    // /functions/a should still have quota remaining (count 3 -> 4 of 10).
    expect(await invokeRateLimitMiddleware(limitA.handler, makeReq('/functions/a'))).toBe('next');

    const keyA = `${getRateLimitRedisPrefix(ruleA, appId)}user123`;
    const keyB = `${getRateLimitRedisPrefix(ruleB, appId)}user123`;
    expect(keyA).not.toBe(keyB);
    expect(backend.entries.get(keyA)).toEqual({
      count: 4,
      ttlMs: ruleA.requestTimeWindow,
    });
    expect(backend.entries.get(keyB)).toEqual({
      count: 6,
      ttlMs: ruleB.requestTimeWindow,
    });
  });

  it('isolates multiple stacked rate limit windows on the same endpoint', async () => {
    const backend = createFakeRedisBackend();
    spyOn(redis, 'createClient').and.callFake(backend.makeClient);
    spyOn(Config, 'put').and.stub();

    const appId = 'stackedApp';
    const config = {
      appId,
      rateLimits: [],
      loggerController: { error: () => {} },
    };

    const burstRule = {
      requestPath: '/functions/compute',
      requestMethods: ['POST'],
      requestTimeWindow: 1000,
      requestCount: 2,
      zone: 'user',
      includeInternalRequests: true,
      redisUrl: 'redis://localhost:6379',
    };
    const dailyRule = {
      requestPath: '/functions/compute',
      requestMethods: ['POST'],
      requestTimeWindow: 24 * 60 * 60 * 1000,
      requestCount: 100,
      zone: 'user',
      includeInternalRequests: true,
      redisUrl: 'redis://localhost:6379',
    };

    addRateLimit(burstRule, config);
    addRateLimit(dailyRule, config);

    const req = {
      method: 'POST',
      path: '/functions/compute',
      headers: {},
      socket: { remoteAddress: '203.0.113.10' },
      info: { sessionToken: 'r:tok1' },
      auth: { user: { id: 'user456' }, isMaster: false },
      config: { appId, ip: '203.0.113.10' },
    };

    await invokeRateLimitMiddleware(config.rateLimits[0].handler, req);
    await invokeRateLimitMiddleware(config.rateLimits[1].handler, req);

    const burstKey = `${getRateLimitRedisPrefix(burstRule, appId)}user456`;
    const dailyKey = `${getRateLimitRedisPrefix(dailyRule, appId)}user456`;
    expect(burstKey).not.toBe(dailyKey);
    expect(backend.entries.get(burstKey)).toEqual({ count: 1, ttlMs: 1000 });
    expect(backend.entries.get(dailyKey)).toEqual({ count: 1, ttlMs: 24 * 60 * 60 * 1000 });
  });
});

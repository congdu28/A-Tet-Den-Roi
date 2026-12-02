/**
 * Serverless & Local API endpoint for live online visitors and daily/monthly visit counts.
 * Uses Upstash Redis REST API (via UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN
 * or KV_REST_API_URL / KV_REST_API_TOKEN) when configured, with clean in-memory fallback.
 */

const ONLINE_TTL_MS = 65000;
const DAY_TTL_SEC = 45 * 24 * 3600;
const MONTH_TTL_SEC = 400 * 24 * 3600;
const MAX_BODY_BYTES = 2048;

const memoryStore = {
    online: new Map(),
    dayCounts: new Map(),
    monthCounts: new Map()
};

function getVietnamDateKeys(nowMs = Date.now()) {
    const vn = new Date(nowMs + 7 * 3600000);
    const y = vn.getUTCFullYear();
    const m = String(vn.getUTCMonth() + 1).padStart(2, '0');
    const d = String(vn.getUTCDate()).padStart(2, '0');
    return {
        dayKey: `${y}-${m}-${d}`,
        monthKey: `${y}-${m}`,
        monthNum: Number(vn.getUTCMonth() + 1)
    };
}

function getRedisConfig() {
    const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || '';
    const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || '';
    if (!url || !token) return null;
    return { url: url.replace(/\/+$/, ''), token };
}

async function runRedisPipeline(config, commands) {
    const response = await fetch(`${config.url}/pipeline`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${config.token}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(commands)
    });

    if (!response.ok) {
        throw new Error(`Upstash Redis HTTP ${response.status}`);
    }

    const data = await response.json();
    if (!Array.isArray(data)) {
        throw new Error('Invalid Upstash pipeline response');
    }
    return data;
}

function sendJson(res, statusCode, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=UTF-8',
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        'X-Content-Type-Options': 'nosniff'
    });
    res.end(body);
}

function readJsonBody(req) {
    if (req.body && typeof req.body === 'object') {
        return Promise.resolve(req.body);
    }
    if (typeof req.body === 'string') {
        try {
            return Promise.resolve(JSON.parse(req.body));
        } catch {
            return Promise.resolve({});
        }
    }

    return new Promise((resolve) => {
        let size = 0;
        const chunks = [];
        let settled = false;

        const finish = (val) => {
            if (settled) return;
            settled = true;
            resolve(val);
        };

        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
                finish({});
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (!chunks.length) {
                finish({});
                return;
            }
            try {
                const text = Buffer.concat(chunks).toString('utf8');
                finish(JSON.parse(text));
            } catch {
                finish({});
            }
        });
        req.on('error', () => finish({}));
    });
}

function pruneMemoryStore(nowMs, currentDayKey, currentMonthKey) {
    const cutoff = nowMs - ONLINE_TTL_MS;
    for (const [sid, ts] of memoryStore.online.entries()) {
        if (ts < cutoff) memoryStore.online.delete(sid);
    }
    if (memoryStore.dayCounts.size > 60) {
        for (const key of memoryStore.dayCounts.keys()) {
            if (key !== currentDayKey && memoryStore.dayCounts.size > 30) {
                memoryStore.dayCounts.delete(key);
            }
        }
    }
    if (memoryStore.monthCounts.size > 24) {
        for (const key of memoryStore.monthCounts.keys()) {
            if (key !== currentMonthKey && memoryStore.monthCounts.size > 12) {
                memoryStore.monthCounts.delete(key);
            }
        }
    }
}

function handleMemoryStats(action, sid, nowMs, keys) {
    pruneMemoryStore(nowMs, keys.dayKey, keys.monthKey);

    if (action === 'leave' && sid) {
        memoryStore.online.delete(sid);
        return { ok: true, storage: 'memory' };
    }

    if (sid) {
        memoryStore.online.set(sid, nowMs);
    }

    let today = memoryStore.dayCounts.get(keys.dayKey) || 0;
    let month = memoryStore.monthCounts.get(keys.monthKey) || 0;

    if (action === 'visit') {
        today += 1;
        month += 1;
        memoryStore.dayCounts.set(keys.dayKey, today);
        memoryStore.monthCounts.set(keys.monthKey, month);
    }

    return {
        ok: true,
        online: Math.max(sid ? 1 : 0, memoryStore.online.size),
        today,
        month,
        dayKey: keys.dayKey,
        monthKey: keys.monthKey,
        monthNum: keys.monthNum,
        storage: 'memory'
    };
}

async function handleRedisStats(config, action, sid, nowMs, keys) {
    const onlineKey = 'tet:stats:online';
    const dayRedisKey = `tet:stats:day:${keys.dayKey}`;
    const monthRedisKey = `tet:stats:month:${keys.monthKey}`;
    const cutoff = nowMs - ONLINE_TTL_MS;

    if (action === 'leave' && sid) {
        await runRedisPipeline(config, [
            ['ZREM', onlineKey, sid]
        ]);
        return { ok: true, storage: 'redis' };
    }

    const commands = [
        ['ZREMRANGEBYSCORE', onlineKey, '-inf', cutoff]
    ];

    if (sid) {
        commands.push(['ZADD', onlineKey, nowMs, sid]);
        commands.push(['EXPIRE', onlineKey, 180]);
    }
    commands.push(['ZCARD', onlineKey]);

    if (action === 'visit') {
        commands.push(['INCR', dayRedisKey]);
        commands.push(['EXPIRE', dayRedisKey, DAY_TTL_SEC]);
        commands.push(['INCR', monthRedisKey]);
        commands.push(['EXPIRE', monthRedisKey, MONTH_TTL_SEC]);
    } else {
        commands.push(['GET', dayRedisKey]);
        commands.push(['GET', monthRedisKey]);
    }

    const results = await runRedisPipeline(config, commands);

    let cursor = 1; // skip ZREMRANGEBYSCORE
    if (sid) cursor += 2; // skip ZADD + EXPIRE

    const onlineCount = Number(results[cursor]?.result || 0);
    cursor += 1;

    let todayCount;
    let monthCount;
    if (action === 'visit') {
        todayCount = Number(results[cursor]?.result || 0);
        monthCount = Number(results[cursor + 2]?.result || 0);
    } else {
        todayCount = Number(results[cursor]?.result || 0);
        monthCount = Number(results[cursor + 1]?.result || 0);
    }

    return {
        ok: true,
        online: Math.max(sid ? 1 : 0, onlineCount),
        today: todayCount,
        month: monthCount,
        dayKey: keys.dayKey,
        monthKey: keys.monthKey,
        monthNum: keys.monthNum,
        storage: 'redis'
    };
}

module.exports = async function handler(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
        return;
    }

    const nowMs = Date.now();
    const keys = getVietnamDateKeys(nowMs);
    let action = 'read';
    let sid = '';

    if (method === 'POST') {
        const body = await readJsonBody(req);
        const rawAction = typeof body.action === 'string' ? body.action : 'heartbeat';
        if (!['visit', 'heartbeat', 'leave'].includes(rawAction)) {
            sendJson(res, 400, { ok: false, error: 'Invalid action' });
            return;
        }
        action = rawAction;

        const rawSid = typeof body.sid === 'string' ? body.sid.trim() : '';
        if (!/^[a-zA-Z0-9_-]{8,64}$/.test(rawSid)) {
            sendJson(res, 400, { ok: false, error: 'Invalid session id' });
            return;
        }
        sid = rawSid;
    }

    const redisConfig = getRedisConfig();
    if (redisConfig) {
        try {
            const data = await handleRedisStats(redisConfig, action, sid, nowMs, keys);
            sendJson(res, 200, data);
            return;
        } catch (err) {
            console.warn('[api/stats] Redis fallback to memory:', err && err.message ? err.message : err);
        }
    }

    const fallbackData = handleMemoryStats(action, sid, nowMs, keys);
    sendJson(res, 200, fallbackData);
};

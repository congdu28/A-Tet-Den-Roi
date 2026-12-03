/**
 * Serverless & Local API endpoint for live online visitors and daily/weekly/monthly/yearly/all-time visit counts.
 * Uses Upstash Redis REST API (via UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN
 * or KV_REST_API_URL / KV_REST_API_TOKEN) when configured, with clean in-memory fallback.
 */

const ONLINE_TTL_MS = 65000;
const DAY_TTL_SEC = 400 * 24 * 3600;
const WEEK_TTL_SEC = 400 * 24 * 3600;
const MONTH_TTL_SEC = 3 * 365 * 24 * 3600;
const MAX_BODY_BYTES = 2048;

const memoryStore = {
    online: new Map(),
    dayCounts: new Map(),
    weekCounts: new Map(),
    monthCounts: new Map(),
    yearCounts: new Map(),
    totalCount: 0
};

function getIsoWeekInfo(year, month, day) {
    const d = new Date(Date.UTC(year, month - 1, day));
    const dayNum = d.getUTCDay() || 7; // Thứ 2 = 1 .. Chủ Nhật = 7
    d.setUTCDate(d.getUTCDate() + 4 - dayNum);
    const weekYear = d.getUTCFullYear();
    const yearStart = new Date(Date.UTC(weekYear, 0, 1));
    const weekNum = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
    return {
        weekKey: `${weekYear}-W${String(weekNum).padStart(2, '0')}`,
        weekYear,
        weekNum
    };
}

function getVietnamDateKeys(nowMs = Date.now()) {
    const vn = new Date(nowMs + 7 * 3600000);
    const y = vn.getUTCFullYear();
    const mNum = vn.getUTCMonth() + 1;
    const dNum = vn.getUTCDate();
    const m = String(mNum).padStart(2, '0');
    const d = String(dNum).padStart(2, '0');
    const { weekKey, weekNum } = getIsoWeekInfo(y, mNum, dNum);
    return {
        dayKey: `${y}-${m}-${d}`,
        weekKey,
        weekNum,
        monthKey: `${y}-${m}`,
        monthNum: Number(mNum),
        yearKey: String(y)
    };
}

function pad2(n) {
    return String(n).padStart(2, '0');
}

function buildWeekBreakdownSpec(weekKey) {
    const match = /^(\d{4})-W(0[1-9]|[1-4]\d|5[0-3])$/.exec(weekKey);
    if (!match) return null;
    const year = Number(match[1]);
    const week = Number(match[2]);
    if (year < 2025 || year > 2035) return null;

    // ISO week 1 always contains Jan 4; compute Monday of requested ISO week
    const jan4 = new Date(Date.UTC(year, 0, 4));
    const jan4Dow = jan4.getUTCDay() || 7;
    const monday = new Date(jan4.getTime());
    monday.setUTCDate(jan4.getUTCDate() - (jan4Dow - 1) + (week - 1) * 7);

    // Validate that the requested week number actually belongs to `year` (handles 52 vs 53 week years)
    const check = getIsoWeekInfo(monday.getUTCFullYear(), monday.getUTCMonth() + 1, monday.getUTCDate());
    if (check.weekKey !== weekKey) return null;

    const dowLabels = ['T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'CN'];
    const items = [];
    for (let i = 0; i < 7; i++) {
        const cur = new Date(monday.getTime());
        cur.setUTCDate(monday.getUTCDate() + i);
        const y = cur.getUTCFullYear();
        const m = pad2(cur.getUTCMonth() + 1);
        const d = pad2(cur.getUTCDate());
        const key = `${y}-${m}-${d}`;
        items.push({
            key,
            redisKey: `tet:stats:day:${key}`,
            memMap: 'dayCounts',
            label: dowLabels[i],
            sub: `${d}/${m}`
        });
    }

    const firstSub = items[0].sub;
    const lastSub = items[6].sub;
    return {
        view: 'week',
        key: weekKey,
        totalRedisKey: `tet:stats:week:${weekKey}`,
        totalMemMap: 'weekCounts',
        label: `Tuần ${week} / ${year} (${firstSub} – ${lastSub})`,
        items
    };
}

function buildMonthBreakdownSpec(monthKey) {
    const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(monthKey);
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    if (year < 2025 || year > 2035) return null;

    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const mStr = pad2(month);
    const items = [];
    for (let day = 1; day <= daysInMonth; day++) {
        const dStr = pad2(day);
        const key = `${year}-${mStr}-${dStr}`;
        items.push({
            key,
            redisKey: `tet:stats:day:${key}`,
            memMap: 'dayCounts',
            label: String(day),
            sub: `${dStr}/${mStr}`
        });
    }

    return {
        view: 'month',
        key: monthKey,
        totalRedisKey: `tet:stats:month:${monthKey}`,
        totalMemMap: 'monthCounts',
        label: `Tháng ${month} / ${year}`,
        items
    };
}

function buildYearBreakdownSpec(yearKey) {
    const match = /^(\d{4})$/.exec(yearKey);
    if (!match) return null;
    const year = Number(match[1]);
    if (year < 2025 || year > 2035) return null;

    const items = [];
    for (let m = 1; m <= 12; m++) {
        const mStr = pad2(m);
        const key = `${year}-${mStr}`;
        items.push({
            key,
            redisKey: `tet:stats:month:${key}`,
            memMap: 'monthCounts',
            label: `T${m}`,
            sub: `Tháng ${m}/${year}`
        });
    }

    return {
        view: 'year',
        key: yearKey,
        totalRedisKey: `tet:stats:year:${yearKey}`,
        totalMemMap: 'yearCounts',
        label: `Năm ${year}`,
        items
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

function pruneMemoryStore(nowMs, currentDayKey, currentWeekKey, currentMonthKey) {
    const cutoff = nowMs - ONLINE_TTL_MS;
    for (const [sid, ts] of memoryStore.online.entries()) {
        if (ts < cutoff) memoryStore.online.delete(sid);
    }
    if (memoryStore.dayCounts.size > 400) {
        for (const key of memoryStore.dayCounts.keys()) {
            if (key !== currentDayKey && memoryStore.dayCounts.size > 365) {
                memoryStore.dayCounts.delete(key);
            }
        }
    }
    if (memoryStore.weekCounts.size > 60) {
        for (const key of memoryStore.weekCounts.keys()) {
            if (key !== currentWeekKey && memoryStore.weekCounts.size > 52) {
                memoryStore.weekCounts.delete(key);
            }
        }
    }
    if (memoryStore.monthCounts.size > 36) {
        for (const key of memoryStore.monthCounts.keys()) {
            if (key !== currentMonthKey && memoryStore.monthCounts.size > 24) {
                memoryStore.monthCounts.delete(key);
            }
        }
    }
}

function handleMemoryStats(action, sid, nowMs, keys) {
    pruneMemoryStore(nowMs, keys.dayKey, keys.weekKey, keys.monthKey);

    if (action === 'leave' && sid) {
        memoryStore.online.delete(sid);
        return { ok: true, storage: 'memory' };
    }

    if (sid) {
        memoryStore.online.set(sid, nowMs);
    }

    let today = memoryStore.dayCounts.get(keys.dayKey) || 0;
    let week = memoryStore.weekCounts.get(keys.weekKey) || 0;
    let month = memoryStore.monthCounts.get(keys.monthKey) || 0;
    let year = memoryStore.yearCounts.get(keys.yearKey) || 0;
    let total = memoryStore.totalCount || 0;

    if (action === 'visit') {
        today += 1;
        week += 1;
        month += 1;
        year += 1;
        total += 1;
        memoryStore.dayCounts.set(keys.dayKey, today);
        memoryStore.weekCounts.set(keys.weekKey, week);
        memoryStore.monthCounts.set(keys.monthKey, month);
        memoryStore.yearCounts.set(keys.yearKey, year);
        memoryStore.totalCount = total;
    }

    return {
        ok: true,
        online: Math.max(sid ? 1 : 0, memoryStore.online.size),
        today,
        week,
        month,
        year,
        total,
        dayKey: keys.dayKey,
        weekKey: keys.weekKey,
        weekNum: keys.weekNum,
        monthKey: keys.monthKey,
        monthNum: keys.monthNum,
        yearKey: keys.yearKey,
        storage: 'memory'
    };
}

function handleMemoryBreakdown(spec, nowMs, keys) {
    pruneMemoryStore(nowMs, keys.dayKey, keys.weekKey, keys.monthKey);
    const series = spec.items.map((item) => ({
        key: item.key,
        label: item.label,
        sub: item.sub,
        count: memoryStore[item.memMap].get(item.key) || 0
    }));
    const sumSeries = series.reduce((acc, it) => acc + it.count, 0);
    const storedTotal = memoryStore[spec.totalMemMap].get(spec.key) || 0;
    return {
        ok: true,
        view: spec.view,
        key: spec.key,
        label: spec.label,
        total: Math.max(storedTotal, sumSeries),
        items: series,
        online: memoryStore.online.size,
        allTime: memoryStore.totalCount || 0,
        storage: 'memory'
    };
}

async function handleRedisStats(config, action, sid, nowMs, keys) {
    const onlineKey = 'tet:stats:online';
    const dayRedisKey = `tet:stats:day:${keys.dayKey}`;
    const weekRedisKey = `tet:stats:week:${keys.weekKey}`;
    const monthRedisKey = `tet:stats:month:${keys.monthKey}`;
    const yearRedisKey = `tet:stats:year:${keys.yearKey}`;
    const totalRedisKey = 'tet:stats:total';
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
        commands.push(['INCR', weekRedisKey]);
        commands.push(['EXPIRE', weekRedisKey, WEEK_TTL_SEC]);
        commands.push(['INCR', monthRedisKey]);
        commands.push(['EXPIRE', monthRedisKey, MONTH_TTL_SEC]);
        commands.push(['INCR', yearRedisKey]);
        commands.push(['INCR', totalRedisKey]);
    } else {
        commands.push(['GET', dayRedisKey]);
        commands.push(['GET', weekRedisKey]);
        commands.push(['GET', monthRedisKey]);
        commands.push(['GET', yearRedisKey]);
        commands.push(['GET', totalRedisKey]);
    }

    const results = await runRedisPipeline(config, commands);

    let cursor = 1; // skip ZREMRANGEBYSCORE
    if (sid) cursor += 2; // skip ZADD + EXPIRE

    const onlineCount = Number(results[cursor]?.result || 0);
    cursor += 1;

    let todayCount;
    let weekCount;
    let monthCount;
    let yearCount;
    let totalCount;
    if (action === 'visit') {
        todayCount = Number(results[cursor]?.result || 0);
        weekCount = Number(results[cursor + 2]?.result || 0);
        monthCount = Number(results[cursor + 4]?.result || 0);
        yearCount = Number(results[cursor + 6]?.result || 0);
        totalCount = Number(results[cursor + 7]?.result || 0);
    } else {
        todayCount = Number(results[cursor]?.result || 0);
        weekCount = Number(results[cursor + 1]?.result || 0);
        monthCount = Number(results[cursor + 2]?.result || 0);
        yearCount = Number(results[cursor + 3]?.result || 0);
        totalCount = Number(results[cursor + 4]?.result || 0);
    }

    // One-time sync if year/total keys were added after monthly visits already accumulated
    const syncCmds = [];
    if (yearCount < monthCount) {
        yearCount = monthCount;
        syncCmds.push(['SET', yearRedisKey, yearCount]);
    }
    if (totalCount < yearCount) {
        totalCount = yearCount;
        syncCmds.push(['SET', totalRedisKey, totalCount]);
    }
    if (syncCmds.length) {
        runRedisPipeline(config, syncCmds).catch(() => {});
    }

    return {
        ok: true,
        online: Math.max(sid ? 1 : 0, onlineCount),
        today: todayCount,
        week: weekCount,
        month: monthCount,
        year: yearCount,
        total: totalCount,
        dayKey: keys.dayKey,
        weekKey: keys.weekKey,
        weekNum: keys.weekNum,
        monthKey: keys.monthKey,
        monthNum: keys.monthNum,
        yearKey: keys.yearKey,
        storage: 'redis'
    };
}

async function handleRedisBreakdown(config, spec, nowMs) {
    const onlineKey = 'tet:stats:online';
    const totalRedisKey = 'tet:stats:total';
    const cutoff = nowMs - ONLINE_TTL_MS;

    const commands = [
        ['ZREMRANGEBYSCORE', onlineKey, '-inf', cutoff],
        ['ZCARD', onlineKey],
        ['GET', totalRedisKey],
        ['GET', spec.totalRedisKey]
    ];
    for (const item of spec.items) {
        commands.push(['GET', item.redisKey]);
    }

    const results = await runRedisPipeline(config, commands);
    const onlineCount = Number(results[1]?.result || 0);
    const allTimeCount = Number(results[2]?.result || 0);
    const storedTotal = Number(results[3]?.result || 0);

    const series = spec.items.map((item, idx) => ({
        key: item.key,
        label: item.label,
        sub: item.sub,
        count: Number(results[4 + idx]?.result || 0)
    }));

    const sumSeries = series.reduce((acc, it) => acc + it.count, 0);
    const periodTotal = Math.max(storedTotal, sumSeries);

    // Sync year total if needed
    if (spec.view === 'year' && storedTotal < sumSeries) {
        runRedisPipeline(config, [['SET', spec.totalRedisKey, sumSeries]]).catch(() => {});
    }

    return {
        ok: true,
        view: spec.view,
        key: spec.key,
        label: spec.label,
        total: periodTotal,
        items: series,
        online: onlineCount,
        allTime: Math.max(allTimeCount, periodTotal),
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

    if (method === 'GET') {
        let searchParams;
        try {
            const parsedUrl = new URL(req.url || '/api/stats', 'http://localhost');
            searchParams = parsedUrl.searchParams;
        } catch {
            searchParams = new URLSearchParams();
        }

        const view = (searchParams.get('view') || '').trim().toLowerCase();
        if (view) {
            let spec = null;
            const rawKey = (searchParams.get('key') || '').trim();
            if (view === 'week') {
                spec = buildWeekBreakdownSpec(rawKey || keys.weekKey);
            } else if (view === 'month') {
                spec = buildMonthBreakdownSpec(rawKey || keys.monthKey);
            } else if (view === 'year') {
                spec = buildYearBreakdownSpec(rawKey || keys.yearKey);
            } else {
                sendJson(res, 400, { ok: false, error: 'Invalid view parameter' });
                return;
            }

            if (!spec) {
                sendJson(res, 400, { ok: false, error: 'Invalid key parameter' });
                return;
            }

            const redisConfig = getRedisConfig();
            if (redisConfig) {
                try {
                    const data = await handleRedisBreakdown(redisConfig, spec, nowMs);
                    sendJson(res, 200, data);
                    return;
                } catch (err) {
                    console.warn('[api/stats] Redis breakdown fallback to memory:', err && err.message ? err.message : err);
                }
            }

            sendJson(res, 200, handleMemoryBreakdown(spec, nowMs, keys));
            return;
        }
    }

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

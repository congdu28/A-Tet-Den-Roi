/**
 * Live Visitor & Traffic Counter for Tet 2027
 * Tracks concurrent online users and daily/monthly visits (Vietnam UTC+7) via /api/stats.
 */
class VisitorStats {
    constructor() {
        this.endpoint = '/api/stats';
        this.heartbeatMs = 25000;
        this.sidKey = 'tet_visitor_sid_v1';
        this.visitedDayKey = 'tet_visited_day_v1';
        this.timerId = null;
        this.isStopped = false;
        this.numberFmt = new Intl.NumberFormat('vi-VN');

        this.elements = {
            online: document.getElementById('stat-online-count'),
            today: document.getElementById('stat-today-count'),
            week: document.getElementById('stat-week-count'),
            month: document.getElementById('stat-month-count'),
            monthLabel: document.getElementById('stat-month-label'),
            total: document.getElementById('stat-total-count')
        };

        this.sid = this.getOrCreateSessionId();
    }

    getVietnamDayKeys() {
        const vn = new Date(Date.now() + 7 * 3600000);
        const y = vn.getUTCFullYear();
        const m = String(vn.getUTCMonth() + 1).padStart(2, '0');
        const d = String(vn.getUTCDate()).padStart(2, '0');
        return {
            dayKey: `${y}-${m}-${d}`,
            monthNum: vn.getUTCMonth() + 1
        };
    }

    getOrCreateSessionId() {
        try {
            const existing = sessionStorage.getItem(this.sidKey);
            if (existing && /^[a-zA-Z0-9_-]{8,64}$/.test(existing)) {
                return existing;
            }
        } catch {
            // sessionStorage may be blocked
        }

        let generated = '';
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
            generated = crypto.randomUUID().replace(/-/g, '');
        } else {
            generated = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
        }

        try {
            sessionStorage.setItem(this.sidKey, generated);
        } catch {
            // ignore storage failure
        }
        return generated;
    }

    shouldCountVisit(dayKey) {
        try {
            return sessionStorage.getItem(this.visitedDayKey) !== dayKey;
        } catch {
            return true;
        }
    }

    markVisitCounted(dayKey) {
        try {
            sessionStorage.setItem(this.visitedDayKey, dayKey);
        } catch {
            // ignore storage failure
        }
    }

    render(data) {
        if (!data || !data.ok) return;

        if (this.elements.online && Number.isFinite(data.online)) {
            this.elements.online.textContent = this.numberFmt.format(data.online);
        }
        if (this.elements.today && Number.isFinite(data.today)) {
            this.elements.today.textContent = this.numberFmt.format(data.today);
        }
        if (this.elements.week && Number.isFinite(data.week)) {
            this.elements.week.textContent = this.numberFmt.format(data.week);
        }
        if (this.elements.month && Number.isFinite(data.month)) {
            this.elements.month.textContent = this.numberFmt.format(data.month);
        }
        if (this.elements.total && Number.isFinite(data.total)) {
            this.elements.total.textContent = this.numberFmt.format(data.total);
        }
        if (this.elements.monthLabel && Number.isFinite(data.monthNum)) {
            this.elements.monthLabel.textContent = `Tháng ${data.monthNum}`;
        }
    }

    async sync(preferredAction = 'heartbeat') {
        if (this.isStopped) return;
        const { dayKey } = this.getVietnamDayKeys();
        const isVisit = preferredAction === 'visit' || this.shouldCountVisit(dayKey);
        const action = isVisit ? 'visit' : 'heartbeat';

        try {
            const res = await fetch(this.endpoint, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ sid: this.sid, action }),
                cache: 'no-store'
            });
            if (!res.ok) return;

            const data = await res.json();
            if (data && data.ok) {
                if (action === 'visit') {
                    this.markVisitCounted(data.dayKey || dayKey);
                }
                this.render(data);
            }
        } catch {
            // Keep existing display if offline or API unavailable (e.g. file:// mode)
        }
    }

    sendLeaveBeacon() {
        this.isStopped = true;
        const payload = JSON.stringify({ sid: this.sid, action: 'leave' });

        if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
            try {
                const blob = new Blob([payload], { type: 'application/json' });
                navigator.sendBeacon(this.endpoint, blob);
                return;
            } catch {
                // fallback to keepalive fetch
            }
        }

        try {
            fetch(this.endpoint, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: payload,
                keepalive: true
            }).catch(() => {});
        } catch {
            // ignore
        }
    }

    start() {
        const { monthNum } = this.getVietnamDayKeys();
        if (this.elements.monthLabel) {
            this.elements.monthLabel.textContent = `Tháng ${monthNum}`;
        }

        if (typeof window !== 'undefined' && window.location && window.location.protocol === 'file:') {
            return;
        }

        this.sync('visit');

        this.timerId = setInterval(() => {
            if (!document.hidden) {
                this.sync('heartbeat');
            }
        }, this.heartbeatMs);

        document.addEventListener('visibilitychange', () => {
            if (!document.hidden && !this.isStopped) {
                this.sync('heartbeat');
            }
        });

        window.addEventListener('pagehide', () => {
            if (this.timerId) {
                clearInterval(this.timerId);
                this.timerId = null;
            }
            this.sendLeaveBeacon();
        });
    }
}

window.VisitorStats = VisitorStats;

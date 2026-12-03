/**
 * Live Visitor & Traffic Counter + Interactive Period Explorer (Week / Month / Year)
 * Tracks concurrent online users and daily/weekly/monthly/yearly/all-time visits (Vietnam UTC+7) via /api/stats.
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

        this.activeView = 'week';
        this.activeKey = '';
        this.breakdownReqId = 0;

        this.elements = {
            online: document.getElementById('stat-online-count'),
            today: document.getElementById('stat-today-count'),
            week: document.getElementById('stat-week-count'),
            month: document.getElementById('stat-month-count'),
            monthLabel: document.getElementById('stat-month-label'),
            total: document.getElementById('stat-total-count'),
            openBtn: document.getElementById('btn-open-stats-modal'),
            modal: document.getElementById('stats-modal'),
            closeBtn: document.getElementById('btn-close-stats-modal'),
            modalOnline: document.getElementById('stats-modal-online'),
            modalPeriodLabel: document.getElementById('stats-modal-period-label'),
            modalPeriodTotal: document.getElementById('stats-modal-period-total'),
            modalAllTime: document.getElementById('stats-modal-alltime'),
            viewTabs: document.querySelectorAll('.stats-view-tab'),
            prevBtn: document.getElementById('btn-stats-prev'),
            nextBtn: document.getElementById('btn-stats-next'),
            currentBtn: document.getElementById('btn-stats-current'),
            periodSelect: document.getElementById('stats-period-select'),
            chartCaption: document.getElementById('stats-chart-caption'),
            chartBars: document.getElementById('stats-chart-bars')
        };

        this.sid = this.getOrCreateSessionId();
    }

    pad2(n) {
        return String(n).padStart(2, '0');
    }

    getIsoWeekInfo(year, month, day) {
        const d = new Date(Date.UTC(year, month - 1, day));
        const dayNum = d.getUTCDay() || 7;
        d.setUTCDate(d.getUTCDate() + 4 - dayNum);
        const weekYear = d.getUTCFullYear();
        const yearStart = new Date(Date.UTC(weekYear, 0, 1));
        const weekNum = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
        return {
            weekKey: `${weekYear}-W${this.pad2(weekNum)}`,
            weekYear,
            weekNum
        };
    }

    getVietnamNowKeys() {
        const vn = new Date(Date.now() + 7 * 3600000);
        const y = vn.getUTCFullYear();
        const mNum = vn.getUTCMonth() + 1;
        const dNum = vn.getUTCDate();
        const m = this.pad2(mNum);
        const d = this.pad2(dNum);
        const { weekKey, weekYear, weekNum } = this.getIsoWeekInfo(y, mNum, dNum);
        return {
            year: y,
            monthNum: mNum,
            dayKey: `${y}-${m}-${d}`,
            weekKey,
            weekYear,
            weekNum,
            monthKey: `${y}-${m}`,
            yearKey: String(y)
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
        if (this.elements.modalOnline && Number.isFinite(data.online)) {
            this.elements.modalOnline.textContent = this.numberFmt.format(data.online);
        }
        if (this.elements.modalAllTime && Number.isFinite(data.total)) {
            this.elements.modalAllTime.textContent = this.numberFmt.format(data.total);
        }
    }

    async sync(preferredAction = 'heartbeat') {
        if (this.isStopped) return;
        const { dayKey } = this.getVietnamNowKeys();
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

    /* ==========================================================
       MODAL THỐNG KÊ CHI TIẾT (THEO TUẦN / THÁNG / NĂM)
       ========================================================== */
    getWeeksInIsoYear(year) {
        // Dec 28 is always in the last ISO week of its year
        return this.getIsoWeekInfo(year, 12, 28).weekNum;
    }

    formatWeekRange(year, week) {
        const jan4 = new Date(Date.UTC(year, 0, 4));
        const jan4Dow = jan4.getUTCDay() || 7;
        const mon = new Date(jan4.getTime());
        mon.setUTCDate(jan4.getUTCDate() - (jan4Dow - 1) + (week - 1) * 7);
        const sun = new Date(mon.getTime());
        sun.setUTCDate(mon.getUTCDate() + 6);
        return `${this.pad2(mon.getUTCDate())}/${this.pad2(mon.getUTCMonth() + 1)} – ${this.pad2(sun.getUTCDate())}/${this.pad2(sun.getUTCMonth() + 1)}`;
    }

    buildPeriodOptions(view) {
        const now = this.getVietnamNowKeys();
        const startYear = 2026;
        const options = [];

        if (view === 'week') {
            for (let y = startYear; y <= now.weekYear; y++) {
                const maxW = y === now.weekYear ? now.weekNum : this.getWeeksInIsoYear(y);
                for (let w = 1; w <= maxW; w++) {
                    const key = `${y}-W${this.pad2(w)}`;
                    options.push({
                        value: key,
                        label: `Tuần ${w} / ${y} (${this.formatWeekRange(y, w)})`
                    });
                }
            }
            return { options, defaultKey: now.weekKey };
        }

        if (view === 'month') {
            for (let y = startYear; y <= now.year; y++) {
                const maxM = y === now.year ? now.monthNum : 12;
                for (let m = 1; m <= maxM; m++) {
                    const key = `${y}-${this.pad2(m)}`;
                    options.push({
                        value: key,
                        label: `Tháng ${this.pad2(m)} / ${y}`
                    });
                }
            }
            return { options, defaultKey: now.monthKey };
        }

        // view === 'year'
        const endYear = Math.max(2027, now.year);
        for (let y = startYear; y <= endYear; y++) {
            const key = String(y);
            options.push({
                value: key,
                label: `Năm ${y}`
            });
        }
        return { options, defaultKey: now.yearKey };
    }

    populatePeriodSelect(view, preferredKey = '') {
        const select = this.elements.periodSelect;
        if (!select) return '';

        const { options, defaultKey } = this.buildPeriodOptions(view);
        select.innerHTML = '';
        for (const opt of options) {
            const el = document.createElement('option');
            el.value = opt.value;
            el.textContent = opt.label;
            select.appendChild(el);
        }

        const hasPreferred = preferredKey && options.some((o) => o.value === preferredKey);
        const chosen = hasPreferred ? preferredKey : defaultKey;
        select.value = chosen;
        this.activeKey = select.value;
        this.updateNavButtonStates();
        return this.activeKey;
    }

    updateNavButtonStates() {
        const select = this.elements.periodSelect;
        if (!select) return;
        const idx = select.selectedIndex;
        if (this.elements.prevBtn) {
            this.elements.prevBtn.disabled = idx <= 0;
        }
        if (this.elements.nextBtn) {
            this.elements.nextBtn.disabled = idx < 0 || idx >= select.options.length - 1;
        }
    }

    renderChart(data) {
        const barsEl = this.elements.chartBars;
        if (!barsEl) return;

        const now = this.getVietnamNowKeys();
        const items = Array.isArray(data.items) ? data.items : [];
        const maxCount = items.reduce((m, it) => Math.max(m, Number(it.count || 0)), 0);

        if (this.elements.modalOnline && Number.isFinite(data.online)) {
            this.elements.modalOnline.textContent = this.numberFmt.format(data.online);
        }
        if (this.elements.modalAllTime && Number.isFinite(data.allTime)) {
            this.elements.modalAllTime.textContent = this.numberFmt.format(data.allTime);
        }
        if (this.elements.modalPeriodLabel) {
            this.elements.modalPeriodLabel.textContent = data.label || 'Kỳ đang xem';
        }
        if (this.elements.modalPeriodTotal) {
            this.elements.modalPeriodTotal.textContent = this.numberFmt.format(Number(data.total || 0));
        }
        if (this.elements.chartCaption) {
            const unitText = data.view === 'year' ? 'theo 12 tháng' : 'theo từng ngày';
            this.elements.chartCaption.textContent = `${data.label} • Phân bố lượt truy cập ${unitText}`;
        }

        barsEl.className = `stats-chart-bars stats-chart-${data.view}`;
        barsEl.innerHTML = '';

        for (const item of items) {
            const count = Number(item.count || 0);
            const pct = maxCount > 0 ? Math.max(count > 0 ? 8 : 2, Math.round((count / maxCount) * 100)) : 2;
            const isCurrent =
                (data.view === 'year' && item.key === now.monthKey) ||
                (data.view !== 'year' && item.key === now.dayKey);

            const col = document.createElement('div');
            col.className = `stats-bar-col${isCurrent ? ' is-current' : ''}${count === 0 ? ' is-zero' : ''}`;
            col.title = `${item.sub || item.label}: ${this.numberFmt.format(count)} lượt truy cập`;

            const valEl = document.createElement('span');
            valEl.className = 'stats-bar-val';
            valEl.textContent = count > 0 ? this.numberFmt.format(count) : '0';

            const track = document.createElement('div');
            track.className = 'stats-bar-track';

            const fill = document.createElement('div');
            fill.className = 'stats-bar-fill';
            fill.style.height = `${pct}%`;
            track.appendChild(fill);

            const labelEl = document.createElement('span');
            labelEl.className = 'stats-bar-label';
            labelEl.textContent = item.label;

            col.append(valEl, track, labelEl);

            if (data.view === 'week' && item.sub) {
                const subEl = document.createElement('span');
                subEl.className = 'stats-bar-sub';
                subEl.textContent = item.sub;
                col.appendChild(subEl);
            }

            barsEl.appendChild(col);
        }
    }

    async loadBreakdown(view, key) {
        const reqId = ++this.breakdownReqId;
        if (this.elements.chartCaption) {
            this.elements.chartCaption.textContent = 'Đang tải dữ liệu thống kê...';
        }

        try {
            const qs = new URLSearchParams({ view, key });
            const res = await fetch(`${this.endpoint}?${qs.toString()}`, { cache: 'no-store' });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();
            if (reqId !== this.breakdownReqId || !data || !data.ok) return;
            this.renderChart(data);
        } catch {
            if (reqId !== this.breakdownReqId) return;
            if (this.elements.chartCaption) {
                this.elements.chartCaption.textContent = 'Không tải được dữ liệu lúc này, vui lòng thử lại.';
            }
        }
    }

    setActiveView(view, preferredKey = '') {
        this.activeView = view;
        this.elements.viewTabs.forEach((btn) => {
            const isActive = btn.dataset.statsView === view;
            btn.classList.toggle('active', isActive);
            btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
        });
        const chosenKey = this.populatePeriodSelect(view, preferredKey);
        if (chosenKey) {
            this.loadBreakdown(view, chosenKey);
        }
    }

    openModal(initialView = 'week') {
        const modal = this.elements.modal;
        if (!modal) return;
        modal.classList.remove('hidden');
        if (typeof window.syncModalScrollLock === 'function') {
            window.syncModalScrollLock();
        }
        if (window.tetAudio) window.tetAudio.playLuckyChime();
        this.setActiveView(initialView);
    }

    closeModal() {
        const modal = this.elements.modal;
        if (!modal || modal.classList.contains('hidden')) return;
        modal.classList.add('hidden');
        if (typeof window.syncModalScrollLock === 'function') {
            window.syncModalScrollLock();
        }
    }

    bindModalEvents() {
        if (this.elements.openBtn) {
            this.elements.openBtn.addEventListener('click', () => this.openModal(this.activeView || 'week'));
        }
        if (this.elements.closeBtn) {
            this.elements.closeBtn.addEventListener('click', () => this.closeModal());
        }
        if (this.elements.modal) {
            this.elements.modal.addEventListener('click', (e) => {
                if (e.target === this.elements.modal) this.closeModal();
            });
        }
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && this.elements.modal && !this.elements.modal.classList.contains('hidden')) {
                this.closeModal();
            }
        });

        this.elements.viewTabs.forEach((btn) => {
            btn.addEventListener('click', () => {
                const view = btn.dataset.statsView;
                if (view) this.setActiveView(view);
            });
        });

        if (this.elements.periodSelect) {
            this.elements.periodSelect.addEventListener('change', () => {
                this.activeKey = this.elements.periodSelect.value;
                this.updateNavButtonStates();
                this.loadBreakdown(this.activeView, this.activeKey);
            });
        }

        if (this.elements.prevBtn) {
            this.elements.prevBtn.addEventListener('click', () => {
                const select = this.elements.periodSelect;
                if (!select || select.selectedIndex <= 0) return;
                select.selectedIndex -= 1;
                select.dispatchEvent(new Event('change'));
            });
        }

        if (this.elements.nextBtn) {
            this.elements.nextBtn.addEventListener('click', () => {
                const select = this.elements.periodSelect;
                if (!select || select.selectedIndex >= select.options.length - 1) return;
                select.selectedIndex += 1;
                select.dispatchEvent(new Event('change'));
            });
        }

        if (this.elements.currentBtn) {
            this.elements.currentBtn.addEventListener('click', () => {
                this.setActiveView(this.activeView);
            });
        }
    }

    start() {
        const { monthNum } = this.getVietnamNowKeys();
        if (this.elements.monthLabel) {
            this.elements.monthLabel.textContent = `Tháng ${monthNum}`;
        }

        this.bindModalEvents();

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

// Says when the model requests of all bots together, in the last hour, cross a threshold. It only counts: nothing is
// limited. The times are passed in, so that it can be tested without a clock.

const HOUR_MS = 60 * 60 * 1000;

const REARM = 0.9; // a threshold that fired can fire again once the total has been below this part of it

export class UsageWatch {
    constructor() {
        this.requests = []; // {name, time}, oldest first, none older than the window
        this.fired = new Set(); // thresholds that were said and have not fallen far enough to be said again
    }

    /**
     * Records a request of the agent `name` and answers whether it took the total up to one of the thresholds:
     * {threshold, total, by_bot: {name: count}}, or null. A threshold is said once, and again only after the total
     * has fallen clearly below it: at a steady rate the total moves up and down by one around a threshold, and
     * each of those crossings would be said.
     */
    record(name, thresholds = [], now = Date.now()) {
        while (this.requests.length && now - this.requests[0].time >= HOUR_MS) this.requests.shift();
        this.requests.push({ name, time: now });
        const total = this.requests.length;
        for (const threshold of this.fired) if (total < threshold * REARM) this.fired.delete(threshold);
        const crossed = thresholds.filter(threshold => total >= threshold && !this.fired.has(threshold));
        if (!crossed.length) return null;
        for (const threshold of crossed) this.fired.add(threshold);
        const by_bot = {};
        for (const request of this.requests) by_bot[request.name] = (by_bot[request.name] ?? 0) + 1;
        return { threshold: Math.max(...crossed), total, by_bot };
    }
}

/** The notice as it is said: $TOTAL, and $BY_BOT as "name count" pairs, the most first. */
export function fillUsageNotice(template, { total, by_bot }) {
    const pairs = Object.entries(by_bot)
        .sort(([a, n], [b, m]) => m - n || a.localeCompare(b))
        .map(([name, count]) => `${name} ${count}`)
        .join('、');
    // functions, so that a $ in what is put in is not read as a replacement pattern
    return String(template).replaceAll('$TOTAL', () => String(total)).replaceAll('$BY_BOT', () => pairs);
}

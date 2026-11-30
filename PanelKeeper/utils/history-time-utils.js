'use strict';

function historyTimeBoundary(value, timeZone = 'UTC', upper = false) {
    const input = String(value || '');
    const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/.exec(input);
    if (!match) throw new Error('Enter a valid History date and time.');
    const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
    const hour = Number(match[4] ?? 0), minute = Number(match[5] ?? 0);
    const target = Date.UTC(year, month - 1, day, hour, minute, 0);
    const test = new Date(target);
    if (test.getUTCFullYear() !== year || test.getUTCMonth() + 1 !== month || test.getUTCDate() !== day ||
        test.getUTCHours() !== hour || test.getUTCMinutes() !== minute) {
        throw new Error('Enter a valid History date and time.');
    }
    const zone = new Intl.DateTimeFormat('en-US', {
        timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    });
    const parts = ms => Object.fromEntries(zone.formatToParts(new Date(ms))
        .filter(part => part.type !== 'literal').map(part => [part.type, Number(part.value)]));
    const offsetAt = ms => {
        const p = parts(ms);
        return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - Math.floor(ms / 60000) * 60000;
    };
    const offsets = new Set([-36, -12, 0, 12, 36].map(hours => offsetAt(target + hours * 3600000)));
    const matches = [...offsets].map(offset => target - offset).filter(ms => {
        const p = parts(ms);
        return p.year === year && p.month === month && p.day === day && p.hour === hour && p.minute === minute;
    }).sort((a, b) => a - b);
    if (!matches.length) throw new Error('That History time does not exist in the selected time zone. Choose another time.');

    const selected = upper ? matches[matches.length - 1] + (match[4] === undefined ? 86400000 : 60000) : matches[0];

    if (upper && match[4] === undefined) {
        const tomorrow = new Date(Date.UTC(year, month - 1, day) + 86400000);
        const next = `${tomorrow.getUTCFullYear()}-${String(tomorrow.getUTCMonth() + 1).padStart(2, '0')}-${String(tomorrow.getUTCDate()).padStart(2, '0')}`;
        return historyTimeBoundary(next, timeZone, false);
    }
    return new Date(selected).toISOString();
}

module.exports = { historyTimeBoundary };

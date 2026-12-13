'use strict';

const RELEASES_LATEST = 'https://api.github.com/repos/KenWeTech/PanelKeeper/releases/latest';
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const RETRY_INTERVAL_MS = 5 * 60 * 1000;
const FORCE_INTERVAL_MS = 60 * 1000;

function parseStableVersion(version) {
    const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(version || '').trim());
    return match ? match.slice(1).map(Number) : null;
}
function newerRelease(current, latest) {
    const installed = parseStableVersion(current), published = parseStableVersion(latest);
    if (!installed || !published) return false;
    for (let index = 0; index < 3; index++) {
        if (published[index] !== installed[index]) return published[index] > installed[index];
    }
    return false;
}
function createGithubReleaseStatus({ installedVersion, request = fetch, now = Date.now } = {}) {
    let cached = null;
    let nextCheck = 0;
    let lastForcedCheck = 0;
    let pending = null;
    async function check({ force = false } = {}) {
        const current = String(installedVersion || '').trim();
        const timestamp = now();
        if (pending) return pending;
        if (cached && timestamp < nextCheck && (!force || timestamp - lastForcedCheck < FORCE_INTERVAL_MS)) return cached;
        if (force) lastForcedCheck = timestamp;
        pending = (async () => {
            try {
                const response = await request(RELEASES_LATEST, {
                    redirect: 'error',
                    headers: { 'Accept': 'application/vnd.github+json', 'User-Agent': 'PanelKeeper-Update-Check' },
                    signal: AbortSignal.timeout(8500)
                });
                if (!response.ok) throw new Error(`GitHub returned ${response.status}`);
                const json = await response.json();
                const tag = String(json?.tag_name || '').trim();
                if (json?.draft || json?.prerelease || !parseStableVersion(tag)) throw new Error('No stable release returned');
                const updateAvailable = newerRelease(current, tag);
                const status = { status: 'ok', installedVersion: current, latestVersion: tag,
                    updateAvailable, releaseUrl: updateAvailable
                        ? `https://github.com/KenWeTech/PanelKeeper/releases/tag/${encodeURIComponent(tag)}` : null,
                    checkedAt: new Date(now()).toISOString() };
                cached = status;
                nextCheck = now() + CHECK_INTERVAL_MS;
                return status;
            } catch (_) {

                if (cached) return cached;
                nextCheck = now() + RETRY_INTERVAL_MS;
                cached = { status: 'unavailable', installedVersion: current, updateAvailable: false,
                    latestVersion: null, releaseUrl: null, checkedAt: null };
                return cached;
            }
        })();
        try { return await pending; } finally { pending = null; }
    }
    return { check };
}
module.exports = { createGithubReleaseStatus, parseStableVersion, newerRelease };

'use strict';

const fs = require('fs-extra');
const path = require('path');
const crypto = require('crypto');
const db = require('./database');
const qcDb = require('./qc-database');
const qcReviewCache = require('./utils/qc-review-cache').createQcReviewCache(qcDb);
const activityHistory = require('./utils/activity-history');
const { fullQcHistory, automaticQcHistory } = require('./utils/qc-history-utils');
const zip = require('./utils/zip-utils');
const { parseChapter, extractChapterInfo, extractDownloaderCopyNumber, rankDownloaderCopies, parseChapterLabel, portableBasename, normalizeIgnoredTerms, mergeIgnoredTerms, hasIgnoredChapterTerms, hasSeasonTitleShorthand } = require('./utils/chapter-utils');
const { isLibrarySeriesFolderName } = require('./utils/text-utils');
const chapterCoverGenerator = require('./chapter-cover-generator');
const libraryMergeUtils = require('./utils/library-merge-utils');
const { findExactKavitaSeriesMatch, findRelaxedKavitaSeriesMatches, kavitaSeriesSearchTerms, bracketedEditionQualifier, kavitaSeriesPathMatches, kavitaSeriesPathConflicts, normalizedAbsoluteLibraryPath } = require('./utils/kavita-match-utils');
const {normalizeKavitaLibraryType,kavitaLibraryTypeLabel,isVisualKavitaLibraryType} = require('./utils/kavita-library-type-utils');
const coverImportUtils = require('./utils/cover-import-utils');
const webhookErrorUtils = require('./utils/webhook-error-utils');
const notificationUtils = require('./utils/notification-utils');
const completedSeriesUtils = require('./utils/completed-series-utils');
const libraryInventoryUtils = require('./utils/library-inventory-utils');
const comicInfoUtils = require('./utils/comicinfo-utils');
const { buildComicInfoChapterContext } = require('./utils/comicinfo-context-utils');
const { sanitizeSpecialQcIssue } = require('./utils/qc-special-utils');
const { unsupportedImagesInDirectory, describeUnsupportedImages, isSupportedPageExtension } = require('./utils/image-format-utils');
const sharp = require('sharp');
const pageQuality = require('./utils/page-quality-utils');
const terminalCbzQuality = require('./utils/terminal-cbz-quality');
const {thumbnailForPage} = require('./utils/page-similarity-utils');
const {serialise: serialiseWhitelistVisual, VisualWhitelistIndex, conservativeSameImage, hamming:visualHashDistance} = require('./utils/qc-visual-whitelist');
const { planImagePageRemoval, validateManualCleanupChoices } = require('./utils/image-page-removal-utils');
const { createLooseChapterService } = require('./utils/loose-chapter-service');
const { inspectFolder: inspectLooseChapterFolder } = require('./utils/loose-chapter-utils');
const { folderBirthtime } = require('./utils/loose-folder-identity');
const looseRecoveryCopy = require('./utils/loose-recovery-copy');
const recoveryFileIO = require('./utils/recovery-file-io');
const studioArchive = require('./utils/studio-archive-utils');
const cropSectionMatcher = require('./utils/studio-crop-section-matcher');
const { getAutomaticQcActions, mayRemoveImagePages, brokenRecoveryDecision, mayArchiveAllBrokenPages, mayArchiveEmptyCbz, hasAutomaticQcActionableIssue, selectSvgIcoImageEntries } = require('./utils/automatic-qc-utils');

const APP_DIR = __dirname;
const QC_ANALYSIS_VERSION = 16;
const LOG_PATH = process.env.LOG_PATH ? path.resolve(process.env.LOG_PATH) : path.join(APP_DIR, 'manager_history.log');
const DEFAULT_LOG_RETENTION = 5000;
const DEFAULT_LOG_FILE_MAX_BYTES = 2 * 1024 * 1024;
let logInsertCount = 0;
let pipelinePromise = null;
let pipelineOrigin = 'automatic';
let pipelineGeneration = 0;

let currentPipelineConflictsQueued = 0;
let currentPipelineExistingConflicts = 0;
const existingConflictsSeenThisPipeline = new Set();
let pipelineConflictsAwaitingQcSummary = 0;
let pipelineExistingConflictsAwaitingQcSummary = 0;
let automaticQcConflictsQueued = 0;

const pipelineQcCandidates = new Set();

const conflictQcCandidates = new Set();
let pipelineQcExistingFindingsRequested = false;
let pipelineQcWorkerRunning = false;
let pipelineQcWorkerRequested = false;

let activeQcJob = null;
let activeQcMutations = 0;
const qcMutationWaiters = [];
let activeCoverMutations = 0;
const coverMutationWaiters = [];
let coverWorkerRunning = false;
let chapterCoverWorkerRunning = false;
let kavitaAutoCoverBulkWorkerRunning = false;
const qcJobHistory = new Map();
let conflictReconcileCursor = 0;
let queuedChapterReconcilePromise = null;
let queuedChapterReconcileComplete = false;
let queuedChapterReconcileResult = null;
let activeLibraryCatalogJobId = null;
let libraryCatalogWorkerRunning = false;
let activeLibraryCatalogSeries = '';
const touchedLibrarySeries = new Set();
const { AsyncLocalStorage } = require('node:async_hooks');
const incomingChapterContext = new AsyncLocalStorage();

const pendingKavitaSeriesScans = new Map();
const KAVITA_RESCAN_QUIET_MS = 90000;
let pendingKavitaFlushTimer = null;
const KAVITA_RESCAN_GROUPS = Object.freeze({
    imports: new Set(['imported','studio_merge_created','studio_split_created','studio_crop_created']),
    edits: new Set([
        'series_renamed', 'series_merged', 'chapter_renamed', 'special_relocated',
        'qc_chapter_renamed', 'comicinfo_edited', 'comicinfo_update',
        'comicinfo_remove', 'comicinfo_replace', 'comicinfo_upgrade',
        'jxl_converted', 'page_removed', 'pages_reordered', 'restored',
        'moved_to_recovery', 'attention_file_removed', 'image_pages_removed',
        'conflict_losing_copy_archived', 'conflict_winner_installed',
        'identical_download_archived', 'incomplete_download_archived'
    ]),
    covers: new Set(['chapter_cover_generated', 'chapter_cover_applied',
        'chapter_cover_removed', 'cover_replaced', 'cover_downloaded'])
});
function isKavitaRescanActionEnabled(action) {
    if (getSetting('kavitaRescanOnChanges', 'false') !== 'true') return false;
    return Object.entries(KAVITA_RESCAN_GROUPS).some(([group, actions]) =>
        actions.has(action) && getSetting(`kavitaRescan${group[0].toUpperCase()}${group.slice(1)}`,
            'true') === 'true');
}
function recordHistory(event) {
    const saved = activityHistory.record(event);
    try {

        const duringImport = incomingChapterContext.getStore()?.isIncomingImport;
        const importRelatedChange = duringImport && ['cover', 'metadata', 'image', 'edit', 'rename'].includes(event?.category);
        const actionCandidates = importRelatedChange ? ['imported', event.action] : [event?.action];
        if (event && actionCandidates.some(isKavitaRescanActionEnabled)) {
            const { destRoot } = getRoots();
            const file = event.filePath ? path.resolve(event.filePath) : '';

            const libraryChanged = event.action === 'series_renamed' || event.action === 'series_merged'
                || Boolean(destRoot && file && isWithin(destRoot, file)
                    && !isWithin(path.join(destRoot, '.panelkeeper-recovery'), file));
            if (libraryChanged && event.series)
                for (const action of new Set(actionCandidates))
                    if (isKavitaRescanActionEnabled(action)) queueKavitaSeriesRescan(event.series, action);
        }
    } catch (error) { log(`[KAVITA] Could not queue rescan: ${error.message}`, 'WARN'); }
    return saved;
}
function kavitaRescansBusy() {
    return Boolean(pipelinePromise || activeQcMutations || activeCoverMutations ||
        coverWorkerRunning || chapterCoverWorkerRunning || kavitaAutoCoverBulkWorkerRunning);
}
function scheduleKavitaRescanFlush() {
    if (pendingKavitaFlushTimer) clearTimeout(pendingKavitaFlushTimer);
    pendingKavitaFlushTimer = setTimeout(() => flushKavitaRescans().catch(error =>
        log(`[KAVITA] Batch scan requests failed: ${error.message}`, 'WARN')), KAVITA_RESCAN_QUIET_MS);
    pendingKavitaFlushTimer.unref?.();
}
function queueKavitaSeriesRescan(series, action = '') {
    const name = String(series || '').trim();
    const key = name.toLocaleLowerCase();
    if (!name || pendingKavitaSeriesScans.size >= 250 && !pendingKavitaSeriesScans.has(key)) return;
    const entry = pendingKavitaSeriesScans.get(key) || { name, actions: new Set() };
    if (action) entry.actions.add(action);
    entry.name = name;
    pendingKavitaSeriesScans.set(key, entry);

    scheduleKavitaRescanFlush();
}
async function resolveKavitaRescanTarget(item, enabledActions) {
    const linked=libraryKavitaMatchingEnabled()?getSavedLibraryKavitaMatch(item.name):null;
    const known = getSeriesKavitaCoverSource(item.name);

    let matched = Number(linked?.kavita_series_id) || Number(known?.kavitaSeriesId) || 0;
    if (!matched) {
        const match = libraryKavitaMatchingEnabled()
            ? await findVisualLibraryKavitaSeriesMatch(item.name)
            : await findKavitaSeriesMatch(item.name);
        if (!match.match || match.ambiguous) {

            return { name:item.name, actions:enabledActions, unmatched:true,
                ambiguous:Boolean(match.ambiguous) };
        }
        matched = match.match.id;
    }
    const actual = await kavitaApiRequest(`/api/Series/${encodeURIComponent(matched)}`);
    const libraryId = Number(actual?.libraryId || 0);
    if (!Number.isSafeInteger(libraryId) || libraryId <= 0) {
        throw new Error('The matched Kavita series has no valid library ID.');
    }
    return { name: item.name, actions: enabledActions, seriesId: matched, libraryId };
}
function kavitaRequestCategories(actions) {
    return [...new Set(actions.filter(isKavitaRescanActionEnabled).map(action =>
        Object.entries(KAVITA_RESCAN_GROUPS).find(([, options]) => options.has(action))?.[0]
    ).filter(Boolean))];
}
async function sendKavitaScanRequest({ config, url, body }) {
    const response = await fetch(url, {
        method:'POST', redirect:'error',
        headers:{ 'x-api-key':config.apiKey, accept:'application/json', 'content-type':'application/json' },
        ...(body ? { body:JSON.stringify(body) } : {}),
        signal:AbortSignal.timeout(25000)
    });
    if (!response.ok) {
        const error = new Error(`Kavita returned HTTP ${response.status}.`);
        error.httpStatus = response.status;
        throw error;
    }
}
async function requestKavitaSeriesRescan(item, config) {
    const enabledActions = item.actions.filter(isKavitaRescanActionEnabled);
    if (!enabledActions.length) return;
    const url = new URL(`${config.baseUrl}/api/Series/scan`);
    await sendKavitaScanRequest({config,url,body:{seriesId:item.seriesId,libraryId:item.libraryId,forceUpdate:true}});
    const categories = kavitaRequestCategories(enabledActions);
    const causes = categories.map(category => ({ imports:'chapter imports', edits:'chapter edits', covers:'cover changes' }[category]));
    const because = causes.length ? causes.join(', ') : 'library changes';
    log(`[KAVITA] Requested rescan for "${item.name}" after ${because}.`);
    activityHistory.record({category:'integration',action:'kavita_scan_requested',origin:'automatic',series:item.name,
        summary:`Requested a Kavita series rescan for ${item.name} after ${because}.`,
        details:{triggers:categories,events:enabledActions}});
}

const KAVITA_MANUAL_FULL_SCAN_COOLDOWN_MS = 10 * 60 * 1000;
let kavitaManualFullScanPending = false;
function kavitaManualFullScanStatus() {
    const config = getKavitaConnectionConfig();
    const lastAt = Number(getSetting('kavitaManualFullScanLastRequestedAt', '0')) || 0;
    const remainingMs = Math.max(0, KAVITA_MANUAL_FULL_SCAN_COOLDOWN_MS - (Date.now() - lastAt));
    return {
        configured: Boolean(config.baseUrl && config.apiKey),
        pending: kavitaManualFullScanPending,
        remainingSeconds: Math.ceil(remainingMs / 1000),
        cooldownSeconds: KAVITA_MANUAL_FULL_SCAN_COOLDOWN_MS / 1000,
        lastRequestedAt: lastAt > 0 ? new Date(lastAt).toISOString() : null
    };
}
async function requestKavitaManualFullScan() {
    const config = getKavitaConnectionConfig();
    if (!config.baseUrl || !config.apiKey) throw new Error('Configure Kavita before requesting a full scan.');
    if (kavitaManualFullScanPending) {
        const err = new Error('A Kavita full scan request is already in progress.');
        err.httpStatus = 429; throw err;
    }
    const before = kavitaManualFullScanStatus();
    if (before.remainingSeconds > 0) {
        const err = new Error(`Kavita full rescan is on cooldown for ${before.remainingSeconds} more second(s).`);
        err.httpStatus = 429; throw err;
    }
    kavitaManualFullScanPending = true;
    try {

        const url = new URL(`${config.baseUrl}/api/Library/scan-all`);
        url.searchParams.set('force', 'true');
        await sendKavitaScanRequest({config,url});
        const requestedAt = Date.now();
        db.prepare(`INSERT INTO settings(key,value) VALUES('kavitaManualFullScanLastRequestedAt',?)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(String(requestedAt));
        log('[KAVITA] Requested manual forced full scan of all Kavita libraries.');
        try {
            activityHistory.record({category:'integration',action:'kavita_scan_requested',origin:'manual',
                summary:'Requested a forced full scan of all Kavita libraries.',
                details:{scope:'all-libraries',force:true,manual:true}});
        } catch (error) {
            log(`[KAVITA] Full scan request was accepted, but History recording failed: ${error.message}`, 'WARN');
        }
        return {success:true,message:'Kavita accepted the full rescan request for all libraries.',
            status:kavitaManualFullScanStatus()};
    } finally {
        kavitaManualFullScanPending = false;
    }
}

async function requestKavitaLibraryImportScan(libraryId, items, config) {

    if (!items.every(item => item.actions.some(isKavitaRescanActionEnabled))) return;
    const url = new URL(`${config.baseUrl}/api/Library/scan`);
    url.searchParams.set('libraryId',String(libraryId));
    url.searchParams.set('force','false');
    await sendKavitaScanRequest({config,url});
    log(`[KAVITA] Requested one library scan for ${items.length} imported series (Kavita library ${libraryId}).`);
    activityHistory.record({category:'integration',action:'kavita_scan_requested',origin:'automatic',
        summary:`Requested a Kavita library scan for ${items.length} imported series.`,
        details:{libraryId,series:items.map(item=>item.name),triggers:['imports'],force:false}});
}
async function requestKavitaUnmatchedImportScan(unmatched, imported, config) {

    const url = new URL(`${config.baseUrl}/api/Library/scan-all`);
    url.searchParams.set('force','false');
    await sendKavitaScanRequest({config,url});
    log(`[KAVITA] Requested one incremental scan of all Kavita libraries for ${imported.length} imported series (${unmatched.length} not yet uniquely matched in Kavita).`);
    try {
        activityHistory.record({category:'integration',action:'kavita_scan_requested',origin:'automatic',
            summary:`Requested an incremental Kavita scan of all libraries for ${imported.length} imported series.`,
            details:{scope:'all-libraries',force:false,triggers:['imports'],
                series:imported.map(item=>item.name),unmatchedSeries:unmatched.map(item=>item.name)}});
    } catch (error) {
        log(`[KAVITA] Incremental scan was accepted, but History recording failed: ${error.message}`, 'WARN');
    }
}
async function flushKavitaRescans() {
    pendingKavitaFlushTimer = null;
    if (!pendingKavitaSeriesScans.size) return;
    if (kavitaRescansBusy()) { scheduleKavitaRescanFlush(); return; }
    const pending = [...pendingKavitaSeriesScans.values()];
    pendingKavitaSeriesScans.clear();
    const config = getKavitaConnectionConfig();
    if (!config.baseUrl || !config.apiKey) return;

    const resolved = [];
    const unmatched = [];
    for (const item of pending) {
        const enabledActions = [...item.actions].filter(isKavitaRescanActionEnabled);
        if (!enabledActions.length) continue;
        try {
            const target = await resolveKavitaRescanTarget(item,enabledActions);
            if (target?.unmatched) unmatched.push(target);
            else if (target) resolved.push(target);
        } catch (error) {
            log(`[KAVITA] Could not resolve "${item.name}" for scanning: ${error.message}`, 'WARN');
        }
    }

    if (kavitaRescansBusy()) {
        for (const item of pending) {
            for (const action of item.actions) queueKavitaSeriesRescan(item.name, action);
        }
        return;
    }
    const configured = Number(getSetting('kavitaRescanLibraryThreshold','4'));
    const libraryScanEnabled = getSetting('kavitaRescanUseLibraryForImports','false') === 'true';
    const threshold = libraryScanEnabled && Number.isSafeInteger(configured) && configured >= 3 && configured <= 250 ? configured : 0;
    const hasImport = item => item.actions.some(action =>
        KAVITA_RESCAN_GROUPS.imports.has(action) && isKavitaRescanActionEnabled(action));
    const imported = [...resolved, ...unmatched].filter(hasImport);
    const undiscovered = unmatched.filter(hasImport);

    const attemptDiscovery = Boolean(threshold && undiscovered.length && imported.length >= threshold);
    let discoveryAccepted = false;
    let discoveryMayHaveBeenAccepted = false;
    if (attemptDiscovery) {
        try {
            await requestKavitaUnmatchedImportScan(undiscovered,imported,config);
            discoveryAccepted = true;
        } catch (error) {
            log(`[KAVITA] Incremental all-library scan for ${undiscovered.length} unmatched imported series was not confirmed: ${error.message}`, 'WARN');

            discoveryMayHaveBeenAccepted = ![400,404,405].includes(error.httpStatus);
        }
    }
    const byLibrary = new Map();
    for (const item of resolved) {
        const group = byLibrary.get(item.libraryId) || [];
        group.push(item);
        byLibrary.set(item.libraryId,group);
    }
    for (const [libraryId,group] of byLibrary) {

        const importOnly = group.filter(item => item.actions.length && item.actions.every(action =>
            KAVITA_RESCAN_GROUPS.imports.has(action) && isKavitaRescanActionEnabled(action)));
        const singles = group.filter(item => !importOnly.includes(item));
        if (discoveryAccepted || discoveryMayHaveBeenAccepted) {

        } else if (threshold && importOnly.length >= threshold) {
            try {
                await requestKavitaLibraryImportScan(libraryId,importOnly,config);
            } catch (error) {
                log(`[KAVITA] Library scan for ${importOnly.length} series was not requested: ${error.message}`, 'WARN');
                if ([400,404,405].includes(error.httpStatus)) singles.push(...importOnly);
            }
        } else singles.push(...importOnly);
        for (const item of singles) {
            try { await requestKavitaSeriesRescan(item,config); }
            catch (error) { log(`[KAVITA] Series rescan for "${item.name}" was not requested: ${error.message}`, 'WARN'); }
        }
    }

    const remaining = unmatched.filter(item => !hasImport(item) || !discoveryAccepted);
    if (remaining.length && !discoveryMayHaveBeenAccepted) {
        const names = remaining.map(item=>`"${item.name}"`).join(', ');
        log(`[KAVITA] ${remaining.length} changed series have no unique Kavita match: ${names}. ` +
            `An individual series scan cannot run until Kavita indexes them; ` +
            `import discovery requires the enabled library-batch option and ${threshold || 'a valid number of'} distinct imported series (currently ${imported.length}).`, 'WARN');
    }

}

function nowLocal() {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
}

function getSetting(key, fallback = '') {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return row ? row.value : fallback;
}

const VALID_VOLUME_MODES = new Set(['off', 'volume-chapters', 'volume-only']);
const seriesVolumeModeCache = new Map();
const seriesIgnoredTermsCache = new Map();
let globalIgnoredTermsCache = null;
const GLOBAL_IGNORED_TERMS_SETTING = 'globalIgnoredChapterTerms';

function volumeModeCacheKey(series) { return String(series || '').trim().toLocaleLowerCase(); }

function getSeriesVolumeMode(series) {
    const cacheKey = volumeModeCacheKey(series);
    if (!cacheKey) return 'off';
    if (seriesVolumeModeCache.has(cacheKey)) return seriesVolumeModeCache.get(cacheKey);
    const row = db.prepare('SELECT volume_mode FROM series_volume_settings WHERE lower(series)=lower(?)').get(String(series));

    const storedMode = row?.volume_mode;
    const mode = VALID_VOLUME_MODES.has(storedMode) ? storedMode : 'off';
    seriesVolumeModeCache.set(cacheKey, mode);
    return mode;
}

function setSeriesVolumeMode(series, mode) {
    const validation = validateSeriesName(series);
    if (!validation.valid) throw new Error(validation.message);
    const normalized = String(mode || 'off');
    if (!VALID_VOLUME_MODES.has(normalized)) throw new Error('Choose Off, Volumes + Chapters, or Whole Volumes.');
    const now = new Date().toISOString();
    if (normalized === 'off') {
        db.prepare('DELETE FROM series_volume_settings WHERE lower(series)=lower(?)').run(validation.value);
    } else {
        db.prepare(`INSERT INTO series_volume_settings (series, volume_mode, updated_at) VALUES (?, ?, ?)
            ON CONFLICT(series) DO UPDATE SET volume_mode=excluded.volume_mode, updated_at=excluded.updated_at`)
            .run(validation.value, normalized, now);
    }
    seriesVolumeModeCache.set(volumeModeCacheKey(validation.value), normalized);

    const { destRoot } = getRoots();
    const seriesPath = destRoot ? path.resolve(destRoot, validation.value) : '';
    if (destRoot && isWithin(destRoot, seriesPath) && !samePath(destRoot, seriesPath)) {
        const prefix = path.join(seriesPath, '');
        qcDb.prepare('DELETE FROM qc_cache WHERE substr(path, 1, length(?)) = ? COLLATE NOCASE').run(prefix, prefix);
    }
    db.prepare('UPDATE library_series_state SET last_scanned_at=NULL, updated_at=? WHERE lower(series)=lower(?)')
        .run(now, validation.value);
    log(`Volume parsing mode for "${validation.value}" changed to ${normalized}; its QC and inventory analysis will be refreshed.`);
    return normalized;
}

function renameSeriesVolumeMode(oldName, newName) {
    const oldKey = volumeModeCacheKey(oldName);
    const newKey = volumeModeCacheKey(newName);
    const existing = db.prepare('SELECT volume_mode FROM series_volume_settings WHERE lower(series)=lower(?)').get(String(oldName));
    const target = db.prepare('SELECT 1 FROM series_volume_settings WHERE lower(series)=lower(?)').get(String(newName));
    if (existing && !target) {
        db.prepare('UPDATE series_volume_settings SET series=?, updated_at=? WHERE lower(series)=lower(?)')
            .run(String(newName), new Date().toISOString(), String(oldName));
        seriesVolumeModeCache.set(newKey, existing.volume_mode);
    } else if (target) {

        db.prepare('DELETE FROM series_volume_settings WHERE lower(series)=lower(?)').run(String(oldName));
        seriesVolumeModeCache.delete(newKey);
    } else {
        seriesVolumeModeCache.set(newKey, 'off');
    }
    seriesVolumeModeCache.delete(oldKey);
}

function getGlobalIgnoredTerms() {
    if (globalIgnoredTermsCache !== null) return [...globalIgnoredTermsCache];
    const raw = getSetting(GLOBAL_IGNORED_TERMS_SETTING, '[]');
    try {
        const parsed = JSON.parse(raw || '[]');
        globalIgnoredTermsCache = normalizeIgnoredTerms(parsed);
    } catch (_) {
        globalIgnoredTermsCache = normalizeIgnoredTerms(raw || '');
    }
    return [...globalIgnoredTermsCache];
}

function getSeriesIgnoredTerms(series) {
    const cacheKey = volumeModeCacheKey(series);
    if (!cacheKey) return [];
    if (seriesIgnoredTermsCache.has(cacheKey)) return [...seriesIgnoredTermsCache.get(cacheKey)];
    const row = db.prepare('SELECT terms_json FROM series_ignored_terms WHERE lower(series)=lower(?)').get(String(series));
    let terms = [];
    try { terms = normalizeIgnoredTerms(JSON.parse(row?.terms_json || '[]')); } catch (_) { terms = []; }
    seriesIgnoredTermsCache.set(cacheKey, terms);
    return [...terms];
}

function getEffectiveIgnoredTerms(series) {

    return mergeIgnoredTerms(getGlobalIgnoredTerms(), getSeriesIgnoredTerms(series));
}

function setGlobalIgnoredTerms(inputTerms) {
    if (activeQcJob && activeQcJob.status === 'running') {
        throw new Error('Global ignore rules cannot be changed while a QC scan is running. Let the scan finish, then save the rules and start a fresh full QC scan.');
    }
    if (!Array.isArray(inputTerms) && typeof inputTerms !== 'string') {
        throw new Error('Global ignored chapter terms must be a list of words or phrases.');
    }
    const terms = normalizeIgnoredTerms(inputTerms);
    const previous = getGlobalIgnoredTerms();
    if (JSON.stringify(previous) === JSON.stringify(terms)) {
        return { terms, changed: false, qcFilesMarkedForRecheck: 0, invalidatedDismissals: 0 };
    }

    const now = new Date().toISOString();
    if (terms.length) {
        db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
            .run(GLOBAL_IGNORED_TERMS_SETTING, JSON.stringify(terms));
    } else {
        db.prepare('DELETE FROM settings WHERE key=?').run(GLOBAL_IGNORED_TERMS_SETTING);
    }
    globalIgnoredTermsCache = terms;
    seriesIgnoredTermsCache.clear();

    const qcFilesMarkedForRecheck = Number(qcDb.prepare('UPDATE qc_cache SET parser_version=0').run().changes || 0);
    const invalidatedDismissals = Number(qcDb.prepare('DELETE FROM qc_dismissed').run().changes || 0)
        + Number(qcDb.prepare('DELETE FROM qc_dismissed_issues').run().changes || 0);
    db.prepare('UPDATE library_series_state SET last_scanned_at=NULL, updated_at=?').run(now);
    log(`Updated global ignored chapter filename terms: ${terms.length} term(s); ${qcFilesMarkedForRecheck} QC result(s) marked for recheck; ${invalidatedDismissals} prior QC dismissal(s) reset.`);
    return { terms: [...terms], changed: true, qcFilesMarkedForRecheck, invalidatedDismissals };
}

function invalidateSeriesQcCache(series) {
    const { destRoot } = getRoots();
    const seriesPath = destRoot ? path.resolve(destRoot, series) : '';
    if (!destRoot || !isWithin(destRoot, seriesPath) || samePath(destRoot, seriesPath)) return 0;
    const prefix = path.join(seriesPath, '');
    const cacheChanges = qcDb.prepare('DELETE FROM qc_cache WHERE substr(path, 1, length(?)) = ? COLLATE NOCASE').run(prefix, prefix).changes;

    qcDb.prepare('DELETE FROM qc_dismissed WHERE substr(path, 1, length(?)) = ? COLLATE NOCASE').run(prefix, prefix);
    qcDb.prepare('DELETE FROM qc_dismissed_issues WHERE substr(path, 1, length(?)) = ? COLLATE NOCASE').run(prefix, prefix);
    db.prepare('UPDATE library_series_state SET last_scanned_at=NULL, updated_at=? WHERE lower(series)=lower(?)')
        .run(new Date().toISOString(), String(series));
    return cacheChanges;
}

function setSeriesIgnoredTerms(series, inputTerms) {
    const validation = validateSeriesName(series);
    if (!validation.valid) throw new Error(validation.message);
    const terms = normalizeIgnoredTerms(inputTerms);
    const now = new Date().toISOString();
    if (terms.length) {
        db.prepare(`INSERT INTO series_ignored_terms (series, terms_json, updated_at) VALUES (?, ?, ?)
            ON CONFLICT(series) DO UPDATE SET terms_json=excluded.terms_json, updated_at=excluded.updated_at`)
            .run(validation.value, JSON.stringify(terms), now);
    } else {
        db.prepare('DELETE FROM series_ignored_terms WHERE lower(series)=lower(?)').run(validation.value);
    }
    seriesIgnoredTermsCache.set(volumeModeCacheKey(validation.value), terms);
    const cleared = invalidateSeriesQcCache(validation.value);
    log(`Updated ignored chapter filename terms for ${validation.value}: ${terms.length} term(s); ${cleared} QC cache result(s) queued for recheck.`);
    return [...terms];
}

function renameSeriesIgnoredTerms(oldName, newName) {
    const oldKey = volumeModeCacheKey(oldName);
    const newKey = volumeModeCacheKey(newName);
    const existing = db.prepare('SELECT terms_json FROM series_ignored_terms WHERE lower(series)=lower(?)').get(String(oldName));
    const target = db.prepare('SELECT 1 FROM series_ignored_terms WHERE lower(series)=lower(?)').get(String(newName));
    if (existing && !target) {
        db.prepare('UPDATE series_ignored_terms SET series=?, updated_at=? WHERE lower(series)=lower(?)')
            .run(String(newName), new Date().toISOString(), String(oldName));
        let terms = [];
        try { terms = normalizeIgnoredTerms(JSON.parse(existing.terms_json || '[]')); } catch (_) { terms = []; }
        seriesIgnoredTermsCache.set(newKey, terms);
    } else if (target) {

        db.prepare('DELETE FROM series_ignored_terms WHERE lower(series)=lower(?)').run(String(oldName));
        seriesIgnoredTermsCache.delete(newKey);
    }
    seriesIgnoredTermsCache.delete(oldKey);
}

function parseSeriesChapter(filename, series, modeOverride = null, ignoredTermsOverride = null) {
    const volumeMode = VALID_VOLUME_MODES.has(String(modeOverride || '')) ? String(modeOverride) : getSeriesVolumeMode(series);
    const options = { volumeMode, ignoredTerms: ignoredTermsOverride === null ? getEffectiveIgnoredTerms(series) : ignoredTermsOverride };
    return parseChapter(filename, series, options) || parseChapter(filename, '', options);
}

function parseSeriesChapterLabel(label, series, ignoredTermsOverride = null) {
    return parseChapterLabel(label, { volumeMode: getSeriesVolumeMode(series),
        ignoredTerms: ignoredTermsOverride === null ? getEffectiveIgnoredTerms(series) : ignoredTermsOverride });
}

function resolveChapterOverride(parsedFromFilename, parsedOverride, override, series) {
    if (!parsedOverride || !override) return parsedFromFilename;
    const mode = getSeriesVolumeMode(series);
    if (parsedOverride.special) {
        return {
            ...parsedOverride,
            label: override.chapter_label || parsedOverride.label,
            key: override.chapter_key || parsedOverride.key,
            special: true
        };
    }
    if (mode === 'volume-only') {

        if (parsedOverride.volumeKey || parsedOverride.isVolume) return parsedOverride;
        if (parsedFromFilename?.volumeKey || parsedFromFilename?.isVolume) return parsedFromFilename;
    }
    if (mode === 'volume-chapters') {
        if (parsedOverride.volumeKey) return parsedOverride;
        if (parsedFromFilename?.volumeKey && !parsedFromFilename.special) {
            return {
                ...parsedOverride,
                label: `${parsedFromFilename.volumeLabel} - ${parsedOverride.label}`,
                key: `volume:${parsedFromFilename.volumeKey}|${String(parsedOverride.key || '').split('|').pop()}`,
                volumeNumber: parsedFromFilename.volumeNumber,
                volumeEndNumber: parsedFromFilename.volumeEndNumber,
                volumeKey: parsedFromFilename.volumeKey,
                volumeLabel: parsedFromFilename.volumeLabel,
                isVolume: false,
                volumeOnly: false
            };
        }
    }
    return {
        ...parsedOverride,
        label: override.chapter_label || parsedOverride.label,
        key: override.chapter_key || parsedOverride.key,
        special: Boolean(parsedOverride.special || String(override.chapter_key || '').startsWith('special:'))
    };
}

function getRoots() {
    return {
        sourceRoot: String(getSetting('sourceRoot', '')).trim(),
        destRoot: String(getSetting('destination', '')).trim()
    };
}

function isWithin(parentPath, candidatePath) {
    const parent = path.resolve(parentPath);
    const candidate = path.resolve(candidatePath);
    const relative = path.relative(parent, candidate);
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function pathKey(value) {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function samePath(a, b) {
    return pathKey(a) === pathKey(b);
}

function getPathPresence(targetPath) {
    if (!targetPath) return null;
    const { sourceRoot, destRoot } = getRoots();
    const matchingRoots = [sourceRoot, destRoot].filter(root => root && isWithin(root, targetPath));
    const accessible = matchingRoots.some(root => {
        try { return fs.statSync(root).isDirectory(); }
        catch (_) { return false; }
    });
    if (!accessible) return null;
    try { fs.statSync(targetPath); return true; }
    catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
        return null;
    }
}

async function yieldToPipeline() {

    while (pipelinePromise || activeQcMutations > 0) await new Promise(resolve => setTimeout(resolve, 250));
}

function beginQcMutation() {
    activeQcMutations++;
}

function endQcMutation() {
    activeQcMutations = Math.max(0, activeQcMutations - 1);
    if (activeQcMutations === 0) {
        while (qcMutationWaiters.length) qcMutationWaiters.shift()();
    }
}

async function waitForQcMutations() {
    while (activeQcMutations > 0) {
        await new Promise(resolve => qcMutationWaiters.push(resolve));
    }
}

async function waitForCoverMutations() {
    while (activeCoverMutations > 0) {
        await new Promise(resolve => coverMutationWaiters.push(resolve));
    }
}

function beginCoverMutation() {
    activeCoverMutations++;
}

function endCoverMutation() {
    activeCoverMutations = Math.max(0, activeCoverMutations - 1);
    if (activeCoverMutations === 0) while (coverMutationWaiters.length) coverMutationWaiters.shift()();
}

const COVER_EXT_PATTERN = /\.(?:jpe?g|png|webp|gif|avif|bmp|tiff?)$/i;
const KAVITA_SERIES_COVER_FILENAME = 'PanelKeeper-Kavita-Series-Cover.webp';
const KAVITA_SERIES_COVER_STEM = 'panelkeeper-kavita-series-cover';

function isKavitaSeriesCoverName(name) {
    return path.basename(String(name || ''), path.extname(String(name || ''))).toLowerCase() === KAVITA_SERIES_COVER_STEM;
}

function getKavitaSeriesCoverPath(seriesPath) {
    const preferredPath = path.join(seriesPath, KAVITA_SERIES_COVER_FILENAME);
    if (fs.existsSync(preferredPath)) return preferredPath;

    try {
        const matches = fs.readdirSync(seriesPath, { withFileTypes: true })
            .filter(entry => entry.isFile() && isKavitaSeriesCoverName(entry.name) && COVER_EXT_PATTERN.test(entry.name))
            .map(entry => path.join(seriesPath, entry.name));
        matches.sort((a, b) => {
            const rank = file => path.extname(file).toLowerCase() === '.webp' ? 0
                : path.extname(file).toLowerCase() === '.png' ? 1
                : path.extname(file).toLowerCase() === '.jpg' || path.extname(file).toLowerCase() === '.jpeg' ? 2 : 3;
            return rank(a) - rank(b) || a.localeCompare(b, undefined, { sensitivity: 'base' });
        });
        return matches[0] || preferredPath;
    } catch (_) { return preferredPath; }
}

async function finalizeKavitaCoverReplacement(seriesPath, series, coverPath) {
    const legacyPaths = (await fs.readdir(seriesPath, { withFileTypes: true }))
        .filter(entry => entry.isFile() && isKavitaSeriesCoverName(entry.name)
            && COVER_EXT_PATTERN.test(entry.name)
            && path.resolve(seriesPath, entry.name) !== path.resolve(coverPath))
        .map(entry => path.resolve(seriesPath, entry.name));
    if (!legacyPaths.length) return [];

    const updates = [
        ['series_cover_rules', 'cover_path', 'target_series'],
        ['series_chapter_cover_designs', 'source_path', 'target_series']
    ];
    const now = new Date().toISOString();
    db.transaction(() => {
        for (const [table, column, owner] of updates) {
            const row = db.prepare(`SELECT ${column} AS old_path FROM ${table} WHERE lower(${owner})=lower(?)`).get(series);
            if (row?.old_path && legacyPaths.some(file => samePath(file, row.old_path))) {
                db.prepare(`UPDATE ${table} SET ${column}=?, updated_at=? WHERE lower(${owner})=lower(?)`)
                    .run(coverPath, now, series);
            }
        }
        const jobs = db.prepare("SELECT id, cover_path FROM cover_update_jobs WHERE lower(series)=lower(?) AND status IN ('queued','running')").all(series);
        for (const job of jobs) {
            if (job.cover_path && legacyPaths.some(file => samePath(file, job.cover_path))) {
                db.prepare('UPDATE cover_update_jobs SET cover_path=?, updated_at=? WHERE id=?')
                    .run(coverPath, now, job.id);
            }
        }
    })();

    for (const file of legacyPaths) await fs.remove(file);
    return legacyPaths;
}

function coverCandidateRank(name) {
    const stem = path.basename(name, path.extname(name)).toLowerCase().replace(/[_ ]/g, '-');
    if (stem === 'c-cover') return 0;
    if (stem === 'cover') return 1;
    if (stem === 'folder') return 2;
    if (stem === 'poster') return 3;

    if (isKavitaSeriesCoverName(name)) return 4;
    return 99;
}

function coverCandidateType(item) {
    if (isKavitaSeriesCoverName(item?.name)) return 'Kavita manga main cover · preferred fallback';
    if (item?.rank === 0) return 'c-cover · highest priority';
    if (item?.rank < 99) return 'Series folder cover';
    return 'Other image · manual selection';
}

function compareCoverCandidates(a, b) {
    const aName = String(a?.name || path.basename(String(a?.path || '')));
    const bName = String(b?.name || path.basename(String(b?.path || '')));
    const aRank = Number.isFinite(Number(a?.rank)) ? Number(a.rank) : coverCandidateRank(aName);
    const bRank = Number.isFinite(Number(b?.rank)) ? Number(b.rank) : coverCandidateRank(bName);
    const formatRank = name => {
        if (!isKavitaSeriesCoverName(name)) return 0;
        const ext = path.extname(name).toLowerCase();
        return ext === '.webp' ? 0 : ext === '.png' ? 1 : (ext === '.jpg' || ext === '.jpeg') ? 2 : 3;
    };
    return aRank - bRank || formatRank(aName) - formatRank(bName)
        || aName.localeCompare(bName, undefined, { numeric: true, sensitivity: 'base' });
}

async function listSeriesCoverCandidates(seriesPath) {
    let entries = [];
    try { entries = await fs.readdir(seriesPath, { withFileTypes: true }); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    return entries.filter(entry => entry.isFile() && COVER_EXT_PATTERN.test(entry.name))
        .map(entry => ({
            name: entry.name,
            path: path.join(seriesPath, entry.name),

            rank: coverCandidateRank(entry.name)
        }))
        .sort(compareCoverCandidates);
}

async function importSeriesCoverImage(series, originalFilename, contentType, buffer) {
    const target = validateSeriesName(series);
    if (!target.valid) throw new Error(target.message);
    const { destRoot } = getRoots();
    if (!destRoot || !(await fs.pathExists(destRoot))) throw new Error('The configured manga library is not accessible. Check Settings → Test Paths.');
    const rootPath = await fs.realpath(destRoot);
    const requestedSeriesPath = path.resolve(rootPath, target.value);
    if (!isWithin(rootPath, requestedSeriesPath) || path.dirname(requestedSeriesPath) !== rootPath) throw new Error('Invalid manga folder.');
    const seriesPath = await fs.realpath(requestedSeriesPath).catch(() => null);
    if (!seriesPath || !isWithin(rootPath, seriesPath) || path.dirname(seriesPath) !== rootPath) throw new Error('The selected manga folder is not accessible inside the configured library.');
    const stat = await fs.stat(seriesPath);
    if (!stat.isDirectory()) throw new Error('The selected manga library path is not a folder.');

    const validated = coverImportUtils.validateCoverUpload(buffer, contentType, originalFilename);
    const candidates = await listSeriesCoverCandidates(seriesPath);
    const hasRecognizedCover = candidates.some(item => item.rank < 99);
    let filename = hasRecognizedCover
        ? `PanelKeeper-Cover-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}${validated.extension}`
        : `cover${validated.extension}`;
    let targetPath = path.join(seriesPath, filename);
    while (await fs.pathExists(targetPath)) {
        filename = `PanelKeeper-Cover-${Date.now()}-${crypto.randomBytes(4).toString('hex')}${validated.extension}`;
        targetPath = path.join(seriesPath, filename);
    }
    await fs.writeFile(targetPath, buffer, { flag: 'wx', mode: 0o644 });
    log(`Imported cover image into ${target.value}: ${filename}`);
    return {
        success: true,
        series: target.value,
        name: filename,
        path: targetPath,
        selectedByDefault: !hasRecognizedCover,
        message: `Saved ${filename} in the ${target.value} manga folder.`
    };
}

async function resolveSeriesCoverPath(seriesPath, selectedPath = '') {
    if (selectedPath) {
        const resolved = path.resolve(selectedPath);
        if (!isWithin(seriesPath, resolved) || samePath(seriesPath, resolved)) throw new Error('The selected cover image must be inside the manga series folder.');
        if (!COVER_EXT_PATTERN.test(resolved)) throw new Error('The selected file is not a supported cover image.');
        const stat = await fs.stat(resolved).catch(() => null);
        if (!stat?.isFile()) throw new Error(`Selected cover image was not found: ${resolved}`);
        return resolved;
    }
    const candidates = await listSeriesCoverCandidates(seriesPath);
    return candidates.find(item => item.rank < 99)?.path || null;
}

function getCoverRule(series) {
    return db.prepare('SELECT * FROM series_cover_rules WHERE lower(target_series)=lower(?)').get(String(series || '').trim()) || null;
}

function getChapterCoverDesign(series) {
    const row = db.prepare('SELECT * FROM series_chapter_cover_designs WHERE lower(target_series)=lower(?)').get(String(series || '').trim());
    if (!row) return null;
    return {
        ...chapterCoverGenerator.normalizeDesign({
            position: row.position, template: row.template, fontSize: row.font_size,
            textColor: row.text_color, outlineColor: row.outline_color, outlineWidth: row.outline_width,
            panelEnabled: Boolean(row.panel_enabled), panelColor: row.panel_color, panelOpacity: row.panel_opacity
        }),
        series: row.target_series, enabled: Boolean(row.enabled), sourcePath: row.source_path || '', updatedAt: row.updated_at || null
    };
}

function chapterDesignHash(sourceHash, design, chapter, series) {
    return crypto.createHash('sha256').update(JSON.stringify({
        sourceHash, series, design: chapterCoverGenerator.normalizeDesign(design), chapterKey: chapter.key,
        chapterLabel: chapter.label, outputFormat: 'webp-lossless-v1'
    })).digest('hex');
}

function coverRecoveryBeforeRewrite(archivePath, series) {
    let recoveryId = null;
    return {
        async beforeRewrite() {

            if (getSetting('coverRecoverySnapshots', 'false') !== 'true') return;

            if (incomingChapterContext.getStore()?.isIncomingImport) return;
            const backup = await createRecoverySnapshotForPath(archivePath, series, 'chapter-cover');
            recoveryId = backup.id;
        },
        get recoveryId() { return recoveryId; }
    };
}

async function applyChapterCoverDesignToFile(archivePath, series, designOverride = null) {
    const { destRoot } = getRoots();
    const resolvedArchive = path.resolve(archivePath);
    const seriesPath = path.resolve(destRoot || '', series);
    const parent = path.dirname(resolvedArchive);
    if (!destRoot || !isWithin(seriesPath, resolvedArchive)
        || (!samePath(parent, seriesPath) && !samePath(parent, path.join(seriesPath, 'Specials')))
        || path.extname(resolvedArchive).toLowerCase() !== '.cbz') {
        return { changed: false, skipped: true, reason: 'outside_library' };
    }
    const design = designOverride || getChapterCoverDesign(series);
    if (!design?.enabled) return { changed: false, skipped: true, reason: 'design_disabled' };
    const chapter = parseSeriesChapter(path.basename(resolvedArchive), series);
    if (!chapter) return { changed: false, skipped: true, reason: 'unparsed_chapter' };
    const coverPath = await resolveSeriesCoverPath(seriesPath, design.sourcePath || '');
    if (!coverPath) throw new Error(`No cover image found in ${seriesPath}. Add a recognized cover or choose an image from the series folder.`);
    const sourceData = await fs.readFile(coverPath);
    const sourceHash = crypto.createHash('sha256').update(sourceData).digest('hex');
    const designHash = chapterDesignHash(sourceHash, design, chapter, series);
    const before = await fs.stat(resolvedArchive);
    const applied = db.prepare('SELECT design_hash, source_hash, archive_size, archive_mtime FROM chapter_cover_insertions WHERE archive_path=?').get(resolvedArchive);
    if (applied && applied.design_hash === designHash && applied.source_hash === sourceHash
        && Number(applied.archive_size) === before.size && Number(applied.archive_mtime) === Math.floor(before.mtimeMs)) {
        return { changed: false, skipped: true, reason: 'already_current' };
    }
    const buffer = await chapterCoverGenerator.generateChapterCoverBuffer(coverPath, chapter, series, design);
    const coverRecovery = coverRecoveryBeforeRewrite(resolvedArchive, series);
    const result = await zip.setManagedFirstImageBufferInPlace(resolvedArchive, buffer, '.webp', coverRecovery);
    const after = await fs.stat(resolvedArchive);
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO chapter_cover_insertions (archive_path, series, source_path, source_hash, design_hash, chapter_key, archive_size, archive_mtime, applied_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(archive_path) DO UPDATE SET series=excluded.series, source_path=excluded.source_path,
            source_hash=excluded.source_hash, design_hash=excluded.design_hash, chapter_key=excluded.chapter_key,
            archive_size=excluded.archive_size, archive_mtime=excluded.archive_mtime, applied_at=excluded.applied_at`)
        .run(resolvedArchive, series, coverPath, sourceHash, designHash, chapter.key, after.size, Math.floor(after.mtimeMs), now);
    db.prepare('DELETE FROM cover_insertions WHERE archive_path=?').run(resolvedArchive);
    if (result.changed) {
        log(`[CHAPTER COVER GENERATED] ${path.basename(resolvedArchive)} · ${series} · ${chapter.label}`);
        recordHistory({ category: 'cover', action: 'chapter_cover_generated', origin: 'system', series,
            filePath: resolvedArchive, recoveryId: coverRecovery.recoveryId,
            summary: `Generated chapter cover for ${path.basename(resolvedArchive)}.` });
    }
    return { ...result, coverPath, chapterLabel: chapter.label, recoveryId: coverRecovery.recoveryId };
}

function normalizeKavitaBaseUrl(input) {
    const raw = String(input || '').trim();
    if (!raw) throw new Error('Enter the base URL for your Kavita server.');
    let parsed;
    try { parsed = new URL(raw); }
    catch (_) { throw new Error('Enter a valid Kavita URL, for example http://localhost:5000.'); }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
        throw new Error('Kavita URL must use HTTP or HTTPS and cannot contain credentials, query parameters, or a fragment.');
    }
    let pathname = parsed.pathname.replace(/\/+$/g, '');

    pathname = pathname.replace(/\/api$/i, '');
    return `${parsed.origin}${pathname}`.replace(/\/+$/g, '');
}

function getKavitaConnectionConfig() {
    return {
        baseUrl: String(getSetting('kavitaBaseUrl', '') || '').trim(),
        apiKey: String(getSetting('kavitaApiKey', '') || '').trim()
    };
}

function kavitaLibraryFingerprint(config=getKavitaConnectionConfig()) {
    if(!config.baseUrl || !config.apiKey)return '';
    return crypto.createHash('sha256').update(config.baseUrl.replace(/\/+$/g,'')+'\0'+config.apiKey).digest('hex');
}
function libraryKavitaMatchingEnabled(){ return getSetting('kavitaLibraryMatchingEnabled','true') !== 'false'; }
function getSavedLibraryKavitaMatch(series) {
    const fingerprint=kavitaLibraryFingerprint();
    if(!fingerprint)return null;
    return db.prepare('SELECT * FROM library_kavita_matches WHERE target_series=? AND server_fingerprint=?')
        .get(String(series||'').trim(),fingerprint)||null;
}
async function fetchKavitaLibraryTypes() {
    let failure;

    for (const endpoint of ['/api/Library/user-libraries', '/api/Library/libraries']) {
        try {
            const response=await kavitaApiRequest(endpoint);
            const rows=Array.isArray(response)?response:Array.isArray(response?.libraries)?response.libraries:null;
            if(!rows)throw new Error('Kavita did not return a library list.');
            const types=new Map();
            for(const library of rows){
                const id=Number(library?.id),type=normalizeKavitaLibraryType(library?.type);
                if(Number.isSafeInteger(id)&&id>0&&type!==null)types.set(id,{type,name:String(library.name||'')});
            }
            return types;
        }catch(error){failure=error;}
    }
    throw new Error('Could not read Kavita library types: '+(failure?.message||'Unknown error'));
}
async function resolveKavitaLibraryType(libraryId,knownTypes) {
    const id=Number(libraryId);
    if(!Number.isSafeInteger(id)||id<=0)return null;
    if(knownTypes?.has(id))return knownTypes.get(id).type;

    try {
        const result=await kavitaApiRequest(`/api/Library/type?libraryId=${encodeURIComponent(id)}`);
        return normalizeKavitaLibraryType(result?.type??result);
    }catch(_){return null;}
}
function saveLibraryKavitaMatch(series, remote, source, status, expectedFingerprint=kavitaLibraryFingerprint()) {
    const fingerprint=kavitaLibraryFingerprint();
    if(!fingerprint)throw new Error('Configure Kavita in Settings before matching manga folders.');
    if(fingerprint!==expectedFingerprint)throw new Error('Kavita connection changed during lookup; match not saved.');
    const name=String(series||'').trim(),date=new Date().toISOString();
    db.prepare(`INSERT INTO library_kavita_matches
        (target_series,server_fingerprint,kavita_series_id,kavita_series_name,kavita_library_id,kavita_library_name,kavita_library_type,match_source,status,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(target_series) DO UPDATE SET server_fingerprint=excluded.server_fingerprint,
        kavita_series_id=excluded.kavita_series_id,kavita_series_name=excluded.kavita_series_name,
        kavita_library_id=excluded.kavita_library_id,kavita_library_name=excluded.kavita_library_name,
        kavita_library_type=excluded.kavita_library_type,match_source=excluded.match_source,status=excluded.status,updated_at=excluded.updated_at`)
        .run(name,fingerprint,Number(remote?.id||0),String(remote?.name||''),Number(remote?.libraryId||0),
            String(remote?.libraryName||''),normalizeKavitaLibraryType(remote?.libraryType)??-1,source,status,date);
}
async function assertLocalLibrarySeries(series) {
    const validation=validateSeriesName(series);
    if(!validation.valid || !isLibrarySeriesFolderName(validation.value))throw new Error('Choose an existing manga folder.');
    const root=await listLibrarySeries();
    const found=root.series.find(item=>item.series.toLocaleLowerCase()===validation.value.toLocaleLowerCase());
    if(!found)throw new Error('The selected manga folder is no longer in the library.');
    return found.series;
}
async function fetchLibraryKavitaSeries(id, knownLibraryTypes=null) {
    const value=Number(id);
    if(!Number.isSafeInteger(value)||value<=0)throw new Error('Choose a valid Kavita series ID.');
    const actual=await kavitaApiRequest(`/api/Series/${encodeURIComponent(value)}`);
    if(Number(actual?.id)!==value || !Number.isSafeInteger(Number(actual?.libraryId)) || Number(actual.libraryId)<=0)
        throw new Error('Kavita did not return a valid series and library for that ID.');
    const libraryId=Number(actual.libraryId);
    const libraryType=await resolveKavitaLibraryType(libraryId,knownLibraryTypes);
    return {id:value,name:String(actual.name||actual.originalName||'Kavita series '+value),
        originalName:String(actual.originalName||''),localizedName:String(actual.localizedName||''),
        libraryId,libraryName:String(actual.libraryName||knownLibraryTypes?.get(libraryId)?.name||''),libraryType,
        folderPath:String(actual.folderPath||''),lowestFolderPath:String(actual.lowestFolderPath||'')};
}
function localKavitaFolderPath(localName) {
    if(typeof getRoots!=='function')return '';
    const root=String(getRoots()?.destRoot||'').trim();
    if(!root)return '';
    const folder=path.resolve(root,String(localName||''));
    return isWithin(root,folder)&&!samePath(root,folder)?folder:'';
}

async function fetchKavitaSeriesPathCatalog() {
    const series=new Map();let completed=false;
    for(let page=1;page<=80;page++){
        const list=await kavitaApiRequest(`/api/Series/all-v2?PageNumber=${page}&PageSize=100`,{
            method:'POST',json:{id:0,name:null,statements:[],combination:1,sortOptions:{sortField:0,isAscending:true},entityType:0,limitTo:0}
        });
        const rows=Array.isArray(list)?list:Array.isArray(list?.data)?list.data:Array.isArray(list?.items)?list.items:null;
        if(!rows)throw new Error('Kavita did not return a usable series catalog.');
        let added=0;
        for(const row of rows){
            const id=Number(row?.id??row?.seriesId);
            if(!Number.isSafeInteger(id)||id<=0)continue;
            if(!series.has(id)){series.set(id,row);added++;}
        }
        if(!rows.length){completed=true;break;}

        if(!added)break;
    }
    return completed?[...series.values()]:[];
}
async function findPathCandidates(localName, candidates=[], catalogCache=null) {
    const folder=localKavitaFolderPath(localName);
    if(!normalizedAbsoluteLibraryPath(folder))return candidates;
    const combined=new Map(candidates.map(row=>[Number(row.id??row.seriesId),row]));

    try{
        if(catalogCache){
            if(!catalogCache.promise)catalogCache.promise=fetchKavitaSeriesPathCatalog().catch(()=>[]);
        }
        const rows=await (catalogCache?catalogCache.promise:fetchKavitaSeriesPathCatalog());
        for(const row of rows){
            if(kavitaSeriesPathMatches(folder,row))combined.set(Number(row.id??row.seriesId),row);
        }
    }catch(_){ }
    return [...combined.values()];
}

async function findVerifiedVisualLibraryMatch(localName, candidates, libraryTypes, prefetched=null) {
    const folder=localKavitaFolderPath(localName);
    const strict=findExactKavitaSeriesMatch(localName,candidates).matches;
    const relaxed=strict.length?[]:findRelaxedKavitaSeriesMatches(localName,candidates);
    const ids=new Set([...strict,...relaxed].map(row=>Number(row.id??row.seriesId)));
    for(const row of candidates){
        if(kavitaSeriesPathMatches(folder,row))ids.add(Number(row.id??row.seriesId));
    }
    const compatible=[],incompatible=[],unverified=[],conflictingPaths=[],matches=[];
    for(const id of ids){
        const candidate=candidates.find(row=>Number(row.id??row.seriesId)===id);
        if(!candidate)continue;
        try {
            const actual=prefetched?.get(id)||await fetchLibraryKavitaSeries(id,libraryTypes);
            const strictMatch=Boolean(findExactKavitaSeriesMatch(localName,[actual]).match);
            const relaxedMatch=Boolean(findRelaxedKavitaSeriesMatches(localName,[actual]).length);
            const pathMatch=kavitaSeriesPathMatches(folder,actual);
            if(kavitaSeriesPathConflicts(typeof getRoots==='function'?getRoots()?.destRoot:'',folder,actual)){
                conflictingPaths.push(actual);continue;
            }
            if(!strictMatch&&!relaxedMatch&&!pathMatch){unverified.push(candidate);continue;}
            if(actual.libraryType===null){unverified.push(actual);continue;}
            if(!isVisualKavitaLibraryType(actual.libraryType)){incompatible.push(actual);continue;}
            const evidence={...actual,pathMatch,strictMatch,relaxedMatch};
            compatible.push(evidence);matches.push(evidence);
        }catch(_){unverified.push(candidate);}
    }
    const byPath=matches.filter(row=>row.pathMatch);
    const byExact=matches.filter(row=>row.strictMatch);
    const byRelaxed=matches.filter(row=>row.relaxedMatch);

    let chosen=null;
    if(byPath.length===1)chosen=byPath[0];
    else if(!byPath.length&&byExact.length===1)chosen=byExact[0];
    else if(!byPath.length&&!byExact.length&&byRelaxed.length===1
        &&!bracketedEditionQualifier(localName))chosen=byRelaxed[0];

    const ambiguous=(candidates.length>=100)||byPath.length>1||
        (!byPath.length&&(byExact.length>1||(!byExact.length&&byRelaxed.length>1)))||
        unverified.length>0||(!byPath.length&&conflictingPaths.length>0)||
        (!byPath.length&&!byExact.length&&byRelaxed.length===1&&bracketedEditionQualifier(localName));
    return {match:!ambiguous?chosen:null,ambiguous,compatible,incompatible,unverified,conflictingPaths,
        status:ambiguous?'ambiguous':incompatible.length&&!compatible.length?'other-type':'unmatched'};
}
async function listLibraryKavitaMatches() {
    const listing=await listLibrarySeries();
    const configured=Boolean(kavitaLibraryFingerprint());
    const enabled=libraryKavitaMatchingEnabled();
    const fingerprint=kavitaLibraryFingerprint();
    const stored=enabled&&configured?db.prepare('SELECT * FROM library_kavita_matches WHERE server_fingerprint=?').all(fingerprint):[];
    const lookup=new Map(stored.map(row=>[row.target_series.toLocaleLowerCase(),row]));
    const groups=new Map();
    for(const row of stored){
        if(row.kavita_series_id<=0 || !listing.series.some(item=>item.series.toLocaleLowerCase()===row.target_series.toLocaleLowerCase()))continue;
        const group=groups.get(row.kavita_series_id)||[];group.push(row.target_series);
        groups.set(row.kavita_series_id,group);
    }
    const rows=listing.series.map(item=>{
        const match=lookup.get(item.series.toLocaleLowerCase());
        return {series:item.series,seriesId:match?.kavita_series_id||0,
            name:match?.kavita_series_name||'',libraryId:match?.kavita_library_id||0,
            libraryName:match?.kavita_library_name||'',
            libraryType:normalizeKavitaLibraryType(match?.kavita_library_type),
            libraryTypeName:kavitaLibraryTypeLabel(match?.kavita_library_type),status:match?.status||'unchecked',
            source:match?.match_source||'',sharedWith:match?.kavita_series_id>0?
                (groups.get(match.kavita_series_id)||[]).filter(name=>name.toLocaleLowerCase()!==item.series.toLocaleLowerCase()):[]};
    });
    return {configured,enabled,rows,job:libraryKavitaJob?{...libraryKavitaJob}:null};
}
async function findLibraryKavitaMatch(series,query='') {
    const name=await assertLocalLibrarySeries(series);
    if(!libraryKavitaMatchingEnabled())throw new Error('Library matching is disabled in Settings.');
    const term=String(query||name).trim();
    let candidates=await searchKavitaSeries(term);
    let libraryTypes;
    try{libraryTypes=await fetchKavitaLibraryTypes();}
    catch(_){libraryTypes=new Map();}
    const preliminary=await findVerifiedVisualLibraryMatch(name,candidates,libraryTypes);
    if(!preliminary.match&&localKavitaFolderPath(name))
        candidates=await findPathCandidates(name,candidates);

    const exact=findExactKavitaSeriesMatch(name,candidates);
    const verified=new Map();
    const plausible=[...exact.matches,...findRelaxedKavitaSeriesMatches(name,candidates),...candidates.filter(row=>kavitaSeriesPathMatches(localKavitaFolderPath(name),row))];
    for(const row of plausible){
        try{verified.set(row.id,await fetchLibraryKavitaSeries(row.id,libraryTypes));}catch(_){}
    }
    const enriched=candidates.map(row=>{
        const actual=verified.get(row.id),libraryId=Number(actual?.libraryId||row.libraryId||0);
        const libraryType=actual?.libraryType??libraryTypes.get(libraryId)?.type??normalizeKavitaLibraryType(row.libraryType);
        return {...row,libraryId,libraryName:actual?.libraryName||row.libraryName||libraryTypes.get(libraryId)?.name||'',
            libraryType,libraryTypeName:kavitaLibraryTypeLabel(libraryType)};
    });
    const verifiedMatch=await findVerifiedVisualLibraryMatch(name,candidates,libraryTypes,verified);
    return {series:name,candidates:enriched,suggestedId:verifiedMatch.match?.id||0,ambiguous:verifiedMatch.ambiguous};
}
async function setLibraryKavitaMatch(series,seriesId){
    const fingerprint=kavitaLibraryFingerprint();
    const name=await assertLocalLibrarySeries(series);
    if(!libraryKavitaMatchingEnabled())throw new Error('Library matching is disabled in Settings.');
    const types=await fetchKavitaLibraryTypes().catch(()=>null);
    const remote=await fetchLibraryKavitaSeries(seriesId,types);
    saveLibraryKavitaMatch(name,remote,'manual','matched',fingerprint);
    const results=await listLibraryKavitaMatches();
    return results.rows.find(row=>row.series.toLocaleLowerCase()===name.toLocaleLowerCase());
}
async function clearLibraryKavitaMatch(series){
    const name=await assertLocalLibrarySeries(series);
    const fingerprint=kavitaLibraryFingerprint();
    if(!fingerprint)throw new Error('Configure Kavita in Settings.');
    db.prepare('DELETE FROM library_kavita_matches WHERE target_series=? AND server_fingerprint=?').run(name,fingerprint);
    return {success:true};
}
let libraryKavitaJob=null;
function libraryKavitaJobStatus(){return libraryKavitaJob?{...libraryKavitaJob}:null;}
function startLibraryKavitaMatchScan(){
    if(!libraryKavitaMatchingEnabled())throw new Error('Library matching is disabled in Settings.');
    if(!kavitaLibraryFingerprint())throw new Error('Configure Kavita in Settings first.');
    if(libraryKavitaJob?.status==='running')return {job:libraryKavitaJobStatus(),alreadyRunning:true};
    const connection=kavitaLibraryFingerprint();
    const job={id:crypto.randomUUID(),status:'running',total:0,checked:0,matched:0,unmatched:0,
        ambiguous:0,errors:0,startedAt:new Date().toISOString(),finishedAt:null};
    libraryKavitaJob=job;
    (async()=>{
        try{
            const listing=await listLibrarySeries();job.total=listing.series.length;
            const libraryTypes=await fetchKavitaLibraryTypes().catch(()=>new Map());
            const pathCatalogCache={promise:null};
            for(const folder of listing.series){
                if(libraryKavitaJob!==job||!libraryKavitaMatchingEnabled()||kavitaLibraryFingerprint()!==connection){job.status='stopped';break;}
                const name=folder.series;
                try{
                    const saved=getSavedLibraryKavitaMatch(name);
                    if(saved?.match_source==='manual'&&saved.kavita_series_id>0){
                        const actual=await fetchLibraryKavitaSeries(saved.kavita_series_id,libraryTypes);
                        saveLibraryKavitaMatch(name,actual,'manual','matched',connection);job.matched++;
                    }else{
                        let candidates=await searchKavitaSeries(name);
                        let proposed=await findVerifiedVisualLibraryMatch(name,candidates,libraryTypes);
                        if(!proposed.match){
                            candidates=await findPathCandidates(name,candidates,pathCatalogCache);
                            proposed=await findVerifiedVisualLibraryMatch(name,candidates,libraryTypes);
                        }
                        if(proposed.match){
                            saveLibraryKavitaMatch(name,proposed.match,'automatic','matched',connection);job.matched++;
                        }else{
                            saveLibraryKavitaMatch(name,null,'automatic',proposed.status,connection);
                            job[proposed.ambiguous?'ambiguous':'unmatched']++;
                        }
                    }
                }catch(error){
                    job.errors++;
                    log(`[KAVITA MATCH] Could not match ${name}: ${error.message}`,'WARN');

                }
                job.checked++;
            }
            if(job.status==='running')job.status='completed';
        }catch(error){job.status='failed';job.error=error.message;}
        job.finishedAt=new Date().toISOString();
    })().catch(error=>{job.status='failed';job.error=error.message;job.finishedAt=new Date().toISOString();});
    return {job:libraryKavitaJobStatus(),alreadyRunning:false};
}
function getKavitaConnectionStatus() {
    const config = getKavitaConnectionConfig();
    return { baseUrl: config.baseUrl, hasApiKey: Boolean(config.apiKey), configured: Boolean(config.baseUrl && config.apiKey) };
}

let kavitaImageCompatibilityLogged = false;
async function kavitaApiRequest(route, { config = getKavitaConnectionConfig(), image = false, method = 'GET', json = undefined } = {}) {
    if (!config.baseUrl || !config.apiKey) throw new Error('Configure and test your Kavita URL and API key first.');
    const target = new URL(`${config.baseUrl}${route.startsWith('/') ? route : `/${route}`}`);
    const headers = { 'x-api-key': config.apiKey, accept: image ? 'image/*' : 'application/json' };
    if(json!==undefined)headers['content-type']='application/json';

    const sendRequest = async requestUrl => {
        try {
            return await fetch(requestUrl, {
                method, headers, ...(json===undefined?{}:{body:JSON.stringify(json)}), redirect: 'error',
                signal: AbortSignal.timeout(25000)
            });
        } catch (error) {
            throw new Error(`Could not reach Kavita at ${config.baseUrl}: ${error.message}`);
        }
    };

    let response = await sendRequest(target);
    let errorDetail = '';
    if (!response.ok) errorDetail = (await response.text().catch(() => '')).slice(0, 1000);

    const legacyImageApiKeyRequired = image && response.status === 400
        && /"apiKey"\s*:\s*\[\s*"The apiKey field is required\."\s*\]/i.test(errorDetail);
    if (legacyImageApiKeyRequired) {
        const legacyTarget = new URL(target);
        legacyTarget.searchParams.set('apiKey', config.apiKey);
        if (!kavitaImageCompatibilityLogged) {
            log('[KAVITA] Cover request used compatibility handling for an older Kavita version.');
            kavitaImageCompatibilityLogged = true;
        }
        response = await sendRequest(legacyTarget);
        errorDetail = '';
        if (!response.ok) errorDetail = (await response.text().catch(() => '')).slice(0, 300);
    }

    if (!response.ok) {
        const detail = errorDetail ? `: ${errorDetail.slice(0, 300)}` : '';
        throw new Error(`Kavita returned HTTP ${response.status}${detail}`);
    }
    if (image) {
        const contentType = String(response.headers.get('content-type') || '').toLowerCase();
        if (!contentType.startsWith('image/')) throw new Error(`Kavita returned ${contentType || 'an unknown content type'} instead of a cover image.`);
        const length = Number(response.headers.get('content-length') || 0);
        if (length > 32 * 1024 * 1024) throw new Error('Kavita cover image exceeds the 32 MiB download limit.');
        const buffer = Buffer.from(await response.arrayBuffer());
        if (!buffer.length || buffer.length > 32 * 1024 * 1024) throw new Error('Kavita returned an empty or oversized cover image.');
        return buffer;
    }
    const text = await response.text();
    try { return text ? JSON.parse(text) : null; }
    catch (_) { throw new Error('Kavita returned an invalid JSON response.'); }
}

async function saveKavitaConnection({ baseUrl, apiKey } = {}) {
    const normalizedUrl = normalizeKavitaBaseUrl(baseUrl);
    const previous = getKavitaConnectionConfig();
    const normalizedKey = String(apiKey || '').trim() || previous.apiKey;
    if (!normalizedKey) throw new Error('Enter your Kavita API key.');
    const candidate = { baseUrl: normalizedUrl, apiKey: normalizedKey };

    await kavitaApiRequest(`/api/Search/search?queryString=${encodeURIComponent('PanelKeeper connection check')}&includeChapterAndFiles=false`, { config: candidate });
    const save = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
    const transaction = db.transaction(() => {
        save.run('kavitaBaseUrl', normalizedUrl);
        save.run('kavitaApiKey', normalizedKey);
    });
    transaction();
    log(`Kavita connection verified and saved: ${normalizedUrl}. API key is stored server-side and is not returned to the browser.`);
    return getKavitaConnectionStatus();
}

async function searchKavitaSeries(query) {
    const terms=kavitaSeriesSearchTerms(query);
    if(!terms.length)throw new Error('Enter at least two characters to search Kavita.');
    const results=new Map();let firstError=null,successful=false;
    for(const term of terms){
        try{
            const data=await kavitaApiRequest(`/api/Search/search?queryString=${encodeURIComponent(term)}&includeChapterAndFiles=false`);
            successful=true;
            for(const item of Array.isArray(data?.series)?data.series:[]){
                const id=Number(item.seriesId??item.id);
                if(!Number.isSafeInteger(id)||id<=0||results.has(id))continue;
                results.set(id,{
                    id,name:String(item.name||item.originalName||item.localizedName||`Kavita series ${id}`),
                    originalName:String(item.originalName||''),localizedName:String(item.localizedName||''),
                    libraryName:String(item.libraryName||''),libraryId:Number(item.libraryId||0),
                    libraryType:normalizeKavitaLibraryType(item.libraryType),
                    folderPath:String(item.folderPath||''),lowestFolderPath:String(item.lowestFolderPath||''),
                    volumeCount:Number(item.volumeCount||0),chapterCount:Number(item.chapterCount||0)
                });
            }
        }catch(error){if(!firstError)firstError=error;}
    }
    if(!successful&&firstError)throw firstError;
    return [...results.values()].slice(0,100);
}

async function findVisualLibraryKavitaSeriesMatch(series) {
    const localName=String(series||'').trim();
    let candidates=await searchKavitaSeries(localName);

    const types=await fetchKavitaLibraryTypes().catch(()=>new Map());
    let verified=await findVerifiedVisualLibraryMatch(localName,candidates,types);
    if(!verified.match&&localKavitaFolderPath(localName)){
        candidates=await findPathCandidates(localName,candidates);
        verified=await findVerifiedVisualLibraryMatch(localName,candidates,types);
    }
    return verified;
}

async function findKavitaSeriesMatch(series) {
    const localName = String(series || '').trim();
    if (localName.length < 2) throw new Error('Select a manga with a title containing at least two characters.');

    const linked = libraryKavitaMatchingEnabled() ? getSavedLibraryKavitaMatch(localName) : null;
    if (linked?.status === 'matched' && Number(linked.kavita_series_id) > 0) {
        try {
            const actual = await fetchLibraryKavitaSeries(Number(linked.kavita_series_id));
            if (isVisualKavitaLibraryType(actual.libraryType) || linked.match_source === 'manual') {
                return { match: actual, ambiguous: false, exactMatches: [actual], suggestions: [actual] };
            }
        } catch (_) {

        }
    }

    let rows = await searchKavitaSeries(localName);
    const exact = findExactKavitaSeriesMatch(localName, rows);
    const types = await fetchKavitaLibraryTypes().catch(() => new Map());
    let verified = await findVerifiedVisualLibraryMatch(localName, rows, types);
    if(!verified.match&&localKavitaFolderPath(localName)){
        rows=await findPathCandidates(localName,rows);
        verified=await findVerifiedVisualLibraryMatch(localName,rows,types);
    }
    return {
        match: verified.match,
        ambiguous: verified.ambiguous,
        exactMatches: exact.matches,
        suggestions: rows.slice(0, 12)
    };
}

function getSeriesKavitaCoverSource(series) {
    const row = db.prepare('SELECT * FROM series_kavita_cover_sources WHERE lower(target_series)=lower(?)').get(String(series || '').trim());
    if (!row) return null;
    return {
        series: row.target_series,
        enabled: Boolean(row.enabled),
        autoCoverEnabled: Boolean(row.auto_cover_enabled),
        kavitaSeriesId: Number(row.kavita_series_id || 0),
        kavitaSeriesName: String(row.kavita_series_name || ''),
        updatedAt: row.updated_at || null,
        lastJobId: row.last_job_id || ''
    };
}

async function getKavitaCoverSettings(series) {
    const target = validateSeriesName(series);
    if (!target.valid) throw new Error(target.message);
    const { destRoot } = getRoots();
    const seriesPath = path.resolve(destRoot || '', target.value);
    const source = getSeriesKavitaCoverSource(target.value);
    const coverPath = getKavitaSeriesCoverPath(seriesPath);
    const coverFileAvailable = Boolean(destRoot && isWithin(destRoot, seriesPath)
        && await fs.pathExists(coverPath).catch(() => false));
    return {
        connection: getKavitaConnectionStatus(),
        source,
        autoCoverEnabled: Boolean(source?.autoCoverEnabled),
        coverFileName: coverFileAvailable ? path.basename(coverPath) : KAVITA_SERIES_COVER_FILENAME,
        coverFileAvailable,
        coverPath: coverFileAvailable ? coverPath : ''
    };
}

async function fetchKavitaSeriesCoverImage(kavitaSeriesId) {
    const id = Number(kavitaSeriesId);
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Choose a valid Kavita series first.');
    const downloaded = await kavitaApiRequest(`/api/Image/series-cover?seriesId=${encodeURIComponent(id)}`, { image: true });
    return sharp(downloaded, { failOn: 'error', limitInputPixels: 80000000 })
        .rotate().webp({ lossless: true, effort: 6 }).toBuffer();
}

async function getKavitaSeriesCoverPreview(kavitaSeriesId) {
    return fetchKavitaSeriesCoverImage(kavitaSeriesId);
}

async function saveKavitaSeriesCoverSource(series, enabled, kavitaSeriesId = null, kavitaSeriesName = '') {
    const target = validateSeriesName(series);
    if (!target.valid) throw new Error(target.message);
    const { destRoot } = getRoots();
    if (!destRoot || !(await fs.pathExists(destRoot))) throw new Error('The configured manga library is not accessible. Check Settings → Test Paths.');
    const rootPath = await fs.realpath(destRoot);
    const requestedSeriesPath = path.resolve(rootPath, target.value);
    if (!isWithin(rootPath, requestedSeriesPath) || path.dirname(requestedSeriesPath) !== rootPath) throw new Error('Invalid manga folder.');
    const seriesPath = await fs.realpath(requestedSeriesPath).catch(() => null);
    if (!seriesPath || !isWithin(rootPath, seriesPath) || path.dirname(seriesPath) !== rootPath) throw new Error('The selected manga folder is not accessible inside the configured library.');
    const stat = await fs.stat(seriesPath);
    if (!stat.isDirectory()) throw new Error('The selected manga library path is not a folder.');

    const previous = getSeriesKavitaCoverSource(target.value);
    const resolvedId = Number(kavitaSeriesId || previous?.kavitaSeriesId || 0);
    const shouldEnable = enabled === true;
    const coverPath = path.join(seriesPath, KAVITA_SERIES_COVER_FILENAME);
    let imageHash = '';
    if (shouldEnable) {
        if (!Number.isSafeInteger(resolvedId) || resolvedId <= 0) throw new Error('Search Kavita and select the matching series first.');
        const config = getKavitaConnectionConfig();
        if (!config.baseUrl || !config.apiKey) throw new Error('Save and test the Kavita connection in Settings before fetching a manga cover.');
        const imageBuffer = await fetchKavitaSeriesCoverImage(resolvedId);
        imageHash = crypto.createHash('sha256').update(imageBuffer).digest('hex');
        const tempPath = `${coverPath}.${process.pid}.${crypto.randomBytes(5).toString('hex')}.tmp`;
        try {
            await fs.writeFile(tempPath, imageBuffer, { flag: 'wx', mode: 0o644 });
            await fs.move(tempPath, coverPath, { overwrite: true });
        } catch (error) {
            await fs.remove(tempPath).catch(() => {});
            throw new Error(`Kavita returned the manga cover, but PanelKeeper could not save it: ${error.message}`);
        }
    }

    if (shouldEnable) await finalizeKavitaCoverReplacement(seriesPath, target.value, coverPath);
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO series_kavita_cover_sources (target_series, enabled, kavita_series_id, kavita_series_name, last_job_id, updated_at)
        VALUES (?, ?, ?, ?, '', ?) ON CONFLICT(target_series) DO UPDATE SET enabled=excluded.enabled,
        kavita_series_id=excluded.kavita_series_id, kavita_series_name=excluded.kavita_series_name,
        last_job_id='', updated_at=excluded.updated_at`)
        .run(target.value, shouldEnable ? 1 : 0, resolvedId,
            String(kavitaSeriesName || previous?.kavitaSeriesName || '').trim().slice(0, 300), now);
    if (shouldEnable) log(`[KAVITA SERIES COVER] Downloaded Kavita main manga cover for ${target.value} from series ${resolvedId} (${imageHash.slice(0, 12)}).`);
    else log(`[KAVITA SERIES COVER] Disabled the automatic Kavita main-cover source for ${target.value}; the downloaded folder image was retained as a normal selectable cover.`);
    return {
        success: true,
        series: target.value,
        enabled: shouldEnable,
        kavitaSeriesId: resolvedId,
        kavitaSeriesName: String(kavitaSeriesName || previous?.kavitaSeriesName || '').trim().slice(0, 300),
        coverFileName: KAVITA_SERIES_COVER_FILENAME,
        coverFileAvailable: await fs.pathExists(coverPath),
        coverHash: imageHash,
        message: shouldEnable
            ? `Downloaded Kavita's main manga cover into ${target.value}/${KAVITA_SERIES_COVER_FILENAME}. No chapter archives were modified.`
            : 'Kavita automatic cover sourcing is disabled. The downloaded image remains in the manga folder and can still be selected manually.'
    };
}

async function downloadKavitaMainCover(series, kavitaSeriesId = null, kavitaSeriesName = '', overwriteExisting = false) {
    const target = validateSeriesName(series);
    if (!target.valid) throw new Error(target.message);
    const { destRoot } = getRoots();
    if (!destRoot || !(await fs.pathExists(destRoot))) throw new Error('The configured manga library is not accessible. Check Settings → Test Paths.');
    const rootPath = await fs.realpath(destRoot);
    const requestedSeriesPath = path.resolve(rootPath, target.value);
    if (!isWithin(rootPath, requestedSeriesPath) || path.dirname(requestedSeriesPath) !== rootPath) throw new Error('Invalid manga folder.');
    const seriesPath = await fs.realpath(requestedSeriesPath).catch(() => null);
    if (!seriesPath || !isWithin(rootPath, seriesPath) || path.dirname(seriesPath) !== rootPath) throw new Error('The selected manga folder is not accessible inside the configured library.');
    const stat = await fs.stat(seriesPath);
    if (!stat.isDirectory()) throw new Error('The selected manga library path is not a folder.');

    const previous = getSeriesKavitaCoverSource(target.value);
    const resolvedId = Number(kavitaSeriesId || previous?.kavitaSeriesId || 0);
    if (!Number.isSafeInteger(resolvedId) || resolvedId <= 0) throw new Error('Choose the matching Kavita manga first.');
    const config = getKavitaConnectionConfig();
    if (!config.baseUrl || !config.apiKey) throw new Error('Save and test the Kavita connection in Settings before downloading a manga cover.');

    const displayName = String(kavitaSeriesName || previous?.kavitaSeriesName || '').trim().slice(0, 300);
    const existingCoverPath = getKavitaSeriesCoverPath(seriesPath);
    const existingCoverAvailable = await fs.pathExists(existingCoverPath).catch(() => false);
    const rememberMatch = () => {
        const now = new Date().toISOString();
        db.prepare(`INSERT INTO series_kavita_cover_sources
            (target_series, enabled, auto_cover_enabled, kavita_series_id, kavita_series_name, last_job_id, updated_at)
            VALUES (?, 0, 0, ?, ?, '', ?)
            ON CONFLICT(target_series) DO UPDATE SET
                kavita_series_id=excluded.kavita_series_id,
                kavita_series_name=excluded.kavita_series_name,
                updated_at=excluded.updated_at`)
            .run(target.value, resolvedId, displayName, now);
    };

    if (existingCoverAvailable && overwriteExisting !== true) {
        rememberMatch();
        return {
            success: true,
            skippedExisting: true,
            series: target.value,
            kavitaSeriesId: resolvedId,
            kavitaSeriesName: displayName,
            coverFileName: path.basename(existingCoverPath),
            coverFileAvailable: true,
            coverPath: existingCoverPath,
            autoCoverEnabled: Boolean(previous?.autoCoverEnabled),
            sourceEnabled: Boolean(previous?.enabled),
            message: `A Kavita main cover already exists in ${target.value} (${path.basename(existingCoverPath)}). The existing image was kept. Review the live preview and check the overwrite option before downloading a replacement.`
        };
    }

    const imageBuffer = await fetchKavitaSeriesCoverImage(resolvedId);
    const imageHash = crypto.createHash('sha256').update(imageBuffer).digest('hex');
    const coverPath = path.join(seriesPath, KAVITA_SERIES_COVER_FILENAME);
    const tempPath = `${coverPath}.${process.pid}.${crypto.randomBytes(5).toString('hex')}.tmp`;
    try {
        await fs.writeFile(tempPath, imageBuffer, { flag: 'wx', mode: 0o644 });
        await fs.move(tempPath, coverPath, { overwrite: true });
    } catch (error) {
        await fs.remove(tempPath).catch(() => {});
        throw new Error(`Kavita returned the manga cover, but PanelKeeper could not save it: ${error.message}`);
    }

    const replacedLegacyPaths = await finalizeKavitaCoverReplacement(seriesPath, target.value, coverPath);
    rememberMatch();
    log(`[KAVITA COVER DOWNLOAD] ${existingCoverAvailable ? 'Replaced' : 'Saved'} standalone main manga cover for ${target.value} from Kavita series ${resolvedId} (${imageHash.slice(0, 12)}). Auto Cover and chapter archives were not changed.`);
    recordHistory({ category: 'cover', action: existingCoverAvailable ? 'cover_replaced' : 'cover_downloaded',
        origin: 'manual', series: target.value, filePath: coverPath,
        summary: `${existingCoverAvailable ? 'Replaced' : 'Downloaded'} the Kavita series cover as WebP.` });
    return {
        success: true,
        skippedExisting: false,
        series: target.value,
        kavitaSeriesId: resolvedId,
        kavitaSeriesName: displayName,
        coverFileName: KAVITA_SERIES_COVER_FILENAME,
        coverFileAvailable: true,
        coverPath,
        replacedLegacyPaths,
        autoCoverEnabled: Boolean(previous?.autoCoverEnabled),
        sourceEnabled: Boolean(previous?.enabled),
        coverHash: imageHash,
        message: `${existingCoverAvailable ? 'Replaced' : 'Downloaded'} Kavita's main manga cover as WebP in ${target.value}/${KAVITA_SERIES_COVER_FILENAME}. It is available for manual selection; no cover rule or chapter CBZ was changed.`
    };
}

function getKavitaAutoCoverDefaults() {
    let raw = {};
    try { raw = JSON.parse(getSetting('kavitaAutoCoverDesign', '{}')); } catch (_) {}
    return chapterCoverGenerator.normalizeKavitaAutoCoverDesign(raw);
}

function saveKavitaAutoCoverDefaults(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Enter a valid Auto Cover design.');
    const rawPosition = input.position;
    if (rawPosition != null && !chapterCoverGenerator.POSITIONS.has(String(rawPosition))) {
        throw new Error('Choose one of the available text positions.');
    }
    for (const [key, min, max] of [['fontSize', 2.5, 14], ['outlineWidth', 0, 10], ['panelOpacity', 0, .95]]) {
        if (input[key] != null && (typeof input[key] !== 'number' || !Number.isFinite(input[key]) || input[key] < min || input[key] > max)) {
            throw new Error(`Auto Cover ${key} is outside the allowed range.`);
        }
    }
    if (input.template != null && (typeof input.template !== 'string' || input.template.length > 120)) throw new Error('Invalid Auto Cover text template.');
    for (const key of ['textColor', 'outlineColor', 'panelColor']) {
        if (input[key] != null && !/^#[0-9a-f]{6}$/i.test(String(input[key]))) throw new Error('Choose valid Auto Cover colors.');
    }
    if (input.panelEnabled != null && typeof input.panelEnabled !== 'boolean') throw new Error('Invalid Auto Cover panel option.');
    const parsed = chapterCoverGenerator.normalizeKavitaAutoCoverDesign(input);
    const value = JSON.stringify({ template: parsed.template, position: parsed.position, fontSize: parsed.fontSize,
        textColor: parsed.textColor, outlineColor: parsed.outlineColor, outlineWidth: parsed.outlineWidth,
        panelEnabled: parsed.panelEnabled, panelColor: parsed.panelColor, panelOpacity: parsed.panelOpacity });
    const previous = getKavitaAutoCoverDefaults();
    const changed = ['template', 'position', 'fontSize', 'textColor', 'outlineColor', 'outlineWidth',
        'panelEnabled', 'panelColor', 'panelOpacity'].some(key => parsed[key] !== previous[key]);
    if (changed) db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
        .run('kavitaAutoCoverDesign', value);
    if (changed) {
        log('[KAVITA AUTO COVER] Updated the saved generated-cover defaults. Existing manga designs were not changed.');
        recordHistory({ category: 'settings', action: 'auto_cover_defaults_updated', origin: 'manual',
            summary: 'Updated Kavita Auto Cover generation defaults. Existing manga designs were left unchanged.' });
    }
    return { success: true, design: parsed, message: 'Auto Cover defaults saved. Manga with an existing enabled chapter-cover design retain that design unless you apply the defaults to them.' };
}

async function setKavitaAutoCover(series, enabled, forceRefresh = false, selectedKavitaSeriesId = null, selectedKavitaSeriesName = '') {
    const target = validateSeriesName(series);
    if (!target.valid) throw new Error(target.message);
    let linkedSource = getSeriesKavitaCoverSource(target.value);

    const { destRoot } = getRoots();
    if (!destRoot) throw new Error('The configured manga library is not available.');
    const seriesPath = path.resolve(destRoot, target.value);
    if (!isWithin(destRoot, seriesPath) || !fs.existsSync(seriesPath)) throw new Error('The selected manga folder is not accessible.');
    let kavitaCoverPath = getKavitaSeriesCoverPath(seriesPath);
    const now = new Date().toISOString();

    if (!enabled) {
        const currentDesign = getChapterCoverDesign(target.value) || {};
        const saved = saveChapterCoverDesign(target.value, false, '', currentDesign);
        db.prepare('UPDATE series_kavita_cover_sources SET auto_cover_enabled=0, updated_at=? WHERE lower(target_series)=lower(?)')
            .run(now, target.value);
        log(`[KAVITA AUTO COVER] Disabled automatic Kavita-generated chapter covers for ${target.value}. Existing generated images are queued for removal; any enabled static cover rule will be restored.`);
        return {
            success: true,
            enabled: false,
            series: target.value,
            coverPath: kavitaCoverPath,
            design: saved.design,
            job: saved.job,
            message: `Auto Cover disabled for ${target.value}. Existing generated chapter covers are queued for removal; the static cover rule will be restored if one is enabled.`
        };
    }

    let requestedId = Number(selectedKavitaSeriesId || linkedSource?.kavitaSeriesId || 0);
    let matchedName = '';
    if (!Number.isSafeInteger(requestedId) || requestedId <= 0) {
        const verified = await findKavitaSeriesMatch(target.value);
        requestedId = Number(verified.match?.id || 0);
        matchedName = String(verified.match?.name || '');
    }
    if (!Number.isSafeInteger(requestedId) || requestedId <= 0) {
        throw new Error('PanelKeeper could not identify the matching Kavita series automatically. Use the inline Kavita search to select the correct series.');
    }
    const requestedName = String(selectedKavitaSeriesName || linkedSource?.kavitaSeriesName || matchedName).trim().slice(0, 300);
    const linkChanged = Number(linkedSource?.kavitaSeriesId || 0) !== requestedId;
    const coverExists = await fs.pathExists(kavitaCoverPath);
    const needsFetch = Boolean(forceRefresh || linkChanged || !coverExists || path.extname(kavitaCoverPath).toLowerCase() !== '.webp');

    if (needsFetch) {
        await saveKavitaSeriesCoverSource(target.value, true, requestedId, requestedName);
        kavitaCoverPath = getKavitaSeriesCoverPath(seriesPath);
    } else {
        db.prepare(`UPDATE series_kavita_cover_sources SET enabled=1,
            kavita_series_name=CASE WHEN ? <> '' THEN ? ELSE kavita_series_name END, updated_at=?
            WHERE lower(target_series)=lower(?)`)
            .run(requestedName, requestedName, now, target.value);
    }

    linkedSource = getSeriesKavitaCoverSource(target.value);
    if (!linkedSource?.kavitaSeriesId || !(await fs.pathExists(kavitaCoverPath))) {
        throw new Error('Kavita main cover setup did not produce a usable manga cover image.');
    }

    const existingDesign = getChapterCoverDesign(target.value);
    const autoDesign = existingDesign?.enabled
        ? chapterCoverGenerator.normalizeDesign(existingDesign)
        : getKavitaAutoCoverDefaults();
    const saved = saveChapterCoverDesign(target.value, true, kavitaCoverPath, autoDesign);
    db.prepare('UPDATE series_kavita_cover_sources SET auto_cover_enabled=1, updated_at=? WHERE lower(target_series)=lower(?)')
        .run(new Date().toISOString(), target.value);
    log(`[KAVITA AUTO COVER] ${forceRefresh ? 'Refreshed' : 'Enabled'} for ${target.value}: ${path.basename(kavitaCoverPath)}, ${autoDesign.fontSize}% text, ${autoDesign.position}; ${saved.job?.total || 0} existing chapter(s) queued.`);
    return {
        success: true,
        enabled: true,
        series: target.value,
        kavitaSeriesId: requestedId,
        kavitaSeriesName: linkedSource.kavitaSeriesName,
        coverPath: kavitaCoverPath,
        coverFileName: path.basename(kavitaCoverPath),
        design: saved.design,
        job: saved.job,
        message: `${forceRefresh ? 'Kavita cover refreshed' : 'Kavita Auto Cover enabled'} for ${target.value}. The generator uses ${autoDesign.fontSize}% text at ${autoDesign.position.replace(/-/g, ' ')}. ${Number(saved.job?.total || 0).toLocaleString()} existing chapter(s) queued; future chapters will use the saved rule.`
    };
}

function saveCoverRulePreference(series, enabled, coverPath = '') {
    const target = validateSeriesName(series);
    if (!target.valid) throw new Error(target.message);
    const { destRoot } = getRoots();
    const seriesPath = path.resolve(destRoot || '', target.value);
    if (!destRoot || !isWithin(destRoot, seriesPath) || !fs.existsSync(seriesPath)) throw new Error('The selected manga folder is not accessible.');
    const selected = String(coverPath || '').trim();
    if (enabled) {
        if (selected) {
            const resolved = path.resolve(selected);
            if (!isWithin(seriesPath, resolved) || samePath(seriesPath, resolved) || !COVER_EXT_PATTERN.test(path.basename(resolved)) || !fs.existsSync(resolved)) {
                throw new Error('Select an available cover image from this manga folder.');
            }
        } else {
            const candidates = fs.readdirSync(seriesPath, { withFileTypes: true })
                .filter(entry => entry.isFile() && COVER_EXT_PATTERN.test(entry.name))
                .map(entry => ({ path: path.join(seriesPath, entry.name), name: entry.name, rank: coverCandidateRank(entry.name) }))
                .sort(compareCoverCandidates);
            if (!candidates.some(entry => entry.rank < 99)) {
                throw new Error('No automatic folder cover was found. Choose a cover image or add c-cover, cover, folder, or poster to this manga folder.');
            }
        }
    }
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO series_cover_rules (target_series, enabled, cover_path, last_job_id, updated_at)
        VALUES (?, ?, ?, '', ?) ON CONFLICT(target_series) DO UPDATE SET enabled=excluded.enabled,
        cover_path=excluded.cover_path, last_job_id='', updated_at=excluded.updated_at`)
        .run(target.value, enabled ? 1 : 0, selected, now);
    return { series: target.value, enabled: Boolean(enabled), coverPath: selected };
}

async function saveChapterCoverSettings(series, input = {}) {
    const target = validateSeriesName(series);
    if (!target.valid) throw new Error(target.message);
    const staticEnabled = input.staticEnabled === true;
    const autoCoverEnabled = input.autoCoverEnabled === true;
    const coverPath = String(input.coverPath || '').trim();
    const forceRefresh = input.refreshKavitaCover === true;
    const currentSource = getSeriesKavitaCoverSource(target.value);

    let match = null;
    if (autoCoverEnabled) {
        const requestedId = Number(input.kavitaSeriesId || currentSource?.kavitaSeriesId || 0);
        if (requestedId > 0) {
            match = {
                id: requestedId,
                name: String(input.kavitaSeriesName || currentSource?.kavitaSeriesName || '').trim()
            };
        } else {
            const result = await findKavitaSeriesMatch(target.value);
            if (!result.match) {
                const error = new Error(result.ambiguous
                    ? `More than one Kavita series exactly matches "${target.value}". Open the inline Kavita search and choose the correct library entry.`
                    : `No exact Kavita series match was found for "${target.value}". Open the inline Kavita search and choose its Kavita series.`);
                error.code = 'KAVITA_MATCH_REQUIRED';
                error.details = { ambiguous: result.ambiguous, suggestions: result.suggestions };
                throw error;
            }
            match = result.match;
        }
        const connection = getKavitaConnectionStatus();
        if (!connection.configured) throw new Error('Connect Kavita in Settings before enabling Auto Cover.');
    }

    const previousAutoEnabled = Boolean(currentSource?.autoCoverEnabled);
    let staticRule = null;
    let staticJob = null;
    let autoResult = null;

    if (autoCoverEnabled) {
        autoResult = await setKavitaAutoCover(target.value, true, forceRefresh, match?.id, match?.name || '');
        const fallbackCoverPath = coverPath || (staticEnabled ? autoResult.coverPath : '');
        staticRule = saveCoverRulePreference(target.value, staticEnabled, fallbackCoverPath);
    } else if (previousAutoEnabled) {
        const kavitaMainCoverPath = getKavitaSeriesCoverPath(path.resolve(getRoots().destRoot || '', target.value));
        const fallbackCoverPath = coverPath || (staticEnabled && fs.existsSync(kavitaMainCoverPath) ? kavitaMainCoverPath : '');
        staticRule = saveCoverRulePreference(target.value, staticEnabled, fallbackCoverPath);
        autoResult = await setKavitaAutoCover(target.value, false);
    } else {
        staticJob = startCoverUpdateJob(target.value, staticEnabled, coverPath);
        staticRule = { series: target.value, enabled: staticEnabled, coverPath };
    }

    return {
        success: true,
        series: target.value,
        staticRule,
        staticJob,
        autoCoverEnabled,
        autoCover: autoResult,
        message: autoCoverEnabled
            ? `Saved ${target.value}. Kavita Auto Cover is active${staticEnabled ? ' and the static cover rule is saved as a fallback' : ''}.`
            : previousAutoEnabled
                ? `Saved ${target.value}. Auto Cover is disabled and the ${staticEnabled ? 'static cover rule has been restored' : 'managed generated covers are being removed'}.`
                : `Saved ${target.value}. Static cover rule ${staticEnabled ? 'enabled' : 'disabled'}.`
    };
}

async function applyCoverRuleToFile(archivePath, series) {
    const { destRoot } = getRoots();
    if (!destRoot || !isWithin(destRoot, archivePath) || path.extname(archivePath).toLowerCase() !== '.cbz') {
        return { changed: false, skipped: true, reason: 'outside_library' };
    }
    const resolvedArchive = path.resolve(archivePath);
    const design = getChapterCoverDesign(series);
    if (design?.enabled) return applyChapterCoverDesignToFile(resolvedArchive, series, design);

    const rule = getCoverRule(series);
    if (!rule || !rule.enabled) {
        const generatedRecord = db.prepare('SELECT 1 FROM chapter_cover_insertions WHERE archive_path=?').get(resolvedArchive);
        const staticRecord = db.prepare('SELECT 1 FROM cover_insertions WHERE archive_path=?').get(resolvedArchive);
        if (!generatedRecord && !staticRecord && !rule) return { changed: false, skipped: true, reason: 'no_rule' };
        const coverRecovery = coverRecoveryBeforeRewrite(resolvedArchive, series);
        const result = await zip.removeManagedFirstImageInPlace(resolvedArchive, coverRecovery);
        db.prepare('DELETE FROM cover_insertions WHERE archive_path=?').run(resolvedArchive);
        db.prepare('DELETE FROM chapter_cover_insertions WHERE archive_path=?').run(resolvedArchive);
        if (result.changed) {
            log(`[COVER REMOVED] ${path.basename(resolvedArchive)} · ${series}`);
            recordHistory({ category: 'cover', action: 'chapter_cover_removed', origin: 'system', series,
                filePath: resolvedArchive, recoveryId: coverRecovery.recoveryId,
                summary: `Removed managed cover from ${path.basename(resolvedArchive)}.` });
        }
        return { ...result, skipped: !result.changed, recoveryId: coverRecovery.recoveryId };
    }
    const seriesPath = path.resolve(destRoot, series);
    const coverPath = await resolveSeriesCoverPath(seriesPath, rule.cover_path);
    if (!coverPath) throw new Error(`No cover image found in ${seriesPath}. Add c-cover, cover, folder, or poster image first.`);
    const coverRecovery = coverRecoveryBeforeRewrite(resolvedArchive, series);
    const result = await zip.setManagedFirstImageInPlace(resolvedArchive, coverPath, coverRecovery);
    const stat = await fs.stat(resolvedArchive);
    if (result.hash) {
        db.prepare(`INSERT INTO cover_insertions (archive_path, series, cover_path, cover_hash, archive_size, archive_mtime, applied_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(archive_path) DO UPDATE SET series=excluded.series, cover_path=excluded.cover_path,
                cover_hash=excluded.cover_hash, archive_size=excluded.archive_size, archive_mtime=excluded.archive_mtime, applied_at=excluded.applied_at`)
            .run(resolvedArchive, series, coverPath, result.hash, stat.size, Math.floor(stat.mtimeMs), new Date().toISOString());
    }
    db.prepare('DELETE FROM chapter_cover_insertions WHERE archive_path=?').run(resolvedArchive);
    if (result.changed) {
        log(`[COVER APPLIED] ${path.basename(resolvedArchive)} · ${series} · ${path.basename(coverPath)}`);
        recordHistory({ category: 'cover', action: 'chapter_cover_applied', origin: 'system', series,
            filePath: resolvedArchive, relatedPath: coverPath, recoveryId: coverRecovery.recoveryId,
            summary: `Applied selected cover to ${path.basename(resolvedArchive)}.` });
    }
    return { ...result, coverPath, recoveryId: coverRecovery.recoveryId };
}

function formatChapterCoverJob(row) {
    return {
        id: row.id, series: row.series, enabled: Boolean(row.enabled), status: row.status,
        total: row.total, done: row.done, applied: row.applied, skipped: row.skipped,
        errors: row.errors, createdAt: row.created_at, updatedAt: row.updated_at,
        finishedAt: row.finished_at, error: row.error
    };
}

function getLatestChapterCoverJob(series) {
    const row = db.prepare('SELECT * FROM chapter_cover_jobs WHERE lower(series)=lower(?) ORDER BY created_at DESC LIMIT 1').get(String(series || ''));
    return row ? formatChapterCoverJob(row) : null;
}

function getChapterCoverJobStatus(id) {
    const row = db.prepare('SELECT * FROM chapter_cover_jobs WHERE id=?').get(String(id));
    return row ? formatChapterCoverJob(row) : null;
}

async function getChapterCoverDesignPreview(series, chapterName, coverPath, inputDesign) {
    const { destRoot } = getRoots();
    const target = validateSeriesName(series);
    if (!target.valid) throw new Error(target.message);
    const seriesPath = path.resolve(destRoot || '', target.value);
    if (!destRoot || !isWithin(destRoot, seriesPath) || !(await fs.pathExists(seriesPath))) throw new Error('Manga series folder is not accessible.');
    const archivePath = path.resolve(seriesPath, path.basename(String(chapterName || '')));
    if (path.dirname(archivePath) !== seriesPath || path.extname(archivePath).toLowerCase() !== '.cbz' || !(await fs.pathExists(archivePath))) {
        throw new Error('Choose an existing CBZ chapter for the generated-cover preview.');
    }
    const design = chapterCoverGenerator.normalizeDesign(inputDesign);
    const source = await resolveSeriesCoverPath(seriesPath, String(coverPath || ''));
    if (!source) throw new Error('Choose a supported cover image from this manga folder.');
    const chapter = parseSeriesChapter(path.basename(archivePath), target.value);
    if (!chapter) throw new Error('PanelKeeper could not identify this chapter number for the preview.');
    return chapterCoverGenerator.generateChapterCoverBuffer(source, chapter, target.value, design);
}

function supersedeCoverJobsForSeries(series, preferredQueue = '') {
    const target = String(series || '').trim();
    if (!target) return;
    const now = new Date().toISOString();
    if (preferredQueue !== 'generated') {
        const jobs = db.prepare("SELECT id FROM chapter_cover_jobs WHERE lower(series)=lower(?) AND status IN ('queued','running')").all(target);
        db.prepare("UPDATE chapter_cover_jobs SET status='superseded', updated_at=?, finished_at=?, error='Superseded by a newer cover rule for this manga.' WHERE lower(series)=lower(?) AND status IN ('queued','running')")
            .run(now, now, target);
        for (const job of jobs) db.prepare("UPDATE chapter_cover_job_items SET status='superseded' WHERE job_id=? AND status='pending'").run(job.id);
    }
    if (preferredQueue !== 'static') {
        const jobs = db.prepare("SELECT id FROM cover_update_jobs WHERE lower(series)=lower(?) AND status IN ('queued','running')").all(target);
        db.prepare("UPDATE cover_update_jobs SET status='superseded', updated_at=?, finished_at=?, error='Superseded by a newer cover rule for this manga.' WHERE lower(series)=lower(?) AND status IN ('queued','running')")
            .run(now, now, target);
        for (const job of jobs) db.prepare("UPDATE cover_update_items SET status='superseded' WHERE job_id=? AND status='pending'").run(job.id);
    }
}

function saveChapterCoverDesign(series, enabled, coverPath, inputDesign) {
    const target = validateSeriesName(series);
    if (!target.valid) throw new Error(target.message);
    const { destRoot } = getRoots();
    const seriesPath = path.resolve(destRoot || '', target.value);
    if (!destRoot || !isWithin(destRoot, seriesPath) || !fs.existsSync(seriesPath)) throw new Error('The selected manga folder is not accessible.');
    const source = String(coverPath || '').trim();
    let resolvedSource = '';
    if (enabled) {
        if (!source) throw new Error('Choose a source cover image first.');
        resolvedSource = path.resolve(source);
        if (!isWithin(seriesPath, resolvedSource) || samePath(seriesPath, resolvedSource) || !COVER_EXT_PATTERN.test(resolvedSource) || !fs.existsSync(resolvedSource)) {
            throw new Error('The selected cover image must be an available image inside this manga folder.');
        }
    }
    const design = chapterCoverGenerator.normalizeDesign(inputDesign);
    const now = new Date().toISOString();
    const kavitaAutoSource = db.prepare('SELECT auto_cover_enabled FROM series_kavita_cover_sources WHERE lower(target_series)=lower(?)').get(target.value);
    if (kavitaAutoSource?.auto_cover_enabled) {
        const stillKavitaAuto = enabled && isKavitaSeriesCoverName(resolvedSource);
        if (!stillKavitaAuto) {
            db.prepare('UPDATE series_kavita_cover_sources SET auto_cover_enabled=0, updated_at=? WHERE lower(target_series)=lower(?)')
                .run(now, target.value);
        }
    }
    db.prepare(`INSERT INTO series_chapter_cover_designs
        (target_series, enabled, source_path, template, position, font_size, text_color, outline_color, outline_width, panel_enabled, panel_color, panel_opacity, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(target_series) DO UPDATE SET enabled=excluded.enabled, source_path=excluded.source_path,
            template=excluded.template, position=excluded.position, font_size=excluded.font_size, text_color=excluded.text_color,
            outline_color=excluded.outline_color, outline_width=excluded.outline_width, panel_enabled=excluded.panel_enabled,
            panel_color=excluded.panel_color, panel_opacity=excluded.panel_opacity, updated_at=excluded.updated_at`)
        .run(target.value, enabled ? 1 : 0, resolvedSource, design.template, design.position, design.fontSize,
            design.textColor, design.outlineColor, design.outlineWidth, design.panelEnabled ? 1 : 0,
            design.panelColor, design.panelOpacity, now);

    const chapters = [seriesPath, path.join(seriesPath, 'Specials')]
        .filter(dir => fs.existsSync(dir))
        .flatMap(dir => fs.readdirSync(dir, { withFileTypes: true })
            .filter(entry => entry.isFile() && path.extname(entry.name).toLowerCase() === '.cbz')
            .map(entry => path.resolve(dir, entry.name)))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
    const id = `${Date.now()}-${crypto.randomBytes(5).toString('hex')}`;
    const addItem = db.prepare("INSERT INTO chapter_cover_job_items (job_id, archive_path, status) VALUES (?, ?, 'pending')");
    let alreadyCurrent = 0;
    const pending = [];
    let sourceHash = '';
    if (enabled) sourceHash = crypto.createHash('sha256').update(fs.readFileSync(resolvedSource)).digest('hex');
    for (const archivePath of chapters) {
        let current = false;
        if (enabled) {
            try {
                const chapter = parseSeriesChapter(path.basename(archivePath), target.value);
                if (chapter) {
                    const stat = fs.statSync(archivePath);
                    const saved = db.prepare('SELECT design_hash, source_hash, archive_size, archive_mtime FROM chapter_cover_insertions WHERE archive_path=?').get(archivePath);
                    const expectedHash = chapterDesignHash(sourceHash, design, chapter, target.value);
                    current = Boolean(saved && saved.design_hash === expectedHash && saved.source_hash === sourceHash
                        && Number(saved.archive_size) === stat.size && Number(saved.archive_mtime) === Math.floor(stat.mtimeMs));
                }
            } catch (_) {}
        }
        if (current) alreadyCurrent++;
        else pending.push(archivePath);
    }
    const transaction = db.transaction(() => {
        const nowValue = new Date().toISOString();
        supersedeCoverJobsForSeries(target.value, 'generated');
        db.prepare("UPDATE chapter_cover_jobs SET status='superseded', updated_at=?, finished_at=?, error='Superseded by a newer generated-cover rule for this manga.' WHERE lower(series)=lower(?) AND status IN ('queued','running')")
            .run(nowValue, nowValue, target.value);
        db.prepare("UPDATE chapter_cover_job_items SET status='superseded' WHERE job_id IN (SELECT id FROM chapter_cover_jobs WHERE lower(series)=lower(?)) AND status='pending'")
            .run(target.value);
        db.prepare(`INSERT INTO chapter_cover_jobs (id, series, enabled, status, total, done, applied, skipped, created_at, updated_at)
            VALUES (?, ?, ?, 'queued', ?, ?, 0, ?, ?, ?)`)
            .run(id, target.value, enabled ? 1 : 0, chapters.length, alreadyCurrent, alreadyCurrent, nowValue, nowValue);
        for (const archivePath of pending) addItem.run(id, archivePath);
    });
    transaction();
    if (!pending.length) {
        db.prepare("UPDATE chapter_cover_jobs SET status='completed', finished_at=?, updated_at=? WHERE id=?").run(now, now, id);
    } else setImmediate(processChapterCoverJobs);
    log(`[CHAPTER COVER DESIGN] ${enabled ? 'Generating' : 'Removing generated'} chapter covers for ${target.value}: ${pending.length} queued; ${alreadyCurrent} unchanged.`);
    return { design: getChapterCoverDesign(target.value), job: getChapterCoverJobStatus(id) };
}

async function processChapterCoverJobs() {
    if (chapterCoverWorkerRunning) return;
    chapterCoverWorkerRunning = true;
    try {
        while (true) {
            if (pipelinePromise) { await new Promise(resolve => setTimeout(resolve, 500)); continue; }
            const job = db.prepare("SELECT * FROM chapter_cover_jobs WHERE status IN ('queued','running') ORDER BY created_at LIMIT 1").get();
            if (!job) break;
            const activeJob = db.prepare('SELECT status FROM chapter_cover_jobs WHERE id=?').get(job.id);
            if (!activeJob || !['queued', 'running'].includes(activeJob.status)) continue;
            const design = getChapterCoverDesign(job.series);
            if (job.enabled && (!design || !design.enabled)) {
                const now = new Date().toISOString();
                db.prepare("UPDATE chapter_cover_jobs SET status='superseded', updated_at=?, finished_at=? WHERE id=?").run(now, now, job.id);
                continue;
            }
            db.prepare("UPDATE chapter_cover_jobs SET status='running', updated_at=? WHERE id=?").run(new Date().toISOString(), job.id);
            const item = db.prepare("SELECT * FROM chapter_cover_job_items WHERE job_id=? AND status='pending' ORDER BY id LIMIT 1").get(job.id);
            if (!item) {
                const now = new Date().toISOString();
                db.prepare('UPDATE chapter_cover_jobs SET status=?, updated_at=?, finished_at=? WHERE id=?')
                    .run(job.errors ? 'completed_with_errors' : 'completed', now, now, job.id);
                continue;
            }
            if (pipelinePromise) continue;
            db.prepare("UPDATE chapter_cover_job_items SET status='running' WHERE id=?").run(item.id);
            try {
                beginCoverMutation();
                let result = { changed: false, skipped: true };
                if (await fs.pathExists(item.archive_path)) {
                    if (job.enabled) result = await applyChapterCoverDesignToFile(item.archive_path, job.series, design);
                    else result = await applyCoverRuleToFile(item.archive_path, job.series);
                }
                db.prepare("UPDATE chapter_cover_job_items SET status='done', error=NULL WHERE id=?").run(item.id);
                db.prepare('UPDATE chapter_cover_jobs SET done=done+1, applied=applied+?, skipped=skipped+?, updated_at=? WHERE id=?')
                    .run(result.changed ? 1 : 0, result.skipped ? 1 : 0, new Date().toISOString(), job.id);
            } catch (error) {
                db.prepare("UPDATE chapter_cover_job_items SET status='error', error=? WHERE id=?").run(error.message, item.id);
                db.prepare('UPDATE chapter_cover_jobs SET done=done+1, errors=errors+1, updated_at=?, error=? WHERE id=?')
                    .run(new Date().toISOString(), error.message.slice(0, 1000), job.id);
                log(`[CHAPTER COVER ERROR] ${path.basename(item.archive_path)}: ${error.message}`, 'WARN');
            } finally { endCoverMutation(); }
            await new Promise(resolve => setImmediate(resolve));
        }
    } finally {
        chapterCoverWorkerRunning = false;
        const pending = db.prepare("SELECT 1 FROM chapter_cover_jobs WHERE status IN ('queued','running') LIMIT 1").get();
        if (pending && !pipelinePromise) setImmediate(processChapterCoverJobs);
    }
}

function resumeChapterCoverJobs() {
    db.prepare("UPDATE chapter_cover_job_items SET status='pending' WHERE status='running'").run();
    db.prepare("UPDATE chapter_cover_jobs SET status='queued', updated_at=? WHERE status='running'").run(new Date().toISOString());
    const pending = db.prepare("SELECT 1 FROM chapter_cover_jobs WHERE status='queued' LIMIT 1").get();
    if (pending) setImmediate(processChapterCoverJobs);
    return Boolean(pending);
}

function readComicInfoTemplateStore() {
    try {
        const parsed = JSON.parse(String(getSetting('comicInfoSeriesTemplates', '{}') || '{}'));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (_) { return {}; }
}

function getComicInfoTemplate(series = '') {
    const globalTemplate = String(getSetting('comicInfoGlobalTemplate', '') || '');
    const key = String(series || '').trim().toLocaleLowerCase();
    const store = readComicInfoTemplateStore();
    const matchingKey = Object.keys(store).find(name => name.toLocaleLowerCase() === key);
    return matchingKey && store[matchingKey] ? String(store[matchingKey]) : globalTemplate;
}

function getComicInfoTemplates() {
    return {
        globalTemplate: String(getSetting('comicInfoGlobalTemplate', '') || ''),
        defaultTemplate: comicInfoUtils.createDefaultTemplate(),
        seriesTemplates: readComicInfoTemplateStore(),
        availableFields: comicInfoUtils.FIELD_NAMES,
        policy: getComicInfoPolicy('')
    };
}

function saveComicInfoTemplate(series, xml) {
    const cleanXml = comicInfoUtils.validateComicInfoXml(xml);
    const name = String(series || '').trim();
    if (!name) {
        db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
            .run('comicInfoGlobalTemplate', cleanXml);
        log('Saved the global ComicInfo.xml template.');
        return { success: true, scope: 'global' };
    }
    const valid = validateSeriesName(name);
    if (!valid.valid) throw new Error(valid.message);
    const store = readComicInfoTemplateStore();
    const existingKey = Object.keys(store).find(key => key.toLocaleLowerCase() === valid.value.toLocaleLowerCase());
    store[existingKey || valid.value] = cleanXml;
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
        .run('comicInfoSeriesTemplates', JSON.stringify(store));
    log(`Saved a ComicInfo.xml template for ${valid.value}.`);
    return { success: true, scope: 'series', series: valid.value };
}

function getComicInfoPolicy(series = '') {
    const policy = String(getSetting('comicInfoPolicy', 'leave') || 'leave').trim().toLowerCase();
    if (['leave', 'update', 'remove', 'replace', 'upgrade'].includes(policy)) return policy;

    return 'leave';
}

async function listComicInfoSeries() {
    const { destRoot } = getRoots();
    if (!destRoot || !(await fs.pathExists(destRoot))) return [];
    const entries = await fs.readdir(destRoot, { withFileTypes: true });
    const rows = [];
    for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const folder = path.join(destRoot, entry.name);
        let count = 0;
        try {
            for await (const _file of walkCbzFiles(folder)) count++;
        } catch (_) {}
        rows.push({ series: entry.name, count });
    }
    return rows.sort((a, b) => a.series.localeCompare(b.series, undefined, { numeric: true, sensitivity: 'base' }));
}

function resolveComicInfoArchive(filePath) {
    const { destRoot } = getRoots();
    if (!destRoot) throw new Error('Configure the destination library path first.');
    const resolved = path.resolve(String(filePath || ''));
    if (!isWithin(destRoot, resolved) || samePath(destRoot, resolved) || path.extname(resolved).toLowerCase() !== '.cbz') {
        throw new Error('The selected archive is outside the configured library or is not a CBZ file.');
    }
    return resolved;
}

async function listComicInfoArchives(series) {
    const valid = validateSeriesName(series);
    if (!valid.valid) throw new Error(valid.message);
    const { destRoot } = getRoots();
    const folder = path.resolve(destRoot || '', valid.value);
    if (!destRoot || !isWithin(destRoot, folder) || samePath(destRoot, folder)) throw new Error('Invalid library series folder.');
    if (!(await fs.pathExists(folder))) throw new Error('The selected manga folder does not exist.');
    const archives = [];
    for await (const filePath of walkCbzFiles(folder)) {
        const relative = path.relative(folder, filePath).split(path.sep).join('/');
        archives.push({ name: relative, path: filePath });
    }
    return archives.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
}

async function getComicInfoArchive(filePath) {
    const resolved = resolveComicInfoArchive(filePath);
    const result = await zip.readComicInfoText(resolved);
    return { path: resolved, exists: result.exists, xml: result.xml, entryName: result.entryName };
}

function getComicInfoChapterContext(filePath, series = '', parsedOverride = null) {
    const parsed = parsedOverride || parseSeriesChapter(path.basename(String(filePath || '')), series);
    return buildComicInfoChapterContext(filePath, series, parsed);
}

async function previewComicInfoTemplateForArchive(filePath, templateXml) {
    const resolved = resolveComicInfoArchive(filePath);
    const series = seriesNameFromPath(resolved, getRoots().destRoot);
    const context = getComicInfoChapterContext(resolved, series);
    const template = comicInfoUtils.validateComicInfoXml(templateXml);
    return {
        path: resolved,
        series,
        chapter: context,
        xml: comicInfoUtils.validateComicInfoXml(comicInfoUtils.renderComicInfoTemplate(template, context))
    };
}

async function saveComicInfoArchive(filePath, xml) {
    const resolved = resolveComicInfoArchive(filePath);
    const cleanXml = comicInfoUtils.validateComicInfoXml(xml);
    const before = await zip.readComicInfoText(resolved);
    if (before.exists && before.xml.trim() === cleanXml.trim()) return { success: true, changed: false, message: 'ComicInfo.xml is already up to date.' };
    const series = seriesNameFromPath(resolved, getRoots().destRoot);
    const snapshot = await createRecoverySnapshotForPath(resolved, series);
    const result = await zip.writeComicInfoInPlace(resolved, cleanXml);
    const stats = await fs.stat(resolved);
    db.prepare('DELETE FROM processed_files WHERE path=?').run(path.resolve(resolved));
    log(`[COMICINFO EDIT] Updated ${path.basename(resolved)}${snapshot ? `; pre-edit copy saved to Recovery #${snapshot.id}` : ''}.`);
    recordHistory({ category: 'metadata', action: 'comicinfo_edited', origin: 'manual', series,
        filePath: resolved, recoveryId: snapshot?.id, summary: `Edited ComicInfo.xml in ${path.basename(resolved)}.` });
    return { success: true, changed: true, recoveryId: snapshot?.id || null, message: 'ComicInfo.xml saved. The original CBZ was copied to Recovery before editing.', result };
}

async function applyComicInfoPolicyToSeries(series, policyInput = '') {
    const valid = validateSeriesName(series);
    if (!valid.valid) throw new Error(valid.message);
    const policy = String(policyInput || getComicInfoPolicy(valid.value)).trim().toLowerCase();
    if (!['leave', 'update', 'remove', 'replace', 'upgrade'].includes(policy)) throw new Error('Choose a valid ComicInfo policy.');
    if (policy === 'leave') return { success: true, policy, scanned: 0, changed: 0, skipped: 0, message: 'Leave alone is selected; no files were changed.' };
    const template = policy === 'replace' || policy === 'upgrade' ? getComicInfoTemplate(valid.value) : '';
    if ((policy === 'replace' || policy === 'upgrade') && !template) throw new Error('Save a global or series-specific ComicInfo.xml template before applying this policy.')
    const files = await listComicInfoArchives(valid.value);
    let changed = 0, skipped = 0, errors = 0;
    let attentionFailures = 0;
    for (const item of files) {
        try {
            const current = await zip.readComicInfoText(item.path);
            let nextXml = '';
            if (policy === 'remove') {
                if (!current.exists) { skipped++; continue; }
            } else if (policy === 'update') {
                if (!current.exists) { skipped++; continue; }
                nextXml = comicInfoUtils.updateComicInfoIdentity(current.xml, getComicInfoChapterContext(item.path, valid.value));
                if (current.xml.trim() === nextXml.trim()) { skipped++; continue; }
            } else {
                const chapterTemplate = comicInfoUtils.renderComicInfoTemplate(template, getComicInfoChapterContext(item.path, valid.value));
                if (policy === 'replace') nextXml = comicInfoUtils.validateComicInfoXml(chapterTemplate);
                else if (current.exists) nextXml = comicInfoUtils.upgradeComicInfoXml(current.xml, chapterTemplate);
                else nextXml = comicInfoUtils.validateComicInfoXml(chapterTemplate);
                if (current.exists && current.xml.trim() === nextXml.trim()) { skipped++; continue; }
            }
            await createRecoverySnapshotForPath(item.path, valid.value);
            if (policy === 'remove') await zip.removeComicInfoInPlace(item.path);
            else await zip.writeComicInfoInPlace(item.path, nextXml);
            db.prepare('DELETE FROM processed_files WHERE path=?').run(path.resolve(item.path));
            recordHistory({ category: 'metadata', action: `comicinfo_${policy}`, origin: 'manual', series: valid.value,
                filePath: item.path, summary: `Applied ComicInfo ${policy} policy to ${path.basename(item.path)}.` });
            changed++;
        } catch (error) {
            errors++;
            const stats = await fs.stat(item.path).catch(() => null);
            if (stats) {
                recordFileIssue(item.path, 'xml_cleanup_failed', `ComicInfo ${policy} policy failed: ${error.message}`, stats);
                attentionFailures++;
            }
            log(`[COMICINFO ${policy.toUpperCase()} FAILED] ${path.basename(item.path)}: ${error.message}. Added to Files Needing Attention when the file remains accessible.`, 'ERROR');
        }
    }
    log(`[COMICINFO ${policy.toUpperCase()}] ${valid.value}: scanned ${files.length}; changed ${changed}; unchanged ${skipped}; errors ${errors}; sent to Attention ${attentionFailures}.`);
    if (changed || errors) sendNotification(`ComicInfo ${policy} policy for ${valid.value}: ${changed} changed, ${skipped} unchanged, ${errors} failed.`, { event: 'qc' }).catch(() => {});
    return { success: true, policy, series: valid.value, scanned: files.length, changed, skipped, errors, attentionFailures };
}

async function applyComicInfoPolicyToReviewFile(filePath, seriesOverride = '') {
    const resolved = path.resolve(String(filePath || ''));
    const { sourceRoot, destRoot } = getRoots();
    const inDestination = Boolean(destRoot && isWithin(destRoot, resolved) && !samePath(destRoot, resolved));
    const inSource = Boolean(sourceRoot && isWithin(sourceRoot, resolved) && !samePath(sourceRoot, resolved));
    if (!inDestination && !inSource) {
        throw new Error('The CBZ is outside the configured download and manga-library folders.');
    }
    if (path.extname(resolved).toLowerCase() !== '.cbz') throw new Error('The selected file is not a CBZ archive.');

    const inferredSeries = inDestination
        ? seriesNameFromPath(resolved, destRoot)
        : String(seriesOverride || inferSeriesForFilePath(resolved) || '').trim();
    const requestedSeries = String(inDestination ? inferredSeries : (seriesOverride || inferredSeries || '')).trim();
    const validation = validateSeriesName(requestedSeries);
    if (!validation.valid) throw new Error(`Could not identify the manga for this file: ${validation.message}`);
    const series = validation.value;
    const policy = getComicInfoPolicy(series);
    const result = await applyComicInfoPolicyToIncoming(resolved, series);
    if (result.missingTemplate) {
        throw new Error(`The saved ComicInfo policy is ${policy}, but no global or manga-specific template is available. Save a template before retrying this file.`);
    }

    if (inDestination) {
        const stats = await fs.stat(resolved);
        updateProcessedFile(resolved, stats);
    }
    if (result.changed) {
        log(`[COMICINFO ${policy.toUpperCase()} RECHECK] Applied the saved policy to ${path.basename(resolved)}${result.recoveryId ? `; pre-edit copy saved to Recovery #${result.recoveryId}` : ''}.`);
    }
    return {
        ...result,
        success: true,
        policy,
        message: result.changed
            ? `Applied the saved ${policy.charAt(0).toUpperCase() + policy.slice(1)} policy. The original library CBZ was preserved in Recovery before the metadata change when applicable.`
            : `The saved ${policy.charAt(0).toUpperCase() + policy.slice(1)} policy is already satisfied. No XML changes were needed.`
    };
}

async function applyComicInfoPolicyToArchive(filePath) {
    const resolved = resolveComicInfoArchive(filePath);
    return applyComicInfoPolicyToReviewFile(resolved);
}

async function fetchComicInfoKavitaMetadata(series) {
    const match = await findKavitaSeriesMatch(series);
    if (!match.match || match.ambiguous) return { matched: false, ambiguous: Boolean(match.ambiguous), suggestions: match.suggestions || [] };
    const result = { matched: true, id: match.match.id, name: match.match.name, originalName: match.match.originalName || match.match.name, localizedName: match.match.localizedName || '', metadata: { Series: match.match.originalName || match.match.name } };
    if (match.match.localizedName && match.match.localizedName !== (match.match.originalName || match.match.name)) result.metadata.LocalizedSeries = match.match.localizedName;
    try {

        const metadata = await kavitaApiRequest(`/api/Series/metadata?seriesId=${encodeURIComponent(match.match.id)}`) || {};
        const listNames = value => Array.isArray(value)
            ? value.map(item => typeof item === 'string' ? item : item?.name || item?.title || '').map(value => String(value).trim()).filter(Boolean).join(', ')
            : '';
        const fields = {
            Summary: metadata.summary,
            Series: match.match.name,
            Genre: listNames(metadata.genres),
            Tags: listNames(metadata.tags),
            Writer: listNames(metadata.writers),
            CoverArtist: listNames(metadata.coverArtists),
            Publisher: listNames(metadata.publishers),
            Imprint: listNames(metadata.imprints),
            Characters: listNames(metadata.characters),
            Penciller: listNames(metadata.pencillers),
            Inker: listNames(metadata.inkers),
            Colorist: listNames(metadata.colorists),
            Letterer: listNames(metadata.letterers),
            Editor: listNames(metadata.editors),
            Translator: listNames(metadata.translators),
            Teams: listNames(metadata.teams),
            Locations: listNames(metadata.locations),
            Year: metadata.releaseYear,
            LanguageISO: metadata.language,
            Web: metadata.webLinks,
            Count: metadata.totalCount
        };
        for (const [field, value] of Object.entries(fields)) {
            if (value == null || value === '' || (typeof value === 'number' && (!Number.isFinite(value) || value <= 0))) continue;
            const normalized = String(value).trim();
            if (normalized) result.metadata[field] = normalized;
        }
        if (metadata.ageRating != null && metadata.ageRating !== '') {
            if (typeof metadata.ageRating === 'string' && !/^\d+$/.test(metadata.ageRating)) {
                result.metadata.AgeRating = metadata.ageRating;
            } else if (Number.isFinite(Number(metadata.ageRating))) {
                try {
                    const rating = await kavitaApiRequest(`/api/Series/age-rating?ageRating=${encodeURIComponent(metadata.ageRating)}`);
                    const label = String(rating || '').trim().replace(/^"|"$/g, '');
                    if (label) result.metadata.AgeRating = label;
                } catch (error) {
                    log(`[KAVITA COMICINFO] Could not translate the age rating for ${match.match.name}: ${error.message}`, 'WARN');
                }
            }
        }
    } catch (error) {
        log(`[KAVITA COMICINFO] Could not load full metadata for ${match.match.name}; using the Kavita series title only. ${error.message}`, 'WARN');
    }
    return result;
}

async function listCoverSeries() {
    const { destRoot } = getRoots();
    if (!destRoot || !(await fs.pathExists(destRoot))) throw new Error('The configured manga library is not accessible. Check Settings → Test Paths.');
    const entries = await fs.readdir(destRoot, { withFileTypes: true });
    const folders = entries.filter(entry => entry.isDirectory() && isLibrarySeriesFolderName(entry.name))
        .map(entry => entry.name).sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
    const results = [];
    for (const series of folders) {
        const seriesPath = path.join(destRoot, series);
        const [candidates, files, rule] = await Promise.all([
            listSeriesCoverCandidates(seriesPath),
            fs.readdir(seriesPath, { withFileTypes: true }),
            Promise.resolve(getCoverRule(series))
        ]);
        const chapters = files.filter(entry => entry.isFile() && path.extname(entry.name).toLowerCase() === '.cbz').length;
        const trackedCoverCount = Number(db.prepare('SELECT COUNT(*) AS count FROM cover_insertions WHERE lower(series)=lower(?)').get(series)?.count || 0)
            + Number(db.prepare('SELECT COUNT(*) AS count FROM chapter_cover_insertions WHERE lower(series)=lower(?)').get(series)?.count || 0)
;
        const chapterDesign = getChapterCoverDesign(series);
        const kavitaCoverSource = getSeriesKavitaCoverSource(series);
        const generatedCoverCount = Number(db.prepare('SELECT COUNT(*) AS count FROM chapter_cover_insertions WHERE lower(series)=lower(?)').get(series)?.count || 0);
        results.push({
            series,
            chapterCount: chapters,
            trackedCoverCount,
            generatedCoverCount,
            chapterDesign,
            generatedCoverEnabled: Boolean(chapterDesign?.enabled),
            kavitaCoverSource,
            autoCoverEnabled: Boolean(kavitaCoverSource?.autoCoverEnabled),
            enabled: Boolean(rule?.enabled),
            coverPath: rule?.cover_path || '',
            selectedCover: rule?.cover_path || candidates.find(item => item.rank < 99)?.path || '',
            defaultCover: candidates.find(item => item.rank < 99)?.path || '',
            coverLabel: candidates.find(item => item.rank < 99)?.name || '',
            hasCover: candidates.length > 0,
            coverCandidates: candidates.map(item => ({ name: item.name, path: item.path, type: coverCandidateType(item) })),
            lastUpdated: rule?.updated_at || null,
            job: getLatestCoverJob(series)
        });
    }
    return results;
}

function getLatestCoverJob(series) {
    const row = db.prepare('SELECT * FROM cover_update_jobs WHERE lower(series)=lower(?) ORDER BY created_at DESC LIMIT 1').get(String(series || ''));
    return row ? formatCoverJob(row) : null;
}

function formatCoverJob(row) {
    return {
        id: row.id, series: row.series, enabled: Boolean(row.enabled), status: row.status,
        total: row.total, done: row.done, applied: row.applied, skipped: row.skipped,
        errors: row.errors, createdAt: row.created_at, updatedAt: row.updated_at,
        finishedAt: row.finished_at, error: row.error
    };
}

async function getCoverPreview(series, chapterName = '', coverPathOverride = '', usePreferredCover = false) {
    const { destRoot } = getRoots();
    const target = validateSeriesName(series);
    if (!target.valid) throw new Error(target.message);
    const seriesPath = path.resolve(destRoot, target.value);
    if (!destRoot || !isWithin(destRoot, seriesPath) || !(await fs.pathExists(seriesPath))) throw new Error('Manga series folder was not found in the library.');
    const [candidates, entries] = await Promise.all([
        listSeriesCoverCandidates(seriesPath),
        fs.readdir(seriesPath, { withFileTypes: true })
    ]);
    const chapters = entries.filter(entry => entry.isFile() && path.extname(entry.name).toLowerCase() === '.cbz')
        .map(entry => entry.name).sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
    const selectedChapter = chapters.includes(chapterName) ? chapterName : (chapters[0] || '');
    const rule = getCoverRule(target.value);

    const storedCoverPath = String(rule?.cover_path || '').trim();
    const savedCoverPath = candidates.find(item => storedCoverPath && samePath(item.path, storedCoverPath))?.path || '';
    const explicitCoverPath = String(coverPathOverride || '').trim();
    const requestedCoverPath = usePreferredCover ? '' : (explicitCoverPath || savedCoverPath);
    const automaticCover = candidates.find(item => item.rank < 99)?.path || null;
    let coverPath = automaticCover;
    if (requestedCoverPath) {
        try { coverPath = await resolveSeriesCoverPath(seriesPath, requestedCoverPath); }
        catch (error) {

            if (explicitCoverPath) throw error;
        }
    }
    let chapterPages = [];
    if (selectedChapter) {
        const chapterPath = path.resolve(seriesPath, selectedChapter);
        if (!isWithin(seriesPath, chapterPath) || path.dirname(chapterPath) !== seriesPath) throw new Error('Invalid chapter preview path.');
        const directory = await zip.readZipDirectory(chapterPath);
        chapterPages = zip.previewImageEntries(directory).slice(0, 4).map(entry => ({ index: entry.index, name: entry.name }));
    }
    return {
        series: target.value,
        enabled: Boolean(rule?.enabled),
        coverPath: coverPath || '',
        selectedCover: requestedCoverPath || '',
        savedCoverPath,
        candidates: candidates.map(item => ({ name: item.name, path: item.path, type: coverCandidateType(item) })),
        chapters,
        selectedChapter,
        chapterPages,
        job: getLatestCoverJob(target.value)
    };
}

async function getCoverPreviewCandidate(series, candidatePath) {
    const { destRoot } = getRoots();
    const seriesPath = path.resolve(destRoot, series);
    const resolved = path.resolve(candidatePath);
    if (!destRoot || !isWithin(destRoot, seriesPath) || !isWithin(seriesPath, resolved) || !COVER_EXT_PATTERN.test(path.basename(resolved))) {
        throw new Error('Cover preview path is invalid.');
    }
    const candidates = await listSeriesCoverCandidates(seriesPath);
    const match = candidates.find(item => samePath(item.path, resolved));
    if (!match) throw new Error('Cover image is no longer available. Refresh the preview.');
    return match.path;
}

async function getCoverPreviewPage(series, chapterName, pageIndex) {
    const { destRoot } = getRoots();
    const seriesPath = path.resolve(destRoot, series);
    const chapterPath = path.resolve(seriesPath, path.basename(String(chapterName || '')));
    if (!destRoot || !isWithin(destRoot, seriesPath) || !isWithin(seriesPath, chapterPath) || path.dirname(chapterPath) !== seriesPath || path.extname(chapterPath).toLowerCase() !== '.cbz') {
        throw new Error('Chapter preview path is invalid.');
    }
    const directory = await zip.readZipDirectory(chapterPath);
    const index = Number.parseInt(pageIndex, 10);
    const entry = zip.previewImageEntries(directory).find(item => item.index === index);
    if (!entry) throw new Error('Chapter preview page was not found.');
    return { archivePath: chapterPath, entry, mimeType: zip.mimeTypeForImage(entry.name) };
}

function renameSeriesCoverRule(oldName, newName) {
    if (!oldName || !newName || oldName.toLowerCase() === newName.toLowerCase()) return;
    const oldRule = db.prepare('SELECT * FROM series_cover_rules WHERE lower(target_series)=lower(?)').get(oldName);
    const { destRoot } = getRoots();
    const oldSeriesPath = destRoot ? path.resolve(destRoot, oldName) : '';
    const newSeriesPath = destRoot ? path.resolve(destRoot, newName) : '';
    const now = new Date().toISOString();

    if (oldRule) {
        let migratedCoverPath = oldRule.cover_path || '';
        if (migratedCoverPath && oldSeriesPath && samePath(path.dirname(path.resolve(migratedCoverPath)), oldSeriesPath)) {
            migratedCoverPath = path.join(newSeriesPath, path.basename(migratedCoverPath));
        }
        const existing = getCoverRule(newName);
        if (!existing) {
            db.prepare('UPDATE series_cover_rules SET target_series=?, cover_path=?, updated_at=? WHERE target_series=?')
                .run(newName, migratedCoverPath, now, oldRule.target_series);
        } else {
            db.prepare('DELETE FROM series_cover_rules WHERE target_series=?').run(oldRule.target_series);
        }
    }

    const oldKavitaSource = db.prepare('SELECT * FROM series_kavita_cover_sources WHERE lower(target_series)=lower(?)').get(oldName);
    if (oldKavitaSource) {
        const targetSource = db.prepare('SELECT 1 FROM series_kavita_cover_sources WHERE lower(target_series)=lower(?)').get(newName);
        if (targetSource) db.prepare('DELETE FROM series_kavita_cover_sources WHERE target_series=?').run(oldKavitaSource.target_series);
        else db.prepare('UPDATE series_kavita_cover_sources SET target_series=?, updated_at=? WHERE target_series=?')
            .run(newName, now, oldKavitaSource.target_series);
    }

    db.prepare("UPDATE cover_update_jobs SET status='superseded', updated_at=?, finished_at=? WHERE lower(series)=lower(?) AND status IN ('queued','running')")
        .run(now, now, oldName);
    db.prepare('UPDATE cover_update_jobs SET series=? WHERE lower(series)=lower(?)').run(newName, oldName);

    const oldDesign = db.prepare('SELECT * FROM series_chapter_cover_designs WHERE lower(target_series)=lower(?)').get(oldName);
    if (oldDesign) {
        let sourcePath = oldDesign.source_path || '';
        if (sourcePath && oldSeriesPath && newSeriesPath && isWithin(oldSeriesPath, sourcePath)) sourcePath = path.join(newSeriesPath, path.relative(oldSeriesPath, sourcePath));
        const currentDesign = db.prepare('SELECT 1 FROM series_chapter_cover_designs WHERE lower(target_series)=lower(?)').get(newName);
        if (currentDesign) db.prepare('DELETE FROM series_chapter_cover_designs WHERE target_series=?').run(oldDesign.target_series);
        else db.prepare('UPDATE series_chapter_cover_designs SET target_series=?, source_path=?, updated_at=? WHERE target_series=?')
            .run(newName, sourcePath, now, oldDesign.target_series);
    }
    db.prepare('UPDATE chapter_cover_insertions SET series=? WHERE lower(series)=lower(?)').run(newName, oldName);
    db.prepare('UPDATE chapter_cover_jobs SET series=? WHERE lower(series)=lower(?)').run(newName, oldName);

    const insertionRows = db.prepare('SELECT archive_path FROM cover_insertions WHERE lower(series)=lower(?)').all(oldName);
    for (const row of insertionRows) {
        let archivePath = row.archive_path;
        if (oldSeriesPath && newSeriesPath && isWithin(oldSeriesPath, archivePath)) {
            archivePath = path.join(newSeriesPath, path.relative(oldSeriesPath, archivePath));
        }
        db.prepare('UPDATE cover_insertions SET series=?, archive_path=? WHERE archive_path=?').run(newName, archivePath, row.archive_path);
    }
}

function startCoverUpdateJob(series, enabled, coverPath = '') {
    const target = validateSeriesName(series);
    if (!target.valid) throw new Error(target.message);
    const { destRoot } = getRoots();
    const seriesPath = path.resolve(destRoot, target.value);
    if (!destRoot || !isWithin(destRoot, seriesPath) || !fs.existsSync(seriesPath)) throw new Error('The selected manga folder is not accessible.');
    const selected = String(coverPath || '').trim();
    let effectiveCoverPath = '';
    let effectiveCoverHash = '';
    if (enabled) {
        if (selected) {
            const resolved = path.resolve(selected);
            if (!isWithin(seriesPath, resolved) || samePath(seriesPath, resolved) || !COVER_EXT_PATTERN.test(path.basename(resolved)) || !fs.existsSync(resolved)) {
                throw new Error('Select an available cover image from this manga folder.');
            }
            effectiveCoverPath = resolved;
        } else {
            const candidates = fs.readdirSync(seriesPath, { withFileTypes: true })
                .filter(entry => entry.isFile() && COVER_EXT_PATTERN.test(entry.name))
                .map(entry => ({ path: path.join(seriesPath, entry.name), name: entry.name, rank: coverCandidateRank(entry.name) }))
                .sort(compareCoverCandidates);
            effectiveCoverPath = candidates.find(entry => entry.rank < 99)?.path || '';
            if (!effectiveCoverPath) throw new Error('No automatic cover image was found. Add c-cover, cover, folder, or poster image, or choose another image from the series folder.');
        }

        effectiveCoverHash = crypto.createHash('sha256').update(fs.readFileSync(effectiveCoverPath)).digest('hex');
    }

    const chapters = fs.readdirSync(seriesPath, { withFileTypes: true }).filter(entry => entry.isFile() && path.extname(entry.name).toLowerCase() === '.cbz')
        .map(entry => path.resolve(seriesPath, entry.name)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
    const id = `${Date.now()}-${crypto.randomBytes(5).toString('hex')}`;
    const now = new Date().toISOString();
    const add = db.prepare("INSERT INTO cover_update_items (job_id, archive_path, status) VALUES (?, ?, 'pending')");
    let alreadyCurrent = 0;
    const pendingChapters = [];
    for (const chapter of chapters) {
        let upToDate = false;
        if (enabled) {
            try {
                const stat = fs.statSync(chapter);
                const applied = db.prepare('SELECT cover_path, cover_hash, archive_size, archive_mtime FROM cover_insertions WHERE archive_path=?').get(chapter);
                upToDate = Boolean(applied && samePath(applied.cover_path, effectiveCoverPath) && applied.cover_hash === effectiveCoverHash
                    && Number(applied.archive_size) === stat.size && Number(applied.archive_mtime) === Math.floor(stat.mtimeMs));
            } catch (_) {}
        }
        if (upToDate) alreadyCurrent++;
        else pendingChapters.push(chapter);
    }

    const transaction = db.transaction(() => {
        supersedeCoverJobsForSeries(target.value, 'static');
        db.prepare("UPDATE cover_update_jobs SET status='superseded', updated_at=?, finished_at=?, error='Superseded by a newer static cover rule for this manga.' WHERE lower(series)=lower(?) AND status IN ('queued','running')")
            .run(now, now, target.value);
        db.prepare("UPDATE cover_update_items SET status='superseded' WHERE job_id IN (SELECT id FROM cover_update_jobs WHERE lower(series)=lower(?)) AND status='pending'")
            .run(target.value);
        db.prepare(`INSERT INTO cover_update_jobs (id, series, enabled, cover_path, status, total, done, skipped, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)`)
            .run(id, target.value, enabled ? 1 : 0, selected, chapters.length, alreadyCurrent, alreadyCurrent, now, now);
        for (const chapter of pendingChapters) add.run(id, chapter);
        db.prepare(`INSERT INTO series_cover_rules (target_series, enabled, cover_path, last_job_id, updated_at)
            VALUES (?, ?, ?, ?, ?) ON CONFLICT(target_series) DO UPDATE SET enabled=excluded.enabled,
            cover_path=excluded.cover_path, last_job_id=excluded.last_job_id, updated_at=excluded.updated_at`)
            .run(target.value, enabled ? 1 : 0, selected, id, now);
    });
    transaction();
    if (!chapters.length) {
        db.prepare("UPDATE cover_update_jobs SET status='completed', finished_at=?, updated_at=? WHERE id=?").run(now, now, id);
    } else {
        setImmediate(processCoverJobs);
    }
    log(`[COVER JOB] ${enabled ? 'Applying' : 'Removing'} managed cover image for ${target.value}: ${pendingChapters.length} chapter(s) queued; ${alreadyCurrent} already up to date.`);
    return getCoverJobStatus(id);
}

function formatKavitaAutoCoverBulkJob(row) {
    if (!row) return null;
    let results = [];
    try { results = JSON.parse(row.results_json || '[]'); } catch (_) {}
    return {
        id: row.id, action: row.action, status: row.status, total: Number(row.total || 0),
        done: Number(row.done || 0), succeeded: Number(row.succeeded || 0),
        skipped: Number(row.skipped || 0), errors: Number(row.errors || 0),
        cancelRequested: Boolean(row.cancel_requested), results,
        createdAt: row.created_at, updatedAt: row.updated_at, finishedAt: row.finished_at, error: row.error || ''
    };
}

function getKavitaAutoCoverBulkJob(id) {
    return formatKavitaAutoCoverBulkJob(db.prepare('SELECT * FROM kavita_auto_cover_bulk_jobs WHERE id=?').get(String(id || '')));
}

function startKavitaAutoCoverBulkJob(seriesNames, action) {
    const acceptedActions = new Set(['enable', 'refresh', 'disable', 'apply_defaults']);
    const operation = String(action || '').toLowerCase();
    if (!acceptedActions.has(operation)) throw new Error('Choose Enable, Refresh, Disable, or Apply Auto Cover Defaults.');
    const names = [...new Set((Array.isArray(seriesNames) ? seriesNames : []).map(value => validateSeriesName(value)).filter(value => value.valid).map(value => value.value))];
    if (!names.length) throw new Error('Select at least one manga.');
    if (names.length > 500) throw new Error('Bulk cover actions are limited to 500 manga per batch.');
    const { destRoot } = getRoots();
    for (const name of names) {
        const seriesPath = path.resolve(destRoot || '', name);
        if (!destRoot || !isWithin(destRoot, seriesPath) || samePath(destRoot, seriesPath) || !fs.existsSync(seriesPath) || !fs.statSync(seriesPath).isDirectory()) {
            throw new Error(`The manga folder is unavailable: ${name}`);
        }
    }
    const id = `${Date.now()}-${crypto.randomBytes(5).toString('hex')}`;
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO kavita_auto_cover_bulk_jobs
        (id, action, series_json, results_json, design_json, status, total, done, succeeded, skipped, errors, cancel_requested, created_at, updated_at)
        VALUES (?, ?, ?, '[]', ?, 'queued', ?, 0, 0, 0, 0, 0, ?, ?)`)
        .run(id, operation, JSON.stringify(names), operation === 'apply_defaults' ? JSON.stringify(getKavitaAutoCoverDefaults()) : '{}', names.length, now, now);
    setImmediate(processKavitaAutoCoverBulkJobs);
    log(`[KAVITA AUTO COVER BULK] Queued ${operation} for ${names.length} manga.`);
    return getKavitaAutoCoverBulkJob(id);
}

async function processKavitaAutoCoverBulkJobs() {
    if (kavitaAutoCoverBulkWorkerRunning) return;
    kavitaAutoCoverBulkWorkerRunning = true;
    try {
        while (true) {
            const job = db.prepare("SELECT * FROM kavita_auto_cover_bulk_jobs WHERE status IN ('queued','running') ORDER BY created_at LIMIT 1").get();
            if (!job) break;
            db.prepare("UPDATE kavita_auto_cover_bulk_jobs SET status='running', updated_at=? WHERE id=? AND status='queued'")
                .run(new Date().toISOString(), job.id);
            let names = [];
            let results = [];
            try { names = JSON.parse(job.series_json || '[]'); } catch (_) {}
            try { results = JSON.parse(job.results_json || '[]'); } catch (_) {}
            for (const series of names.slice(Number(job.done || 0))) {
                const current = db.prepare('SELECT cancel_requested, status FROM kavita_auto_cover_bulk_jobs WHERE id=?').get(job.id);
                if (!current || current.status === 'cancelled' || current.cancel_requested) break;
                let outcome = { series, status: 'success', message: '' };
                try {
                    const source = getSeriesKavitaCoverSource(series);
                    if (job.action === 'enable') {
                        const rule = getCoverRule(series);
                        const result = await saveChapterCoverSettings(series, {
                            staticEnabled: Boolean(rule?.enabled),
                            coverPath: rule?.cover_path || '',
                            autoCoverEnabled: true
                        });
                        outcome.message = result.message;
                    } else if (job.action === 'apply_defaults') {
                        if (!source?.autoCoverEnabled) {
                            outcome.status = 'skipped';
                            outcome.message = 'Auto Cover is not enabled for this manga.';
                        } else {
                            const seriesPath = path.resolve(getRoots().destRoot || '', series);
                            const localCoverPath = getKavitaSeriesCoverPath(seriesPath);
                            if (!await fs.pathExists(localCoverPath)) throw new Error('The local Kavita main cover is missing. Refresh the cover before applying defaults.');
                            let batchDesign;
                            try { batchDesign = JSON.parse(job.design_json || '{}'); } catch (_) { batchDesign = {}; }
                            const saved = saveChapterCoverDesign(series, true, localCoverPath,
                                chapterCoverGenerator.normalizeKavitaAutoCoverDesign(batchDesign));
                            recordHistory({ category: 'cover', action: 'auto_cover_design_applied', origin: 'manual', series,
                                summary: `Applied saved Kavita Auto Cover generation settings to ${series}.` });
                            outcome.message = `Applied saved Auto Cover defaults; ${saved.job?.total || 0} chapter(s) scheduled for an update.`;
                        }
                    } else if (job.action === 'refresh') {
                        if (!source?.autoCoverEnabled || !source?.kavitaSeriesId) {
                            outcome.status = 'skipped';
                            outcome.message = 'Auto Cover is not enabled or no Kavita series is linked.';
                        } else {
                            const result = await setKavitaAutoCover(series, true, true, source.kavitaSeriesId, source.kavitaSeriesName);
                            outcome.message = result.message;
                        }
                    } else if (job.action === 'disable') {
                        if (!source?.autoCoverEnabled) {
                            outcome.status = 'skipped';
                            outcome.message = 'Auto Cover is already disabled.';
                        } else {
                            const rule = getCoverRule(series);
                            const result = await saveChapterCoverSettings(series, {
                                staticEnabled: Boolean(rule?.enabled),
                                coverPath: rule?.cover_path || '',
                                autoCoverEnabled: false
                            });
                            outcome.message = result.message;
                        }
                    }
                } catch (error) {
                    outcome.status = 'error';
                    outcome.message = String(error.message || error).slice(0, 1000);
                }
                results.push(outcome);
                const succeeded = results.filter(item => item.status === 'success').length;
                const skipped = results.filter(item => item.status === 'skipped').length;
                const errors = results.filter(item => item.status === 'error').length;
                const done = results.length;
                db.prepare(`UPDATE kavita_auto_cover_bulk_jobs SET results_json=?, done=?, succeeded=?, skipped=?, errors=?, updated_at=? WHERE id=?`)
                    .run(JSON.stringify(results), done, succeeded, skipped, errors, new Date().toISOString(), job.id);
                await new Promise(resolve => setImmediate(resolve));
            }
            const latest = db.prepare('SELECT * FROM kavita_auto_cover_bulk_jobs WHERE id=?').get(job.id);
            if (!latest) continue;
            const finalStatus = latest.cancel_requested ? 'cancelled' : Number(latest.done) >= Number(latest.total)
                ? (Number(latest.errors) ? 'completed_with_errors' : 'completed') : 'cancelled';
            const now = new Date().toISOString();
            db.prepare('UPDATE kavita_auto_cover_bulk_jobs SET status=?, updated_at=?, finished_at=? WHERE id=?')
                .run(finalStatus, now, now, job.id);
        }
    } finally {
        kavitaAutoCoverBulkWorkerRunning = false;
        const pending = db.prepare("SELECT 1 FROM kavita_auto_cover_bulk_jobs WHERE status='queued' LIMIT 1").get();
        if (pending) setImmediate(processKavitaAutoCoverBulkJobs);
    }
}

function cancelKavitaAutoCoverBulkJob(id) {
    const existing = db.prepare('SELECT status FROM kavita_auto_cover_bulk_jobs WHERE id=?').get(String(id || ''));
    if (!existing) throw new Error('Bulk cover job not found.');
    if (!['queued', 'running'].includes(existing.status)) return getKavitaAutoCoverBulkJob(id);
    db.prepare('UPDATE kavita_auto_cover_bulk_jobs SET cancel_requested=1, updated_at=? WHERE id=?')
        .run(new Date().toISOString(), String(id));
    return getKavitaAutoCoverBulkJob(id);
}

function resumeKavitaAutoCoverBulkJobs() {
    const pending = db.prepare("SELECT 1 FROM kavita_auto_cover_bulk_jobs WHERE status IN ('queued','running') LIMIT 1").get();
    if (pending) setImmediate(processKavitaAutoCoverBulkJobs);
    return Boolean(pending);
}

function getCoverJobStatus(id) {
    const row = db.prepare('SELECT * FROM cover_update_jobs WHERE id=?').get(String(id));
    return row ? formatCoverJob(row) : null;
}

async function processCoverJobs() {
    if (coverWorkerRunning) return;
    coverWorkerRunning = true;
    try {
        while (true) {
            if (pipelinePromise) { await new Promise(resolve => setTimeout(resolve, 500)); continue; }
            const job = db.prepare("SELECT * FROM cover_update_jobs WHERE status IN ('queued','running') ORDER BY created_at LIMIT 1").get();
            if (!job) break;
            db.prepare("UPDATE cover_update_jobs SET status='running', updated_at=? WHERE id=?").run(new Date().toISOString(), job.id);
            const rule = getCoverRule(job.series);
            const isSuperseded = !rule || rule.last_job_id !== job.id;
            if (isSuperseded) {
                db.prepare("UPDATE cover_update_jobs SET status='superseded', updated_at=?, finished_at=? WHERE id=?")
                    .run(new Date().toISOString(), new Date().toISOString(), job.id);
                continue;
            }
            const item = db.prepare("SELECT * FROM cover_update_items WHERE job_id=? AND status='pending' ORDER BY id LIMIT 1").get(job.id);
            if (!item) {
                const finalStatus = job.errors ? 'completed_with_errors' : 'completed';
                const now = new Date().toISOString();
                db.prepare('UPDATE cover_update_jobs SET status=?, updated_at=?, finished_at=? WHERE id=?').run(finalStatus, now, now, job.id);
                continue;
            }
            if (pipelinePromise) continue;
            db.prepare("UPDATE cover_update_items SET status='running' WHERE id=?").run(item.id);
            let result;
            try {
                beginCoverMutation();
                if (await fs.pathExists(item.archive_path)) result = await applyCoverRuleToFile(item.archive_path, job.series);
                else result = { changed: false, skipped: true };
                db.prepare("UPDATE cover_update_items SET status='done', error=NULL WHERE id=?").run(item.id);
                db.prepare(`UPDATE cover_update_jobs SET done=done+1, applied=applied+?, skipped=skipped+?, updated_at=? WHERE id=?`)
                    .run(result?.changed ? 1 : 0, result?.skipped ? 1 : 0, new Date().toISOString(), job.id);
            } catch (error) {
                db.prepare("UPDATE cover_update_items SET status='error', error=? WHERE id=?").run(error.message, item.id);
                db.prepare('UPDATE cover_update_jobs SET done=done+1, errors=errors+1, updated_at=?, error=? WHERE id=?')
                    .run(new Date().toISOString(), error.message.slice(0, 1000), job.id);
                log(`[COVER JOB ERROR] ${path.basename(item.archive_path)}: ${error.message}`, 'WARN');
            } finally {
                endCoverMutation();
            }
            await new Promise(resolve => setImmediate(resolve));
        }
    } finally {
        coverWorkerRunning = false;
        const pending = db.prepare("SELECT 1 FROM cover_update_jobs WHERE status IN ('queued','running') LIMIT 1").get();
        if (pending && !pipelinePromise) setImmediate(processCoverJobs);
    }
}

function resumeCoverUpdateJobs() {
    const now = new Date().toISOString();
    db.prepare("UPDATE cover_update_items SET status='pending' WHERE status='running'").run();
    db.prepare("UPDATE cover_update_jobs SET status='queued', updated_at=? WHERE status='running'").run(now);
    const pending = db.prepare("SELECT 1 FROM cover_update_jobs WHERE status='queued' LIMIT 1").get();
    if (pending) setImmediate(processCoverJobs);
    return Boolean(pending);
}

function validateSeriesName(name) {
    const clean = String(name || '').trim();
    if (!clean || clean === '.' || clean === '..') return { valid: false, message: 'Enter a valid series folder name.' };
    if (!isLibrarySeriesFolderName(clean)) return { valid: false, message: 'That name is reserved for PanelKeeper or filesystem metadata.' };
    if (/[\\/\0]/.test(clean)) return { valid: false, message: 'A series name cannot contain path separators.' };
    if (process.platform === 'win32' && /[<>:"|?*]/.test(clean)) {
        return { valid: false, message: 'This name contains a character Windows cannot use in a folder name.' };
    }
    if (/[\x00-\x1f]/.test(clean)) return { valid: false, message: 'A series name cannot contain control characters.' };
    return { valid: true, value: clean };
}

function rotateLogIfNeeded(nextLineLength) {
    const configuredMB = Number(getSetting('logFileMaxMB', '2'));
    const maxBytes = Number.isFinite(configuredMB) && configuredMB >= 1 ? Math.min(configuredMB, 25) * 1024 * 1024 : DEFAULT_LOG_FILE_MAX_BYTES;
    let size = 0;
    try { size = fs.statSync(LOG_PATH).size; } catch (_) {}
    if (size + nextLineLength <= maxBytes) return;

    const backupPath = `${LOG_PATH}.1`;
    try { fs.unlinkSync(backupPath); } catch (_) {}
    try { fs.renameSync(LOG_PATH, backupPath); } catch (error) {
        try { fs.writeFileSync(LOG_PATH, ''); } catch (_) {}
    }
}

function log(message, type = 'INFO') {
    const timestamp = nowLocal();
    const safeMessage = String(message ?? '').replace(/[\r\n]+/g, ' ').slice(0, 4000);
    const line = `[${timestamp}] [${String(type).toUpperCase()}] ${safeMessage}`;
    console.log(line);

    try {
        db.prepare('INSERT INTO job_log (timestamp, message, type) VALUES (?, ?, ?)').run(timestamp, safeMessage, String(type).toUpperCase());
        logInsertCount++;
        if (logInsertCount >= 25) {
            logInsertCount = 0;
            const configuredRetention = Number(getSetting('logRetention', String(DEFAULT_LOG_RETENTION)));
            const keep = Number.isFinite(configuredRetention) ? Math.max(500, Math.min(50000, Math.floor(configuredRetention))) : DEFAULT_LOG_RETENTION;
            db.prepare('DELETE FROM job_log WHERE id NOT IN (SELECT id FROM job_log ORDER BY id DESC LIMIT ?)').run(keep);
        }
    } catch (error) {
        console.error('Failed to write database log:', error.message);
    }

    try {
        fs.ensureFileSync(LOG_PATH);
        rotateLogIfNeeded(Buffer.byteLength(line) + 1);
        fs.appendFileSync(LOG_PATH, `${line}\n`, 'utf8');
    } catch (error) {
        console.error('Failed to write log file:', error.message);
    }
}

async function sendNotification(message, options = {}) {
    const event = String(options.event || 'notification').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_').slice(0, 60) || 'notification';
    const preferences = notificationUtils.readNotificationPreferences(getSetting);
    if (!notificationUtils.shouldSendEvent(event, preferences)) {
        return { sent: false, skipped: true, reason: `The ${event.replace(/_/g, ' ')} notification is disabled in Settings.` };
    }

    const url = String(getSetting('webhookUrl', '')).trim();
    if (!url) return { sent: false, reason: 'No Home Assistant webhook URL is configured.' };
    if (typeof fetch !== 'function') return { sent: false, reason: 'This Node.js runtime does not provide global fetch; use Node.js 20.9 or newer.' };

    let parsedUrl;
    try { parsedUrl = new URL(url); }
    catch (_) { return { sent: false, reason: 'The webhook URL is not a valid absolute URL. Use the full Home Assistant /api/webhook/<id> address.' }; }
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
        return { sent: false, reason: 'The webhook URL must use http:// or https://.' };
    }
    const webhookMarker = '/api/webhook/';
    const webhookIndex = parsedUrl.pathname.indexOf(webhookMarker);
    const webhookId = webhookIndex >= 0 ? parsedUrl.pathname.slice(webhookIndex + webhookMarker.length).replace(/\/+$/g, '') : '';
    if (!webhookId || webhookId.includes('/')) {
        return { sent: false, reason: 'The URL must contain a complete Home Assistant webhook path: /api/webhook/<webhook_id>.' };
    }

    const testId = String(options.testId || crypto.randomUUID());
    const timestamp = new Date().toISOString();
    const finalMessage = options.details
        ? notificationUtils.buildPipelineMessage(event, options.details, preferences)
        : String(message || 'PanelKeeper notification.');
    const payload = notificationUtils.buildWebhookPayload(finalMessage, event, testId, timestamp, preferences);

    try {

        const response = await fetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Accept': 'application/json, text/plain, */*',
                'User-Agent': `PanelKeeper/${require('./package.json').version}`
            },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(12000),
            redirect: 'follow'
        });
        const responseText = (await response.text().catch(() => '')).replace(/[\r\n]+/g, ' ').trim().slice(0, 500);
        if (!response.ok) {
            const detail = responseText ? ` Response: ${responseText}` : '';
            return { sent: false, status: response.status, host: parsedUrl.host, testId, reason: `Home Assistant returned HTTP ${response.status} ${response.statusText || ''}.${detail}`.trim() };
        }
        let finalUrl = null;
        try { finalUrl = new URL(response.url || url); } catch (_) {}
        if (response.redirected && (!finalUrl || !finalUrl.pathname.includes(webhookMarker))) {
            return {
                sent: false,
                status: response.status,
                host: parsedUrl.host,
                testId,
                reason: 'The request was redirected away from the Home Assistant webhook endpoint. Check the configured base URL, reverse-proxy path, and authentication redirect.'
            };
        }
        return { sent: true, httpResponded: true, automationConfirmed: false, status: response.status, host: parsedUrl.host, response: responseText, testId, payload };
    } catch (error) {
        const failure = webhookErrorUtils.classifyWebhookError(error);
        return {
            sent: false,
            host: parsedUrl.host,
            testId,
            code: failure.code,
            reason: `${failure.label}${failure.code ? ` (${failure.code})` : ''}: ${error.message}.${failure.hint}`
        };
    }
}

function archiveIssueKind(error) {
    return ['ZIP64_UNSUPPORTED', 'MULTIDISK_UNSUPPORTED', 'ZIP_DIRECTORY_TOO_LARGE'].includes(error?.code) ? 'unsupported_archive' : 'bad_archive';
}

function inferSeriesForFilePath(filePath) {
    const resolved = path.resolve(filePath);
    const { sourceRoot, destRoot } = getRoots();
    if (destRoot && isWithin(destRoot, resolved) && !samePath(destRoot, resolved)) {
        return seriesNameFromPath(resolved, destRoot);
    }
    if (sourceRoot && isWithin(sourceRoot, resolved)) {
        return findMappedTargetForSourceFile(resolved)?.target_series || '';
    }
    return '';
}

const brokenRecoveryAlerts = { count:0, series:new Set() };
function queueBrokenRecoveryAlert(series) {
    brokenRecoveryAlerts.count++;
    if (series) brokenRecoveryAlerts.series.add(series);
}
function flushBrokenRecoveryAlerts() {
    if (!brokenRecoveryAlerts.count) return;
    const count = brokenRecoveryAlerts.count;
    const seriesCount = brokenRecoveryAlerts.series.size;
    brokenRecoveryAlerts.count=0; brokenRecoveryAlerts.series.clear();
    sendNotification(`PanelKeeper Automatic QC moved ${count} CBZ file(s) with confirmed broken pages to Recovery across ${seriesCount} manga. Open Recovery to inspect or restore them.`,
        { event:'broken_pages_recovered' }).then(result => {
            if (!result.sent && !result.skipped && result.reason && !result.reason.startsWith('No Home Assistant'))
                log(`Broken-page Recovery notification not sent: ${result.reason}`, 'WARN');
        }).catch(error=>log(`Broken-page Recovery notification failed: ${error.message}`,'WARN'));
}
const attentionAlertBatch = { count: 0, series: new Set(), timer: null };
function flushAttentionAlerts() {
    if (pipelinePromise || pipelineQcWorkerRunning || pipelineQcWorkerRequested ||
        (activeQcJob && activeQcJob.status === 'running')) {
        scheduleAttentionAlert();
        return;
    }
    if (attentionAlertBatch.timer) { clearTimeout(attentionAlertBatch.timer); attentionAlertBatch.timer = null; }
    if (!attentionAlertBatch.count) return;
    const count = attentionAlertBatch.count;
    const names = [...attentionAlertBatch.series];
    attentionAlertBatch.count = 0;
    attentionAlertBatch.series.clear();
    const seriesText = names.length ? ` across ${names.length} manga` : '';
    sendNotification(`PanelKeeper has ${count.toLocaleString()} new file(s) needing Attention${seriesText}. Review them in the Attention tab.`,
        { event: 'attention' }).then(result => {
            if (!result.sent && !result.skipped && result.reason && !result.reason.startsWith('No Home Assistant'))
                log(`Attention summary webhook was not delivered: ${result.reason}`, 'WARN');
        }).catch(error => log(`Attention summary webhook failed: ${error.message}`, 'WARN'));
}
function scheduleAttentionAlert() {
    if (attentionAlertBatch.timer) return;
    attentionAlertBatch.timer = setTimeout(() => {
        attentionAlertBatch.timer = null;
        flushAttentionAlerts();
    }, 120000);
    attentionAlertBatch.timer.unref?.();
}
function queueAttentionAlert(series) {
    attentionAlertBatch.count++;
    if (series) attentionAlertBatch.series.add(series);
    scheduleAttentionAlert();
}

const latestBrokenPageAudit = db.prepare(`SELECT details_json FROM activity_history
    WHERE category='image' AND action='broken_pages_detected' AND file_path=?
    ORDER BY id DESC LIMIT 1`);
function recordBrokenPagesDetected(filePath, series, broken, total, source, origin, stats) {
    if (!Number.isSafeInteger(Number(broken)) || Number(broken) < 1) return false;
    const fullPath = path.resolve(filePath);
    let previous = {};
    try { previous = JSON.parse(latestBrokenPageAudit.get(fullPath)?.details_json || '{}'); } catch (_) {}
    const size = Number(stats?.size || 0);
    const mtime = Math.floor(Number(stats?.mtimeMs || 0));
    if (previous.size === size && previous.mtime === mtime &&
        Number(previous.broken) === Number(broken)) return false;
    const context = source === 'downloads' ? 'Incoming Downloads' :
        source === 'automatic_qc' ? 'Automatic QC' : 'Full QC';
    return recordHistory({category:'image',action:'broken_pages_detected',origin,
        series,filePath:fullPath,
        summary:`${context} found ${broken} broken image page(s) in ${path.basename(fullPath)}.`,
        details:{broken,total,source,size,mtime}});
}

function recordFileIssue(filePath, kind, reason, stats) {
    const now = new Date().toISOString();
    const resolved = path.resolve(filePath);
    const size = stats?.size ?? 0;
    const mtime = stats?.mtimeMs ? Math.floor(stats.mtimeMs) : 0;
    const targetSeries = inferSeriesForFilePath(resolved);
    const prior = db.prepare("SELECT kind FROM file_issues WHERE path=? AND status='pending'").get(resolved);
    const wasPending = Boolean(prior);
    db.prepare(`
        INSERT INTO file_issues (path, kind, reason, target_series, size, mtime, created_at, updated_at, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')
        ON CONFLICT(path) DO UPDATE SET kind=excluded.kind, reason=excluded.reason,
            target_series=excluded.target_series, size=excluded.size, mtime=excluded.mtime,
            updated_at=excluded.updated_at, status='pending'
    `).run(resolved, kind, String(reason).slice(0, 2000), targetSeries, size, mtime, now, now);
    if (!wasPending) {

        const cause = String(reason || '').trim().replace(/[.\s]+$/, '');
        recordHistory({ category: 'attention', action: 'flagged_for_review',
            origin: pipelinePromise ? pipelineOrigin : pipelineQcWorkerRunning ? 'automatic' : 'system',
            series: targetSeries, filePath: resolved,
            summary: `Flagged ${path.basename(resolved)} for Attention (${String(kind).replace(/_/g, ' ')}).${cause ? ` ${cause.slice(0, 350)}.` : ''}`,
            details: { issueType: kind } });
        queueAttentionAlert(targetSeries);
    } else if (prior.kind !== kind) {

        recordHistory({category:'attention',action:'issue_reclassified',
            origin:pipelinePromise ? pipelineOrigin : pipelineQcWorkerRunning ? 'automatic' : 'system',
            series:targetSeries,filePath:resolved,
            summary:`Updated Attention finding for ${path.basename(resolved)}: ${prior.kind.replace(/_/g,' ')} → ${String(kind).replace(/_/g,' ')}.`,
            details:{before:prior.kind,after:kind}});
    }
}

const latestTerminalQualityAudit = db.prepare(`SELECT details_json FROM activity_history
    WHERE category='image' AND action=? AND file_path=? ORDER BY id DESC LIMIT 1`);
function recordTerminalQualityDetected(filePath, series, kind, count, source, origin, stats) {
    const action = kind === 'empty' ? 'empty_chapter_detected' : 'all_blacklisted_chapter_detected';
    const fullPath = path.resolve(filePath);
    const size = Number(stats?.size || 0), mtime = Math.floor(Number(stats?.mtimeMs || 0));
    let previous = {};
    try { previous = JSON.parse(latestTerminalQualityAudit.get(action, fullPath)?.details_json || '{}'); } catch (_) {}
    if (previous.size === size && previous.mtime === mtime && previous.totalPages === count) return false;
    return recordHistory({ category:'image', action, origin, series, filePath:fullPath,
        summary:kind === 'empty' ? `Found a CBZ with no chapter images: ${path.basename(fullPath)}.` :
            `Every chapter image in ${path.basename(fullPath)} matches the blacklist (${count} page(s)).`,
        details:{ totalPages:count, source, size, mtime } });
}

function resolveFileIssue(filePath) {
    db.prepare("UPDATE file_issues SET status='resolved', updated_at=? WHERE path=? AND status='pending'")
        .run(new Date().toISOString(), path.resolve(filePath));
}

function listCbzNames(entries) {
    return entries.filter(entry => entry.isFile() && path.extname(entry.name).toLowerCase() === '.cbz')
        .map(entry => entry.name)
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
}

function normalizeSpecialTitle(value) {
    return String(value || '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLocaleLowerCase();
}

async function listSeriesChapterFiles(seriesPath) {
    const files = [];
    const rootEntries = await fs.readdir(seriesPath, { withFileTypes: true }).catch(error => error.code === 'ENOENT' ? [] : Promise.reject(error));
    for (const name of listCbzNames(rootEntries)) files.push(path.join(seriesPath, name));
    const specialsPath = path.join(seriesPath, 'Specials');
    const specialEntries = await fs.readdir(specialsPath, { withFileTypes: true }).catch(error => error.code === 'ENOENT' ? [] : Promise.reject(error));
    for (const name of listCbzNames(specialEntries)) files.push(path.join(specialsPath, name));
    return files;
}

function assignSpecialNumber(series, seriesPath, chapter, { persist = true } = {}) {
    if (!chapter?.special) return chapter;
    const sourceKey = String(chapter.key || `special:${slugSpecialKey(chapter.specialTitle || chapter.label)}`);
    const title = String(chapter.specialTitle || chapter.additionalText || '').trim();
    const now = new Date().toISOString();
    const saved = db.prepare('SELECT special_number, special_title FROM series_special_numbers WHERE lower(series)=lower(?) AND special_key=?')
        .get(series, sourceKey);
    let number = Number(chapter.specialNumber || 0);
    if (!Number.isInteger(number) || number < 1) number = Number(saved?.special_number || 0);

    const used = new Set();
    let sameTitleNumber = null;
    if (!number) {
        const registry = db.prepare('SELECT special_number, special_title FROM series_special_numbers WHERE lower(series)=lower(?)').all(series);
        for (const row of registry) {
            if (Number(row.special_number) > 0) used.add(Number(row.special_number));
            if (title && normalizeSpecialTitle(row.special_title) === normalizeSpecialTitle(title)) sameTitleNumber = Number(row.special_number);
        }
        if (sameTitleNumber) number = sameTitleNumber;
    }
    if (!number && seriesPath && fs.existsSync(seriesPath)) {
        const candidates = [seriesPath, path.join(seriesPath, 'Specials')];
        for (const directory of candidates) {
            let entries = [];
            try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch (_) { continue; }
            for (const entry of entries) {
                if (!entry.isFile() || path.extname(entry.name).toLowerCase() !== '.cbz') continue;
                const parsed = parseSeriesChapter(entry.name, series);
                if (!parsed?.special || !Number.isInteger(Number(parsed.specialNumber)) || Number(parsed.specialNumber) < 1) continue;
                const existingNumber = Number(parsed.specialNumber);
                used.add(existingNumber);
                if (title && normalizeSpecialTitle(parsed.specialTitle || parsed.additionalText) === normalizeSpecialTitle(title)) sameTitleNumber = existingNumber;
            }
        }
        if (sameTitleNumber) number = sameTitleNumber;
    }
    if (!number) {
        number = 1;
        while (used.has(number)) number++;
    }
    if (!Number.isSafeInteger(number) || number < 1 || number > 9999) throw new Error('Special numbers must be from SP01 through SP9999.');

    if (persist) {
        db.prepare(`INSERT INTO series_special_numbers (series, special_key, special_number, special_title, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(series, special_key) DO UPDATE SET special_number=excluded.special_number,
                special_title=excluded.special_title, updated_at=excluded.updated_at`)
            .run(series, sourceKey, number, title, now, now);
    }

    const displayNumber = String(number).padStart(2, '0');
    chapter.specialNumber = number;
    chapter.number = number;
    chapter.specialTitle = title;
    chapter.additionalText = title;
    chapter.key = `special:${number}`;
    chapter.label = title ? `Special ${displayNumber} - ${title}` : `Special ${displayNumber}`;
    chapter.special = true;
    return chapter;
}

function slugSpecialKey(value) {
    return String(value || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 100) || 'untitled';
}

function buildChapterDestination(seriesPath, series, chapter, { persistSpecial = true } = {}) {
    if (chapter?.special) {
        assignSpecialNumber(series, seriesPath, chapter, { persist: persistSpecial });
        const specialsPath = path.join(seriesPath, 'Specials');
        const marker = `SP${String(chapter.specialNumber).padStart(2, '0')}`;
        const title = String(chapter.specialTitle || '').trim();
        const fileName = `${series} - ${marker}${title ? ` - ${title}` : ''}.cbz`;
        const targetPath = path.resolve(specialsPath, fileName);
        if (!isWithin(seriesPath, targetPath)) throw new Error('The Special destination escaped its manga folder.');
        return { directory: specialsPath, fileName, path: targetPath, chapter };
    }
    const volumePrefix = chapter?.volumeLabel ? `${chapter.volumeLabel} - ` : '';
    const archiveLabel = chapter?.isVolume || chapter?.volumeOnly
        ? (chapter.volumeLabel || chapter.label)
        : `${volumePrefix}${chapter.label}`;
    const fileName = `${series} - ${archiveLabel}.cbz`;
    const targetPath = path.resolve(seriesPath, fileName);
    if (!isWithin(seriesPath, targetPath)) throw new Error('The chapter destination escaped its manga folder.');
    return { directory: seriesPath, fileName, path: targetPath, chapter };
}

async function* walkCbzFiles(root, { onError = null } = {}) {
    if (!root || !(await fs.pathExists(root))) return;
    const skipNames = new Set(['node_modules', '.git', '$recycle.bin', '.hist', '.panelkeeper-recovery', '.panelkeeper-trash']);
    async function* visit(dir) {
        let entries;
        try {
            entries = await fs.readdir(dir, { withFileTypes: true });
        } catch (error) {
            if (onError) onError(dir, error);
            return;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
        for (const entry of entries) {
            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (skipNames.has(entry.name.toLowerCase()) || entry.name.toLowerCase().startsWith('.panelkeeper-')) continue;
                yield* visit(fullPath);
            } else if (entry.isFile() && path.extname(entry.name).toLowerCase() === '.cbz') {
                yield fullPath;
            }
        }
    }
    yield* visit(path.resolve(root));
}

async function discoverSourceSeries(sourceRoot, destRoot) {
    const results = [];
    const folderMode = ['auto', 'direct', 'nested'].includes(String(getSetting('sourceFolderMode', 'auto')))
        ? String(getSetting('sourceFolderMode', 'auto')) : 'auto';
    const skipNames = new Set(['node_modules', '.git', '$recycle.bin', '.hist', '.panelkeeper-recovery', '.panelkeeper-trash']);

    async function visit(dir, depth) {
        let entries;
        try {
            entries = await fs.readdir(dir, { withFileTypes: true });
        } catch (error) {
            log(`Cannot read source directory "${dir}": ${error.message}`, 'ERROR');
            return;
        }
        const cbz = entries.filter(entry => entry.isFile() && path.extname(entry.name).toLowerCase() === '.cbz');
        const relativeDepth = depth;
        const isSeriesDepth = folderMode === 'auto'
            ? relativeDepth >= 1
            : folderMode === 'direct' ? relativeDepth === 1 : relativeDepth >= 2;
        if (dir !== sourceRoot && cbz.length && isSeriesDepth) {
            results.push({ name: path.basename(dir), path: dir, count: cbz.length });
            return;
        }

        if (folderMode === 'direct' && relativeDepth >= 1) return;
        if (depth >= 6) return;
        entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
        for (const entry of entries) {
            if (!entry.isDirectory() || skipNames.has(entry.name.toLowerCase()) || entry.name.toLowerCase().startsWith('.panelkeeper-')) continue;
            const child = path.join(dir, entry.name);

            if (destRoot && (samePath(destRoot, child) || isWithin(destRoot, child))) continue;
            await visit(child, depth + 1);
        }
    }

    await visit(path.resolve(sourceRoot), 0);
    return results;
}

function attachDiscoveredPathToMapping(mapping, source) {
    if (!mapping || !source?.path || !mapping.id) return false;
    const resolvedPath = path.resolve(source.path);
    const pathOwner = db.prepare('SELECT mapping_id FROM series_mapping_sources WHERE source_path=?').get(resolvedPath);
    if (pathOwner) return Number(pathOwner.mapping_id) === Number(mapping.id);

    const legacyOwner = db.prepare('SELECT id FROM series_mappings WHERE source_path=? AND id<>? LIMIT 1')
        .get(resolvedPath, mapping.id);
    if (legacyOwner) return false;

    const now = new Date().toISOString();
    const inserted = db.prepare(`INSERT OR IGNORE INTO series_mapping_sources
        (mapping_id, source_folder, source_path, source_file_count, last_seen)
        VALUES (?, ?, ?, ?, ?)`)
        .run(mapping.id, source.name || mapping.source_folder, resolvedPath, Number(source.count || 0), now);

    if (inserted.changes) {

        const current = db.prepare('SELECT source_path FROM series_mappings WHERE id=?').get(mapping.id);
        if (!current?.source_path) {
            db.prepare('UPDATE series_mappings SET source_path=?, source_file_count=?, source_last_seen=? WHERE id=?')
                .run(resolvedPath, Number(source.count || 0), now, mapping.id);
        }
        log(`[MAPPING AUTO-ATTACHED] Exact source title "${source.name || mapping.source_folder}" found at another path; attached it to "${mapping.target_series}" (${resolvedPath}).`);
        return true;
    }
    const saved = db.prepare('SELECT mapping_id FROM series_mapping_sources WHERE source_path=?').get(resolvedPath);
    return Number(saved?.mapping_id) === Number(mapping.id);
}

function autoAttachExactTitlePaths(sourceSeries, mappingRows) {
    const byTitle = new Map();
    for (const mapping of mappingRows || []) {
        if (!mapping.active) continue;
        const key = String(mapping.source_folder || '').trim().toLowerCase();
        if (!key) continue;
        if (!byTitle.has(key)) byTitle.set(key, []);
        byTitle.get(key).push(mapping);
    }
    let attached = 0;
    for (const source of sourceSeries || []) {
        const matches = byTitle.get(String(source.name || '').trim().toLowerCase()) || [];

        if (matches.length !== 1) continue;
        const resolvedPath = path.resolve(source.path);
        const before = db.prepare('SELECT mapping_id FROM series_mapping_sources WHERE source_path=?').get(resolvedPath);
        if (!before && attachDiscoveredPathToMapping(matches[0], source)) {
            attached++;
        } else if (before && Number(before.mapping_id) === Number(matches[0].id)) {
            db.prepare(`UPDATE series_mapping_sources SET source_folder=?, source_file_count=?, last_seen=? WHERE source_path=? AND mapping_id=?`)
                .run(source.name || matches[0].source_folder, Number(source.count || 0), new Date().toISOString(), resolvedPath, matches[0].id);
        }
    }
    return attached;
}

function autoMapExactLibraryTitles(sourceSeries, destinationSeries) {
    const titleGroups = new Map();
    for (const source of sourceSeries) {
        const key = String(source.name || '').trim().toLocaleLowerCase();
        if (!key) continue;
        if (!titleGroups.has(key)) titleGroups.set(key, []);
        titleGroups.get(key).push(source);
    }
    const allMappings = db.prepare('SELECT * FROM series_mappings').all();
    const existing = allMappings.filter(mapping => mapping.active);
    autoAttachExactTitlePaths(sourceSeries, existing);

    const existingTitles = new Set(allMappings.map(row => String(row.source_folder).trim().toLocaleLowerCase()));
    const names = new Map();
    for (const title of destinationSeries) {
        const key = String(title).trim().toLocaleLowerCase();
        if (!names.has(key)) names.set(key, []);
        names.get(key).push(title);
    }
    for (const [key, sources] of titleGroups) {
        if (existingTitles.has(key) || names.get(key)?.length !== 1 || !sources.length) continue;

        const occupied = sources.some(source => db.prepare('SELECT 1 FROM series_mapping_sources WHERE source_path=?')
            .get(path.resolve(source.path)));
        if (occupied) continue;
        const destName = names.get(key)[0];
        try {
            const now = new Date().toISOString();
            const primary = sources[0];
            const result = db.prepare(`INSERT INTO series_mappings
                (source_folder, target_series, active, source_path, source_file_count, source_last_seen)
                VALUES (?, ?, 1, ?, ?, ?)`).run(primary.name, destName, path.resolve(primary.path), primary.count, now);
            const mapping = { id: Number(result.lastInsertRowid), active: 1, source_folder: primary.name,
                source_path: path.resolve(primary.path), target_series: destName };
            autoAttachExactTitlePaths(sources, [mapping]);
            existingTitles.add(key);
            log(`Auto-mapped exact folder title: "${primary.name}" -> "${destName}" (${sources.length} physical path(s)).`);
            recordHistory({ category: 'pipeline', action: 'series_auto_mapped',
                origin: pipelinePromise ? pipelineOrigin : 'manual', series: destName,
                filePath: path.resolve(primary.path), relatedPath: path.join(getRoots().destRoot, destName),
                summary: `Auto-mapped ${primary.name} to the existing library series ${destName} (${sources.length} source path(s)).` });
        } catch (error) { log(`[MAPPING] Exact-title mapping for "${sources[0].name}" failed: ${error.message}`, 'WARN'); }
    }
}

function clearQcIssueFlag(filePath, issueName) {
    const resolved = path.resolve(filePath);
    const row = qcDb.prepare('SELECT size, mtime, issues, reason, core_issues FROM qc_cache WHERE path=?').get(resolved);
    if (!row) return;
    let issues = [];
    try { issues = JSON.parse(row.issues || '[]'); } catch (_) {}
    const remaining = issues.filter(issue => issue !== issueName);
    if (!remaining.length) {
        qcDb.prepare('DELETE FROM qc_cache WHERE path=?').run(resolved);
        return;
    }
    const stats = fs.statSync(resolved, { throwIfNoEntry: false });
    if (!stats) {
        qcDb.prepare('DELETE FROM qc_cache WHERE path=?').run(resolved);
        return;
    }

    const segmented = require('./utils/qc-segmented-cache');
    let rawCore = null;
    try { if (row.core_issues !== null) rawCore = JSON.parse(row.core_issues).filter(item => item !== issueName); } catch (_) {}
    qcDb.prepare(`UPDATE qc_cache SET size=?, mtime=?, issues=?, has_issues=?, scanned_at=?, parser_version=?, core_issues=? WHERE path=?`)
        .run(stats.size, Math.floor(stats.mtimeMs), JSON.stringify(remaining), remaining.length ? 1 : 0,
            new Date().toISOString(), QC_ANALYSIS_VERSION,rawCore ? JSON.stringify(rawCore) : null,resolved);
    if (segmented.PAGE_ISSUES.has(issueName)) {
        qcDb.prepare('DELETE FROM qc_page_analysis WHERE path=?').run(resolved);
        qcDb.prepare('DELETE FROM qc_blacklist_matches WHERE path=?').run(resolved);
    }
}

function findMappedTargetForSourceFile(filePath) {
    const resolved = path.resolve(filePath);
    const rows = db.prepare(`SELECT s.source_path, m.target_series, m.id
        FROM series_mapping_sources s JOIN series_mappings m ON m.id=s.mapping_id
        WHERE m.active=1`).all();
    const legacy = db.prepare('SELECT source_path, target_series, id FROM series_mappings WHERE active=1 AND source_path<>\'\'').all();
    const candidates = [...rows, ...legacy].filter(row => row.source_path && isWithin(row.source_path, resolved));
    candidates.sort((a, b) => path.resolve(b.source_path).length - path.resolve(a.source_path).length);
    return candidates[0] || null;
}

async function findChapterCollision(targetPath, targetSeriesName, chapter, sourceFile) {
    const destination = buildChapterDestination(targetPath, targetSeriesName, chapter);
    if (await fs.pathExists(destination.path) && !samePath(destination.path, sourceFile)) return destination.path;
    for (const candidatePath of await listSeriesChapterFiles(targetPath)) {
        if (samePath(candidatePath, sourceFile)) continue;
        const parsed = parseSeriesChapter(path.basename(candidatePath), targetSeriesName);
        if (parsed && parsed.key === chapter.key) return candidatePath;
    }
    return null;
}

function savePendingConflict(sourcePath, destinationPath, targetSeriesName, chapter, decisionReason = '', comparison = null) {
    const now = new Date().toISOString();
    let sourceSize = 0;
    let destinationSize = 0;
    try { sourceSize = fs.statSync(sourcePath).size; } catch (_) {}
    try { destinationSize = fs.statSync(destinationPath).size; } catch (_) {}
    const resolvedSource = path.resolve(sourcePath);
    const resolvedDestination = path.resolve(destinationPath);
    const existing = db.prepare("SELECT id FROM pending_conflicts WHERE source_path=? AND destination_path=? AND status='pending'")
        .get(resolvedSource, resolvedDestination);
    const details = [String(decisionReason || '').slice(0, 2000), comparison?.sourcePageCount || 0, comparison?.libraryPageCount || 0];
    if (existing) {
        db.prepare('UPDATE pending_conflicts SET source_size=?, destination_size=?, decision_reason=?, source_page_count=?, destination_page_count=?, updated_at=? WHERE id=?')
            .run(sourceSize, destinationSize, ...details, now, existing.id);
        const fromPipeline = Boolean(pipelinePromise);
        if (!fromPipeline || !existingConflictsSeenThisPipeline.has(existing.id)) {
            if (fromPipeline) {
                existingConflictsSeenThisPipeline.add(existing.id);
                currentPipelineExistingConflicts++;
            }
            recordHistory({ category: 'conflict', action: 'existing_conflict_encountered',
                origin: fromPipeline ? pipelineOrigin : pipelineQcWorkerRunning ? 'automatic' : 'system',
                series: targetSeriesName, filePath: resolvedSource, relatedPath: resolvedDestination,
                summary: `Chapter Conflict #${existing.id} is still pending for ${targetSeriesName} ${chapter.label}; incoming and library versions remain in review.`,
                details: { conflictId: existing.id, chapterLabel: String(chapter.label || ''),
                    reason: String(decisionReason || '').slice(0, 400), alreadyPending: true } });
        }
        return existing.id;
    }
    const result = db.prepare(`INSERT INTO pending_conflicts
        (source_path, destination_path, target_series, chapter_key, chapter_label, source_size, destination_size, decision_reason, source_page_count, destination_page_count, created_at, updated_at, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`)
        .run(resolvedSource, resolvedDestination, targetSeriesName, chapter.key, chapter.label, sourceSize, destinationSize, ...details, now, now);
    const conflictId = Number(result.lastInsertRowid);
    const fromPipeline = Boolean(pipelinePromise);
    const fromAutomaticQc = pipelineQcWorkerRunning && !fromPipeline;
    if (fromPipeline) currentPipelineConflictsQueued++;
    else if (fromAutomaticQc) automaticQcConflictsQueued++;
    const { sourceRoot, destRoot } = getRoots();
    const sourceRole = sourceRoot && isWithin(sourceRoot, resolvedSource) ? 'incoming download'
        : destRoot && isWithin(destRoot, resolvedSource) ? 'library copy A' : 'chapter copy A';
    const destinationRole = destRoot && isWithin(destRoot, resolvedDestination) ? 'library copy B' : 'chapter copy B';
    recordHistory({ category: 'conflict', action: 'conflict_queued',
        origin: fromPipeline ? pipelineOrigin : fromAutomaticQc ? 'automatic' : 'system',
        series: targetSeriesName, filePath: resolvedSource, relatedPath: resolvedDestination,
        summary: `Queued Chapter Conflict #${conflictId} for ${targetSeriesName} ${chapter.label}: ${sourceRole} (${path.basename(resolvedSource)}) versus ${destinationRole} (${path.basename(resolvedDestination)}).`,
        details: { conflictId, chapterLabel: String(chapter.label || ''), sourceRole, destinationRole,
            reason: String(decisionReason || '').slice(0, 300),
            trigger: fromPipeline ? 'Incoming pipeline' : fromAutomaticQc ? 'Automatic QC' : 'Library review' } });
    sendNotification(`PanelKeeper has a chapter conflict: ${targetSeriesName} ${chapter.label}. Review the two versions in Chapter Conflicts.`, { event: 'conflicts' }).catch(() => {});
    return conflictId;
}

async function buildChapterIndex(targetPath, targetSeriesName) {
    const lookup = new Map();
    for (const filePath of await listSeriesChapterFiles(targetPath)) {
        const name = path.basename(filePath);
        const chapter = parseSeriesChapter(name, targetSeriesName);
        if (chapter) {
            if (chapter.special) assignSpecialNumber(targetSeriesName, targetPath, chapter);
            if (!lookup.has(chapter.key)) lookup.set(chapter.key, filePath);
        }
    }
    return lookup;
}

async function autoResolveChapterCollision(sourceFile, existingFile, canonicalPath, targetSeriesName, chapter, sourceDirectory, sourceQuality = null) {
    const existingDirectory = await zip.readZipDirectory(existingFile);
    const comparison = await zip.compareImageCoverage(sourceFile, sourceDirectory, existingFile, existingDirectory, { sourceQuality });
    const { destRoot, sourceRoot } = getRoots();

    if (comparison.relation === 'source_superset') {
        if (!isWithin(destRoot, existingFile) || (!isWithin(sourceRoot, sourceFile) && !isWithin(destRoot, sourceFile))) {
            return { resolved: false, reason: 'A path safety check prevented an automatic upgrade.' };
        }
        if (await fs.pathExists(canonicalPath) && !samePath(canonicalPath, existingFile)) {
            return { resolved: false, reason: 'A second CBZ already occupies the canonical chapter filename. Automatic replacement was stopped to protect both library copies.' };
        }
        const recovered = await createRecoveryForPath(existingFile, targetSeriesName, 'available', {
            action: 'library_copy_archived_for_upgrade', origin: 'automatic',
            reason: 'Previous library chapter archived before installing a verified incoming chapter upgrade.',
            details: { comparison: comparison.relation, matchingPages: comparison.verifiedPages }
        });
        try {
            await fs.move(sourceFile, canonicalPath, { overwrite: false });
        } catch (error) {
            if (!(await fs.pathExists(existingFile)) && await fs.pathExists(recovered.backupPath)) {
                try { await restoreArchivedCopyAfterFailure(recovered); }
                catch (rollbackError) {
                    log(`[RECOVERY] CRITICAL: Could not roll back failed upgrade; previous CBZ remains in Recovery #${recovered.id}: ${rollbackError.message}`, 'ERROR');
                    throw new Error(`Upgrade failed: ${error.message}. Previous version is preserved in Recovery #${recovered.id}; rollback also failed: ${rollbackError.message}`, {cause:error});
                }
            }
            throw error;
        }
        qcDb.prepare('DELETE FROM qc_cache WHERE path IN (?, ?)').run(path.resolve(sourceFile), path.resolve(canonicalPath));
        db.prepare('DELETE FROM chapter_overrides WHERE path=?').run(path.resolve(sourceFile));
        resolveFileIssue(sourceFile);
        log(`[AUTO UPGRADE] ${targetSeriesName} ${chapter.label}: the download contains every existing library image in order plus additional images. Previous version moved to Recovery (${comparison.verifiedPages} matching images verified).`);
        return { resolved: true, relation: comparison.relation };
    }

    if (comparison.relation === 'library_superset' || comparison.relation === 'identical') {
        if (isWithin(destRoot, sourceFile)) {
            await createRecoveryForPath(sourceFile, targetSeriesName, 'available', {
                action: comparison.relation === 'identical' ? 'identical_download_archived' : 'incomplete_download_archived',
                origin: 'automatic',
                reason: comparison.relation === 'identical'
                    ? 'Incoming duplicate archived: downloaded and library chapters have identical images in identical order.'
                    : 'Download not imported: the library chapter already contains every downloaded image in the same order.',
                details: { comparison: comparison.relation, libraryChapter: path.basename(existingFile) }
            });
        } else if (isWithin(sourceRoot, sourceFile)) {

            await createRecoveryForPath(sourceFile, targetSeriesName, 'available', {
                action: comparison.relation === 'identical' ? 'identical_download_archived' : 'incomplete_download_archived',
                origin: 'automatic',
                reason: comparison.relation === 'identical'
                    ? 'Incoming duplicate archived: downloaded and library chapters have identical images in identical order.'
                    : 'Download not imported: the library chapter already contains every downloaded image in the same order.',
                details: { comparison: comparison.relation, libraryChapter: path.basename(existingFile) }
            });
        } else {
            return { resolved: false, reason: 'The duplicate source is outside the configured source and destination roots.' };
        }
        qcDb.prepare('DELETE FROM qc_cache WHERE path=?').run(path.resolve(sourceFile));
        db.prepare('DELETE FROM chapter_overrides WHERE path=?').run(path.resolve(sourceFile));
        resolveFileIssue(sourceFile);
        log(comparison.relation === 'identical'
            ? `[AUTO DUPLICATE] ${targetSeriesName} ${chapter.label}: the downloaded and library chapters contain identical images in identical order. Moved the incoming duplicate into Recovery.`
            : `[AUTO KEEP] ${targetSeriesName} ${chapter.label}: every downloaded image is already present in the library version in the same order. Archived the downloaded copy without importing it.`);
        return { resolved: true, relation: comparison.relation };
    }

    return { resolved: false, reason: comparison.reason || 'The two versions could not be ranked safely.', comparison };
}

async function applyComicInfoUpdateToArchive(filePath, series, parsed = null, { createRecovery = true } = {}) {
    const current = await zip.readComicInfoText(filePath);

    if (!current.exists) return { changed: false, policy: 'update', missingComicInfo: true };
    const context = getComicInfoChapterContext(filePath, series, parsed);
    const xml = comicInfoUtils.updateComicInfoIdentity(current.xml, context);
    if (current.xml.trim() === xml.trim()) return { changed: false, policy: 'update' };
    const snapshot = createRecovery ? await createRecoverySnapshotForPath(filePath, series) : null;
    const result = await zip.writeComicInfoInPlace(filePath, xml);
    db.prepare('DELETE FROM processed_files WHERE path=?').run(path.resolve(filePath));
    return { changed: true, policy: 'update', result, recoveryId: snapshot?.id || null };
}

async function applyComicInfoPolicyToIncoming(filePath, series, parsed = null, { generatedArchive = false } = {}) {
    const policy = getComicInfoPolicy(series);
    if (policy === 'leave') return { changed: false, policy };
    const current = await zip.readComicInfoText(filePath);
    const { destRoot } = getRoots();
    const isExistingLibraryArchive = !generatedArchive && Boolean(destRoot && isWithin(destRoot, path.resolve(filePath)));
    if (policy === 'remove') {
        if (!current.exists) return { changed: false, policy };
        if (isExistingLibraryArchive) await createRecoverySnapshotForPath(filePath, series);
        const result = await zip.removeComicInfoInPlace(filePath);
        return { changed: Boolean(result.removedCount), policy, result };
    }
    if (policy === 'update') {
        return applyComicInfoUpdateToArchive(filePath, series, parsed, { createRecovery: isExistingLibraryArchive });
    }
    const template = getComicInfoTemplate(series);
    if (!template) {
        log(`[COMICINFO] ${policy} is selected for ${series}, but no global or series template is saved. The incoming XML was left unchanged.`, 'WARN');
        return { changed: false, policy, missingTemplate: true };
    }
    const chapterTemplate = comicInfoUtils.renderComicInfoTemplate(template, getComicInfoChapterContext(filePath, series, parsed));
    const xml = policy === 'replace'
        ? comicInfoUtils.validateComicInfoXml(chapterTemplate)
        : current.exists ? comicInfoUtils.upgradeComicInfoXml(current.xml, chapterTemplate) : comicInfoUtils.validateComicInfoXml(chapterTemplate);
    if (current.exists && current.xml.trim() === xml.trim()) return { changed: false, policy };
    if (isExistingLibraryArchive) await createRecoverySnapshotForPath(filePath, series);
    const result = await zip.writeComicInfoInPlace(filePath, xml);
    return { changed: true, policy, result };
}

function trackPipelineQcCandidate(candidate) {
    if (pipelinePromise && candidate) pipelineQcCandidates.add(path.resolve(candidate));
}

async function removeVerifiedImagePages(filePath, series, inspection, { mode, automaticQcActions = null, selectedEntries = null, manualChoices = null, manualVerified = false } = {}) {

    const assertAuthorized = () => {
        if (!mayRemoveImagePages({ mode, readSetting: getSetting, automaticQcActions })) {
            throw new Error('Page removal is not authorized by the current Automatic QC handling choices. No pages were deleted.');
        }
    };
    assertAuthorized();
    const assertCurrentImageLists = () => {
        if (inspection.imageListRevision !== currentBlacklistRevision() ||
            (inspection.imageFamilyRevision != null && inspection.imageFamilyRevision !== currentImageFamilyRevision())) {
            throw new Error('The image blacklist, whitelist, or visual matching rules changed after inspection. Recheck this CBZ before page removal.');
        }
    };
    assertCurrentImageLists();
    if (mode !== 'attention' && !inspection.duplicates.length && !inspection.blanks.length) throw new Error('There are no verified removable page candidates.');
    const before = await fs.stat(filePath);
    if (before.size !== inspection.size || before.mtimeMs !== inspection.mtimeMs) throw new Error('The chapter changed after inspection. Recheck before removing pages.');
    const directory = await zip.readZipDirectory(filePath);
    const current = directory.entries;
    if (inspection.removable.some(index => !current.some(entry => entry.index === index))) throw new Error('The page list changed.');
    const currentPlan = (quality = inspection, archive = directory) => {
        const live = mode === 'automatic' ? getAutomaticQcActions(getSetting) : null;

        if (mode === 'automatic' && (!automaticQcActions || [
            'removeDuplicatePages', 'removeBlankPages',
            'duplicateKeepConsecutive', 'duplicateRemoveNonAdjacent', 'duplicateRemoveBookends',
            'blankFirstOnly', 'noReviewDuplicates', 'noReviewBlanks'
        ].some(key => live[key] !== automaticQcActions[key]))) {
            throw new Error('Automatic QC handling settings changed during this operation. Recheck the CBZ before page cleanup.');
        }
        return planImagePageRemoval(quality, archive, {
            mode, selectedEntries, manualChoices, manualVerified,
            allowVisualBlacklistReview: mode === 'attention',
            allowDuplicates: Boolean(live?.removeDuplicatePages && automaticQcActions?.removeDuplicatePages),
            allowBlanks: Boolean(live?.removeBlankPages && automaticQcActions?.removeBlankPages),
            duplicateKeepConsecutive: Boolean(live?.duplicateKeepConsecutive),
            duplicateRemoveNonAdjacent: Boolean(live?.duplicateRemoveNonAdjacent),
            duplicateRemoveBookends: Boolean(live?.duplicateRemoveBookends),
            blankFirstOnly: Boolean(live?.blankFirstOnly),
            noReviewDuplicates: Boolean(live?.noReviewDuplicates && automaticQcActions?.noReviewDuplicates),
            noReviewBlanks: Boolean(live?.noReviewBlanks && automaticQcActions?.noReviewBlanks)
        });
    };
    const chosen = currentPlan();
    const actualPages = zip.imageEntries(directory, { includeUnsupported: true });
    const emptiesChapter = chosen.length === actualPages.length;

    const snapshot = await createRecoverySnapshotForPath(filePath, series, 'image-cleanup');
    try {
        const afterSnapshot = await fs.stat(filePath);
        if (afterSnapshot.size !== inspection.size || afterSnapshot.mtimeMs !== inspection.mtimeMs) {
            throw new Error('The chapter changed while its Recovery copy was being made. No pages were removed.');
        }
        assertAuthorized();
        assertCurrentImageLists();
        if (JSON.stringify(chosen) !== JSON.stringify(currentPlan()))
            throw new Error('Automatic QC handling changed during Recovery backup. No pages were removed.');
        const changed = await zip.deleteImageEntriesInPlace(filePath, chosen, { allowEmpty: emptiesChapter });
        qcDb.prepare('DELETE FROM qc_cache WHERE path=?').run(path.resolve(filePath));
        const { destRoot } = getRoots();
        if (destRoot && isWithin(destRoot, filePath)) {
            await scanLibrarySeriesDirectory(series).catch(error => log(`[IMAGE CLEANUP] Inventory refresh failed: ${error.message}`, 'WARN'));
        }
        const manuallyVerifiedVisualMatches = mode === 'attention' && manualVerified === true &&
            [...inspection.duplicates, ...(inspection.blacklisted || [])]
                .some(page => page.matchType === 'visual' && chosen.includes(page.index));
        recordHistory({ category: 'image', action: 'image_pages_removed', origin: mode === 'attention' ? 'manual' : 'automatic', series, filePath,
            recoveryId: snapshot.id, summary: `Removed ${changed.removed} selected image page(s) from ${path.basename(filePath)}; saved original to Recovery #${snapshot.id}.${changed.noChapterImagesRemain ? ' The CBZ now contains no chapter images and remains in active storage for bad-CBZ review.' : ''}`,
            details: { removedPages: changed.names, backupId: snapshot.id,
                handling: mode === 'automatic' ? {
                    duplicatePages: Boolean(automaticQcActions?.removeDuplicatePages),
                    duplicateKeepConsecutive: Boolean(automaticQcActions?.duplicateKeepConsecutive),
                    duplicateRemoveNonAdjacent: Boolean(automaticQcActions?.duplicateRemoveNonAdjacent),
                    duplicateRemoveBookends: Boolean(automaticQcActions?.duplicateRemoveBookends),
                    blankPages: Boolean(automaticQcActions?.removeBlankPages),
                    blankScope: automaticQcActions?.blankFirstOnly ? 'first' : 'all',
                    noReviewDuplicates: Boolean(automaticQcActions?.noReviewDuplicates),
                    noReviewBlanks: Boolean(automaticQcActions?.noReviewBlanks)
                } : { manual: true },
                manuallyVerifiedVisualMatches,
                noChapterImagesRemain: Boolean(changed.noChapterImagesRemain),
                resultClassification: changed.noChapterImagesRemain ? 'empty_image_chapter' : null } });
        if (changed.noChapterImagesRemain) {
            const after = await fs.stat(filePath);
            recordTerminalQualityDetected(filePath, series, 'empty', 0,
                'image_page_cleanup', mode === 'attention' ? 'manual' : 'automatic', after);
            log(`[IMAGE CLEANUP] ${path.basename(filePath)} now contains no chapter images after ${changed.removed} explicitly selected page removals. Original saved to Recovery #${snapshot.id}; the active CBZ remains for QC classification.`, 'WARN');
        }
        return { ...changed, recoveryId: snapshot.id };
    } catch (error) {

        throw error;
    }
}

async function archiveEmptyChapter(filePath, series, inspection, actions) {
    if (!mayArchiveEmptyCbz({inspection,actions,readSetting:getSetting})) return null;
    const absolute=path.resolve(filePath);
    const {sourceRoot,destRoot}=getRoots();
    const recoveryRoot=destRoot && path.join(path.resolve(destRoot),'.panelkeeper-recovery');
    const insideLibrary=Boolean(destRoot && isWithin(destRoot,absolute));
    const insideDownloads=Boolean(sourceRoot && isWithin(sourceRoot,absolute));
    if ((!insideLibrary && !insideDownloads) ||
        (recoveryRoot && isWithin(recoveryRoot,absolute)) ||
        path.extname(absolute).toLowerCase() !== '.cbz') return null;

    const stillUnreviewed=()=>{
        const issue=db.prepare("SELECT 1 FROM file_issues WHERE path=? AND status='pending' LIMIT 1").get(absolute);
        const conflict=db.prepare("SELECT 1 FROM pending_conflicts WHERE status='pending' AND (source_path=? OR destination_path=?) LIMIT 1").get(absolute,absolute);
        return !issue && !conflict;
    };
    if (!stillUnreviewed()) return null;
    const actual=await fs.realpath(absolute);
    const trustedRoots=await Promise.all([sourceRoot,destRoot].filter(Boolean)
        .map(root=>fs.realpath(root).catch(()=>null)));
    if (!trustedRoots.some(root=>root && isWithin(root,actual) && !samePath(root,actual))) return null;
    const inspected=await inspectPageQualityForPath(absolute);
    if (!mayArchiveEmptyCbz({inspection:inspected,actions,readSetting:getSetting}) || !stillUnreviewed()) return null;
    const before=await fs.stat(absolute);
    if (inspected.size!==before.size || inspected.mtimeMs!==before.mtimeMs) return null;

    const moved=await createRecoveryForPath(absolute,series,'available',{
        origin:'automatic',action:'empty_chapter_archived',recoveryKind:'empty-chapter',
        reason:'No usable chapter image pages remain in the CBZ; the independently enabled Empty CBZ action moved it to Recovery',
        issueKind:'empty_image_chapter',
        details:{totalPages:0,automaticQc:true,handling:{archiveEmptyCbz:true},recoveryPreservesOriginal:true}
    },()=>{
        const current=fs.statSync(absolute);
        return current.size===before.size && current.mtimeMs===before.mtimeMs &&
            stillUnreviewed() && mayArchiveEmptyCbz({inspection:inspected,actions,readSetting:getSetting});
    });
    qcDb.prepare('DELETE FROM qc_cache WHERE path=?').run(absolute);
    if (insideLibrary) await scanLibrarySeriesDirectory(series).catch(error=>
        log(`[QC EMPTY] Inventory refresh failed: ${error.message}`,'WARN'));
    log(`[QC EMPTY → RECOVERY #${moved.id}] ${path.basename(absolute)} had no chapter images.`, 'WARN');
    return moved;
}

async function archiveCompletelyBrokenChapter(filePath, series, inspection, actions) {
    if (!mayArchiveAllBrokenPages({ inspection, actions, readSetting: getSetting })) return null;
    const absolute = path.resolve(filePath);
    const { sourceRoot, destRoot } = getRoots();
    const recoveryRoot = destRoot && path.join(path.resolve(destRoot), '.panelkeeper-recovery');
    const insideLibrary = Boolean(destRoot && isWithin(destRoot, absolute));
    const insideDownloads = Boolean(sourceRoot && isWithin(sourceRoot, absolute));
    if (!(insideLibrary || insideDownloads) ||
        (recoveryRoot && isWithin(recoveryRoot, absolute)) ||
        path.extname(absolute).toLowerCase() !== '.cbz') return null;
    const actualPath = await fs.realpath(absolute);
    const trustedRoots = await Promise.all([sourceRoot, destRoot].filter(Boolean)
        .map(root => fs.realpath(root).catch(() => null)));
    if (!trustedRoots.some(root => root && isWithin(root, actualPath) && !samePath(root, actualPath))) return null;
    const checked = await inspectPageQualityForPath(absolute);
    if (!mayArchiveAllBrokenPages({ inspection: checked, actions, readSetting: getSetting })) return null;
    const current = await fs.stat(absolute);
    if (checked.size !== current.size || checked.mtimeMs !== current.mtimeMs ||
        !mayArchiveAllBrokenPages({ inspection: checked, actions, readSetting: getSetting })) return null;
    const active = getAutomaticQcActions(getSetting);
    const decision = brokenRecoveryDecision({inspection:checked,actions,readSetting:getSetting});
    if (!decision.eligible) return null;
    const partial = decision.kind !== 'all';
    const selectedScope = active.brokenAnyPage && actions?.brokenAnyPage ? 'any' : 'all';
    const noReviewEnabled = Boolean(active.noReviewBroken && actions?.noReviewBroken);
    const recoveryKind = !partial ? 'all-broken-pages' : decision.noReviewApplied ? 'broken-pages-no-review' : 'broken-pages-any';
    const recoveryAction = !partial ? 'all_broken_pages_archived' : decision.noReviewApplied
        ? 'damaged_chapter_no_review_archived' : 'damaged_chapter_auto_archived';
    const why = decision.kind==='all' ? 'every page is broken' : decision.kind==='majority'
        ? 'most chapter pages are broken' : decision.kind==='interior' ? 'a broken page is inside the chapter'
        : 'the selected no-review setting allows edge-only damage';
    const moved = await createRecoveryForPath(absolute, series, 'available', {
        origin:'automatic', action:recoveryAction, recoveryKind,
        reason:`${checked.broken.length} of ${checked.total} pages confirmed broken (${why}); Automatic QC archived the intact CBZ`,
        issueKind:'broken_image_page',
        details:{ brokenPages:checked.broken.length,totalPages:checked.total,automaticQc:true,
            handling:{brokenScope:selectedScope,noReview:noReviewEnabled,noReviewApplied:decision.noReviewApplied,
                decision:decision.kind}, recoveryPreservesOriginal:true }
    }, () => {

        const latest = fs.statSync(absolute);
        return latest.size === checked.size && latest.mtimeMs === checked.mtimeMs &&
            mayArchiveAllBrokenPages({ inspection: checked, actions, readSetting: getSetting });
    });
    qcDb.prepare('DELETE FROM qc_cache WHERE path=?').run(absolute);
    resolveFileIssue(absolute);
    if (insideLibrary) await scanLibrarySeriesDirectory(series).catch(error =>
        log(`[QC BROKEN PAGES] Inventory refresh failed: ${error.message}`, 'WARN'));
    log(`[QC BROKEN → RECOVERY #${moved.id}] ${path.basename(absolute)}: ${checked.broken.length}/${checked.total} broken chapter page(s).`, 'WARN');
    queueBrokenRecoveryAlert(series);
    return moved;
}

const STUDIO_INTENTS = new Set(['undecided','merge_split','page_edit']);
async function addStudioQueueItems(items) {
    if (!Array.isArray(items) || !items.length || items.length > 100)
        throw new Error('Select between 1 and 100 CBZ files to queue.');
    const getNext = qcDb.prepare('SELECT COALESCE(MAX(sort_order),0)+1 AS next FROM qc_studio_queue');
    const hasQueued = qcDb.prepare('SELECT id FROM qc_studio_queue WHERE path=?');
    const insert = qcDb.prepare(`INSERT INTO qc_studio_queue
        (path,origin,origin_id,series,intent,sort_order,file_size,file_mtime,queued_at)
        VALUES (?,?,?,?,?,?,?,?,?)`);
    let added = 0, existing = 0, failed = 0;
    const errors = [];
    for (const item of items) {
        try {
            const origin = String(item?.kind || '').toLowerCase();
            let fullPath, originId;
            if (origin === 'library') {
                fullPath = resolveLibraryArchivePath(item?.id);
                originId = fullPath;
            } else if (origin === 'qc') {
                fullPath = getQcInspectionTarget(item?.id).fullPath;
                originId = fullPath;
            } else if (origin === 'issue') {
                const found = resolveIssueArchive(item?.id);
                fullPath = found.fullPath;
                originId = String(Number(item.id));
            } else throw new Error('Only library and active image-review CBZs can be queued.');
            if (path.extname(fullPath).toLowerCase() !== '.cbz') throw new Error('Only CBZ files can enter Studio.');
            const {sourceRoot,destRoot} = getRoots();
            const allowed = [sourceRoot,destRoot].filter(Boolean);
            if (!allowed.some(root => isWithin(root,fullPath) && !samePath(root,fullPath))) throw new Error('CBZ is outside configured storage.');
            const actual = await fs.realpath(fullPath);
            const roots = await Promise.all(allowed.map(root => fs.realpath(root).catch(()=>null)));
            if (!roots.some(root => root && isWithin(root,actual) && !samePath(root,actual))) throw new Error('CBZ symlink resolves outside configured storage.');
            const stat = await fs.stat(fullPath);
            if (!stat.isFile()) throw new Error('CBZ file does not exist.');
            if (hasQueued.get(fullPath)) { existing++; continue; }
            const intent = STUDIO_INTENTS.has(item?.intent) ? item.intent : 'undecided';
            insert.run(fullPath,origin,originId, inferSeriesForFilePath(fullPath)||'',intent,getNext.get().next,
                stat.size,Math.floor(stat.mtimeMs),new Date().toISOString());
            added++;
        } catch (error) {
            failed++;
            if (errors.length < 8) errors.push(error.message);
        }
    }
    if (!added && failed && !existing) throw new Error(errors[0] || 'No files could be queued.');
    return {success:true,added,existing,failed,errors};
}
async function listStudioQueue({ page=0, limit=100 }={}) {
    const size=Math.min(100,Math.max(5,Number(limit)||100));
    const total=qcDb.prepare('SELECT COUNT(*) AS count FROM qc_studio_queue').get().count;
    const maxPage=Math.max(0,Math.ceil(total/size)-1);
    const current=Math.max(0,Math.min(maxPage,Number(page)||0));
    const rows=qcDb.prepare('SELECT * FROM qc_studio_queue ORDER BY sort_order,id LIMIT ? OFFSET ?')
        .all(size,current*size);
    const items=await Promise.all(rows.map(async row => {
        const stat=await fs.stat(row.path).catch(()=>null);
        return {...row,filename:path.basename(row.path),exists:Boolean(stat?.isFile()),
            changed:Boolean(stat && (stat.size!==row.file_size || Math.floor(stat.mtimeMs)!==row.file_mtime))};
    }));
    return {items,total,page:current,pages:maxPage+1,limit:size};
}

async function moveStudioQueueSelectionToRecovery(ids) {
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 100)
        throw new Error('Select 1–100 queued chapters per Recovery request.');
    const keys = ids.map(Number);
    if (new Set(keys).size !== keys.length || keys.some(id => !Number.isSafeInteger(id) || id < 1))
        throw new Error('Invalid or duplicate Studio queue IDs.');
    const {sourceRoot, destRoot} = getRoots();
    if (!destRoot || getPathPresence(destRoot) !== true)
        throw new Error('The library Recovery storage is unavailable. No files were moved.');
    await yieldToPipeline();
    await waitForCoverMutations();
    beginQcMutation();
    const moved=[],failed=[],seriesToRescan=new Set();
    try {
        const allowed = await Promise.all([sourceRoot,destRoot].filter(Boolean)
            .map(root => fs.realpath(root).catch(() => null)));
        const recoveryPath=path.join(path.resolve(destRoot),'.panelkeeper-recovery');
        const recoveryReal=await fs.realpath(recoveryPath).catch(()=>null);
        for(const id of keys){
            try {
                const row=qcDb.prepare('SELECT * FROM qc_studio_queue WHERE id=?').get(id);
                if (!row) throw new Error('This chapter is no longer in the Studio queue.');
                const fullPath=path.resolve(row.path);
                if(path.extname(fullPath).toLowerCase()!=='.cbz' ||
                    isWithin(recoveryPath,fullPath) || samePath(recoveryPath,fullPath))
                    throw new Error('The queued file is not an active CBZ chapter.');
                const statLink=await fs.lstat(fullPath);
                if(!statLink.isFile())throw new Error('Only regular CBZ files can be moved to Recovery.');
                const real=await fs.realpath(fullPath);
                if(!allowed.some(root=>root && isWithin(root,real) && !samePath(root,real)) ||
                    (recoveryReal && (isWithin(recoveryReal,real) || samePath(recoveryReal,real))))
                    throw new Error('The queued file is outside the configured manga folders.');
                const stat=await fs.stat(fullPath);
                if(stat.size!==row.file_size || Math.floor(stat.mtimeMs)!==row.file_mtime)
                    throw new Error('Chapter changed since it was queued. Remove it and queue the current copy.');
                const libraryFile=isWithin(path.resolve(destRoot),fullPath);
                const series=(libraryFile ? seriesNameFromPath(fullPath,destRoot) : inferSeriesForFilePath(fullPath))
                    || row.series || 'Unsorted';
                const recovered=await createRecoveryForPath(fullPath,series,'available',{
                    action:'moved_to_recovery',origin:'manual',
                    reason:'Selected Studio chapter moved to Recovery by the user',
                    details:{studioQueueId:id,studioOrigin:row.origin}
                },()=>{
                    const current=qcDb.prepare('SELECT path,file_size,file_mtime FROM qc_studio_queue WHERE id=?').get(id);
                    return Boolean(current && samePath(current.path,fullPath) &&
                        current.file_size===row.file_size && current.file_mtime===row.file_mtime);
                });

                moved.push({id,recoveryId:recovered.id,filename:path.basename(fullPath)});
                if(libraryFile && series!=='Unsorted')seriesToRescan.add(series);
                try {
                    qcDb.prepare('DELETE FROM qc_studio_queue WHERE id=? AND path=?').run(id,fullPath);
                    qcDb.prepare('DELETE FROM qc_cache WHERE path=?').run(fullPath);
                    db.prepare('DELETE FROM processed_files WHERE path=?').run(fullPath);
                    db.prepare('DELETE FROM chapter_overrides WHERE path=?').run(fullPath);
                    db.prepare('DELETE FROM cover_insertions WHERE archive_path=?').run(fullPath);
                    db.prepare('DELETE FROM chapter_cover_insertions WHERE archive_path=?').run(fullPath);
                    db.prepare("UPDATE file_issues SET status='transferred',updated_at=?,reason=? WHERE path=? AND status='pending'")
                        .run(new Date().toISOString(),`Moved to Recovery #${recovered.id} from Studio.`,fullPath);
                } catch(error) {
                    log(`[STUDIO RECOVERY] Recovery #${recovered.id} succeeded but stale-record cleanup failed: ${error.message}`,'WARN');
                }
                log(`[STUDIO → RECOVERY #${recovered.id}] ${fullPath}`);
            }catch(error){
                failed.push({id,error:error.message});
                log(`[STUDIO → RECOVERY] Queue #${id}: ${error.message}`,'WARN');
            }
        }
        if(moved.length){
            const draft=qcDb.prepare('SELECT source_ids FROM qc_studio_merge_draft WHERE id=1').get();
            if(draft){
                try{
                    const sources=JSON.parse(draft.source_ids);
                    if(moved.some(item=>sources.includes(item.id)))
                        qcDb.prepare('DELETE FROM qc_studio_merge_draft WHERE id=1').run();
                }catch(error){log(`[STUDIO] Could not inspect saved merge draft: ${error.message}`,'WARN');}
            }
        }
        for(const series of seriesToRescan){
            await scanLibrarySeriesDirectory(series).catch(error=>
                log(`[STUDIO RECOVERY] Inventory refresh for ${series}: ${error.message}`,'WARN'));
        }
    }finally{endQcMutation();}
    return {success:failed.length===0,count:moved.length,moved,failed};
}

function saveStudioMergeDraft({ids,pages,page,revision,outputLabel}={}) {
    if (!Array.isArray(ids) || ids.length<2 || ids.length>8) throw new Error('Choose 2–8 Studio chapters.');
    const sourceIds=ids.map(Number), allowed=new Set(sourceIds);
    if (allowed.size!==sourceIds.length || sourceIds.some(id=>!Number.isSafeInteger(id)||id<1))
        throw new Error('Invalid Studio draft sources.');
    const selected=qcDb.prepare(`SELECT id FROM qc_studio_queue WHERE id IN (${ids.map(()=>'?').join(',')})`).all(...sourceIds);
    if (selected.length!==sourceIds.length) throw new Error('A Studio chapter is no longer queued.');
    if (!Array.isArray(pages) || !pages.length || pages.length>1200)
        throw new Error('The Studio draft must contain between 1 and 1,200 pages.');
    const keys=new Set();
    const cleanPages=pages.map(item=>{
        const tuple=Array.isArray(item);
        const sourceId=Number(tuple?item[0]:item?.sourceId),entryIndex=Number(tuple?item[1]:item?.entryIndex);
        const included=tuple ? item[2]===1 : item?.included;
        if (!allowed.has(sourceId)||!Number.isSafeInteger(entryIndex)||entryIndex<0||
            (tuple ? ![0,1].includes(item[2]) : typeof included!=='boolean')) throw new Error('Invalid Studio draft page.');
        const key=`${sourceId}:${entryIndex}`;
        if(keys.has(key))throw new Error('The Studio draft contains a repeated page.');
        keys.add(key);
        return {sourceId,entryIndex,included:Boolean(included)};
    });
    const pageNumber=Number(page), updatedRevision=Number(revision);
    if(!Number.isSafeInteger(pageNumber)||pageNumber<0||pageNumber>=Math.ceil(cleanPages.length/36)||
        !Number.isSafeInteger(updatedRevision)||updatedRevision<1)
        throw new Error('Invalid Studio draft page or revision.');
    const result=qcDb.prepare(`INSERT INTO qc_studio_merge_draft
        (id,source_ids,pages,page_number,revision,updated_at) VALUES(1,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET source_ids=excluded.source_ids,pages=excluded.pages,
        page_number=excluded.page_number,revision=excluded.revision,updated_at=excluded.updated_at
        WHERE excluded.revision>=qc_studio_merge_draft.revision`)
        .run(JSON.stringify(sourceIds),JSON.stringify({pages:cleanPages,outputLabel:String(outputLabel||'').slice(0,160)}),pageNumber,updatedRevision,new Date().toISOString());
    return {success:true,saved:Boolean(result.changes)};
}
async function getStudioMergeDraft() {
    const stored=qcDb.prepare('SELECT * FROM qc_studio_merge_draft WHERE id=1').get();
    if(!stored)return {draft:null};
    try {
        const ids=JSON.parse(stored.source_ids), raw=JSON.parse(stored.pages);
        const saved=Array.isArray(raw)?raw:raw.pages;
        const outputLabel=Array.isArray(raw)?'':String(raw.outputLabel||'');

        const plan=await previewStudioMergeQueue(ids);
        const current=plan.files.flatMap(file=>file.pages.map(p=>({
            sourceId:file.id,entryIndex:p.entryIndex,name:p.name,filename:file.filename,
            previewable:/\.(?:jpe?g|png|webp|gif|bmp|avif|jxl)$/i.test(p.name||'')
        })));
        if(saved.length!==current.length)throw new Error('The number of pages changed.');
        const lookup=new Map(current.map(p=>[`${p.sourceId}:${p.entryIndex}`,p]));
        const pages=saved.map(p=>{
            const match=lookup.get(`${p.sourceId}:${p.entryIndex}`);
            if(!match)throw new Error('An original chapter page changed.');
            lookup.delete(`${p.sourceId}:${p.entryIndex}`);
            return {...match,included:p.included===true};
        });
        if(lookup.size)throw new Error('The saved draft does not match its source pages.');
        return {draft:{ids,series:plan.series,pages,outputLabel,
            original:current.map(page=>({...page,included:true})),
            page:Math.max(0,Math.min(Number(stored.page_number)||0,Math.ceil(pages.length/36)-1)),updatedAt:stored.updated_at}};
    }catch(error){return {draft:null,warning:`Saved Studio draft needs attention: ${error.message}`};}
}
function discardStudioMergeDraft() {
    qcDb.prepare('DELETE FROM qc_studio_merge_draft WHERE id=1').run();
    return {success:true};
}

function changeStudioQueueItem(id, {intent}={}) {
    const key=Number(id);
    if (!Number.isSafeInteger(key) || key<=0 || !STUDIO_INTENTS.has(intent)) throw new Error('Choose a valid Studio task.');
    if (!qcDb.prepare('UPDATE qc_studio_queue SET intent=? WHERE id=?').run(intent,key).changes)
        throw new Error('Studio queue item not found.');
    return {success:true};
}
function moveStudioQueueItem(id, direction) {
    const key=Number(id);if (!Number.isSafeInteger(key)||key<=0 || ![-1,1].includes(Number(direction))) throw new Error('Invalid queue position.');
    return qcDb.transaction(() => {
        const current=qcDb.prepare('SELECT id,sort_order FROM qc_studio_queue WHERE id=?').get(key);
        if (!current) throw new Error('Studio queue item not found.');
        const other=qcDb.prepare(`SELECT id,sort_order FROM qc_studio_queue
            WHERE sort_order ${Number(direction)<0?'<':'>'} ? ORDER BY sort_order ${Number(direction)<0?'DESC':'ASC'} LIMIT 1`).get(current.sort_order);
        if (!other) return {success:true,changed:false};
        qcDb.prepare('UPDATE qc_studio_queue SET sort_order=? WHERE id=?').run(other.sort_order,key);
        qcDb.prepare('UPDATE qc_studio_queue SET sort_order=? WHERE id=?').run(current.sort_order,other.id);
        return {success:true,changed:true};
    })();
}

function listStudioQueueGroup(groupId) {
    const id=Number(groupId);
    if(!Number.isSafeInteger(id)||id<=0)throw new Error('Invalid Studio group.');
    const items=qcDb.prepare('SELECT id FROM qc_studio_queue WHERE group_id=? ORDER BY sort_order,id').all(id);
    if(!items.length)throw new Error('The Studio group is no longer queued.');
    return {groupId:id,ids:items.map(item=>item.id)};
}
function groupStudioQueueItems(ids, action='group') {
    if (!Array.isArray(ids) || !ids.length || ids.length>100) throw new Error('Select queued chapters.');
    const keys=[...new Set(ids.map(Number))];
    if (keys.some(id=>!Number.isSafeInteger(id)||id<=0)) throw new Error('Invalid Studio selection.');
    if (!['group','ungroup'].includes(action)) throw new Error('Invalid grouping operation.');
    if (action==='group' && keys.length<2) throw new Error('Select at least two chapters to group for merging.');
    return qcDb.transaction(() => {
        const idsList=keys.map(()=>'?').join(',');
        const found=qcDb.prepare(`SELECT id,series FROM qc_studio_queue WHERE id IN (${idsList})`).all(...keys);
        if (found.length!==keys.length) throw new Error('Refresh Studio; some selected queue entries no longer exist.');
        if (action==='group' && (!found[0].series || found.some(item=>String(item.series||'').toLocaleLowerCase()!==String(found[0].series).toLocaleLowerCase())))
            throw new Error('Choose chapters from the same series for a merge group.');
        const groupId=action==='group' ? qcDb.prepare('SELECT COALESCE(MAX(group_id),0)+1 AS next FROM qc_studio_queue').get().next : null;
        qcDb.prepare(`UPDATE qc_studio_queue SET group_id=?,intent=CASE WHEN ?='group' THEN 'merge_split' ELSE intent END
            WHERE id IN (${idsList})`).run(groupId,action,...keys);
        return {success:true,groupId,changed:keys.length};
    })();
}

async function previewStudioMergeQueue(ids) {
    if (!Array.isArray(ids) || ids.length<2 || ids.length>8)
        throw new Error('Select 2–8 queued chapters to preview a merge.');
    const keys=[...new Set(ids.map(Number))];
    if (keys.length!==ids.length || keys.some(id=>!Number.isSafeInteger(id)||id<=0))
        throw new Error('Invalid or repeated Studio selection.');
    const rows=qcDb.prepare(`SELECT * FROM qc_studio_queue WHERE id IN (${keys.map(()=>'?').join(',')})
        ORDER BY sort_order,id`).all(...keys);
    if (rows.length!==keys.length) throw new Error('Refresh Studio; some selected chapters are no longer queued.');
    const series=String(rows[0].series||'');
    if (!series || rows.some(row=>String(row.series||'').toLocaleLowerCase()!==series.toLocaleLowerCase()))
        throw new Error('A merge preview must contain chapters from one mapped series.');
    const {sourceRoot,destRoot}=getRoots();
    const allowed=await Promise.all([sourceRoot,destRoot].filter(Boolean).map(root=>fs.realpath(root).catch(()=>null)));
    const files=[];
    let pageCount=0;
    for (const row of rows) {
        const real=await fs.realpath(row.path).catch(()=>null);
        if (!real || !allowed.some(root=>root && isWithin(root,real) && !samePath(root,real)) ||
            isWithin(path.join(destRoot||'', '.panelkeeper-recovery'),real))
            throw new Error('A queued source is missing or outside permitted manga storage.');
        const stat=await fs.stat(row.path);
        if(!stat.isFile() || stat.size!==row.file_size || Math.floor(stat.mtimeMs)!==row.file_mtime)
            throw new Error(`"${path.basename(row.path)}" changed since it was queued. Remove and queue it again.`);
        const manifest=await getArchivePageList(real,series);
        if (!manifest.pageCount) throw new Error(`"${path.basename(row.path)}" has no image pages to merge.`);
        pageCount+=manifest.pageCount;
        if(pageCount>1200) throw new Error('A merge preview is limited to 1,200 images. Select fewer chapters.');
        files.push({id:row.id,filename:path.basename(row.path),pageCount:manifest.pageCount,
            pages:manifest.pages.map(page=>({entryIndex:page.entryIndex,name:page.name,
                size:page.size,managedCover:page.managedCover,unsupportedFormat:page.unsupportedFormat}))});
    }
    return {series,pageCount,files,readOnly:true};
}

let studioCommitRunning=false;
async function studioOutputPath(series,label,sourcePaths=[]) {
    const validated=validateSeriesName(series);
    if(!validated.valid)throw new Error(validated.message);
    const parsed=parseSeriesChapterLabel(String(label||'').trim(),validated.value);
    if(!parsed)throw new Error('Enter a valid chapter label (for example, 12.1 or Chapter 16).');
    const {destRoot}=getRoots();
    if(!destRoot)throw new Error('Configure the manga library first.');
    const realLibrary=await fs.realpath(destRoot);
    const seriesPath=path.resolve(realLibrary,validated.value);
    const realSeries=await fs.realpath(seriesPath);
    if(!isWithin(realLibrary,realSeries)||samePath(realLibrary,realSeries))
        throw new Error('The selected series is outside the configured manga library.');
    const destination=buildChapterDestination(seriesPath,validated.value,parsed,{persistSpecial:false});
    if(parsed.special)await fs.ensureDir(destination.directory);
    const actualParent=await fs.realpath(destination.directory);
    if(!isWithin(realSeries,actualParent) && !samePath(realSeries,actualParent))
        throw new Error('The output folder is outside the selected manga.');
    const output=path.resolve(actualParent,destination.fileName);
    if(sourcePaths.some(item=>samePath(item,output)))
        throw new Error('The output would overwrite a source chapter. Choose a different chapter label.');
    if(await fs.pathExists(output))throw new Error(`Chapter already exists: ${destination.fileName}. Choose an unused chapter label.`);
    return {output,parsed,series:validated.value};
}
async function resolveStudioSplitSource(id, {allowSingle=false}={}) {
    const key=Number(id);
    if(!Number.isSafeInteger(key)||key<=0)throw new Error('Select one queued chapter to split.');
    const row=qcDb.prepare('SELECT * FROM qc_studio_queue WHERE id=?').get(key);
    if(!row||!row.series)throw new Error('The queued chapter or manga mapping is unavailable.');
    const real=await fs.realpath(row.path);
    const {sourceRoot,destRoot}=getRoots();
    const roots=await Promise.all([sourceRoot,destRoot].filter(Boolean).map(r=>fs.realpath(r).catch(()=>null)));
    const actualLibrary=destRoot?await fs.realpath(destRoot).catch(()=>null):null;
    if(!roots.some(root=>root&&isWithin(root,real)&&!samePath(root,real))||
       (actualLibrary&&isWithin(path.join(actualLibrary,'.panelkeeper-recovery'),real)))
        throw new Error('The queued source is outside permitted manga storage.');
    const stat=await fs.stat(real);
    if(!stat.isFile()||stat.size!==row.file_size||Math.floor(stat.mtimeMs)!==row.file_mtime)
        throw new Error('The source CBZ changed since it was queued. Requeue before splitting.');
    const manifest=await getArchivePageList(real,row.series);
    if(manifest.pageCount<(allowSingle?1:2)||manifest.pageCount>1200)
        throw new Error(allowSingle?'Crop supports chapters with 1–1,200 image pages.':'Split requires a chapter with 2–1,200 image pages.');
    return {row,path:real,manifest};
}

function studioSplitParts(pages, {splitAfter,cuts}={}) {
    const bounds=Array.isArray(cuts) ? cuts : [splitAfter];
    if(!Array.isArray(bounds)||bounds.length<1||bounds.length>23)
        throw new Error('Split a chapter into 2–24 output chapters.');
    if(!Array.isArray(pages)||pages.length<2||bounds.length>=pages.length)
        throw new Error('The source chapter does not have enough pages to split.');
    const limits=bounds.map(Number),end=pages.length;
    let previous=0;
    for(const cut of limits){
        if(!Number.isSafeInteger(cut)||cut<=previous||cut>=end)
            throw new Error(`Split cut points must increase and be between 1 and ${end-1}.`);
        previous=cut;
    }
    const ends=[...limits,end];let begin=0;
    return ends.map((after,index)=>{
        const result={number:index+1,start:begin+1,end:after,pages:pages.slice(begin,after)};
        begin=after;return result;
    });
}
async function previewStudioSplit({id,splitAfter,cuts}={}) {
    const source=await resolveStudioSplitSource(id);
    const parts=studioSplitParts(source.manifest.pages,{splitAfter,cuts});
    return {series:source.row.series,filename:path.basename(source.path),pageCount:source.manifest.pageCount,
        parts,first:parts[0].pages,second:parts[1].pages,
        cuts:parts.slice(0,-1).map(item=>item.end),sourceId:source.row.id,readOnly:true};
}

async function publishStudioOutput(target, pages, series, parsed, stageId) {
    const stage=`${target}.pk-studio-${stageId}.tmp`;
    let published=false;
    try{
        const result=await studioArchive.assembleStudioArchive(pages,stage);

        await applyComicInfoPolicyToIncoming(stage,series,parsed,{generatedArchive:true});
        const checked=await zip.readZipDirectory(stage);
        if(zip.imageEntries(checked,{includeManaged:true,includeUnsupported:true}).length!==result.pageCount)
            throw new Error('The Studio output did not retain every selected image.');
        if(await fs.pathExists(target))throw new Error('An output chapter appeared while Studio was working. Nothing was overwritten.');
        const verified=await recoveryFileIO.copyVerifiedFile(stage,target);
        published=true;
        return {path:target,pages:result.pageCount,size:verified.size,sha256:verified.sha256};
    }finally{
        await fs.unlink(stage).catch(()=>{});

        if(published)log(`[STUDIO] Created verified output ${path.basename(target)}; source chapters unchanged.`, 'INFO');
    }
}
async function withStudioCommit(operation) {
    if(studioCommitRunning)throw new Error('Another Studio archive operation is running.');
    studioCommitRunning=true;
    try{
        await yieldToPipeline();beginQcMutation();
        try{return await operation();}finally{endQcMutation();}
    }finally{studioCommitRunning=false;}
}
async function commitStudioMerge({outputLabel}={}) {
    return withStudioCommit(async()=>{
        const {draft,warning}=await getStudioMergeDraft();
        if(!draft)throw new Error(warning||'There is no current merge draft. Preview the sources again.');
        await waitForLibrarySeriesScan(draft.series);
        const count=draft.pages.filter(page=>page.included).length;
        if(count<2)throw new Error('Include at least two pages in the merged output.');
        const sourceRows=qcDb.prepare(`SELECT id,path FROM qc_studio_queue WHERE id IN (${draft.ids.map(()=>'?').join(',')})`).all(...draft.ids);
        if(sourceRows.length!==draft.ids.length)throw new Error('A source chapter left the Studio queue.');
        const paths=new Map(sourceRows.map(row=>[row.id,row.path]));
        const target=await studioOutputPath(draft.series,outputLabel,[...paths.values()]);
        const pages=draft.pages.filter(page=>page.included).map(page=>({filePath:paths.get(page.sourceId),entryIndex:page.entryIndex}));
        if(pages.some(page=>!page.filePath))throw new Error('A merge source is no longer queued.');
        const created=await publishStudioOutput(target.output,pages,target.series,target.parsed,crypto.randomBytes(8).toString('hex'));
        recordHistory({category:'edit',action:'studio_merge_created',origin:'manual',series:target.series,
            filePath:created.path,summary:`Studio created merged chapter ${path.basename(created.path)} from ${draft.ids.length} queued chapters (${created.pages} pages). Original chapters preserved.`});
        await scanLibrarySeriesDirectory(target.series).catch(error=>log(`[STUDIO] Inventory refresh: ${error.message}`,'WARN'));
        return {success:true,filename:path.basename(created.path),path:created.path,pageCount:created.pages,
            message:`Created ${path.basename(created.path)} with ${created.pages} pages. Original chapters remain unchanged.`};
    });
}
async function commitStudioSplit({id,splitAfter,firstLabel,secondLabel,cuts,labels}={}) {
    return withStudioCommit(async()=>{
        const preview=await previewStudioSplit({id,splitAfter,cuts});
        await waitForLibrarySeriesScan(preview.series);
        const source=await resolveStudioSplitSource(id);
        const requestedLabels=Array.isArray(labels)?labels:[firstLabel,secondLabel];
        if(requestedLabels.length!==preview.parts.length ||
           requestedLabels.some(label=>typeof label!=='string'||!label.trim()))
            throw new Error(`Enter ${preview.parts.length} distinct output chapter labels.`);

        const targets=[];
        for(const label of requestedLabels){
            const target=await studioOutputPath(preview.series,label,[source.path]);
            if(targets.some(other=>samePath(other.output,target.output)))
                throw new Error('Split destinations must be distinct chapter labels.');
            targets.push(target);
        }
        const outputs=[];
        try{
            for(let index=0;index<preview.parts.length;index++){
                const target=targets[index], part=preview.parts[index];
                const created=await publishStudioOutput(target.output,
                    part.pages.map(page=>({filePath:source.path,entryIndex:page.entryIndex})),
                    preview.series,target.parsed,crypto.randomBytes(8).toString('hex'));
                outputs.push(created);
            }
        }catch(error){

            const incomplete=[];
            for(const item of outputs.reverse()){
                try{
                    const current=await fs.stat(item.path);
                    if(current.size!==item.size || await recoveryFileIO.sha256(item.path)!==item.sha256)
                        throw new Error('the new output was modified after publication');
                    await fs.unlink(item.path);
                }catch(cleanup){incomplete.push(`${item.path}: ${cleanup.message}`);}
            }
            if(incomplete.length)throw new Error(`${error.message}; unable to safely roll back ${incomplete.join('; ')}`);
            throw error;
        }
        for(const output of outputs)recordHistory({category:'edit',action:'studio_split_created',origin:'manual',series:preview.series,
            filePath:output.path,relatedPath:source.path,
            summary:`Studio created split chapter ${path.basename(output.path)} (${output.pages} pages) from ${path.basename(source.path)}. Original preserved.`});
        await scanLibrarySeriesDirectory(preview.series).catch(error=>log(`[STUDIO] Inventory refresh: ${error.message}`,'WARN'));
        return {success:true,files:outputs.map(item=>({filename:path.basename(item.path),path:item.path,pages:item.pages})),
            message:`Created ${outputs.length} new chapters (${outputs.map(item=>item.pages).join(', ')} pages). Original chapter preserved.`};
    });
}

const STUDIO_CROP_INPUT_LIMIT=64*1024*1024;
const STUDIO_CROP_OUTPUT_LIMIT=128*1024*1024;
const STUDIO_CROP_PIXEL_LIMIT=80000000;
const STUDIO_CROP_EXTENSIONS=new Set(['.jpg','.jpeg','.png','.webp','.bmp','.avif']);
const STUDIO_CROP_RETAINED_EXTENSIONS=new Set(['.jpg','.jpeg','.png','.webp','.bmp','.avif','.gif','.tif','.tiff']);
async function studioCropSource(id) {
    const source=await resolveStudioSplitSource(id,{allowSingle:true});
    const unsupported=source.manifest.pages.find(page=>!STUDIO_CROP_RETAINED_EXTENSIONS.has(page.extension));
    if(unsupported)throw new Error(`This chapter includes unsupported ${unsupported.extension||'unnamed'} pages. Convert those pages before section editing.`);

    const {destRoot}=getRoots();
    const root=destRoot?await fs.realpath(destRoot).catch(()=>null):null;
    if(!root||!isWithin(root,source.path)||isWithin(path.join(root,'.panelkeeper-recovery'),source.path))
        throw new Error('Section removal is available only for queued library chapters. Import the CBZ before editing.');
    return {id:source.row.id,series:source.row.series,filename:path.basename(source.path),pageCount:source.manifest.pageCount,
        pages:source.manifest.pages.map(page=>({entryIndex:page.entryIndex,name:page.name,extension:page.extension,
            previewable:STUDIO_CROP_EXTENSIONS.has(page.extension)&&!page.managedCover,managedCover:page.managedCover}))};
}
async function loadStudioCropImage(id,entryIndex){
    await studioCropSource(id);
    const source=await resolveStudioSplitSource(id,{allowSingle:true});
    const index=Number(entryIndex);
    if(!Number.isSafeInteger(index)||index<0)throw new Error('Choose a valid image page.');
    const page=source.manifest.pages.find(p=>p.entryIndex===index);
    if(!page||page.managedCover||!STUDIO_CROP_EXTENSIONS.has(page.extension))
        throw new Error('The selected page is a protected cover or cannot be edited. Use JPG, PNG, WebP, BMP, or AVIF.');
    const directory=await zip.readZipDirectory(source.path);
    const entry=directory.entries[index];
    if(!entry||entry.encrypted||![0,8].includes(entry.method)||entry.uncompressedSize>STUDIO_CROP_INPUT_LIMIT)
        throw new Error('This page cannot be safely decoded for section editing.');
    let bytes=0;const blocks=[];
    for await(const chunk of await zip.createEntryReadStream(source.path,entry)){
        bytes+=chunk.length;
        if(bytes>STUDIO_CROP_INPUT_LIMIT)throw new Error('The selected image exceeds the editing memory limit.');
        blocks.push(chunk);
    }
    if(bytes!==entry.uncompressedSize)throw new Error('The source image changed or is truncated.');
    const contents=Buffer.concat(blocks);
    if(studioArchive.studioCrc32(contents)!==entry.crc32)
        throw new Error('The source image failed ZIP CRC verification. No changes were made.');
    const metadata=await sharp(contents,{limitInputPixels:STUDIO_CROP_PIXEL_LIMIT,failOn:'error'}).metadata();
    if(!metadata.width||!metadata.height||metadata.pages>1)
        throw new Error('Only single-frame images can have sections removed.');
    const rotated=[5,6,7,8].includes(metadata.orientation);
    const width=rotated?metadata.height:metadata.width,height=rotated?metadata.width:metadata.height;
    if(!Number.isSafeInteger(width)||!Number.isSafeInteger(height)||width*height>STUDIO_CROP_PIXEL_LIMIT)
        throw new Error('The image exceeds Studio section-removal dimensions.');
    const stat=await fs.stat(source.path);
    if(stat.size!==source.row.file_size||Math.floor(stat.mtimeMs)!==source.row.file_mtime)
        throw new Error('The source chapter changed while loading the image.');
    return {source,page,contents,width,height};
}
function validateStudioRemovalRegions(regions,width,height){
    if(!Array.isArray(regions)||!regions.length||regions.length>24)
        throw new Error('Choose 1–24 removal sections before previewing.');
    const sorted=regions.map(region=>({start:region?.start,end:region?.end}));
    if(sorted.some(r=>!Number.isSafeInteger(r.start)||!Number.isSafeInteger(r.end)||r.start<0||r.end>height||r.end-r.start<2))
        throw new Error('Each removal section needs whole-pixel start/end positions (at least 2px), within the original page.');
    sorted.sort((a,b)=>a.start-b.start);
    for(let i=1;i<sorted.length;i++){
        if(sorted[i].start<sorted[i-1].end)throw new Error('Removal sections must not overlap. Adjust the boundaries first.');
    }
    const removed=sorted.reduce((sum,region)=>sum+region.end-region.start,0);
    const remaining=height-removed;
    if(remaining<4)throw new Error('Removal would leave fewer than four image rows. Original remains unchanged.');
    return {regions:sorted,removed,remaining};
}
async function renderStudioCrop({id,entryIndex,regions}={}){
    const source=await loadStudioCropImage(id,entryIndex);
    const plan=validateStudioRemovalRegions(regions,source.width,source.height);
    const kept=[];let offset=0;
    for(const region of [...plan.regions,{start:source.height,end:source.height}]){
        if(region.start>offset)kept.push({start:offset,height:region.start-offset});
        offset=region.end;
    }
    let targetY=0;
    const strips=[];

    for(const strip of kept){
        const data=await sharp(source.contents,{limitInputPixels:STUDIO_CROP_PIXEL_LIMIT,failOn:'error'})
            .rotate().extract({left:0,top:strip.start,width:source.width,height:strip.height})
            .png({compressionLevel:1}).toBuffer();
        strips.push({input:data,left:0,top:targetY});
        targetY+=strip.height;
    }
    const useWebp=source.width<=16383&&plan.remaining<=16383;
    const pipeline=sharp({create:{width:source.width,height:plan.remaining,channels:4,background:{r:0,g:0,b:0,alpha:0}},
        limitInputPixels:STUDIO_CROP_PIXEL_LIMIT}).composite(strips);
    const rendered=await (useWebp?pipeline.webp({lossless:true,effort:4}):pipeline.png({compressionLevel:6})).toBuffer();
    if(!rendered.length||rendered.length>STUDIO_CROP_OUTPUT_LIMIT)
        throw new Error('The edited page exceeds the supported output size. No changes were made.');
    return {...source,regions:plan.regions,removed:plan.removed,remaining:plan.remaining,
        rendered,extension:useWebp?'.webp':'.png',contentType:useWebp?'image/webp':'image/png'};
}

async function prepareCropBlacklistSamples(edited,selectedRegions=edited.regions){
    const samples=[];
    for(const region of selectedRegions){
        const source=await sharp(edited.contents,{limitInputPixels:STUDIO_CROP_PIXEL_LIMIT,failOn:'error'})
            .rotate().extract({left:0,top:region.start,width:edited.width,height:region.end-region.start})
            .resize({width:320,height:480,fit:'inside',withoutEnlargement:true})
            .webp({lossless:true,effort:3}).toBuffer();
        if(!source.length || source.length>256*1024)throw new Error('Crop section reference exceeds the supported thumbnail limit.');
        const descriptor=serialiseWhitelistVisual(await thumbnailForPage(source,{includeRatio:true}));
        if(!descriptor)throw new Error('Could not identify the removed section for the crop blacklist.');
        samples.push({sha256:crypto.createHash('sha256').update(source).digest('hex'),thumbnail:source,
            sourcePath:edited.source.path,sourceEntry:edited.page.name,entryIndex:edited.page.entryIndex,
            start:region.start,end:region.end,width:edited.width,height:edited.height,descriptor});
    }
    return samples;
}
function recordCropBlacklistSamples(samples){
    if(!samples.length)return [];
    const insert=qcDb.prepare(`INSERT INTO qc_crop_blacklist
        (sha256,source_path,source_entry,entry_index,start_y,end_y,source_width,source_height,
         thumbnail,visual_pixels,visual_signature,visual_ratio,visual_insufficient,created_at,last_used_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(sha256) DO UPDATE SET seen_count=seen_count+1,last_used_at=excluded.last_used_at`);
    const fetch=qcDb.prepare('SELECT id FROM qc_crop_blacklist WHERE sha256=?');
    const date=new Date().toISOString();
    let introduced=false;
    const ids=qcDb.transaction(()=>samples.map(sample=>{
        if(!fetch.get(sample.sha256))introduced=true;
        insert.run(sample.sha256,sample.sourcePath,sample.sourceEntry,sample.entryIndex,sample.start,sample.end,
            sample.width,sample.height,sample.thumbnail,sample.descriptor.pixels,sample.descriptor.signature,
            sample.descriptor.ratio,sample.descriptor.insufficient,date,date);
        return fetch.get(sample.sha256).id;
    }))();
    if(introduced){cropBlacklistVisualCache=null;bumpBlacklistRevision();}
    return ids;
}

async function suggestStudioCropSections({id,entryIndices}={}) {
    const chapter=await studioCropSource(id);
    if(!Array.isArray(entryIndices)||entryIndices.length<1||entryIndices.length>4 ||
        new Set(entryIndices).size!==entryIndices.length ||
        entryIndices.some(value=>!Number.isSafeInteger(value)||value<0))
        throw new Error('Choose 1–4 distinct chapter pages to scan.');
    const available=new Set(chapter.pages.filter(page=>page.previewable).map(page=>page.entryIndex));
    if(entryIndices.some(index=>!available.has(index)))
        throw new Error('A selected page is protected or cannot be scanned for crop sections.');
    const byWidth=new Map(), results=[];
    for(const entryIndex of entryIndices){
        const page=await loadStudioCropImage(id,entryIndex);
        let references=byWidth.get(page.width);
        if(!references){
            const rows=qcDb.prepare(`SELECT id,thumbnail,source_width,start_y,end_y,visual_insufficient
                FROM qc_crop_blacklist WHERE source_width=? ORDER BY id DESC`).all(page.width);
            references=await cropSectionMatcher.prepareCropReferences(rows);
            byWidth.set(page.width,references);
        }
        const matches=await cropSectionMatcher.findCropSectionMatches(page.contents,page.width,page.height,references);
        results.push({entryIndex,width:page.width,height:page.height,matches});
    }
    return {pages:results,suggestedCount:results.reduce((n,page)=>n+page.matches.length,0)};
}
function listCropBlacklistSections(){
    return qcDb.prepare(`SELECT id,sha256,category,source_path,source_entry,entry_index,start_y,end_y,
        source_width,source_height,seen_count,created_at,last_used_at FROM qc_crop_blacklist
        ORDER BY id DESC`).all();
}
function cropBlacklistThumbnail(id){
    return qcDb.prepare('SELECT thumbnail FROM qc_crop_blacklist WHERE id=?').get(Number(id))?.thumbnail||null;
}
function deleteCropBlacklistSection(id){
    const item=qcDb.prepare('SELECT * FROM qc_crop_blacklist WHERE id=?').get(Number(id));
    if(!item)throw new Error('Crop blacklist entry not found.');
    qcDb.prepare('DELETE FROM qc_crop_blacklist WHERE id=?').run(Number(id));
    cropBlacklistVisualCache=null;
    bumpBlacklistRevision();
    try{recordHistory({category:'image',action:'crop_blacklist_removed',origin:'manual',filePath:item.source_path,
        summary:`Removed crop section reference #${item.id}. Existing edited CBZ files are unchanged.`,
        details:{cropBlacklistId:item.id}});}catch(error){log(`[STUDIO CROP] Could not record crop blacklist deletion: ${error.message}`,'WARN');}
    return {success:true};
}
async function commitStudioCrop({id,entryIndex,regions,edits}={}){
    return withStudioCommit(async()=>{
        const targets=edits===undefined?[{entryIndex,regions}]:edits;
        if(!Array.isArray(targets)||!targets.length||targets.length>1200)
            throw new Error('Choose 1–1,200 edited chapter pages.');
        const used=new Set(),rendered=[],blacklistSamples=[];
        let sectionCount=0,rowCount=0,primary=null;
        for(const target of targets){
            const index=Number(target?.entryIndex);
            if(!Number.isSafeInteger(index)||index<0||used.has(index))throw new Error('Duplicate or invalid crop page selection.');
            used.add(index);
            if(target.regions?.some(region=>region?.addToBlacklist!==undefined && typeof region.addToBlacklist!=='boolean'))
                throw new Error('Each crop blacklist selection must be a checkbox value.');
            const edited=await renderStudioCrop({id,entryIndex:index,regions:target.regions});
            if(primary && (primary.source.path!==edited.source.path||primary.source.row.id!==edited.source.row.id))
                throw new Error('All crop pages must belong to the same unchanged queued chapter.');
            primary||=edited;
            sectionCount+=edited.regions.length;rowCount+=edited.removed;

            rendered.push({entryIndex:index,image:{bytes:edited.rendered,extension:edited.extension}});

            const referenceRegions=new Set(target.regions.filter(r=>r.addToBlacklist!==false)
                .map(r=>`${r.start}:${r.end}`));
            const selected=edited.regions.filter(r=>referenceRegions.has(`${r.start}:${r.end}`));
            if(selected.length)blacklistSamples.push(...await prepareCropBlacklistSamples(edited,selected));
        }
        await waitForLibrarySeriesScan(primary.source.row.series);
        const current=await fs.stat(primary.source.path);
        if(current.size!==primary.source.row.file_size||Math.floor(current.mtimeMs)!==primary.source.row.file_mtime)
            throw new Error('The source chapter changed during editing. Reload the chapter.');
        const result=await zip.replaceImagePagesInPlace(primary.source.path,rendered,
            {beforeCommit:()=>createRecoverySnapshotForPath(primary.source.path,primary.source.row.series,'section-removal')});

        let cropBlacklistIds=[];
        try{cropBlacklistIds=recordCropBlacklistSamples(blacklistSamples);}
        catch(error){log(`[STUDIO CROP] Edited archive preserved in Recovery #${result.recoveryId}, but saving cropped-section references failed: ${error.message}`,'WARN');}
        try{recordHistory({category:'edit',action:'studio_sections_removed',origin:'manual',series:primary.source.row.series,
            filePath:primary.source.path,recoveryId:result.recoveryId,
            summary:`Removed ${sectionCount} vertical section(s) from ${rendered.length} page(s) (${rowCount} pixel rows). Original saved to Recovery #${result.recoveryId}.`,
            details:{cropBlacklistIds,editedPageIndices:rendered.map(item=>item.entryIndex),sectionsRemoved:sectionCount}});}
        catch(error){log(`[STUDIO CROP] History recording failed after a successful edit: ${error.message}`,'WARN');}
        try{
            const stats=await fs.stat(primary.source.path);
            qcDb.prepare('UPDATE qc_studio_queue SET file_size=?,file_mtime=? WHERE id=? AND path=?')
                .run(stats.size,Math.floor(stats.mtimeMs),primary.source.row.id,primary.source.row.path);
            await updateEditedArchiveStats(primary.source.path,null,null,primary.source.row.series);
        }catch(error){log(`[STUDIO CROP] Post-edit cache/inventory refresh failed: ${error.message}`,'WARN');}
        return {success:true,recoveryId:result.recoveryId,filename:path.basename(primary.source.path),
            pagesEdited:rendered.length,sectionsRemoved:sectionCount,rowsRemoved:rowCount,
            cropBlacklistAdded:cropBlacklistIds.length,
            message:`Removed ${sectionCount} section(s) from ${rendered.length} page(s) of ${path.basename(primary.source.path)}. Original saved to Recovery #${result.recoveryId}.${cropBlacklistIds.length!==blacklistSamples.length?' Some crop references could not be saved.':''}`};
    });
}

async function getStudioQueuePage(id, entryIndex) {
    const key=Number(id), index=Number(entryIndex);
    if(!Number.isSafeInteger(key) || key<=0 || !Number.isSafeInteger(index) || index<0)
        throw new Error('Invalid Studio page.');
    const row=qcDb.prepare('SELECT * FROM qc_studio_queue WHERE id=?').get(key);
    if(!row) throw new Error('The Studio chapter is no longer queued.');
    const real=await fs.realpath(row.path).catch(()=>null);
    const {sourceRoot,destRoot}=getRoots();
    const roots=await Promise.all([sourceRoot,destRoot].filter(Boolean).map(value=>fs.realpath(value).catch(()=>null)));
    const resolvedDestRoot=destRoot ? await fs.realpath(destRoot).catch(()=>null) : null;
    if(!real || !roots.some(value=>value && isWithin(value,real) && !samePath(value,real)) ||
       (resolvedDestRoot && isWithin(path.join(resolvedDestRoot,'.panelkeeper-recovery'),real)))
        throw new Error('The queued Studio file is unavailable or outside configured manga storage.');
    const stat=await fs.stat(real);
    if(!stat.isFile() || stat.size!==row.file_size || Math.floor(stat.mtimeMs)!==row.file_mtime)
        throw new Error('The queued chapter has changed. Remove and queue it again.');
    return getArchivePage(real,index);
}

function removeStudioQueueItems(ids) {
    if(!Array.isArray(ids) || ids.length<1 || ids.length>100)
        throw new Error('Select 1–100 Studio queue entries to remove per request.');
    const keys=ids.map(Number);
    if(new Set(keys).size!==keys.length || keys.some(id=>!Number.isSafeInteger(id)||id<1))
        throw new Error('Invalid or duplicate Studio queue IDs.');

    return qcDb.transaction(()=>{
        const placeholders=keys.map(()=>'?').join(',');
        const found=qcDb.prepare(`SELECT id FROM qc_studio_queue WHERE id IN (${placeholders})`).all(...keys);
        if(found.length!==keys.length)throw new Error('A selected Studio queue entry no longer exists. Refresh and try again.');
        qcDb.prepare(`DELETE FROM qc_studio_queue WHERE id IN (${placeholders})`).run(...keys);
        const draft=qcDb.prepare('SELECT source_ids FROM qc_studio_merge_draft WHERE id=1').get();
        if(draft){
            let sources=[];
            try{sources=JSON.parse(draft.source_ids);}catch{sources=keys;}
            if(sources.some(id=>keys.includes(id)))
                qcDb.prepare('DELETE FROM qc_studio_merge_draft WHERE id=1').run();
        }
        return {success:true,count:keys.length,removed:keys};
    })();
}

function removeStudioQueueItem(id) {
    const key=Number(id);if (!Number.isSafeInteger(key)||key<=0) throw new Error('Invalid Studio queue item.');
    if (!qcDb.prepare('DELETE FROM qc_studio_queue WHERE id=?').run(key).changes) throw new Error('Studio queue item not found.');
    return {success:true};
}

let imageBlacklistCache = null;
let imageWhitelistCache = null;
let imageWhitelistVisualCache = null;
let imageBlacklistVisualCache = null;
let cropBlacklistVisualCache = null;

function autoLinkLegacyImageVariants(list,rows) {
    const table=list==='blacklist'?'qc_image_blacklist':'qc_image_whitelist';
    const key=`${list}_family_backfill_v1`;
    if (qcDb.prepare('SELECT value FROM qc_scan_control WHERE key=?').get(key)) return;
    const index=new VisualWhitelistIndex(rows);
    const changes=[];
    if(index.entries.length<=2000) {
        for(let i=1;i<index.entries.length;i++) {
            const item=index.entries[i];

            if(item.familyId!==item.id) continue;
            for(let j=i-1;j>=0;j--) {
                const prior=index.entries[j];
                if(visualHashDistance(item.thumb.signature,prior.thumb.signature)>12) continue;
                if(!conservativeSameImage(item.thumb,prior.thumb)) continue;
                item.familyId=prior.familyId;
                changes.push([prior.familyId,item.id]);
                break;
            }
        }
    }
    qcDb.transaction(()=>{
        const move=qcDb.prepare(`UPDATE ${table} SET family_id=? WHERE id=?`);
        for(const [family,id] of changes) move.run(family,id);
        qcDb.prepare('INSERT OR IGNORE INTO qc_scan_control (key,value) VALUES (?,?)').run(key,'1');
        if(changes.length) {bumpImageFamilyRevision();bumpBlacklistRevision();}
    })();
    for(const row of rows) {
        const match=changes.find(([,id])=>id===row.id);
        if(match)row.family_id=match[0];
    }
    if(changes.length) recordHistory({category:'image',
        action:list==='whitelist'?'image_whitelist_updated':'image_blacklist_updated',origin:'system',
        summary:`Grouped ${changes.length} highly confident existing ${list} variant(s). No CBZ changed.`,
        details:{linkedVariants:changes.length}});
}
async function whitelistVisualIndex() {
    if (!imageWhitelistVisualCache) {
        const build = (async () => {
            const rows = qcDb.prepare(`SELECT id,family_id,visual_pixels,visual_signature,visual_ratio,
                visual_insufficient,thumbnail FROM qc_image_whitelist ORDER BY id`).all();
            const update = qcDb.prepare(`UPDATE qc_image_whitelist SET visual_pixels=?,visual_signature=?,
                visual_ratio=?,visual_insufficient=? WHERE id=? AND visual_pixels IS NULL`);
            for (const row of rows) {
                if (row.visual_pixels && row.visual_signature) continue;

                try {
                    const record = serialiseWhitelistVisual(await thumbnailForPage(row.thumbnail,{includeRatio:true}));
                    if (record) {
                        update.run(record.pixels,record.signature,record.ratio,record.insufficient,row.id);
                        row.visual_pixels = record.pixels;
                        row.visual_signature = record.signature;
                        row.visual_ratio = record.ratio;
                        row.visual_insufficient = record.insufficient;
                    }
                } catch (_) { }
            }
            autoLinkLegacyImageVariants('whitelist',rows);
            return new VisualWhitelistIndex(rows);
        })();
        imageWhitelistVisualCache = build;
        build.catch(() => { if (imageWhitelistVisualCache === build) imageWhitelistVisualCache = null; });
    }
    return imageWhitelistVisualCache;
}

async function blacklistVisualIndex() {
    if (!imageBlacklistVisualCache) {
        const build = (async () => {
            const rows=qcDb.prepare(`SELECT id,family_id,visual_pixels,visual_signature,visual_ratio,
                visual_insufficient,thumbnail FROM qc_image_blacklist ORDER BY id`).all();
            const update=qcDb.prepare(`UPDATE qc_image_blacklist SET visual_pixels=?,visual_signature=?,
                visual_ratio=?,visual_insufficient=? WHERE id=? AND visual_pixels IS NULL`);
            for (const row of rows) {
                if (row.visual_pixels && row.visual_signature) continue;
                try {
                    const record=serialiseWhitelistVisual(await thumbnailForPage(row.thumbnail,{includeRatio:true}));
                    if (!record) continue;
                    update.run(record.pixels,record.signature,record.ratio,record.insufficient,row.id);
                    Object.assign(row,{visual_pixels:record.pixels,visual_signature:record.signature,
                        visual_ratio:record.ratio,visual_insufficient:record.insufficient});
                } catch (_) { }
            }
            autoLinkLegacyImageVariants('blacklist',rows);
            return new VisualWhitelistIndex(rows);
        })();
        imageBlacklistVisualCache=build;
        build.catch(()=>{if(imageBlacklistVisualCache===build) imageBlacklistVisualCache=null;});
    }
    return imageBlacklistVisualCache;
}

async function cropBlacklistVisualIndex() {
    if(!cropBlacklistVisualCache){
        const pending=(async()=>{
            const rows=qcDb.prepare(`SELECT id,id AS family_id,visual_pixels,visual_signature,
                visual_ratio,visual_insufficient,thumbnail FROM qc_crop_blacklist ORDER BY id`).all();
            return new VisualWhitelistIndex(rows);
        })();
        cropBlacklistVisualCache=pending;
        pending.catch(()=>{if(cropBlacklistVisualCache===pending)cropBlacklistVisualCache=null;});
    }
    return cropBlacklistVisualCache;
}

function changeImageFamily(list,id,familyId) {
    const table=list==='blacklist'?'qc_image_blacklist':list==='whitelist'?'qc_image_whitelist':null;
    const key=Number(id),createNew=familyId==='new',target=Number(familyId);
    if (!table || !Number.isSafeInteger(key) || key<=0 ||
        (!createNew && (!Number.isSafeInteger(target)||target<=0)))
        throw new Error('Choose a valid image family.');
    const result=qcDb.transaction(()=>{
        const image=qcDb.prepare(`SELECT id,family_id FROM ${table} WHERE id=?`).get(key);
        const owner=createNew?null:qcDb.prepare(`SELECT id,family_id FROM ${table} WHERE id=?`).get(target);
        if (!image || (!createNew && !owner)) throw new Error('Refresh Studio; the selected image is unavailable.');
        const destination=createNew?key:owner.family_id||owner.id;
        const oldFamily=image.family_id||image.id;
        const otherCount=createNew?qcDb.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE family_id=? AND id<>?`).get(oldFamily,key).count:0;
        if (destination===oldFamily && (!createNew || !otherCount))
            return {success:true,changed:false,familyId:destination};
        if (key===oldFamily) {
            const remaining=qcDb.prepare(`SELECT id FROM ${table} WHERE family_id=? AND id<>? ORDER BY id LIMIT 1`).get(key,key);
            if (remaining) qcDb.prepare(`UPDATE ${table} SET family_id=? WHERE family_id=? AND id<>?`)
                .run(remaining.id,key,key);
        }
        qcDb.prepare(`UPDATE ${table} SET family_id=? WHERE id=?`).run(destination,key);
        bumpImageFamilyRevision();
        bumpBlacklistRevision();
        return {success:true,changed:true,familyId:destination};
    })();
    if (result.changed) {
        if (list==='whitelist') imageWhitelistVisualCache=null;
        else imageBlacklistVisualCache=null;
        recordHistory({category:'image',action:list==='whitelist'?'image_whitelist_updated':'image_blacklist_updated',
            origin:'manual',summary:`${createNew?'Separated':'Linked'} Studio ${list} image #${key} ${createNew?'into its own family':`to variant family #${result.familyId}`}. No CBZ changed.`,
            details:{imageId:key,familyId:result.familyId}});
    }
    return result;
}
function blacklistHashes() {
    if (!imageBlacklistCache) imageBlacklistCache = new Map(qcDb.prepare('SELECT sha256,id FROM qc_image_blacklist').all().map(row => [row.sha256,row.id]));
    return imageBlacklistCache;
}
function whitelistHashes() {
    if (!imageWhitelistCache) imageWhitelistCache = new Map(qcDb.prepare('SELECT sha256,id FROM qc_image_whitelist').all().map(row => [row.sha256,row.id]));
    return imageWhitelistCache;
}

function currentImageFamilyRevision() {
    return Number(qcDb.prepare("SELECT value FROM qc_scan_control WHERE key='image_family_revision'").get()?.value||0);
}
function bumpImageFamilyRevision() {
    qcDb.prepare(`INSERT INTO qc_scan_control (key,value) VALUES ('image_family_revision','1')
        ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT)`).run();
}
function currentBlacklistRevision() {
    return Number(qcDb.prepare("SELECT value FROM qc_scan_control WHERE key='blacklist_revision'").get()?.value || 0);
}
function bumpBlacklistRevision(changedHash = null) {
    qcDb.transaction(() => {
        qcDb.prepare(`INSERT INTO qc_scan_control (key,value) VALUES ('blacklist_revision','1')
            ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT)`).run();
        if (changedHash) qcDb.prepare('INSERT INTO qc_image_list_changes(revision,sha256) VALUES(?,?)')
            .run(currentBlacklistRevision(),changedHash);
    })();
}
function listBlacklistedImages() {
    return qcDb.prepare(`SELECT id,sha256,category,label,source_path,source_entry,created_at,family_id,
        (SELECT COUNT(*) FROM qc_image_blacklist v WHERE v.family_id=qc_image_blacklist.family_id) AS family_count
        FROM qc_image_blacklist ORDER BY family_id DESC,id DESC`).all();
}
function blacklistedImageThumbnail(id) {
    return qcDb.prepare('SELECT thumbnail FROM qc_image_blacklist WHERE id=?').get(Number(id))?.thumbnail || null;
}
function editBlacklistedImage(id, { label, category } = {}) {
    const validCategory = ['ad','scanslator','other'].includes(category) ? category : null;
    const title = String(label || '').trim().slice(0,120);
    if (!validCategory) throw new Error('Choose a valid blacklist category.');
    const prior = qcDb.prepare('SELECT id,category,label,source_path,source_entry FROM qc_image_blacklist WHERE id=?').get(Number(id));
    const changes = qcDb.prepare('UPDATE qc_image_blacklist SET category=?,label=? WHERE id=?').run(validCategory,title,Number(id)).changes;
    if (!changes) throw new Error('Blacklist entry not found.');
    if (prior && (prior.category !== validCategory || prior.label !== title)) recordHistory({
        category:'image',action:'image_blacklist_updated',origin:'manual',filePath:prior.source_path,
        summary:`Updated Studio blacklist #${prior.id} (${validCategory}). No CBZ changed.`,
        details:{blacklistId:prior.id,sourceEntry:prior.source_entry,beforeCategory:prior.category,afterCategory:validCategory}
    });
    return {success:true};
}
function deleteBlacklistedImage(id) {
    const prior = qcDb.prepare('SELECT id,sha256,category,label,source_path,source_entry,family_id FROM qc_image_blacklist WHERE id=?').get(Number(id));
    const changes = qcDb.transaction(()=>{
        const replacement=qcDb.prepare('SELECT id FROM qc_image_blacklist WHERE family_id=? AND id<>? ORDER BY id LIMIT 1').get(prior?.family_id||Number(id),Number(id));
        if (replacement && (prior?.family_id||Number(id))===Number(id))
            qcDb.prepare('UPDATE qc_image_blacklist SET family_id=? WHERE family_id=?').run(replacement.id,Number(id));
        return qcDb.prepare('DELETE FROM qc_image_blacklist WHERE id=?').run(Number(id)).changes;
    })();
    imageBlacklistVisualCache = null;
    if (!changes) throw new Error('Blacklist entry not found.');
    bumpImageFamilyRevision();
    imageBlacklistCache = null;
    bumpBlacklistRevision(prior?.sha256);
    if (prior) recordHistory({category:'image',action:'image_blacklist_removed',origin:'manual',
        filePath:prior.source_path,summary:`Removed Studio blacklist #${prior.id} (${prior.category}); previously edited CBZs are unchanged.`,
        details:{blacklistId:prior.id,sourceEntry:prior.source_entry,category:prior.category}});
    return {success:true};
}
async function addBlacklistedImagePage({kind,id,entryIndex,side,category = 'ad'} = {}) {
    if (!['issue','library','recovery','conflict'].includes(kind) || !['ad','scanslator','other'].includes(category)) throw new Error('Invalid blacklist source or category.');
    let filePath;
    let comparison = false;
    if (kind === 'issue') filePath = resolveIssueArchive(id).fullPath;
    else if (kind === 'library') filePath = resolveLibraryArchivePath(id);
    else if (kind === 'recovery') filePath = resolveRecoveryArchive(id).fullPath;
    else {
        const conflict = db.prepare("SELECT * FROM pending_conflicts WHERE id=? AND status='pending'").get(Number(id));
        if (!conflict || !['source','library'].includes(side)) throw new Error('Comparison no longer available.');
        filePath = path.resolve(side === 'source' ? conflict.source_path : conflict.destination_path);
        comparison = true;
    }
    const {sourceRoot,destRoot} = getRoots();
    const knownRoots = [sourceRoot,destRoot].filter(Boolean);
    if (path.extname(filePath).toLowerCase() !== '.cbz' || !knownRoots.some(root => isWithin(root,filePath)) || !await fs.pathExists(filePath)) throw new Error('Page source is outside the configured library or Downloads storage.');
    const resolvedFile = await fs.realpath(filePath);
    const resolvedRoots = await Promise.all(knownRoots.map(root => fs.realpath(root).catch(()=>null)));
    if (!resolvedRoots.some(root => root && isWithin(root,resolvedFile) && !samePath(root,resolvedFile))) throw new Error('Page source resolves outside configured storage.');
    const directory = await zip.readZipDirectory(filePath);
    const entries = comparison ? zip.previewImageEntries(directory) : zip.imageEntries(directory,{includeManaged:true,includeUnsupported:true});
    const index = Number(entryIndex);
    if (!Number.isSafeInteger(index) || index < 0) throw new Error('Choose one page.');
    const entry = comparison ? entries[index] : entries.find(item=>item.index===index);
    if (!entry || zip.isManagedFirstImage(entry.name) || entry.uncompressedSize > 60*1024*1024) throw new Error('Managed covers and oversized or missing pages cannot be blacklisted.');
    const ext = path.posix.extname(entry.name).toLowerCase();
    if (!['.jpg','.jpeg','.png','.webp','.gif','.avif','.bmp'].includes(ext)) throw new Error('This image format cannot be added to the blacklist yet.');
    const bytes = await pageQuality.extractPage(filePath,entry);
    const sha256 = require('crypto').createHash('sha256').update(bytes).digest('hex');
    if (qcDb.prepare('SELECT id FROM qc_image_whitelist WHERE sha256=?').get(sha256))
        throw new Error('This image is whitelisted. Remove it from the whitelist before blacklisting.');
    const present = qcDb.prepare('SELECT id FROM qc_image_blacklist WHERE sha256=?').get(sha256);
    if (present) return { success:true, existing:true, id:present.id };

    const imageThumb=await thumbnailForPage(bytes,{includeRatio:true});
    if ((await whitelistVisualIndex()).match(imageThumb))
        throw new Error('This image visually matches an approved whitelist image. Review the lists before blacklisting.');
    const relatedBlacklistId=(await blacklistVisualIndex()).match(imageThumb);
    const relatedBlacklistFamily=relatedBlacklistId ? qcDb.prepare('SELECT family_id FROM qc_image_blacklist WHERE id=?').get(relatedBlacklistId)?.family_id : null;
    const visual=serialiseWhitelistVisual(imageThumb);

    const thumbnail = await sharp(bytes,{failOn:'error',limitInputPixels:160000000,animated:false})
        .rotate().resize({width:300,height:420,fit:'inside',withoutEnlargement:true}).webp({quality:75}).toBuffer();
    if (thumbnail.length > 256*1024) throw new Error('Blacklist thumbnail exceeds the storage limit.');
    const label = path.posix.basename(entry.name).slice(0,120);
    const saved = qcDb.transaction(() => {
        if (qcDb.prepare('SELECT id FROM qc_image_whitelist WHERE sha256=?').get(sha256))
            throw new Error('This image is whitelisted. Remove it from the whitelist before blacklisting.');
        return qcDb.prepare(`INSERT OR IGNORE INTO qc_image_blacklist (sha256,category,label,source_path,source_entry,thumbnail,created_at,visual_pixels,visual_signature,visual_ratio,visual_insufficient,family_id)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(sha256,category,label,filePath,entry.name,thumbnail,new Date().toISOString(),
                visual?.pixels||null,visual?.signature||null,visual?.ratio||null,visual?.insufficient||0,relatedBlacklistFamily||null);
    })();
    if (!saved.changes) return {success:true,existing:true,id:qcDb.prepare('SELECT id FROM qc_image_blacklist WHERE sha256=?').get(sha256)?.id};
    if (!relatedBlacklistFamily) qcDb.prepare('UPDATE qc_image_blacklist SET family_id=id WHERE id=?').run(Number(saved.lastInsertRowid));
    imageBlacklistCache = null;
    imageBlacklistVisualCache = null;

    bumpBlacklistRevision(sha256);
    recordHistory({category:'image',action:'image_blacklisted',origin:'manual',filePath,
        summary:`Added a verified page to the Studio blacklist (${category}). No chapter was changed.`,
        details:{entry:entry.name,blacklistId:Number(saved.lastInsertRowid)}});
    return {success:true,id:Number(saved.lastInsertRowid),existing:false,variantOf:relatedBlacklistFamily||null};
}

function listWhitelistedImages() {
    return qcDb.prepare(`SELECT id,sha256,label,source_path,source_entry,created_at,family_id,
        (SELECT COUNT(*) FROM qc_image_whitelist v WHERE v.family_id=qc_image_whitelist.family_id) AS family_count
        FROM qc_image_whitelist ORDER BY family_id DESC,id DESC`).all();
}
function whitelistedImageThumbnail(id) {
    return qcDb.prepare('SELECT thumbnail FROM qc_image_whitelist WHERE id=?').get(Number(id))?.thumbnail || null;
}
function editWhitelistedImage(id, {label} = {}) {
    const title = String(label || '').trim().slice(0,120);
    const prior = qcDb.prepare('SELECT id,label,source_path,source_entry FROM qc_image_whitelist WHERE id=?').get(Number(id));
    if (!prior) throw new Error('Whitelist entry not found.');
    qcDb.prepare('UPDATE qc_image_whitelist SET label=? WHERE id=?').run(title,Number(id));
    if (prior.label !== title) recordHistory({category:'image',action:'image_whitelist_updated',origin:'manual',
        filePath:prior.source_path,summary:`Updated Studio whitelist #${prior.id}. No CBZ changed.`,
        details:{whitelistId:prior.id,sourceEntry:prior.source_entry}});
    return {success:true};
}
function deleteWhitelistedImage(id) {
    const prior = qcDb.prepare('SELECT id,sha256,source_path,source_entry FROM qc_image_whitelist WHERE id=?').get(Number(id));
    if (!prior) throw new Error('Whitelist entry not found.');
    qcDb.transaction(()=>{
        const fam=qcDb.prepare('SELECT family_id FROM qc_image_whitelist WHERE id=?').get(Number(id))?.family_id;
        if (fam===Number(id)) {
            const replacement=qcDb.prepare('SELECT id FROM qc_image_whitelist WHERE family_id=? AND id<>? ORDER BY id LIMIT 1').get(fam,Number(id));
            if (replacement) qcDb.prepare('UPDATE qc_image_whitelist SET family_id=? WHERE family_id=?').run(replacement.id,fam);
        }
        qcDb.prepare('DELETE FROM qc_image_whitelist WHERE id=?').run(Number(id));
    })();
    imageWhitelistCache = null;
    imageWhitelistVisualCache = null;
    bumpImageFamilyRevision();
    bumpBlacklistRevision(prior.sha256);
    recordHistory({category:'image',action:'image_whitelist_removed',origin:'manual',filePath:prior.source_path,
        summary:`Removed Studio whitelist #${prior.id}. Repeated images may be flagged again; CBZ unchanged.`,
        details:{whitelistId:prior.id,sourceEntry:prior.source_entry}});
    return {success:true};
}
async function addWhitelistedImagePage({kind,id,entryIndex,side} = {}) {
    if (!['issue','library','recovery','conflict'].includes(kind)) throw new Error('Invalid whitelist source.');
    let filePath;
    let comparison = false;
    if (kind === 'issue') filePath = resolveIssueArchive(id).fullPath;
    else if (kind === 'library') filePath = resolveLibraryArchivePath(id);
    else if (kind === 'recovery') filePath = resolveRecoveryArchive(id).fullPath;
    else {
        const conflict = db.prepare("SELECT * FROM pending_conflicts WHERE id=? AND status='pending'").get(Number(id));
        if (!conflict || !['source','library'].includes(side)) throw new Error('Comparison no longer available.');
        filePath = path.resolve(side === 'source' ? conflict.source_path : conflict.destination_path);
        comparison = true;
    }
    const {sourceRoot,destRoot} = getRoots();
    const knownRoots = [sourceRoot,destRoot].filter(Boolean);
    if (path.extname(filePath).toLowerCase() !== '.cbz' || !knownRoots.some(root => isWithin(root,filePath)) || !await fs.pathExists(filePath)) throw new Error('Page source is outside the configured library or Downloads storage.');
    const resolvedFile = await fs.realpath(filePath);
    const resolvedRoots = await Promise.all(knownRoots.map(root => fs.realpath(root).catch(()=>null)));
    if (!resolvedRoots.some(root => root && isWithin(root,resolvedFile) && !samePath(root,resolvedFile))) throw new Error('Page source resolves outside configured storage.');
    const directory = await zip.readZipDirectory(filePath);
    const entries = comparison ? zip.previewImageEntries(directory) : zip.imageEntries(directory,{includeManaged:true,includeUnsupported:true});
    const index = Number(entryIndex);
    if (!Number.isSafeInteger(index) || index < 0) throw new Error('Choose one page.');
    const entry = comparison ? entries[index] : entries.find(item=>item.index===index);
    if (!entry || zip.isManagedFirstImage(entry.name) || entry.uncompressedSize > 60*1024*1024) throw new Error('Managed covers and oversized or missing pages cannot be whitelisted.');
    const ext = path.posix.extname(entry.name).toLowerCase();
    if (!['.jpg','.jpeg','.png','.webp','.gif','.avif','.bmp'].includes(ext)) throw new Error('This image format cannot be added to the whitelist yet.');
    const bytes = await pageQuality.extractPage(filePath,entry);
    const sha256 = require('crypto').createHash('sha256').update(bytes).digest('hex');
    if (qcDb.prepare('SELECT id FROM qc_image_blacklist WHERE sha256=?').get(sha256))
        throw new Error('This image is blacklisted. Remove it from the blacklist before whitelisting.');
    const present = qcDb.prepare('SELECT id FROM qc_image_whitelist WHERE sha256=?').get(sha256);
    if (present) return { success:true, existing:true, id:present.id };

    const approvalThumb = await thumbnailForPage(bytes,{includeRatio:true});
    if ((await blacklistVisualIndex()).match(approvalThumb))
        throw new Error('This image visually matches an existing blacklist entry. Review the lists before whitelisting.');
    const existingVisualId = (await whitelistVisualIndex()).match(approvalThumb);
    const familyId=existingVisualId ? qcDb.prepare('SELECT family_id FROM qc_image_whitelist WHERE id=?').get(existingVisualId)?.family_id : null;

    const visual = serialiseWhitelistVisual(approvalThumb);
    if (!visual) throw new Error('Unable to validate the approved page for visual matching.');

    const thumbnail = await sharp(bytes,{failOn:'error',limitInputPixels:160000000,animated:false})
        .rotate().resize({width:300,height:420,fit:'inside',withoutEnlargement:true}).webp({quality:75}).toBuffer();
    if (thumbnail.length > 256*1024) throw new Error('Whitelist thumbnail exceeds the storage limit.');
    const label = path.posix.basename(entry.name).slice(0,120);
    const saved = qcDb.transaction(() => {
        if (qcDb.prepare('SELECT id FROM qc_image_blacklist WHERE sha256=?').get(sha256))
            throw new Error('This image is blacklisted. Remove it from the blacklist before whitelisting.');
        return qcDb.prepare(`INSERT OR IGNORE INTO qc_image_whitelist
            (sha256,label,source_path,source_entry,thumbnail,visual_pixels,visual_signature,
             visual_ratio,visual_insufficient,created_at,family_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
            .run(sha256,label,filePath,entry.name,thumbnail,visual.pixels,visual.signature,
                visual.ratio,visual.insufficient,new Date().toISOString(),familyId||null);
    })();
    if (!saved.changes) return {success:true,existing:true,id:qcDb.prepare('SELECT id FROM qc_image_whitelist WHERE sha256=?').get(sha256)?.id};
    if (!familyId) qcDb.prepare('UPDATE qc_image_whitelist SET family_id=id WHERE id=?').run(Number(saved.lastInsertRowid));
    imageWhitelistCache = null;
    imageWhitelistVisualCache = null;

    bumpBlacklistRevision(sha256);
    recordHistory({category:'image',action:'image_whitelisted',origin:'manual',filePath,
        summary:`Added a verified page to the Studio whitelist. No chapter was changed.`,
        details:{entry:entry.name,whitelistId:Number(saved.lastInsertRowid)}});
    return {success:true,id:Number(saved.lastInsertRowid),existing:false,variantOf:familyId||null};
}

function queueRecheckedBlacklistAttention(issueId, filePath, inspection) {
    const target = path.resolve(String(filePath || ''));
    const { sourceRoot, destRoot } = getRoots();
    const inLibrary = Boolean(destRoot && isWithin(destRoot,target) && !samePath(destRoot,target));
    const inDownloads = Boolean(sourceRoot && isWithin(sourceRoot,target) && !samePath(sourceRoot,target));
    const mappedDownload = inDownloads ? findMappedTargetForSourceFile(target) : null;
    const eligible = path.extname(target).toLowerCase() === '.cbz' &&
        (inLibrary || (inDownloads && mappedDownload));
    const removeToken = qcDb.prepare('DELETE FROM qc_blacklist_recheck_queue WHERE path=?');
    const blacklistRules = getAutomaticQcActions(getSetting);

    const allowVisual = blacklistRules.removeBlacklistedPages && blacklistRules.blacklistIncludeVisual;
    if (!eligible || !(inspection?.blacklisted||[]).some(item=>item.verified===true ||
        (allowVisual && item.matchType==='visual' && item.verified===false)) || !Number.isFinite(inspection.size) ||
        !Number.isFinite(inspection.mtimeMs)) {
        removeToken.run(target);
        return false;
    }
    qcDb.prepare(`INSERT INTO qc_blacklist_recheck_queue (path,issue_id,size,mtime,queued_at)
        VALUES (?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET
        issue_id=excluded.issue_id,size=excluded.size,mtime=excluded.mtime,
        queued_at=excluded.queued_at`).run(target,Number(issueId),inspection.size,
        Math.floor(inspection.mtimeMs),new Date().toISOString());
    return true;
}

async function processRecheckedBlacklistAttention(record) {
    const target = path.resolve(record.path);
    const issue = db.prepare("SELECT * FROM file_issues WHERE id=? AND path=? AND status='pending'")
        .get(record.issue_id,target);
    const { sourceRoot, destRoot } = getRoots();
    const inLibrary = Boolean(destRoot && isWithin(destRoot,target) && !samePath(destRoot,target));
    const inDownloads = Boolean(sourceRoot && isWithin(sourceRoot,target) && !samePath(sourceRoot,target));
    const mapped = inDownloads ? findMappedTargetForSourceFile(target) : null;
    if (!issue || !((inLibrary || (inDownloads && mapped)) &&
        path.extname(target).toLowerCase() === '.cbz')) return {removed:0};
    const stat = await fs.stat(target).catch(()=>null);
    if (!stat?.isFile() || stat.size !== record.size || Math.floor(stat.mtimeMs) !== record.mtime) return {removed:0};

    const resolvedFile = await fs.realpath(target).catch(()=>null);
    const allowedRoot = inLibrary ? destRoot : sourceRoot;
    const resolvedRoot = await fs.realpath(allowedRoot).catch(()=>null);
    if (!resolvedFile || !resolvedRoot || !isWithin(resolvedRoot,resolvedFile) || samePath(resolvedRoot,resolvedFile)) return {removed:0};
    if (String(getSetting('autoQC','false')) !== 'true' ||
        getSetting('autoQCRemoveBlacklistedPages','false') !== 'true') return {removed:0};
    beginQcMutation();
    try {
        const quality = await inspectPageQualityForPath(target);
        if (quality.size !== stat.size || Math.floor(quality.mtimeMs) !== record.mtime) return {removed:0};

        if (!quality.blacklisted?.length) return {removed:0};
        const series = inDownloads ? mapped.target_series : seriesNameFromPath(target,destRoot);
        const actions = getAutomaticQcActions(getSetting);
        const change = await removeBlacklistedImagePages(target,series,quality,{automatic:true});
        if (change.archived) return {removed:change.removed,archived:true,recoveryId:change.recoveryId};
        if (!change.removed) return {removed:0};
        const refreshed = await inspectPageQualityForPath(target);
        const kinds = pageQuality.issueKinds(refreshed);
        if (!kinds.length && !refreshed.unsupported.length) resolveFileIssue(target);
        else {
            const newStats = await fs.stat(target);
            db.prepare(`UPDATE file_issues SET kind=?, reason=?, size=?, mtime=?,updated_at=?
                WHERE id=? AND path=? AND status='pending'`).run(
                    refreshed.unsupported.length && !kinds.length ? 'unsupported_image_format' : pageQualityAttentionKind(refreshed),
                    refreshed.summary || 'Remaining page findings require review.',newStats.size,
                    Math.floor(newStats.mtimeMs),new Date().toISOString(),issue.id,target);
        }
        qcDb.prepare('DELETE FROM qc_cache WHERE path=?').run(target);
        log(`[QC RECHECK BLACKLIST] Removed ${change.removed} confirmed blacklist match(es) from explicitly rechecked ${path.basename(target)}; original Recovery #${change.recoveryId}.`);
        return {removed:change.removed};
    } finally { endQcMutation(); }
}

async function removeBlacklistedImagePages(filePath,series,inspection,{automatic=false}={}) {
    const actions = getAutomaticQcActions(getSetting);

    const includeVisual = actions.blacklistIncludeVisual;
    const noReview = automatic && actions.noReviewBlacklist;
    const permitted=()=>!automatic || (getSetting('autoQC','false')==='true' &&
        getSetting('autoQCRemoveBlacklistedPages','false')==='true');
    if (!permitted()) throw new Error('Automatic blacklist cleanup is disabled.');
    const before=await fs.stat(filePath);
    if (before.size!==inspection.size || before.mtimeMs!==inspection.mtimeMs) throw new Error('The CBZ changed since inspection.');
    const directory=await zip.readZipDirectory(filePath);
    const actualPages=zip.imageEntries(directory,{includeUnsupported:true});
    const allowedHashes=blacklistHashes();

    const selected=[...new Set((inspection.blacklisted||[]).filter(item=>
        item.matchType==='visual' ? includeVisual && (!automatic || noReview) && item.verified===false :
        item.verified===true && allowedHashes.has(
            qcDb.prepare('SELECT sha256 FROM qc_image_blacklist WHERE id=?').get(item.blacklistId)?.sha256
        )).map(item=>item.index))];
    if (!selected.length) return {removed:0,skipped:true};
    const emptiesChapter = selected.length === actualPages.length;
    if (selected.some(index=>!actualPages.some(page=>page.index===index)) ||
        directory.entries.some(page=>selected.includes(page.index)&&zip.isManagedFirstImage(page.name))) throw new Error('Blacklist match changed. Reinspect before removing pages.');

    const visualApprovals = await whitelistVisualIndex();
    const visualBlocked = includeVisual ? await blacklistVisualIndex() : null;
    const cropBlocked = includeVisual && (inspection.blacklisted||[]).some(item=>item.referenceType==='crop-section')
        ? await cropBlacklistVisualIndex() : null;
    const listRevision = currentBlacklistRevision();
    const familyRevision = currentImageFamilyRevision();
    for (const index of selected) {
        const entry=directory.entries.find(row=>row.index===index);
        const bytes = await pageQuality.extractPage(filePath,entry);
        const hash=require('crypto').createHash('sha256').update(bytes).digest('hex');
        const thumbnail=await thumbnailForPage(bytes,{includeRatio:true});
        if (whitelistHashes().has(hash) || visualApprovals.match(thumbnail))
            throw new Error('A whitelist-approved image is protected. No pages were removed.');
        const recorded = (inspection.blacklisted||[]).find(item=>item.index===index);
        const confirmed = recorded?.referenceType==='crop-section'
            ? Boolean(includeVisual && recorded.cropBlacklistId && cropBlocked?.match(thumbnail)===recorded.cropBlacklistId)
            : Boolean(allowedHashes.has(hash) || (includeVisual && visualBlocked?.match(thumbnail)));
        if(!confirmed)
            throw new Error('The visual blacklist match could not be reconfirmed against its original reference. No pages were removed.');
    }
    const snapshot=await createRecoverySnapshotForPath(filePath,series,'blacklist-cleanup');
    const after=await fs.stat(filePath);
        const liveActions = getAutomaticQcActions(getSetting);
    if (after.size!==before.size||after.mtimeMs!==before.mtimeMs || !permitted() ||
            (includeVisual && !liveActions.blacklistIncludeVisual) ||
            (automatic && noReview && !liveActions.noReviewBlacklist) ||
            listRevision !== currentBlacklistRevision() ||
            familyRevision !== currentImageFamilyRevision())
        throw new Error('Archive, image list, or authorization changed during blacklist backup. No pages were removed.');
    const changed=await zip.deleteImageEntriesInPlace(filePath,selected,{allowEmpty:emptiesChapter});
    qcDb.prepare('DELETE FROM qc_cache WHERE path=?').run(path.resolve(filePath));
    if (getRoots().destRoot && isWithin(getRoots().destRoot,filePath)) {
        await scanLibrarySeriesDirectory(series).catch(error=>log(`[BLACKLIST INVENTORY] ${error.message}`,'WARN'));
    }
    recordHistory({category:'image',action:'blacklisted_pages_removed',origin:automatic?'automatic':'manual',series,filePath,
        recoveryId:snapshot.id,summary:`Removed ${changed.removed} blacklisted image(s) from ${path.basename(filePath)}; original saved to Recovery #${snapshot.id}.${changed.noChapterImagesRemain ? ' The CBZ now contains no chapter images and remains in active storage for bad-CBZ review.' : ''}`,
        details:{removedPages:changed.names,blacklistIds:(inspection.blacklisted||[]).map(x=>x.blacklistId),
            handling: automatic ? { includeVisualMatches: includeVisual, processWithoutReview: noReview } : { manual:true },
            removedVisualMatches: (inspection.blacklisted||[]).filter(item =>
                item.matchType==='visual' && selected.includes(item.index)).length,
            removedExactMatches: (inspection.blacklisted||[]).filter(item =>
                item.matchType!=='visual' && selected.includes(item.index)).length,
            removedCropReferenceMatches: (inspection.blacklisted||[]).filter(item =>
                item.referenceType==='crop-section' && selected.includes(item.index)).length,
            backupId:snapshot.id,
            noChapterImagesRemain:Boolean(changed.noChapterImagesRemain),
            resultClassification:changed.noChapterImagesRemain?'empty_image_chapter':null }});
    if (changed.noChapterImagesRemain) {
        const afterCleanup=await fs.stat(filePath);
        recordTerminalQualityDetected(filePath,series,'empty',0,
            'blacklist_cleanup',automatic?'automatic':'manual',afterCleanup);
        log(`[BLACKLIST CLEANUP] ${path.basename(filePath)} now contains no chapter images after ${changed.removed} selected blacklist matches. Original saved to Recovery #${snapshot.id}; the active CBZ remains for QC classification.`, 'WARN');
    }
    return {...changed,recoveryId:snapshot.id};
}

async function inspectPageQualityForPath(filePath, { directory = null, quickScreen = false, shouldCancel = null } = {}) {
    const fullPath = path.resolve(filePath);
    const archive = directory || await zip.readZipDirectory(fullPath);
    const visualIndex = await whitelistVisualIndex();
    const blockedVisualIndex = await blacklistVisualIndex();
    const cropVisualIndex = await cropBlacklistVisualIndex();
    const imageListRevision = currentBlacklistRevision();
    const quality = await pageQuality.inspectArchive(fullPath, { directory: archive, quickScreen, shouldCancel,
        blacklistHashes: blacklistHashes(), whitelistHashes: whitelistHashes(),
        whitelistVisualIndex: visualIndex, blacklistVisualIndex: blockedVisualIndex,
        cropBlacklistVisualIndex: cropVisualIndex });

    quality.imageListRevision = imageListRevision;
    quality.imageFamilyRevision = currentImageFamilyRevision();
    const ignored = qcDb.prepare('SELECT entry_name, issue_type, entry_crc, entry_size FROM qc_image_page_ignores WHERE path=?').all(fullPath);
    if (!ignored.length) return quality;
    const pageByIndex = new Map(archive.entries.map(entry => [entry.index, entry]));
    const isIgnored = (item, type) => {
        const entry = pageByIndex.get(item.index);
        return Boolean(entry && ignored.some(row => row.entry_name === entry.name && row.issue_type === type &&
            row.entry_crc === (entry.crc32 >>> 0) && row.entry_size === entry.uncompressedSize));
    };
    for (const [key, type] of [['duplicates','duplicate'], ['blanks','blank'], ['broken','broken'], ['unverified','unverified']]) {
        quality[key] = quality[key].filter(item => !isIgnored(item, type));
    }
    const remaining = new Set([...quality.duplicates, ...quality.blanks].map(item => item.index));
    quality.removable = quality.removable.filter(index => remaining.has(index));
    quality.summary = pageQuality.summarizeQuality(quality);
    return quality;
}

async function decideAttentionImagePage(issueId, { entryIndex, type, decision } = {}) {
    const issue = db.prepare("SELECT * FROM file_issues WHERE id=? AND status='pending'").get(Number(issueId));
    if (!issue || !['broken_image_page','unverified_image_pages','duplicate_image_pages','blank_image_pages','unsupported_image_format'].includes(issue.kind)) throw new Error('Select an active image-integrity Attention item.');
    if (!Number.isSafeInteger(Number(entryIndex)) || !['blank','duplicate','broken','unverified'].includes(type) || !['fine','review'].includes(decision)) throw new Error('Select a specific finding and a valid action.');
    const { fullPath } = resolveIssueArchive(issueId);
    await yieldToPipeline();
    beginQcMutation();
    try {
        const directory = await zip.readZipDirectory(fullPath);
        const entry = directory.entries.find(row => row.index === Number(entryIndex));
        if (!entry || entry.isDirectory) throw new Error('The selected image no longer exists. Refresh the viewer.');
        if (decision === 'fine') {

            const quality = await pageQuality.inspectArchive(fullPath, { directory });
            const prop = { duplicate:'duplicates', blank:'blanks', broken:'broken', unverified:'unverified' }[type];
            if (!quality[prop].some(row => row.index === entry.index)) throw new Error('That page no longer has this finding. Recheck the chapter.');
            const ignoredAt = new Date().toISOString();
            qcDb.prepare(`INSERT INTO qc_image_page_ignores (path,entry_name,issue_type,entry_crc,entry_size,created_at)
                VALUES (?,?,?,?,?,?) ON CONFLICT(path,entry_name,issue_type) DO UPDATE SET
                entry_crc=excluded.entry_crc,entry_size=excluded.entry_size,created_at=excluded.created_at`)
                .run(fullPath, entry.name, type, entry.crc32 >>> 0, entry.uncompressedSize, ignoredAt);
        } else {
            qcDb.prepare('DELETE FROM qc_image_page_ignores WHERE path=? AND entry_name=? AND issue_type=?')
                .run(fullPath, entry.name, type);
        }
        qcDb.prepare('DELETE FROM qc_cache WHERE path=?').run(fullPath);
        const quality = await inspectPageQualityForPath(fullPath, { directory });
        if (!pageQuality.issueKinds(quality).length) {
            db.prepare("UPDATE file_issues SET status='resolved', updated_at=? WHERE id=?").run(new Date().toISOString(), issue.id);
        } else {
            db.prepare('UPDATE file_issues SET kind=?, reason=?, updated_at=? WHERE id=?')
                .run(pageQualityAttentionKind(quality), quality.summary, new Date().toISOString(), issue.id);
        }
        const activeFine = qcDb.prepare('SELECT created_at FROM qc_image_page_ignores WHERE path=? AND entry_name=? AND issue_type=?').get(fullPath,entry.name,type);
        recordHistory({category:'image', action: decision === 'fine' ? 'image_page_marked_fine' : 'image_page_review_restored', origin:'manual',
            series:issue.target_series, filePath:fullPath, summary:`${decision === 'fine' ? 'Marked' : 'Reopened'} ${type} finding for ${entry.name} in ${path.basename(fullPath)}${decision === 'fine' ? ' as fine' : ''}. No pages were changed.`,
            details:{entryName:entry.name, issueType:type, attentionId:issue.id, ignoredAt:activeFine?.created_at || null}});
        return {success:true, resolved:!pageQuality.issueKinds(quality).length, message:decision === 'fine' ? 'Page finding marked fine; CBZ unchanged.' : 'Page finding restored for review.'};
    } finally { endQcMutation(); }
}

async function undoAttentionImagePageFine(historyId) {
    const id = Number(historyId);
    if (!Number.isSafeInteger(id) || id < 1) throw new Error('Invalid History record.');
    const event = db.prepare("SELECT * FROM activity_history WHERE id=? AND category='image' AND action='image_page_marked_fine'").get(id);
    if (!event) throw new Error('This History entry is not a Mark Fine decision.');
    let details = {};
    try { details = JSON.parse(event.details_json || '{}'); } catch (_) {}
    const { entryName, issueType, ignoredAt } = details;
    if (!entryName || !['duplicate','blank','broken','unverified'].includes(issueType) || !ignoredAt) throw new Error('This old History entry cannot be safely reversed.');
    const fullPath = path.resolve(event.file_path);
    const { sourceRoot, destRoot } = getRoots();
    if (!((sourceRoot && isWithin(sourceRoot, fullPath)) || (destRoot && isWithin(destRoot, fullPath))) ||
        (destRoot && isWithin(path.join(destRoot, '.panelkeeper-recovery'), fullPath))) throw new Error('The original path is outside configured CBZ storage.');
    await yieldToPipeline();
    beginQcMutation();
    try {
        const record = qcDb.prepare('SELECT * FROM qc_image_page_ignores WHERE path=? AND entry_name=? AND issue_type=?').get(fullPath,entryName,issueType);
        if (!record || record.created_at !== ignoredAt) throw new Error('This Mark Fine decision has been replaced or is no longer active.');
        const archive = await zip.readZipDirectory(fullPath);
        const entry = archive.entries.find(row => row.name === entryName && row.crc32 === record.entry_crc && row.uncompressedSize === record.entry_size);
        if (!entry) throw new Error('That chapter page has changed. The old decision cannot be applied to a different page.');
        qcDb.prepare('DELETE FROM qc_image_page_ignores WHERE path=? AND entry_name=? AND issue_type=? AND created_at=?')
            .run(fullPath,entryName,issueType,ignoredAt);
        qcDb.prepare('DELETE FROM qc_cache WHERE path=?').run(fullPath);
        const quality = await inspectPageQualityForPath(fullPath,{directory:archive});
        if (pageQuality.issueKinds(quality).length) recordFileIssue(fullPath,pageQualityAttentionKind(quality),quality.summary,await fs.stat(fullPath));
        recordHistory({category:'image',action:'image_page_fine_undone',origin:'manual',series:event.series,filePath:fullPath,
            summary:`Undid Mark Fine for ${entryName} (${issueType}) in ${path.basename(fullPath)}. The page was not changed.`,
            details:{previousHistoryId:id, entryName, issueType}});
        return {success:true,message:'The page finding is available for review again. No CBZ pages were changed.'};
    } finally { endQcMutation(); }
}

function pageQualityAttentionKind(inspection) {
    if (inspection.unsupported?.length) return 'unsupported_image_format';
    if (terminalCbzQuality.isEmptyChapter(inspection)) return 'empty_image_chapter';
    if (inspection.broken.length) return 'broken_image_page';
    if (inspection.unverified.length) return 'unverified_image_pages';
    if (inspection.blacklisted?.length) return 'blacklisted_image_pages';

    if (inspection.duplicates.length) return 'duplicate_image_pages';
    return 'blank_image_pages';
}

function describeAttentionCleanupSkip(inspection, cleanupChoices, manualVerified = false) {
    const choices = Array.isArray(cleanupChoices) ? cleanupChoices : [];
    const asksBlacklist = choices.includes('blacklisted_pages');
    if (asksBlacklist && !(inspection.blacklisted || []).length) return {reason:'stale_blacklist_finding',message:'No matching blacklisted images remain in this CBZ.'};

    if (asksBlacklist && !manualVerified && (inspection.blacklisted || []).some(item => item.matchType === 'visual') &&
        !(inspection.blacklisted || []).some(item => item.verified === true)) return {
        reason: 'blacklist_needs_review',
        message: 'Visual blacklist matches require individual confirmation for manual bulk cleanup. Open Inspect Affected Pages and select the matching pages.'
    };
    const asksBlank = choices.includes('all_blank_pages') || choices.includes('first_blank_page');
    const asksDuplicate = choices.some(choice => choice.includes('duplicate') || choice === 'matching_bookends');
    const visualDuplicates = inspection.duplicates.filter(page => page.matchType === 'visual').length;
    if (asksDuplicate && visualDuplicates && !manualVerified && !inspection.duplicates.some(page => page.matchType !== 'visual')) return {
        reason: 'duplicate_needs_review',
        message: `${visualDuplicates} visually matching duplicate page(s) require individual review. Their image bytes differ; bulk removal cannot safely decide which copy to keep. Open Inspect Affected Pages to select the copies to remove.`
    };
    if (asksDuplicate) {
        const candidateDuplicates = inspection.duplicates.filter(page => page.matchType !== 'visual' || manualVerified);
        const adjacent = candidateDuplicates.filter(page => page.adjacent).length;
        const nonadjacent = candidateDuplicates.length - adjacent;
        if (candidateDuplicates.length) return {
            reason: !manualVerified && visualDuplicates ? 'duplicate_needs_review' : 'different_duplicate_choice',
            message: `Found ${adjacent} consecutive and ${nonadjacent} nonconsecutive ${manualVerified ? 'duplicate' : 'byte-identical duplicate'} page(s), but none match your selected removal rule(s).${!manualVerified && visualDuplicates ? ` Another ${visualDuplicates} visually matching page(s) require review or the explicit “I verified the pages” acknowledgement.` : ''} Choose the matching duplicate rule or select individual pages in Inspect Affected Pages.`
        };
    }
    if (asksBlank && !inspection.blanks.length) return {
        reason: 'stale_blank_finding',
        message: 'The current inspection found no blank pages. The older Attention finding was refreshed; no archive pages changed.'
    };
    if (asksDuplicate && !inspection.duplicates.length) return {
        reason: 'stale_duplicate_finding',
        message: 'The current inspection found no duplicate pages. The older Attention finding was refreshed; no archive pages changed.'
    };
    return { reason: 'no_matching_choice',
        message: 'The fresh inspection found no pages eligible for the selected cleanup rules. The Attention finding was refreshed.' };
}

async function cleanAttentionImagePages(issueId, { confirmed = false, selectedEntries = null, cleanupChoices = null, verifiedPages = false } = {}) {
    if (confirmed !== true) throw new Error('Confirm Remove Verified Pages in Attention before modifying this CBZ. No pages were removed.');
    if (!Array.isArray(selectedEntries)) validateManualCleanupChoices(cleanupChoices);
    if (verifiedPages !== true && verifiedPages !== false) throw new Error('Invalid page verification acknowledgement.');
    const manualVerified = verifiedPages === true && !Array.isArray(selectedEntries);
    const issue = db.prepare("SELECT * FROM file_issues WHERE id=? AND status='pending'").get(Number(issueId));
    if (!issue || !['blacklisted_image_pages', 'duplicate_image_pages', 'blank_image_pages', 'broken_image_page', 'unverified_image_pages', 'unsupported_image_format'].includes(issue.kind)) {
        throw new Error('Select an active image page Attention item.');
    }
    const fullPath = path.resolve(issue.path);
    const { sourceRoot, destRoot } = getRoots();
    if (!((sourceRoot && isWithin(sourceRoot, fullPath)) || (destRoot && isWithin(destRoot, fullPath))) ||
        (destRoot && isWithin(path.join(destRoot, '.panelkeeper-recovery'),fullPath)) ||
        path.extname(fullPath).toLowerCase() !== '.cbz') throw new Error('The chapter path is not inside a configured library or Downloads folder.');
    if (!(await fs.pathExists(fullPath))) throw new Error('Chapter file is no longer present. Use Recheck to refresh the Attention item.');
    const realFile = await fs.realpath(fullPath);
    const realRoots = await Promise.all([sourceRoot, destRoot].filter(Boolean).map(root => fs.realpath(root).catch(() => null)));
    if (!realRoots.some(root => root && isWithin(root, realFile) && !samePath(root, realFile))) {
        throw new Error('The CBZ resolves outside the configured storage folders.');
    }
    await yieldToPipeline();
    beginQcMutation();
    try {
        const inspection = await inspectPageQualityForPath(fullPath);

        const directory = await zip.readZipDirectory(fullPath);
        let planned;
        try {
            planned = planImagePageRemoval(inspection, directory, {
                mode: 'attention', selectedEntries, manualChoices: cleanupChoices,
                manualVerified,
                allowVisualBlacklistReview: true
            });
        } catch (error) {
            if (error.code !== 'NO_MATCHING_CLEANUP_PAGES') throw error;

            if (!pageQuality.issueKinds(inspection).length && !inspection.unsupported.length) resolveFileIssue(fullPath);
            else db.prepare('UPDATE file_issues SET kind=?, reason=?, updated_at=? WHERE id=?')
                .run(inspection.unsupported.length && !pageQuality.issueKinds(inspection).length
                    ? 'unsupported_image_format' : pageQualityAttentionKind(inspection),
                    inspection.summary, new Date().toISOString(), issue.id);
            qcDb.prepare('DELETE FROM qc_cache WHERE path=?').run(fullPath);
            const skip = describeAttentionCleanupSkip(inspection, cleanupChoices, manualVerified);
            return { success: true, skipped: true, removed: 0,
                skipReason: skip.reason, message: skip.message };
        }
        if (!planned.length) throw new Error('No verified pages were selected. No changes were made.');
        const series = issue.target_series || inferSeriesForFilePath(fullPath);
        const repaired = await removeVerifiedImagePages(fullPath, series, inspection, {
            mode: 'attention', selectedEntries, manualChoices: cleanupChoices,
            manualVerified
        });
        if (repaired.archived) {
            resolveFileIssue(fullPath);
            qcDb.prepare('DELETE FROM qc_cache WHERE path=?').run(fullPath);
            return {success:true,...repaired,
                message:`Removed the fully selected chapter from active storage. The intact original is available in Recovery #${repaired.recoveryId}.`};
        }
        const refreshed = await inspectPageQualityForPath(fullPath);
        if (!pageQuality.issueKinds(refreshed).length && !refreshed.unsupported.length) resolveFileIssue(fullPath);
        else db.prepare('UPDATE file_issues SET kind=?, reason=?, updated_at=? WHERE id=?')
            .run(refreshed.unsupported.length && !pageQuality.issueKinds(refreshed).length
                ? 'unsupported_image_format' : pageQualityAttentionKind(refreshed),
                refreshed.summary, new Date().toISOString(), issue.id);
        qcDb.prepare('DELETE FROM qc_cache WHERE path=?').run(fullPath);
        const acknowledged = manualVerified && [
            ...inspection.duplicates, ...(inspection.blacklisted || [])
        ].some(page => page.matchType === 'visual' && planned.includes(page.index));
        log(`[IMAGE CLEANUP] Manually removed ${repaired.removed} selected page(s) in ${path.basename(fullPath)}${acknowledged ? ' (visual matches acknowledged)' : ''}; Recovery #${repaired.recoveryId}.`);
        return { success: true, ...repaired, reviewedVisualDuplicates: acknowledged,
            message: `Removed ${repaired.removed} selected image page(s)${acknowledged ? ', including manually verified visual matches' : ''}; original saved to Recovery #${repaired.recoveryId}.` };
    } finally { endQcMutation(); }
}

async function processFiles(currentPath, targetSeriesName, destRoot, options = {}) {
    const validation = validateSeriesName(targetSeriesName);
    if (!validation.valid) {
        log(`Invalid target series name "${targetSeriesName}": ${validation.message}`, 'ERROR');
        return;
    }
    targetSeriesName = validation.value;
    const resolvedTarget = path.resolve(destRoot, targetSeriesName);
    if (!isWithin(destRoot, resolvedTarget) || samePath(resolvedTarget, destRoot)) {
        log(`Refused unsafe destination folder for series "${targetSeriesName}".`, 'ERROR');
        return;
    }

    let entries;
    try { entries = await fs.readdir(currentPath, { withFileTypes: true }); }
    catch (error) {
        log(`Cannot read folder "${currentPath}": ${error.message}`, 'ERROR');
        return;
    }
    const onlyFiles = options.onlyFiles ? new Set(options.onlyFiles.map(name => String(name))) : null;
    const files = entries.filter(entry => entry.isFile() && path.extname(entry.name).toLowerCase() === '.cbz' && (!onlyFiles || onlyFiles.has(entry.name)))
        .map(entry => entry.name)
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
    const minAgeSeconds = Math.max(0, Math.min(3600, Number(getSetting('minimumFileAgeSeconds', '120')) || 0));
    const comicInfoPolicy = getComicInfoPolicy(targetSeriesName);

    await fs.ensureDir(resolvedTarget);
    let chapterLookup;
    try { chapterLookup = await buildChapterIndex(resolvedTarget, targetSeriesName); }
    catch (error) {
        log(`Cannot index existing chapters in "${resolvedTarget}": ${error.message}`, 'ERROR');
        return;
    }

    let processedInBatch = 0;
    for (const file of files) {
        const sourceFile = path.join(currentPath, file);
        let sourceStats;
        try { sourceStats = await fs.stat(sourceFile); }
        catch (error) { log(`Cannot stat "${sourceFile}": ${error.message}`, 'WARN'); continue; }

        if (!options.verifiedGeneratedCbz && minAgeSeconds && (Date.now() - sourceStats.mtimeMs) < minAgeSeconds * 1000) {
            log(`[WAIT] Skipping recently changed file for ${minAgeSeconds}s stability window: ${file}`);
            continue;
        }

        let sourceDirectory;
        try {
            sourceDirectory = await zip.readZipDirectory(sourceFile);
        } catch (error) {
            recordFileIssue(sourceFile, archiveIssueKind(error), error.message, sourceStats);
            log(`[ARCHIVE ERROR] ${file}: ${error.message}. Left in the source folder.`, 'ERROR');
            continue;
        }

        let incomingQuality;
        let deferredImageReview = null;
        const recordImportedImageReview = async importedPath => {
            if (!deferredImageReview) return;
            try {

                const importedStats = await fs.stat(importedPath).catch(() => sourceStats);
                recordFileIssue(importedPath, deferredImageReview.kind,
                    deferredImageReview.reason, importedStats);
                log(`[IMAGE QC → ATTENTION] ${path.basename(importedPath)} was imported; ${deferredImageReview.reason}`,'WARN');
            } catch (error) {

                log(`[IMAGE QC ATTENTION ERROR] Could not record findings for imported ${path.basename(importedPath)}: ${error.message}`, 'ERROR');
            }
        };
        try {
            incomingQuality = await inspectPageQualityForPath(sourceFile, { directory: sourceDirectory });
            if (terminalCbzQuality.isEmptyChapter(incomingQuality))
                recordTerminalQualityDetected(sourceFile,targetSeriesName,'empty',0,'downloads','automatic',sourceStats);
            else if (terminalCbzQuality.isAllBlacklistedChapter(incomingQuality,true))
                recordTerminalQualityDetected(sourceFile,targetSeriesName,'blacklisted',incomingQuality.total,'downloads','automatic',sourceStats);
            const pageCleanupActions = getAutomaticQcActions(getSetting);
            if (pageQuality.issueKinds(incomingQuality).length ||
                (incomingQuality.unsupported?.length && (pageCleanupActions.routeUnsupportedImages ||
                    (pageCleanupActions.removeSvgIco && getSetting('autoQC','false') === 'true')))) {
                const ignored = db.prepare("SELECT kind,size,mtime FROM file_issues WHERE path=? AND status='ignored'")
                    .get(path.resolve(sourceFile));
                const initialKind = pageQualityAttentionKind(incomingQuality);
                const unchangedDismissal = ['duplicate_image_pages', 'blank_image_pages'].includes(initialKind) &&
                    ignored?.kind === initialKind && ignored.size === sourceStats.size &&
                    ignored.mtime === Math.floor(sourceStats.mtimeMs);
                if (mayArchiveEmptyCbz({inspection:incomingQuality,actions:pageCleanupActions,readSetting:getSetting})) {
                    const archived=await archiveEmptyChapter(sourceFile,targetSeriesName,incomingQuality,pageCleanupActions);
                    if (archived) continue;
                }
                if (mayArchiveAllBrokenPages({inspection:incomingQuality, actions:pageCleanupActions, readSetting:getSetting})) {
                    const recovered = await archiveCompletelyBrokenChapter(sourceFile,targetSeriesName,incomingQuality,pageCleanupActions);
                    if (recovered) continue;
                }

                if (pageCleanupActions.removeSvgIco && getSetting('autoQC','false') === 'true' && incomingQuality.unsupported?.length) {
                    try {
                        const changed = await removeUnsupportedSvgIcoPages(sourceFile,targetSeriesName,pageCleanupActions);
                        if (changed.removed) {
                            sourceStats = await fs.stat(sourceFile);
                            sourceDirectory = await zip.readZipDirectory(sourceFile);
                            incomingQuality = await inspectPageQualityForPath(sourceFile,{directory:sourceDirectory});
                        }
                    } catch (error) {
                        deferredImageReview = {kind:'unsupported_image_format',
                            reason:`Automatic SVG/ICO cleanup could not complete: ${error.message}`};
                        log(`[PIPELINE SVG/ICO CLEANUP] ${file}: ${error.message}; original CBZ was preserved.`, 'WARN');
                    }
                }
                if (pageCleanupActions.removeBlacklistedPages && incomingQuality.blacklisted?.length &&
                    getSetting('autoQC','false') === 'true') {
                    try {
                        const cleaned = await removeBlacklistedImagePages(sourceFile,targetSeriesName,incomingQuality,{automatic:true});

                        if (cleaned.archived) continue;
                        if (cleaned.removed) {
                            log(`[PIPELINE BLACKLIST] Removed ${cleaned.removed} image(s) from ${file}; Recovery #${cleaned.recoveryId}.`);
                            sourceStats = await fs.stat(sourceFile);
                            sourceDirectory = await zip.readZipDirectory(sourceFile);
                            incomingQuality = await inspectPageQualityForPath(sourceFile,{directory:sourceDirectory});
                        }
                    } catch (error) { log(`[PIPELINE BLACKLIST REVIEW] ${file}: ${error.message}`,'WARN'); }
                }
                if (mayArchiveAllBrokenPages({ inspection: incomingQuality, actions: pageCleanupActions, readSetting: getSetting })) {
                    const recovered = await archiveCompletelyBrokenChapter(sourceFile, targetSeriesName, incomingQuality, pageCleanupActions);
                    if (recovered) continue;
                }
                if (incomingQuality.broken.length) {
                    const priorBroken = db.prepare(`SELECT kind,size,mtime,reason FROM file_issues WHERE path=? AND status='pending'`)
                        .get(path.resolve(sourceFile));
                    if (!priorBroken || priorBroken.size !== sourceStats.size ||
                        priorBroken.mtime !== Math.floor(sourceStats.mtimeMs)) {
                        recordBrokenPagesDetected(sourceFile,targetSeriesName,incomingQuality.broken.length,
                            incomingQuality.total,'downloads','automatic',sourceStats);
                    }
                }
                const allowRemoval = !unchangedDismissal && mayRemoveImagePages({
                    mode: 'automatic', readSetting: getSetting, automaticQcActions: pageCleanupActions
                });
                if (allowRemoval && (
                    (pageCleanupActions.removeDuplicatePages && incomingQuality.duplicates.length) ||
                    (pageCleanupActions.removeBlankPages && incomingQuality.blanks.length))) {
                    let selectedAutoPages = [];
                    try { selectedAutoPages = planImagePageRemoval(incomingQuality, sourceDirectory, { mode: 'automatic',
                        allowDuplicates: pageCleanupActions.removeDuplicatePages, allowBlanks: pageCleanupActions.removeBlankPages,
                        duplicateKeepConsecutive: pageCleanupActions.duplicateKeepConsecutive, duplicateRemoveNonAdjacent: pageCleanupActions.duplicateRemoveNonAdjacent, duplicateRemoveBookends: pageCleanupActions.duplicateRemoveBookends, blankFirstOnly: pageCleanupActions.blankFirstOnly,
                        noReviewDuplicates:pageCleanupActions.noReviewDuplicates, noReviewBlanks:pageCleanupActions.noReviewBlanks }); } catch (_) {}
                    if (selectedAutoPages.length) {
                    const repaired = await removeVerifiedImagePages(sourceFile, targetSeriesName, incomingQuality,
                        { mode: 'automatic', automaticQcActions: pageCleanupActions });
                    if (repaired.archived) continue;
                    log(`[IMAGE CLEANUP] Removed ${repaired.removed} repeated/blank page(s) from incoming ${file}; Recovery #${repaired.recoveryId}.`);
                    sourceStats = await fs.stat(sourceFile);
                    sourceDirectory = await zip.readZipDirectory(sourceFile);
                    incomingQuality = await inspectPageQualityForPath(sourceFile, { directory: sourceDirectory });
                    }
                }

                if (mayArchiveEmptyCbz({inspection:incomingQuality,actions:pageCleanupActions,readSetting:getSetting})) {
                    const archived=await archiveEmptyChapter(sourceFile,targetSeriesName,incomingQuality,pageCleanupActions);
                    if (archived) continue;
                }
                if (pageQuality.issueKinds(incomingQuality).length) {
                    const kind = pageQualityAttentionKind(incomingQuality);

                    if (terminalCbzQuality.isEmptyChapter(incomingQuality)) {
                        recordFileIssue(sourceFile, kind, incomingQuality.summary, sourceStats);
                        log(`[EMPTY CBZ] ${file}: ${incomingQuality.summary} Left in Downloads for Attention.`, 'WARN');
                        continue;
                    }

                    if (!(unchangedDismissal && initialKind === kind)) {
                        deferredImageReview = { kind, reason: incomingQuality.summary };
                    }
                }
            }
        } catch (error) {

            deferredImageReview = {
                kind: 'unverified_image_pages', reason: `Image inspection failed: ${error.message}`
            };
            log(`[IMAGE QC REVIEW] ${file}: ${error.message}. Import will continue; review after import.`, 'WARN');
        }

        const override = db.prepare('SELECT chapter_label, chapter_key FROM chapter_overrides WHERE path=?').get(path.resolve(sourceFile));
        const parsedChapter = parseSeriesChapter(file, targetSeriesName);
        const parsedOverride = override ? parseSeriesChapterLabel(override.chapter_label, targetSeriesName) : null;
        const chapter = override
            ? resolveChapterOverride(parsedChapter, parsedOverride || (override.chapter_label ? {
                label: override.chapter_label, key: override.chapter_key,
                special: String(override.chapter_key || '').startsWith('special:')
            } : null), override, targetSeriesName)
            : parsedChapter;
        if (!chapter) {
            recordFileIssue(sourceFile, 'unparsed_chapter', 'Could not reliably find a chapter number/special name in this filename. Rename or map it, then retry.', sourceStats);
            log(`[NEEDS REVIEW] Could not parse chapter in "${file}". Left in source.`, 'WARN');
            continue;
        }

        if (comicInfoPolicy !== 'leave') {
            try {
                const result = await applyComicInfoPolicyToIncoming(sourceFile, targetSeriesName, chapter);
                if (result.changed) {
                    log(`[COMICINFO ${result.policy.toUpperCase()}] ${file}: updated incoming ComicInfo.xml.`);
                    sourceStats = await fs.stat(sourceFile);
                    sourceDirectory = await zip.readZipDirectory(sourceFile);
                }
            } catch (error) {
                recordFileIssue(sourceFile, 'xml_cleanup_failed', `ComicInfo ${comicInfoPolicy} policy failed: ${error.message}`, sourceStats);
                log(`[COMICINFO ${comicInfoPolicy.toUpperCase()} FAILED] ${file}: ${error.message}. Left in the download folder for review.`, 'ERROR');
                continue;
            }
        }

        let destination;
        try { destination = buildChapterDestination(resolvedTarget, targetSeriesName, chapter); }
        catch (error) {
            recordFileIssue(sourceFile, 'unparsed_chapter', `Could not assign a safe chapter/Special destination: ${error.message}`, sourceStats);
            log(`[NEEDS REVIEW] ${file}: ${error.message}. Left in source.`, 'WARN');
            continue;
        }
        const canonicalName = destination.fileName;
        const canonicalPath = destination.path;
        await fs.ensureDir(destination.directory);
        const collision = chapterLookup.get(chapter.key) || null;

        if (collision && !samePath(collision, sourceFile)) {
            try {
                const completionState = db.prepare('SELECT completed FROM library_series_state WHERE lower(series)=lower(?)').get(targetSeriesName);

                const autoResult = completionState?.completed
                    ? { resolved: false, reason: 'This manga is marked complete. Every replacement or duplicate chapter requires manual review.' }
                    : await autoResolveChapterCollision(sourceFile, collision, canonicalPath, targetSeriesName, chapter, sourceDirectory, incomingQuality);
                if (autoResult.resolved) {
                    const upgradedPath = autoResult.relation === 'source_superset' ? canonicalPath : collision;
                    await applyCoverRuleToFile(upgradedPath, targetSeriesName).catch(error => log(`[COVER APPLY WARN] ${path.basename(upgradedPath)}: ${error.message}`, 'WARN'));
                    chapterLookup.set(chapter.key, upgradedPath);
                    trackPipelineQcCandidate(upgradedPath);
                    if (autoResult.relation === 'source_superset') {
                        await recordImportedImageReview(upgradedPath);
                        recordHistory({ category: 'pipeline', action: 'imported', origin: pipelineOrigin,
                            series: targetSeriesName, filePath: upgradedPath, relatedPath: sourceFile,
                            summary: `Imported a verified chapter upgrade for ${targetSeriesName} ${chapter.label} from ${file}.` });
                    }
                    continue;
                }
                const conflictId = savePendingConflict(sourceFile, collision, targetSeriesName, chapter, autoResult.reason, autoResult.comparison);
                resolveFileIssue(sourceFile);
                const reason = autoResult.reason || autoResult.comparison?.reason || 'The chapter versions contain different page images or layouts.';
                log(`[REVIEW #${conflictId}] ${targetSeriesName} ${chapter.label}: automatic comparison was inconclusive. ${reason} Download remains queued; library copy is untouched.`, 'WARN');
                continue;
            } catch (error) {
                const conflictId = savePendingConflict(sourceFile, collision, targetSeriesName, chapter, `Automatic comparison failed: ${error.message}`);
                resolveFileIssue(sourceFile);
                log(`[REVIEW #${conflictId}] ${targetSeriesName} ${chapter.label}: automatic comparison failed safely. ${error.message}`, 'WARN');
                continue;
            }
        }

        if (samePath(sourceFile, canonicalPath)) {
            resolveFileIssue(sourceFile);
            await applyCoverRuleToFile(canonicalPath, targetSeriesName).catch(error => log(`[COVER APPLY WARN] ${path.basename(canonicalPath)}: ${error.message}`, 'WARN'));
            chapterLookup.set(chapter.key, canonicalPath);
            trackPipelineQcCandidate(canonicalPath);
            await recordImportedImageReview(canonicalPath);
            continue;
        }

        try {
            await fs.move(sourceFile, canonicalPath, { overwrite: false });
            resolveFileIssue(sourceFile);
            db.prepare('DELETE FROM chapter_overrides WHERE path=?').run(path.resolve(sourceFile));
            qcDb.prepare('DELETE FROM qc_cache WHERE path IN (?, ?)').run(path.resolve(sourceFile), path.resolve(canonicalPath));
            chapterLookup.set(chapter.key, canonicalPath);
            trackPipelineQcCandidate(canonicalPath);
            await applyCoverRuleToFile(canonicalPath, targetSeriesName).catch(error => log(`[COVER APPLY WARN] ${path.basename(canonicalPath)}: ${error.message}`, 'WARN'));
            log(`[MOVED] "${file}" -> "${canonicalName}"`);
            recordHistory({ category: 'pipeline', action: 'imported', origin: pipelineOrigin, series: targetSeriesName,
                filePath: canonicalPath, relatedPath: sourceFile,
                summary: `Imported ${file} as ${canonicalName}.` });
            await recordImportedImageReview(canonicalPath);
        } catch (error) {
            recordFileIssue(sourceFile, 'move_failed', `Could not move file to "${canonicalPath}": ${error.message}`, sourceStats);
            log(`[MOVE ERROR] ${file}: ${error.message}. The download was left in place.`, 'ERROR');
        }

        processedInBatch++;
        if (processedInBatch % 20 === 0) await new Promise(resolve => setImmediate(resolve));
    }

    touchedLibrarySeries.add(targetSeriesName);
    try {
        if ((await fs.readdir(currentPath)).length === 0 && !samePath(currentPath, resolvedTarget)) {
            await fs.remove(currentPath);
        }
    } catch (_) {}
}

async function moveAndRename() {
    log('Starting download processing...');
    const { sourceRoot, destRoot } = getRoots();
    if (!sourceRoot || !destRoot) {
        log('Source Root and Destination must both be configured in Settings.', 'ERROR');
        return { processed: false, reason: 'paths_not_configured' };
    }
    if (!(await fs.pathExists(sourceRoot))) {
        log(`Source root is not accessible: "${sourceRoot}". Check the path, mapped-drive session, and account running Node.js.`, 'ERROR');
        return { processed: false, reason: 'source_unavailable' };
    }
    if (!(await fs.pathExists(destRoot))) {
        log(`Destination is not accessible: "${destRoot}". Check the path, mapped-drive session, and write permissions.`, 'ERROR');
        return { processed: false, reason: 'destination_unavailable' };
    }
    const sourceStat = await fs.stat(sourceRoot).catch(() => null);
    const destStat = await fs.stat(destRoot).catch(() => null);
    if (!sourceStat?.isDirectory() || !destStat?.isDirectory()) {
        log('Source Root and Destination must point to existing directories. Use Settings → Test Paths.', 'ERROR');
        return { processed: false, reason: 'not_directories' };
    }
    try {

        await fs.access(sourceRoot, fs.constants.R_OK | fs.constants.W_OK);
        await fs.readdir(sourceRoot);
        await fs.access(destRoot, fs.constants.R_OK | fs.constants.W_OK);
    } catch (error) {
        log(`Configured path is not usable by the running server: ${error.message}. Use Settings → Test Paths; a Windows mapped drive may not exist in this account/session.`, 'ERROR');
        return { processed: false, reason: 'path_access_denied' };
    }
    if (samePath(sourceRoot, destRoot)) {
        log('Source Root and Destination cannot be the same directory.', 'ERROR');
        return { processed: false, reason: 'same_paths' };
    }
    if (isWithin(destRoot, sourceRoot)) {
        log('Source Root is inside the Destination library. Refusing to scan overlapping roots because it could reprocess library files as downloads.', 'ERROR');
        return { processed: false, reason: 'overlapping_paths' };
    }

    let sourceSeries;
    try { sourceSeries = await discoverSourceSeries(path.resolve(sourceRoot), path.resolve(destRoot)); }
    catch (error) {
        log(`Source scan failed: ${error.message}`, 'ERROR');
        return { processed: false, reason: error.message };
    }

    try {
        const destinationSeries = (await fs.readdir(destRoot, { withFileTypes: true }))
            .filter(entry => entry.isDirectory() && isLibrarySeriesFolderName(entry.name))
            .map(entry => entry.name);
        autoMapExactLibraryTitles(sourceSeries, destinationSeries);
    } catch (error) { log(`[MAPPING] Could not check exact library titles: ${error.message}`, 'WARN'); }
    let mappings = db.prepare('SELECT * FROM series_mappings WHERE active=1').all();

    autoAttachExactTitlePaths(sourceSeries, mappings);
    mappings = db.prepare('SELECT * FROM series_mappings WHERE active=1').all();
    const mappingLookup = new Map();
    for (const mapping of mappings) {
        const key = String(mapping.source_folder).trim().toLowerCase();
        if (!mappingLookup.has(key)) mappingLookup.set(key, []);
        mappingLookup.get(key).push(mapping);
    }
    const mappingSources = db.prepare(`SELECT s.*, m.target_series, m.active, m.source_folder AS primary_source_folder
        FROM series_mapping_sources s JOIN series_mappings m ON m.id=s.mapping_id WHERE m.active=1`).all();
    const pathLookup = new Map(mappingSources.map(source => [pathKey(source.source_path), {
        id: source.mapping_id, source_folder: source.source_folder, target_series: source.target_series,
        active: source.active, source_path: source.source_path
    }]));
    for (const mapping of mappings) {
        if (mapping.source_path && !pathLookup.has(pathKey(mapping.source_path))) {
            pathLookup.set(pathKey(mapping.source_path), mapping);
        }
    }
    let foldersMatched = 0;
    for (const item of sourceSeries) {
        const resolvedSourcePath = path.resolve(item.path);
        let mapping = pathLookup.get(pathKey(resolvedSourcePath)) || null;
        if (!mapping) {
            const namedMappings = mappingLookup.get(item.name.trim().toLowerCase()) || [];
            if (namedMappings.length === 1 && attachDiscoveredPathToMapping(namedMappings[0], item)) {
                mapping = namedMappings[0];
                pathLookup.set(pathKey(resolvedSourcePath), mapping);
            } else if (namedMappings.length > 1) {
                log(`[MAPPING TITLE AMBIGUOUS] ${item.name}: more than one active mapping uses this exact source title. No folder was processed automatically.`, 'WARN');
            }
        }
        if (!mapping) {
            log(`[UNMATCHED] ${item.name} (${resolvedSourcePath}): ${item.count} CBZ file(s) remain in the download folder until mapped.`, 'WARN');
            continue;
        }
        foldersMatched++;
        await incomingChapterContext.run({ isIncomingImport: true }, () =>
            processFiles(resolvedSourcePath, mapping.target_series, destRoot));
    }
    log(`Download scan complete: ${sourceSeries.length} series folder(s) found; ${foldersMatched} mapped.`);
    return { processed: true, folders: sourceSeries.length, matched: foldersMatched };
}

function updateMovedChapterCoverReferences(oldPath, newPath) {
    const previous = path.resolve(oldPath);
    const current = path.resolve(newPath);
    if (samePath(previous, current)) return;
    const transaction = db.transaction(() => {
        for (const table of ['chapter_cover_insertions', 'cover_insertions']) {

            db.prepare(`UPDATE OR REPLACE "${table}" SET archive_path=? WHERE archive_path=?`).run(current, previous);
        }
        db.prepare("UPDATE chapter_cover_job_items SET archive_path=? WHERE archive_path=? AND status IN ('pending','running')")
            .run(current, previous);
        db.prepare("UPDATE cover_update_items SET archive_path=? WHERE archive_path=? AND status IN ('pending','running')")
            .run(current, previous);
    });
    transaction();
}

function updateMovedFileReferences(oldPath, newPath) {
    const oldResolved = path.resolve(oldPath);
    const newResolved = path.resolve(newPath);
    const pathTables = [
        ['processed_files', 'path'], ['chapter_overrides', 'path'], ['file_issues', 'path'],
        ['pending_conflicts', 'source_path'], ['pending_conflicts', 'destination_path'],
        ['cover_insertions', 'archive_path'], ['cover_insertions', 'cover_path'],
        ['series_cover_rules', 'cover_path'], ['cover_update_jobs', 'cover_path'],
        ['cover_update_items', 'archive_path'], ['series_chapter_cover_designs', 'source_path'],
        ['chapter_cover_insertions', 'archive_path'], ['chapter_cover_insertions', 'source_path'],
        ['chapter_cover_job_items', 'archive_path'], ['recovery_items', 'original_path'], ['recovery_items', 'backup_path'],
        ['library_chapter_inventory', 'path']
    ];
    const migrate = db.transaction(() => {
        for (const [table, column] of pathTables) {
            db.prepare(`UPDATE OR REPLACE "${table}" SET "${column}"=? WHERE "${column}"=?`).run(newResolved, oldResolved);
        }
    });
    migrate();
    try { qcDb.prepare('UPDATE OR REPLACE qc_cache SET path=? WHERE path=?').run(newResolved, oldResolved); }
    catch (error) { log(`[SPECIAL MOVE] Could not update QC cache path for ${path.basename(oldResolved)}: ${error.message}`, 'WARN'); }
}

async function normalizeRootSpecialFiles() {
    const { destRoot } = getRoots();
    if (!destRoot || !(await fs.pathExists(destRoot))) return { moved: 0, conflicts: 0 };
    const seriesEntries = await fs.readdir(destRoot, { withFileTypes: true });
    let moved = 0;
    let conflicts = 0;
    for (const entry of seriesEntries) {
        if (!entry.isDirectory() || !isLibrarySeriesFolderName(entry.name)) continue;
        const series = entry.name;
        const seriesPath = path.join(destRoot, series);
        let chapterFiles;
        try { chapterFiles = await listSeriesChapterFiles(seriesPath); }
        catch (error) {
            log(`[SPECIAL NORMALIZE] Cannot inspect ${series}: ${error.message}`, 'WARN');
            continue;
        }
        for (const sourcePath of chapterFiles) {
            const name = path.basename(sourcePath);
            const chapter = parseSeriesChapter(name, series);
            if (!chapter?.special) continue;
            let destination;
            try { destination = buildChapterDestination(seriesPath, series, chapter); }
            catch (error) {
                log(`[SPECIAL NORMALIZE] Could not determine Kavita destination for ${name}: ${error.message}`, 'WARN');
                continue;
            }
            if (samePath(sourcePath, destination.path)) continue;
            if (await fs.pathExists(destination.path)) {
                conflicts++;
                savePendingConflict(sourcePath, destination.path, series, chapter,
                    'Both a root-level Special and its Kavita Specials/ destination exist. Review the two files before choosing which copy to keep.');
                log(`[SPECIAL NORMALIZE] ${name} remains in place because ${path.basename(destination.path)} already exists in Specials/. A conflict was queued.`, 'WARN');
                continue;
            }
            try {
                await fs.ensureDir(destination.directory);
                await fs.move(sourcePath, destination.path, { overwrite: false });
                updateMovedFileReferences(sourcePath, destination.path);
                await applyCoverRuleToFile(destination.path, series)
                    .catch(error => log(`[COVER SPECIAL MOVE WARN] ${path.basename(destination.path)}: ${error.message}`, 'WARN'));
                touchedLibrarySeries.add(series);
                trackPipelineQcCandidate(destination.path);
                moved++;
                log(`[SPECIAL NORMALIZE] Moved ${name} into Kavita Specials/ as ${destination.fileName}.`);
            } catch (error) {
                log(`[SPECIAL NORMALIZE] Could not move ${name} into Specials/: ${error.message}`, 'WARN');
            }
        }
    }
    if (moved || conflicts) log(`Kavita Special folder check: ${moved} moved into Specials/; ${conflicts} conflict(s) need review.`);
    return { moved, conflicts };
}

async function auditAndFixLibrary() {
    const { destRoot } = getRoots();
    if (!destRoot || !(await fs.pathExists(destRoot))) return;
    log('Running safe library folder audit...');
    let entries;
    try { entries = await fs.readdir(destRoot, { withFileTypes: true }); }
    catch (error) { log(`Cannot read library root: ${error.message}`, 'ERROR'); return; }

    const mappings = db.prepare('SELECT * FROM series_mappings WHERE active=1').all();
    const lookup = new Map(mappings.map(mapping => [String(mapping.source_folder).trim().toLowerCase(), mapping]));
    for (const entry of entries) {
        if (!entry.isDirectory() || !isLibrarySeriesFolderName(entry.name)) continue;
        const mapping = lookup.get(entry.name.trim().toLowerCase());
        if (!mapping || mapping.target_series.trim().toLowerCase() === entry.name.trim().toLowerCase()) continue;
        const wrongPath = path.join(destRoot, entry.name);
        log(`[AUDIT] Found source-named library folder "${entry.name}"; safely reprocessing toward "${mapping.target_series}".`, 'WARN');
        await processFiles(wrongPath, mapping.target_series, destRoot, { fromLibrary: true });
        try {
            if ((await fs.readdir(wrongPath)).length === 0) await fs.remove(wrongPath);
        } catch (_) {}
    }
}

function updateProcessedFile(filePath, stats) {
    db.prepare(`INSERT INTO processed_files (path, size, mtime, processed_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(path) DO UPDATE SET size=excluded.size, mtime=excluded.mtime, processed_at=excluded.processed_at`)
        .run(path.resolve(filePath), stats.size, Math.floor(stats.mtimeMs), new Date().toISOString());
}

async function applyComicInfoPolicyToLibrary({ force = false } = {}) {
    const { destRoot } = getRoots();
    const policy = force ? 'remove' : getComicInfoPolicy('');
    if (force) log('A legacy force-remove request was received; applying the Remove ComicInfo policy for compatibility.', 'WARN');
    if (policy === 'leave') {
        log('ComicInfo policy is Leave alone; the library metadata pass is disabled.');
        return { skipped: true, policy, cleaned: 0, changed: 0 };
    }
    const template = (policy === 'replace' || policy === 'upgrade') ? getComicInfoTemplate('') : '';
    if ((policy === 'replace' || policy === 'upgrade') && !template && !Object.values(readComicInfoTemplateStore()).some(Boolean)) {
        log(`ComicInfo policy is ${policy}, but no global or series template is saved. The existing library XML was left unchanged.`, 'WARN');
        return { skipped: true, policy, reason: 'missing_template', cleaned: 0, changed: 0 };
    }
    if (!destRoot || !(await fs.pathExists(destRoot))) {
        log(`Cannot apply ComicInfo policy because the library path is unavailable: "${destRoot}"`, 'ERROR');
        return { skipped: true, policy, cleaned: 0, changed: 0 };
    }

    log(`Scanning library CBZ archives for the ComicInfo policy action: ${policy} (compressed page data is not recompressed)...`);
    let scanned = 0;
    let changed = 0;
    let skipped = 0;
    let errors = 0;
    const previousPolicy = String(getSetting('comicInfoAppliedPolicy', '') || '');
    const policyChanged = previousPolicy !== policy;
    for await (const filePath of walkCbzFiles(destRoot, {
        onError: (dir, error) => log(`Cannot scan "${dir}": ${error.message}`, 'WARN')
    })) {
        scanned++;
        let stats;
        try { stats = await fs.stat(filePath); }
        catch (error) { log(`Cannot stat "${filePath}": ${error.message}`, 'WARN'); continue; }
        const record = db.prepare('SELECT size, mtime FROM processed_files WHERE path=?').get(path.resolve(filePath));
        if (!policyChanged && record && record.size === stats.size && record.mtime === Math.floor(stats.mtimeMs)) { skipped++; continue; }
        try {
            const current = await zip.readComicInfoText(filePath);
            let didChange = false;
            const series = seriesNameFromPath(filePath, destRoot);
            if (policy === 'remove') {
                if (current.exists) {
                    await createRecoverySnapshotForPath(filePath, series);
                    const result = await zip.removeComicInfoInPlace(filePath);
                    didChange = result.removedCount > 0;
                }
            } else if (policy === 'update') {
                if (current.exists) {
                    const nextXml = comicInfoUtils.updateComicInfoIdentity(current.xml, getComicInfoChapterContext(filePath, series));
                    if (current.xml.trim() !== nextXml.trim()) {
                        await createRecoverySnapshotForPath(filePath, series);
                        await zip.writeComicInfoInPlace(filePath, nextXml);
                        didChange = true;
                    }
                }
            } else {
                const seriesTemplate = getComicInfoTemplate(series) || template;
                if (!seriesTemplate) { skipped++; continue; }
                const chapterTemplate = comicInfoUtils.renderComicInfoTemplate(seriesTemplate, getComicInfoChapterContext(filePath, series));
                const nextXml = policy === 'replace'
                    ? comicInfoUtils.validateComicInfoXml(chapterTemplate)
                    : current.exists ? comicInfoUtils.upgradeComicInfoXml(current.xml, chapterTemplate) : comicInfoUtils.validateComicInfoXml(chapterTemplate);
                if (!current.exists || current.xml.trim() !== nextXml.trim()) {

                    await createRecoverySnapshotForPath(filePath, series);
                    await zip.writeComicInfoInPlace(filePath, nextXml);
                    didChange = true;
                }
            }
            if (didChange) {
                changed++;
                log(`[COMICINFO ${policy.toUpperCase()}] Updated ${path.basename(filePath)}.`);
            }
            const newStats = await fs.stat(filePath);
            updateProcessedFile(filePath, newStats);
            if (policy === 'remove' || didChange) resolveFileIssue(filePath);
        } catch (error) {
            errors++;
            recordFileIssue(filePath, 'xml_cleanup_failed', `ComicInfo ${policy} policy failed: ${error.message}`, stats);
            log(`[COMICINFO ${policy.toUpperCase()} FAILED] ${path.basename(filePath)}: ${error.message}. The file is listed in Files Needing Attention.`, 'ERROR');
        }
        if (scanned % 30 === 0) await new Promise(resolve => setImmediate(resolve));
    }
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
        .run('comicInfoAppliedPolicy', policy);
    log(`ComicInfo ${policy} pass complete: ${scanned} CBZ file(s) inspected; ${changed} changed; ${skipped} unchanged/skipped; ${errors} errors.`);
    if (changed || errors) sendNotification(`ComicInfo ${policy} policy pass completed: ${changed} file(s) changed, ${skipped} unchanged/skipped, ${errors} failed.`, { event: 'qc' }).catch(() => {});
    return { scanned, policy, changed, cleaned: policy === 'remove' ? changed : 0, skipped, errors };
}

function seriesNameFromPath(filePath, destRoot) {
    const relative = path.relative(path.resolve(destRoot), path.resolve(filePath));
    const first = relative.split(path.sep)[0];
    return first || path.basename(path.dirname(filePath));
}

function calculateMissingChapterNumbers(inventoryRows) {
    const present = new Set();
    for (const row of inventoryRows) {
        const number = Number(row.chapter_number);
        if (!row.is_special && !String(row.letter_suffix || '') && Number.isFinite(number) && Number.isInteger(number)) {
            present.add(number);
        }
    }
    if (present.size < 2) return { missing: [], count: 0, ranges: [] };
    const sorted = [...present].sort((a, b) => a - b);
    const missing = [];
    const ranges = [];
    let count = 0;
    for (let index = 1; index < sorted.length; index++) {
        const previous = sorted[index - 1];
        const current = sorted[index];
        if (current - previous <= 1) continue;
        const start = previous + 1;
        const end = current - 1;
        const length = end - start + 1;
        count += length;
        if (length === 1) ranges.push(String(start));
        else ranges.push(`${start}-${end}`);
        for (let number = start; number <= end && missing.length < 1000; number++) missing.push(number);
    }
    return { missing, count, ranges };
}

function calculateVolumeAwareMissingChapterNumbers(rows, volumeMode) {
    if (volumeMode === 'volume-only') {
        const present = new Set();
        for (const row of rows) {
            const start = Number(row.volume_number ?? row.chapter_number);
            const end = Number(row.volume_end_number ?? row.volume_number ?? row.chapter_number);
            if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
            for (let value = Math.ceil(start); value <= Math.floor(end) && value - start < 1001; value++) present.add(value);
        }
        const numeric = calculateMissingChapterNumbers([...present].map(number => ({ chapter_number: number, is_special: 0, letter_suffix: '' })));
        return {
            ...numeric,
            ranges: numeric.ranges.map(range => `Volume ${range}`),
            missing: numeric.missing,
            count: numeric.count
        };
    }
    if (volumeMode !== 'volume-chapters') return calculateMissingChapterNumbers(rows);
    const groups = new Map();
    for (const row of rows) {
        if (row.is_special || row.chapter_number === null || row.chapter_number === undefined || String(row.letter_suffix || '')) continue;
        const key = String(row.volume_key || '');
        const current = groups.get(key) || { volumeLabel: row.volume_label || '', rows: [] };
        current.rows.push(row);
        if (!current.volumeLabel && row.volume_label) current.volumeLabel = row.volume_label;
        groups.set(key, current);
    }
    const missing = [];
    const ranges = [];
    let count = 0;
    for (const [volumeKey, group] of groups) {
        const result = calculateMissingChapterNumbers(group.rows);
        count += result.count;
        missing.push(...result.missing.map(number => ({ volumeKey, volumeLabel: group.volumeLabel, chapter: number })));
        if (result.ranges.length) {
            const prefix = group.volumeLabel || (volumeKey ? `Volume ${volumeKey}` : 'Unassigned volume');
            ranges.push(`${prefix}: ${result.ranges.join(', ')}`);
        }
    }
    return { missing, count, ranges };
}

function catalogJobStatus(id) {
    const job = id
        ? db.prepare('SELECT * FROM library_catalog_jobs WHERE id=?').get(String(id))
        : db.prepare('SELECT * FROM library_catalog_jobs ORDER BY started_at DESC LIMIT 1').get();
    if (!job) return null;
    const current = job.status === 'running'
        ? db.prepare("SELECT series FROM library_catalog_queue WHERE job_id=? AND status='scanning' ORDER BY id LIMIT 1").get(job.id)?.series || null
        : null;
    const pending = Number(db.prepare("SELECT COUNT(*) AS count FROM library_catalog_queue WHERE job_id=? AND status='pending'").get(job.id)?.count || 0);
    return {
        id: job.id, status: job.status, reason: job.reason,
        totalSeries: job.total_series, doneSeries: job.done_series,
        errorCount: job.error_count, pendingSeries: pending, currentSeries: current,
        startedAt: job.started_at, updatedAt: job.updated_at,
        finishedAt: job.finished_at, error: job.error
    };
}

function seedCompletedChapterSnapshot(series, records, scannedAt) {
    const normalized = completedSeriesUtils.normalizeCurrentChapterRecords(records, scannedAt);
    const insert = db.prepare(`INSERT OR IGNORE INTO library_completed_chapters
        (series, identity_key, chapter_label, file_name, first_seen_at, last_seen_at)
        VALUES (?, ?, ?, ?, ?, ?)`);
    for (const record of normalized) {
        insert.run(series, record.identity_key, record.chapter_label, record.file_name, scannedAt, scannedAt);
    }
}

function reconcileCompletedChapterTracking(series, records, scannedAt) {
    const seriesState = db.prepare('SELECT completed FROM library_series_state WHERE lower(series)=lower(?)').get(series);
    if (!seriesState?.completed) return [];

    let tracking = db.prepare('SELECT * FROM library_completion_tracking WHERE lower(series)=lower(?)').get(series);
    if (!tracking) {
        db.prepare(`INSERT INTO library_completion_tracking (series, baseline_ready, created_at, updated_at)
            VALUES (?, 0, ?, ?)` ).run(series, scannedAt, scannedAt);
        tracking = { series, baseline_ready: 0 };
    }

    if (!tracking.baseline_ready) {
        seedCompletedChapterSnapshot(series, records, scannedAt);
        db.prepare('UPDATE library_completion_tracking SET baseline_ready=1, updated_at=? WHERE lower(series)=lower(?)')
            .run(scannedAt, series);
        log(`[COMPLETED SERIES TRACKING] Initial chapter baseline saved for ${series}: ${completedSeriesUtils.normalizeCurrentChapterRecords(records, scannedAt).length} distinct chapter/file identities.`);
        return [];
    }

    const baseline = db.prepare(`SELECT identity_key, chapter_label, file_name, first_seen_at, last_seen_at,
            missing_since, notified_at, last_attempt_at
        FROM library_completed_chapters WHERE lower(series)=lower(?)`).all(series);
    const reconciliation = completedSeriesUtils.reconcileCompletedChapterSnapshot({ baseline, currentRecords: records, scannedAt });
    const apply = db.transaction(() => {
        const insert = db.prepare(`INSERT OR IGNORE INTO library_completed_chapters
            (series, identity_key, chapter_label, file_name, first_seen_at, last_seen_at)
            VALUES (?, ?, ?, ?, ?, ?)`);
        for (const row of reconciliation.additions) {
            insert.run(series, row.identity_key, row.chapter_label, row.file_name, scannedAt, scannedAt);
        }
        const update = db.prepare(`UPDATE library_completed_chapters SET chapter_label=?, file_name=?, last_seen_at=?,
            missing_since=?, notified_at=?, last_attempt_at=? WHERE lower(series)=lower(?) AND identity_key=?`);
        for (const row of reconciliation.updates) {
            update.run(row.chapter_label, row.file_name, row.last_seen_at || scannedAt, row.missing_since,
                row.notified_at, row.last_attempt_at, series, row.identity_key);
        }
        db.prepare('UPDATE library_completion_tracking SET updated_at=? WHERE lower(series)=lower(?)').run(scannedAt, series);
    });
    apply();
    return reconciliation.notificationCandidates;
}

async function notifyCompletedSeriesMissingChapters(series, candidates) {
    if (!Array.isArray(candidates) || !candidates.length) return { sent: false, skipped: true };
    const attemptedAt = new Date().toISOString();
    const markAttempt = db.prepare(`UPDATE library_completed_chapters SET last_attempt_at=?
        WHERE lower(series)=lower(?) AND identity_key=? AND missing_since IS NOT NULL AND notified_at IS NULL`);
    const markNotified = db.prepare(`UPDATE library_completed_chapters SET notified_at=?
        WHERE lower(series)=lower(?) AND identity_key=? AND missing_since IS NOT NULL AND notified_at IS NULL`);
    db.transaction(() => {
        for (const item of candidates) markAttempt.run(attemptedAt, series, item.identity_key);
    })();

    const message = completedSeriesUtils.buildCompletedChapterMissingMessage(series, candidates);
    const result = await sendNotification(message, { event: 'completed_chapter_missing' });
    if (result.sent) {
        db.transaction(() => {
            for (const item of candidates) markNotified.run(attemptedAt, series, item.identity_key);
        })();
        log(`[COMPLETED SERIES MISSING] Notification sent for ${series}: ${candidates.length} previously tracked chapter/file identity(ies) missing.`);
    } else {
        const reason = result.reason || (result.skipped ? 'Notification disabled.' : 'Webhook delivery was not confirmed.');
        log(`[COMPLETED SERIES MISSING] ${series} has ${candidates.length} missing previously tracked chapter/file identity(ies); notification not sent: ${reason}`, 'WARN');
    }
    return result;
}

async function scanLibrarySeriesDirectory(series) {
    const { destRoot } = getRoots();
    if (!destRoot || getPathPresence(destRoot) !== true) throw new Error('The manga library path is unavailable.');
    const validation = validateSeriesName(series);
    if (!validation.valid) throw new Error(validation.message);
    if (!isLibrarySeriesFolderName(validation.value)) throw new Error('This is a reserved metadata/system directory, not a manga series.');
    const seriesPath = path.resolve(destRoot, validation.value);
    if (!isWithin(destRoot, seriesPath) || samePath(seriesPath, destRoot)) throw new Error('Invalid manga folder path.');
    let seriesStat;
    try { seriesStat = await fs.stat(seriesPath); }
    catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
            throw new Error(`The manga folder is missing or unavailable: ${validation.value}. Its completed-chapter history was not changed.`);
        }
        throw error;
    }
    if (!seriesStat.isDirectory()) throw new Error(`The manga path is not an accessible directory: ${validation.value}.`);
    const chapterFiles = await listSeriesChapterFiles(seriesPath);
    const scannedAt = new Date().toISOString();
    const records = [];
    const keyCounts = new Map();
    const numericRows = [];
    for (const fullPath of chapterFiles) {
        const entryName = path.basename(fullPath);
        const chapter = parseQcChapterPath(fullPath, validation.value);
        const record = {
            path: fullPath,
            series: validation.value,
            file_name: entryName,
            chapter_key: chapter?.key || null,
            chapter_label: chapter?.label || null,
            chapter_number: chapter && chapter.number !== null && Number.isFinite(Number(chapter.number)) ? Number(chapter.number) : null,
            letter_suffix: chapter?.letterSuffix || '',
            is_special: chapter?.special ? 1 : 0,
            volume_key: chapter?.volumeKey || '',
            volume_label: chapter?.volumeLabel || '',
            volume_number: chapter?.volumeNumber ?? null,
            volume_end_number: chapter?.volumeEndNumber ?? chapter?.volumeNumber ?? null,
            is_volume: chapter?.isVolume || chapter?.volumeOnly ? 1 : 0,
            scanned_at: scannedAt
        };
        records.push(record);
        if (record.chapter_key) keyCounts.set(record.chapter_key, (keyCounts.get(record.chapter_key) || 0) + 1);
        if (record.chapter_number !== null) numericRows.push(record);
    }
    const volumeMode = getSeriesVolumeMode(validation.value);
    const uniqueChapterCount = libraryInventoryUtils.countDistinctRegularChapters(records, volumeMode);
    const duplicateCount = [...keyCounts.values()].filter(count => count > 1).length;
    const missing = calculateVolumeAwareMissingChapterNumbers(records, volumeMode);
    const insert = db.prepare(`INSERT INTO library_chapter_inventory
        (path, series, file_name, chapter_key, chapter_label, chapter_number, letter_suffix, is_special, volume_key, volume_label, volume_number, volume_end_number, is_volume, scanned_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const update = db.transaction(() => {
        db.prepare('DELETE FROM library_chapter_inventory WHERE lower(series)=lower(?)').run(validation.value);
        for (const row of records) insert.run(row.path, row.series, row.file_name, row.chapter_key, row.chapter_label,
            row.chapter_number, row.letter_suffix, row.is_special, row.volume_key, row.volume_label, row.volume_number,
            row.volume_end_number, row.is_volume, row.scanned_at);
        db.prepare(`INSERT INTO library_series_state
            (series, completed, notes, file_count, chapter_count, missing_count, duplicate_count, unparsed_count, special_count, last_scanned_at, updated_at)
            VALUES (?, 0, '', ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(series) DO UPDATE SET file_count=excluded.file_count, chapter_count=excluded.chapter_count,
                missing_count=excluded.missing_count, duplicate_count=excluded.duplicate_count,
                unparsed_count=excluded.unparsed_count, special_count=excluded.special_count,
                last_scanned_at=excluded.last_scanned_at, updated_at=excluded.updated_at`)
            .run(validation.value, records.length, uniqueChapterCount, missing.count, duplicateCount,
                records.filter(row => !row.chapter_key).length, records.filter(row => row.is_special).length, scannedAt, scannedAt);
    });
    update();
    const missingCompletedChapters = reconcileCompletedChapterTracking(validation.value, records, scannedAt);
    if (missingCompletedChapters.length) {
        await notifyCompletedSeriesMissingChapters(validation.value, missingCompletedChapters);
    }
    return {
        series: validation.value, fileCount: records.length, chapterCount: uniqueChapterCount,
        missingCount: missing.count, missingRanges: missing.ranges,
        duplicateCount, unparsedCount: records.filter(row => !row.chapter_key).length,
        lastScannedAt: scannedAt
    };
}

async function processLibraryCatalogJob(jobId) {
    if (libraryCatalogWorkerRunning) return;
    libraryCatalogWorkerRunning = true;
    activeLibraryCatalogJobId = String(jobId);
    try {
        while (true) {
            if (pipelinePromise) {
                await new Promise(resolve => setTimeout(resolve, 500));
                continue;
            }
            const queueItem = db.prepare("SELECT * FROM library_catalog_queue WHERE job_id=? AND status='pending' ORDER BY id LIMIT 1").get(String(jobId));
            if (!queueItem) break;
            if (!isLibrarySeriesFolderName(queueItem.series)) {
                db.prepare("UPDATE library_catalog_queue SET status='skipped', error='Reserved metadata/system directory excluded from manga inventory.' WHERE id=?").run(queueItem.id);
                db.prepare('UPDATE library_catalog_jobs SET done_series=done_series+1, updated_at=? WHERE id=?')
                    .run(new Date().toISOString(), String(jobId));
                continue;
            }
            db.prepare("UPDATE library_catalog_queue SET status='scanning', error=NULL WHERE id=?").run(queueItem.id);
            activeLibraryCatalogSeries = queueItem.series;
            try {
                await scanLibrarySeriesDirectory(queueItem.series);
                db.prepare("UPDATE library_catalog_queue SET status='done', error=NULL WHERE id=?").run(queueItem.id);
                db.prepare('UPDATE library_catalog_jobs SET done_series=done_series+1, updated_at=? WHERE id=?')
                    .run(new Date().toISOString(), String(jobId));
            } catch (error) {
                db.prepare("UPDATE library_catalog_queue SET status='error', error=? WHERE id=?").run(String(error.message).slice(0, 1000), queueItem.id);
                db.prepare('UPDATE library_catalog_jobs SET done_series=done_series+1, error_count=error_count+1, updated_at=? WHERE id=?')
                    .run(new Date().toISOString(), String(jobId));
                log(`[LIBRARY INVENTORY] Could not scan "${queueItem.series}": ${error.message}`, 'WARN');
            } finally {
                activeLibraryCatalogSeries = '';
            }
            await new Promise(resolve => setImmediate(resolve));
        }
        const errors = Number(db.prepare("SELECT COUNT(*) AS count FROM library_catalog_queue WHERE job_id=? AND status='error'").get(String(jobId)).count || 0);
        const status = errors ? 'completed_with_errors' : 'completed';
        const now = new Date().toISOString();
        db.prepare('UPDATE library_catalog_jobs SET status=?, error_count=?, updated_at=?, finished_at=? WHERE id=?')
            .run(status, errors, now, now, String(jobId));
        log(`Library inventory scan ${status}: ${catalogJobStatus(jobId)?.doneSeries || 0} manga folders checked; ${errors} folder error(s).`);
    } catch (error) {
        const now = new Date().toISOString();
        db.prepare("UPDATE library_catalog_queue SET status='pending' WHERE job_id=? AND status='scanning'").run(String(jobId));
        db.prepare("UPDATE library_catalog_jobs SET status='failed', error=?, updated_at=?, finished_at=? WHERE id=?")
            .run(error.message, now, now, String(jobId));
        log(`Library inventory scan failed: ${error.stack || error.message}`, 'ERROR');
    } finally {
        libraryCatalogWorkerRunning = false;
        activeLibraryCatalogJobId = null;
    }
}

async function refreshTouchedLibrarySeries() {
    if (!touchedLibrarySeries.size) return;
    const seriesNames = [...touchedLibrarySeries];
    touchedLibrarySeries.clear();
    for (const series of seriesNames) {
        if (!db.prepare('SELECT 1 FROM library_series_state WHERE lower(series)=lower(?)').get(series)) continue;
        try { await scanLibrarySeriesDirectory(series); }
        catch (error) { log(`[LIBRARY INVENTORY] Could not refresh ${series} after processing: ${error.message}`, 'WARN'); }
    }
}

function startLibraryCatalogScan(reason = 'manual library inventory refresh') {
    const { destRoot } = getRoots();
    if (!destRoot || getPathPresence(destRoot) !== true) throw new Error('The configured manga library is unavailable. Check Settings → Test Paths.');
    const existing = db.prepare("SELECT id FROM library_catalog_jobs WHERE status IN ('queued','running') ORDER BY started_at DESC LIMIT 1").get();
    if (existing) {
        if (!libraryCatalogWorkerRunning) {
            db.prepare("UPDATE library_catalog_queue SET status='pending' WHERE job_id=? AND status='scanning'").run(existing.id);
            setImmediate(() => processLibraryCatalogJob(existing.id));
        }
        return catalogJobStatus(existing.id);
    }
    const folders = (fs.readdirSync(destRoot, { withFileTypes: true }))
        .filter(entry => entry.isDirectory() && isLibrarySeriesFolderName(entry.name))
        .map(entry => entry.name)
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
    const id = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const now = new Date().toISOString();
    const create = db.transaction(() => {
        db.prepare(`INSERT INTO library_catalog_jobs (id,status,total_series,done_series,error_count,reason,started_at,updated_at)
            VALUES (?, 'running', ?, 0, 0, ?, ?, ?)`).run(id, folders.length, String(reason).slice(0, 200), now, now);
        const insert = db.prepare("INSERT INTO library_catalog_queue (job_id, series, status) VALUES (?, ?, 'pending')");
        for (const folder of folders) insert.run(id, folder);
    });
    create();
    setImmediate(() => processLibraryCatalogJob(id));
    return catalogJobStatus(id);
}

function resumeLibraryCatalogScan() {
    const job = db.prepare("SELECT id FROM library_catalog_jobs WHERE status IN ('queued','running') ORDER BY started_at DESC LIMIT 1").get();
    if (!job) return null;
    db.prepare("UPDATE library_catalog_queue SET status='pending' WHERE job_id=? AND status='scanning'").run(job.id);
    setImmediate(() => processLibraryCatalogJob(job.id));
    return catalogJobStatus(job.id);
}

function distinctChapterCountSql(inventoryAlias = 'inventory', volumeSettingsAlias = 'volume_settings') {

    return `COUNT(DISTINCT CASE
        WHEN ${inventoryAlias}.is_special=0 AND ${inventoryAlias}.is_volume=0
            AND ${inventoryAlias}.chapter_number IS NOT NULL
            AND ${inventoryAlias}.chapter_key IS NOT NULL
            AND ${inventoryAlias}.chapter_number = CAST(${inventoryAlias}.chapter_number AS INTEGER)
            AND COALESCE(${inventoryAlias}.letter_suffix, '') = ''
            AND COALESCE(${volumeSettingsAlias}.volume_mode, 'off') <> 'volume-only'
        THEN CASE
            WHEN ${volumeSettingsAlias}.volume_mode = 'volume-chapters'
                THEN COALESCE(${inventoryAlias}.volume_key, '') || ':' || CAST(${inventoryAlias}.chapter_number AS INTEGER)
            ELSE CAST(${inventoryAlias}.chapter_number AS TEXT)
        END
    END)`;
}

function getLibraryOverviewStats() {

    const configStats = {
        trackedChapterCoverCount: Number(db.prepare(`SELECT COUNT(*) AS count
            FROM chapter_cover_insertions c
            INNER JOIN library_chapter_inventory i ON i.path=c.archive_path`).get()?.count || 0),
        comicInfoPolicy: getComicInfoPolicy()
    };
    const empty = {
        mangaCount: 0, scannedMangaCount: 0, mangaWithGaps: 0, totalChapters: 0,
        totalMissingChapterGaps: 0, duplicateChapterGroups: 0, unparsedFilenameCount: 0,
        completedMangaCount: 0, trackedSpecialCount: 0, volumeModeMangaCount: 0, completedMangaWithMissingChapters: 0, inventoryLastScannedAt: null, available: false,
        ...configStats
    };
    const { destRoot } = getRoots();
    if (!destRoot || getPathPresence(destRoot) !== true) return empty;
    let folders = [];
    try {
        folders = fs.readdirSync(destRoot, { withFileTypes: true })
            .filter(entry => entry.isDirectory() && isLibrarySeriesFolderName(entry.name))
            .map(entry => entry.name);
    } catch (_) { return empty; }

    const folderKeys = new Set(folders.map(folder => String(folder).toLowerCase()));
    const states = new Map(db.prepare(`SELECT series, completed, chapter_count, missing_count, duplicate_count, unparsed_count, special_count, last_scanned_at
        FROM library_series_state`).all().map(row => [String(row.series).toLowerCase(), row]));

    const completedMissingRows = db.prepare(`SELECT lower(series) AS series_key
        FROM library_completed_chapters WHERE missing_since IS NOT NULL
        GROUP BY lower(series)`).all();
    const completedMangaWithMissingChapters = completedMissingRows.filter(row =>
        folderKeys.has(row.series_key) && Boolean(states.get(row.series_key)?.completed)
    ).length;
    let scannedMangaCount = 0;
    let mangaWithGaps = 0;
    const inventoryChapterCounts = db.prepare(`SELECT lower(inventory.series) AS series_key,
            ${distinctChapterCountSql()} AS chapter_count
        FROM library_chapter_inventory AS inventory
        LEFT JOIN series_volume_settings AS volume_settings
            ON lower(volume_settings.series)=lower(inventory.series)
        GROUP BY lower(inventory.series)`).all();
    const totalChapters = inventoryChapterCounts.reduce((sum, row) =>
        sum + (folderKeys.has(row.series_key) ? Number(row.chapter_count || 0) : 0), 0);
    let totalMissingChapterGaps = 0;
    let duplicateChapterGroups = 0;
    let unparsedFilenameCount = 0;
    let completedMangaCount = 0;
    let trackedSpecialCount = 0;
    let volumeModeMangaCount = 0;
    let inventoryLastScannedAt = null;
    for (const folder of folders) {
        const state = states.get(folder.toLowerCase());
        if (state?.completed) completedMangaCount++;
        if (getSeriesVolumeMode(folder) !== 'off') volumeModeMangaCount++;
        if (!state?.last_scanned_at) continue;
        scannedMangaCount++;
        const missing = Number(state.missing_count || 0);
        if (missing > 0) mangaWithGaps++;
        totalMissingChapterGaps += missing;
        duplicateChapterGroups += Number(state.duplicate_count || 0);
        unparsedFilenameCount += Number(state.unparsed_count || 0);
        trackedSpecialCount += Number(state.special_count || 0);
        if (!inventoryLastScannedAt || String(state.last_scanned_at) > inventoryLastScannedAt) inventoryLastScannedAt = state.last_scanned_at;
    }
    return {
        ...empty,
        mangaCount: folders.length,
        scannedMangaCount,
        mangaWithGaps,
        totalChapters,
        totalMissingChapterGaps,
        duplicateChapterGroups,
        unparsedFilenameCount,
        completedMangaCount,
        trackedSpecialCount,
        volumeModeMangaCount,
        completedMangaWithMissingChapters,
        inventoryLastScannedAt,
        available: true
    };
}

async function listLibrarySeries() {
    const { destRoot } = getRoots();

    if (!destRoot) return { series: [], job: null, available: false, configured: false };
    if (getPathPresence(destRoot) !== true) throw new Error('The configured manga library is unavailable. Check Settings → Test Paths.');
    const folders = (await fs.readdir(destRoot, { withFileTypes: true }))
        .filter(entry => entry.isDirectory() && isLibrarySeriesFolderName(entry.name))
        .map(entry => entry.name);
    const states = new Map(db.prepare('SELECT * FROM library_series_state').all().map(row => [row.series.toLowerCase(), row]));
    const pending = getSeriesPendingCounts();
    const specialCounts = new Map(db.prepare(`SELECT lower(series) AS series_key, COUNT(*) AS count
        FROM library_chapter_inventory WHERE is_special=1 GROUP BY lower(series)`).all()
        .map(row => [row.series_key, Number(row.count || 0)]));
    const completedMissingCounts = new Map(db.prepare(`SELECT lower(series) AS series_key, COUNT(*) AS count
        FROM library_completed_chapters WHERE missing_since IS NOT NULL GROUP BY lower(series)`).all()
        .map(row => [row.series_key, Number(row.count || 0)]));

    const inventoryCounts = new Map(db.prepare(`SELECT lower(inventory.series) AS series_key,
        COUNT(*) AS file_count,
        COUNT(DISTINCT CASE WHEN TRIM(COALESCE(inventory.volume_key,'')) <> '' THEN inventory.volume_key WHEN inventory.is_volume=1 AND inventory.volume_number IS NOT NULL THEN CAST(inventory.volume_number AS TEXT) END) AS volume_count,
${distinctChapterCountSql()} AS chapter_count
        FROM library_chapter_inventory AS inventory
        LEFT JOIN series_volume_settings AS volume_settings
            ON lower(volume_settings.series)=lower(inventory.series)
        GROUP BY lower(inventory.series)`).all()
        .map(row => [row.series_key, { fileCount: Number(row.file_count || 0), chapterCount: Number(row.chapter_count || 0), volumeCount: Number(row.volume_count || 0) }]));
    const series = folders.map(name => {
        const state = states.get(name.toLowerCase()) || {};
        const inventory = inventoryCounts.get(name.toLowerCase()) || {};
        let specialsOnDisk = 0;
        try {
            specialsOnDisk = fs.readdirSync(path.join(destRoot, name, 'Specials'), { withFileTypes: true })
                .filter(entry => entry.isFile() && path.extname(entry.name).toLowerCase() === '.cbz').length;
        } catch (_) {}
        return {
            series: name,
            completed: Boolean(state.completed),
            notes: state.notes || '',
            volumeMode: getSeriesVolumeMode(name),
            fileCount: Number(inventory.fileCount ?? state.file_count ?? 0),
            chapterCount: Number(inventory.chapterCount || 0),
            volumeCount: Number(inventory.volumeCount || 0),
            specialCount: Math.max(Number(specialCounts.get(name.toLowerCase()) || 0), specialsOnDisk),
            completedMissingCount: Number(completedMissingCounts.get(name.toLowerCase()) || 0),
            missingCount: Number(state.missing_count || 0),
            duplicateCount: Number(state.duplicate_count || 0),
            unparsedCount: Number(state.unparsed_count || 0),
            lastScannedAt: state.last_scanned_at || null,
            pendingCount: Number(pending[name] || 0),
            scanned: Boolean(state.last_scanned_at)
        };
    }).sort((a, b) => a.series.localeCompare(b.series, undefined, { numeric: true, sensitivity: 'base' }));
    let latestJob = catalogJobStatus();
    const stale = series.some(item => !item.scanned || !item.lastScannedAt || Date.now() - Date.parse(item.lastScannedAt) > 24 * 60 * 60 * 1000);
    const recentFailedScan = latestJob && ['failed', 'completed_with_errors'].includes(latestJob.status)
        && Date.now() - Date.parse(latestJob.finishedAt || latestJob.updatedAt || 0) < 6 * 60 * 60 * 1000;
    if (stale && !recentFailedScan && (!latestJob || !['queued', 'running'].includes(latestJob.status))) {
        latestJob = startLibraryCatalogScan('automatic inventory refresh for unscanned or stale manga folders');
    }
    return { series, job: latestJob, available: true, configured: true };
}

async function getLibrarySeriesDetail(series, { page = 0, limit = 50, kind = 'all' } = {}) {
    const { destRoot } = getRoots();
    const validation = validateSeriesName(series);
    if (!validation.valid) throw new Error(validation.message);
    if (!isLibrarySeriesFolderName(validation.value)) throw new Error('This is a reserved metadata/system directory, not a manga series.');
    const seriesPath = path.resolve(destRoot, validation.value);
    if (!isWithin(destRoot, seriesPath) || samePath(destRoot, seriesPath) || getPathPresence(seriesPath) !== true) {
        throw new Error('The selected manga folder is not accessible in the configured library.');
    }
    const allowedKinds = new Set(['all', 'chapters', 'specials', 'volume-files', 'volume-chapters', 'unparsed', 'duplicates']);
    const safeKind = allowedKinds.has(String(kind || 'all')) ? String(kind || 'all') : 'all';
    let state = db.prepare('SELECT * FROM library_series_state WHERE lower(series)=lower(?)').get(validation.value);

    let specialsOnDisk = 0;
    try {
        specialsOnDisk = (await fs.readdir(path.join(seriesPath, 'Specials'), { withFileTypes: true }))
            .filter(entry => entry.isFile() && path.extname(entry.name).toLowerCase() === '.cbz').length;
    } catch (_) {}
    let specialsInInventory = Number(db.prepare('SELECT COUNT(*) AS count FROM library_chapter_inventory WHERE lower(series)=lower(?) AND is_special=1').get(validation.value)?.count || 0);
    if (!state?.last_scanned_at || safeKind === 'specials' || specialsOnDisk !== specialsInInventory) {
        await scanLibrarySeriesDirectory(validation.value);
        state = db.prepare('SELECT * FROM library_series_state WHERE lower(series)=lower(?)').get(validation.value);
        specialsInInventory = Number(db.prepare('SELECT COUNT(*) AS count FROM library_chapter_inventory WHERE lower(series)=lower(?) AND is_special=1').get(validation.value)?.count || 0);
    }
    const safePage = Math.max(0, Number.parseInt(page, 10) || 0);
    const safeLimit = Math.max(10, Math.min(250, Number.parseInt(limit, 10) || 50));
    const kindClauses = {
        all: '',
        chapters: ' AND is_special=0 AND is_volume=0 AND chapter_key IS NOT NULL',
        specials: ' AND is_special=1',
        'volume-files': ' AND is_volume=1',
        'volume-chapters': " AND is_volume=0 AND is_special=0 AND volume_key IS NOT NULL AND volume_key <> '' AND chapter_key IS NOT NULL",
        unparsed: ' AND chapter_key IS NULL AND is_volume=0 AND is_special=0',
        duplicates: ` AND chapter_key IS NOT NULL AND EXISTS (
            SELECT 1 FROM library_chapter_inventory AS duplicate_rows
            WHERE duplicate_rows.series = library_chapter_inventory.series
              AND duplicate_rows.chapter_key = library_chapter_inventory.chapter_key
            GROUP BY duplicate_rows.series, duplicate_rows.chapter_key
            HAVING COUNT(*) > 1
        )`
    };
    const kindClause = kindClauses[safeKind];
    const filteredCount = Number(db.prepare(`SELECT COUNT(*) AS count FROM library_chapter_inventory WHERE lower(series)=lower(?)${kindClause}`).get(validation.value)?.count || 0);
    const specialCount = Number(db.prepare('SELECT COUNT(*) AS count FROM library_chapter_inventory WHERE lower(series)=lower(?) AND is_special=1').get(validation.value)?.count || 0);
    const inventoryCounts = db.prepare(`SELECT COUNT(*) AS file_count,
        COUNT(DISTINCT CASE WHEN TRIM(COALESCE(inventory.volume_key,'')) <> '' THEN inventory.volume_key WHEN inventory.is_volume=1 AND inventory.volume_number IS NOT NULL THEN CAST(inventory.volume_number AS TEXT) END) AS volume_count,
${distinctChapterCountSql()} AS chapter_count
        FROM library_chapter_inventory AS inventory
        LEFT JOIN series_volume_settings AS volume_settings
            ON lower(volume_settings.series)=lower(inventory.series)
        WHERE lower(inventory.series)=lower(?)`).get(validation.value);
    const totalFiles = Number(inventoryCounts?.file_count || 0);
    const distinctChapterCount = Number(inventoryCounts?.chapter_count || 0);
    const pages = Math.max(1, Math.ceil(filteredCount / safeLimit));
    const actualPage = Math.min(safePage, pages - 1);
    const items = db.prepare(`SELECT path, series, file_name, chapter_key, chapter_label, chapter_number, letter_suffix, is_special,
            volume_key, volume_label, volume_number, volume_end_number, is_volume
        FROM library_chapter_inventory WHERE lower(series)=lower(?)${kindClause}
        ORDER BY is_special DESC, CASE WHEN volume_number IS NULL THEN 0 ELSE 1 END, volume_number,
            CASE WHEN chapter_number IS NULL THEN 1 ELSE 0 END, chapter_number,
            CASE WHEN letter_suffix='' THEN 0 ELSE 1 END, letter_suffix COLLATE NOCASE, pk_natural_key(file_name)
        LIMIT ? OFFSET ?`).all(validation.value, safeLimit, actualPage * safeLimit);
    const allNumeric = db.prepare(`SELECT DISTINCT chapter_number, letter_suffix, is_special, volume_key, volume_label, volume_number, volume_end_number, is_volume
        FROM library_chapter_inventory WHERE lower(series)=lower(?) AND (chapter_number IS NOT NULL OR volume_number IS NOT NULL)`).all(validation.value);
    const volumeMode = getSeriesVolumeMode(validation.value);
    const missing = calculateVolumeAwareMissingChapterNumbers(allNumeric, volumeMode);
    const missingTrackedChapters = state?.completed
        ? db.prepare(`SELECT identity_key, chapter_label, file_name, missing_since, notified_at
            FROM library_completed_chapters WHERE lower(series)=lower(?) AND missing_since IS NOT NULL
            ORDER BY missing_since, identity_key`).all(validation.value)
        : [];
    const duplicates = db.prepare(`SELECT chapter_key, COUNT(*) AS copies FROM library_chapter_inventory
        WHERE lower(series)=lower(?) AND chapter_key IS NOT NULL GROUP BY chapter_key HAVING COUNT(*) > 1
        ORDER BY pk_natural_key(MIN(chapter_label))`).all(validation.value);
    return {
        series: validation.value,
        completed: Boolean(state?.completed),
        notes: state?.notes || '',
        volumeMode,
        fileCount: totalFiles,
        chapterCount: distinctChapterCount,
        volumeCount: Number(inventoryCounts?.volume_count || 0),
        missingCount: missing.count,
        missingChapters: missing.missing,
        missingRanges: missing.ranges,
        duplicateCount: duplicates.length,
        duplicateGroups: duplicates,
        unparsedCount: Number(state?.unparsed_count || 0),
        specialCount,
        missingTrackedChapters,
        missingTrackedCount: missingTrackedChapters.length,
        filteredCount,
        filterKind: safeKind,
        lastScannedAt: state?.last_scanned_at || null,
        items: items.map(item => ({ ...item, duplicate: Boolean(item.chapter_key && duplicates.some(group => group.chapter_key === item.chapter_key)) })),
        total: filteredCount, page: actualPage, limit: safeLimit, pages
    };
}

function setLibrarySeriesMetadata(series, { completed, notes, volumeMode } = {}) {
    const validation = validateSeriesName(series);
    if (!validation.valid) throw new Error(validation.message);
    const now = new Date().toISOString();
    const existing = db.prepare('SELECT * FROM library_series_state WHERE lower(series)=lower(?)').get(validation.value);
    const nextCompleted = completed === undefined ? Boolean(existing?.completed) : Boolean(completed);
    const updateState = db.prepare(`INSERT INTO library_series_state
        (series, completed, notes, file_count, chapter_count, missing_count, duplicate_count, unparsed_count, last_scanned_at, updated_at)
        VALUES (?, ?, ?, 0, 0, 0, 0, 0, NULL, ?)
        ON CONFLICT(series) DO UPDATE SET completed=excluded.completed, notes=excluded.notes, updated_at=excluded.updated_at`);
    const currentNotes = notes === undefined ? String(existing?.notes || '') : String(notes).slice(0, 2000);
    db.transaction(() => {
        updateState.run(validation.value, nextCompleted ? 1 : 0, currentNotes, now);
        if (completed === false) {
            db.prepare('DELETE FROM library_completed_chapters WHERE lower(series)=lower(?)').run(validation.value);
            db.prepare('DELETE FROM library_completion_tracking WHERE lower(series)=lower(?)').run(validation.value);
        } else if (completed === true) {
            const tracking = db.prepare('SELECT * FROM library_completion_tracking WHERE lower(series)=lower(?)').get(validation.value);
            if (!existing?.completed || !tracking) {
                db.prepare('DELETE FROM library_completed_chapters WHERE lower(series)=lower(?)').run(validation.value);
                const baselineReady = Boolean(existing?.last_scanned_at);
                db.prepare(`INSERT INTO library_completion_tracking (series, baseline_ready, created_at, updated_at)
                    VALUES (?, ?, ?, ?) ON CONFLICT(series) DO UPDATE SET baseline_ready=excluded.baseline_ready, updated_at=excluded.updated_at`)
                    .run(validation.value, baselineReady ? 1 : 0, now, now);
                if (baselineReady) {
                    const currentRecords = db.prepare(`SELECT chapter_key, chapter_label, file_name
                        FROM library_chapter_inventory WHERE lower(series)=lower(?)`).all(validation.value);
                    seedCompletedChapterSnapshot(validation.value, currentRecords, now);
                }
            }
        }
    })();
    if (volumeMode !== undefined) setSeriesVolumeMode(validation.value, volumeMode);
    const state = db.prepare('SELECT * FROM library_series_state WHERE lower(series)=lower(?)').get(validation.value);
    if (completed !== undefined) {
        log(`${validation.value} marked ${completed ? 'complete' : 'ongoing'}. ${completed ? 'Existing chapters are protected from automatic replacement, and their identities are tracked for missing-file alerts.' : 'Completion tracking is disabled and normal automatic upgrade rules are restored.'}`);
    }
    return { success: true, completed: Boolean(state.completed), notes: state.notes, volumeMode: getSeriesVolumeMode(validation.value) };
}

function rebaseStoredPath(value, oldRoot, newRoot) {
    if (!value || !isWithin(oldRoot, value)) return value;
    return path.resolve(newRoot, path.relative(oldRoot, value));
}

async function waitForLibrarySeriesScan(series) {
    while (activeLibraryCatalogSeries && activeLibraryCatalogSeries.toLowerCase() === String(series || '').toLowerCase()) {
        await new Promise(resolve => setTimeout(resolve, 100));
    }
}

async function refreshLibrarySeriesForCompletion(series) {
    await yieldToPipeline();
    await waitForLibrarySeriesScan(series);
    return scanLibrarySeriesDirectory(series);
}

async function renameLibrarySeriesCaseOnly(oldName, newName) {
    const { destRoot } = getRoots();
    const oldValidation = validateSeriesName(oldName);
    const newValidation = validateSeriesName(newName);
    if (!oldValidation.valid) throw new Error(oldValidation.message);
    if (!newValidation.valid) throw new Error(newValidation.message);
    if (oldValidation.value.toLocaleLowerCase() !== newValidation.value.toLocaleLowerCase()) {
        throw new Error('This operation is reserved for capitalization-only manga title changes.');
    }
    if (!destRoot || !(await fs.pathExists(destRoot))) throw new Error('The configured manga library is unavailable.');
    await yieldToPipeline();
    await waitForLibrarySeriesScan(oldValidation.value);
    await waitForCoverMutations();
    beginQcMutation();
    let previousRoot = '';
    let desiredRoot = '';
    let renamedOnDisk = false;
    try {
        const entries = await fs.readdir(destRoot, { withFileTypes: true });
        const matches = entries.filter(entry => entry.isDirectory()
            && entry.name.toLocaleLowerCase() === oldValidation.value.toLocaleLowerCase());
        if (matches.length !== 1) throw new Error(matches.length
            ? 'Two folders differ only by capitalization. Resolve them manually before renaming.'
            : 'The matching manga folder is not present in the library.');
        previousRoot = path.resolve(destRoot, matches[0].name);
        desiredRoot = path.resolve(destRoot, newValidation.value);
        if (!isWithin(destRoot, previousRoot) || !isWithin(destRoot, desiredRoot)) throw new Error('Unsafe manga folder path.');

        if (previousRoot !== desiredRoot && await fs.pathExists(desiredRoot)) {
            const before = await fs.stat(previousRoot);
            const after = await fs.stat(desiredRoot);
            if (before.dev !== after.dev || before.ino !== after.ino) {
                throw new Error('A second manga folder with that capitalization already exists. No folders were merged.');
            }
        }
        if (previousRoot !== desiredRoot) {
            const tempRoot = path.resolve(destRoot, `.panelkeeper-case-${process.pid}-${Date.now()}-${crypto.randomBytes(5).toString('hex')}`);
            if (await fs.pathExists(tempRoot)) throw new Error('A temporary rename path is already occupied.');
            await fs.rename(previousRoot, tempRoot);
            try { await fs.rename(tempRoot, desiredRoot); }
            catch (error) {
                await fs.rename(tempRoot, previousRoot).catch(() => {});
                throw error;
            }
            renamedOnDisk = true;
        }
        const now = new Date().toISOString();
        const oldPrefix = `${previousRoot}${path.sep}`;
        const newPrefix = `${desiredRoot}${path.sep}`;
        const mainPathColumns = [
            ['processed_files','path'], ['chapter_overrides','path'], ['file_issues','path'],
            ['pending_conflicts','source_path'], ['pending_conflicts','destination_path'],
            ['cover_insertions','archive_path'], ['cover_insertions','cover_path'],
            ['series_cover_rules','cover_path'], ['cover_update_jobs','cover_path'],
            ['cover_update_items','archive_path'], ['series_chapter_cover_designs','source_path'],
            ['chapter_cover_insertions','archive_path'], ['chapter_cover_insertions','source_path'],
            ['chapter_cover_job_items','archive_path'], ['recovery_items','original_path'],
            ['recovery_items','backup_path'], ['library_chapter_inventory','path']
        ];
        const seriesColumns = [
            ['series_mappings','target_series'], ['pending_conflicts','target_series'],
            ['file_issues','target_series'], ['recovery_items','series'],
            ['cover_insertions','series'], ['cover_update_jobs','series'],
            ['chapter_cover_insertions','series'], ['chapter_cover_jobs','series'],
            ['library_chapter_inventory','series'], ['library_completion_tracking','series'],
            ['library_completed_chapters','series'], ['library_series_state','series'],
            ['series_special_numbers','series'], ['series_volume_settings','series'],
            ['series_ignored_terms','series'], ['missing_chapter_tracker','series'],
            ['series_cover_rules','target_series'],
            ['series_kavita_cover_sources','target_series'], ['library_kavita_matches','target_series'], ['series_chapter_cover_designs','target_series']
        ];
        const updateMain = db.transaction(() => {
            for (const [table, column] of mainPathColumns) {
                const rows = db.prepare(`SELECT rowid AS id, "${column}" AS value FROM "${table}" WHERE substr("${column}",1,length(?))=?`).all(oldPrefix,oldPrefix);
                const update = db.prepare(`UPDATE "${table}" SET "${column}"=? WHERE rowid=?`);
                for (const row of rows) update.run(path.join(desiredRoot,path.relative(previousRoot,row.value)),row.id);
            }
            for (const [table, column] of seriesColumns) {
                db.prepare(`UPDATE "${table}" SET "${column}"=? WHERE lower("${column}")=lower(?)`).run(newValidation.value,oldValidation.value);
            }
            db.prepare('UPDATE library_series_state SET last_scanned_at=NULL,updated_at=? WHERE lower(series)=lower(?)').run(now,newValidation.value);
            const template = db.prepare("SELECT value FROM settings WHERE key='comicInfoSeriesTemplates'").get();
            if (template?.value) {
                try {
                    const templates = JSON.parse(template.value);
                    const oldKey = Object.keys(templates).find(key => key.toLocaleLowerCase() === newValidation.value.toLocaleLowerCase());
                    if (oldKey && oldKey !== newValidation.value) {
                        templates[newValidation.value] = templates[oldKey];
                        delete templates[oldKey];
                        db.prepare("UPDATE settings SET value=? WHERE key='comicInfoSeriesTemplates'").run(JSON.stringify(templates));
                    }
                } catch (error) { log(`[MANGA CASE] Could not update ComicInfo template label: ${error.message}`, 'WARN'); }
            }
        });
        try { updateMain(); }
        catch (error) {
            if (renamedOnDisk) await fs.rename(desiredRoot, previousRoot).catch(rollbackError => {
                log(`[MANGA CASE] Folder rollback failed: ${rollbackError.message}`, 'ERROR');
            });
            throw new Error(`The capitalization change could not be saved; filesystem rollback was attempted: ${error.message}`);
        }
        try {
            const updateQc = qcDb.transaction(() => {
                for (const [table, column] of [['qc_cache','path'], ['qc_dismissed','path'], ['qc_dismissed_issues','path'], ['qc_scan_dirs','path']]) {
                    const rows = qcDb.prepare(`SELECT rowid AS id, "${column}" AS value FROM "${table}" WHERE substr("${column}",1,length(?))=?`).all(oldPrefix,oldPrefix);
                    const update = qcDb.prepare(`UPDATE "${table}" SET "${column}"=? WHERE rowid=?`);
                    for (const row of rows) update.run(path.join(desiredRoot,path.relative(previousRoot,row.value)),row.id);
                }

                qcDb.prepare('UPDATE qc_cache SET parser_version=0 WHERE substr(path,1,length(?))=?').run(newPrefix,newPrefix);
            });
            updateQc();
        } catch (error) {
            log(`[MANGA CASE] QC cache path migration failed and needs a fresh inspection: ${error.message}`, 'WARN');
            qcDb.prepare('DELETE FROM qc_cache WHERE substr(path,1,length(?))=?').run(newPrefix,newPrefix);
        }
        seriesVolumeModeCache.delete(volumeModeCacheKey(newValidation.value));
        seriesIgnoredTermsCache.delete(volumeModeCacheKey(newValidation.value));
        await scanLibrarySeriesDirectory(newValidation.value).catch(error => log(`[MANGA CASE] Library inventory refresh delayed: ${error.message}`, 'WARN'));
        const design = getChapterCoverDesign(newValidation.value);
        if (design?.enabled) {
            try { saveChapterCoverDesign(newValidation.value,true,design.sourcePath,design); }
            catch (error) { log(`[MANGA CASE] Cover refresh queue failed: ${error.message}`, 'WARN'); }
        }
        log(`[MANGA CASE] Corrected library title capitalization: "${path.basename(previousRoot)}" → "${newValidation.value}".`);
        recordHistory({ category: 'rename', action: 'series_renamed', origin: 'manual', series: newValidation.value,
            filePath: desiredRoot, relatedPath: previousRoot,
            summary: `Corrected series capitalization from ${path.basename(previousRoot)} to ${newValidation.value}.` });
        return { success: true, merged: false, caseOnly: true, oldName: path.basename(previousRoot), newName: newValidation.value,
            message: `Updated the manga folder capitalization to "${newValidation.value}" and synchronized its mapping, settings, inventory and QC records. Scan QC to identify chapter filenames that still use the old casing.` };
    } finally { endQcMutation(); }
}

async function moveChapterWithCaseSupport(source, destination) {
    const from = path.resolve(source), to = path.resolve(destination);
    if (from === to) return false;
    const destStat = await fs.stat(to).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
    });
    if (!destStat) { await fs.move(from,to,{overwrite:false}); return true; }
    const srcStat = await fs.stat(from);
    if (srcStat.dev !== destStat.dev || srcStat.ino !== destStat.ino || from.toLocaleLowerCase() !== to.toLocaleLowerCase()) {
        throw new Error(`The destination ${path.basename(to)} already exists; no chapter was overwritten.`);
    }
    const temp = path.join(path.dirname(from), `.panelkeeper-case-file-${process.pid}-${Date.now()}-${crypto.randomBytes(5).toString('hex')}.tmp`);
    await fs.rename(from,temp);
    try { await fs.rename(temp,to); }
    catch (error) { await fs.rename(temp,from).catch(() => {}); throw error; }
    return true;
}

async function renameLibrarySeries(oldName, newName) {
    const { destRoot } = getRoots();
    const oldValidation = validateSeriesName(oldName);
    const newValidation = validateSeriesName(newName);
    if (!oldValidation.valid) throw new Error(oldValidation.message);
    if (!newValidation.valid) throw new Error(newValidation.message);
    if (oldValidation.value === newValidation.value) {
        return { success: true, message: 'The manga folder already has that name.', merged: false };
    }
    if (oldValidation.value.toLocaleLowerCase() === newValidation.value.toLocaleLowerCase()) {
        return renameLibrarySeriesCaseOnly(oldValidation.value, newValidation.value);
    }

    await yieldToPipeline();
    await waitForLibrarySeriesScan(oldValidation.value);
    await waitForLibrarySeriesScan(newValidation.value);
    await waitForCoverMutations();
    beginQcMutation();
    let mergeResult = null;
    let wasSimpleRename = false;
    let oldRoot = '';
    let newRoot = '';
    try {
        oldRoot = path.resolve(destRoot, oldValidation.value);
        newRoot = path.resolve(destRoot, newValidation.value);
        if (!destRoot || !isWithin(destRoot, oldRoot) || !isWithin(destRoot, newRoot) || samePath(oldRoot, destRoot) || samePath(newRoot, destRoot)) {
            throw new Error('Unsafe manga folder path.');
        }
        if (getPathPresence(oldRoot) !== true) throw new Error('The existing manga folder is not accessible.');
        const targetPresence = getPathPresence(newRoot);
        if (targetPresence === false) {
            await fs.rename(oldRoot, newRoot);
            wasSimpleRename = true;
        } else if (targetPresence === true) {
            const targetStat = await fs.stat(newRoot).catch(() => null);
            if (!targetStat?.isDirectory()) throw new Error('The destination name is occupied by a file, not a manga folder.');
            mergeResult = await libraryMergeUtils.mergeDirectoryContents(oldRoot, newRoot);
        } else {
            throw new Error('The destination folder could not be safely checked. No files were moved.');
        }

        const pathMap = mergeResult?.pathMap || new Map();
        const mapPath = value => {
            if (!value) return value;
            const mapped = libraryMergeUtils.mapMergedPath(value, pathMap);
            return mapped !== path.resolve(String(value)) ? mapped : rebaseStoredPath(value, oldRoot, newRoot);
        };
        const now = new Date().toISOString();
        const mappingsUpdated = Number(db.prepare('SELECT COUNT(*) AS count FROM series_mappings WHERE lower(target_series)=lower(?)').get(oldValidation.value)?.count || 0);
        const pathTables = [
            ['processed_files', 'path'], ['chapter_overrides', 'path'], ['file_issues', 'path'],
            ['pending_conflicts', 'source_path'], ['pending_conflicts', 'destination_path'],
            ['cover_insertions', 'archive_path'], ['cover_insertions', 'cover_path'],
            ['series_cover_rules', 'cover_path'], ['cover_update_jobs', 'cover_path'],
            ['cover_update_items', 'archive_path'], ['series_chapter_cover_designs', 'source_path'],
            ['chapter_cover_insertions', 'archive_path'], ['chapter_cover_insertions', 'source_path'],
            ['chapter_cover_job_items', 'archive_path'], ['recovery_items', 'original_path'],
            ['recovery_items', 'backup_path'], ['library_chapter_inventory', 'path']
        ];
        const migrateDbPaths = db.transaction(() => {
            for (const [table, column] of pathTables) {
                const rows = db.prepare(`SELECT rowid AS _rowid, "${column}" AS value FROM "${table}" WHERE substr("${column}", 1, length(?)) = ?`).all(path.join(oldRoot, ''), path.join(oldRoot, ''));
                const update = db.prepare(`UPDATE "${table}" SET "${column}"=? WHERE rowid=?`);
                for (const row of rows) update.run(mapPath(row.value), row._rowid);
            }

            db.prepare('UPDATE series_mappings SET target_series=? WHERE lower(target_series)=lower(?)').run(newValidation.value, oldValidation.value);
            db.prepare('UPDATE pending_conflicts SET target_series=? WHERE lower(target_series)=lower(?)').run(newValidation.value, oldValidation.value);
            db.prepare('UPDATE file_issues SET target_series=? WHERE lower(target_series)=lower(?)').run(newValidation.value, oldValidation.value);
            db.prepare('UPDATE recovery_items SET series=? WHERE lower(series)=lower(?)').run(newValidation.value, oldValidation.value);
            db.prepare('UPDATE cover_insertions SET series=? WHERE lower(series)=lower(?)').run(newValidation.value, oldValidation.value);
            db.prepare('UPDATE cover_update_jobs SET series=? WHERE lower(series)=lower(?)').run(newValidation.value, oldValidation.value);
            db.prepare('UPDATE chapter_cover_insertions SET series=? WHERE lower(series)=lower(?)').run(newValidation.value, oldValidation.value);
            db.prepare('UPDATE chapter_cover_jobs SET series=? WHERE lower(series)=lower(?)').run(newValidation.value, oldValidation.value);
            db.prepare('UPDATE library_chapter_inventory SET series=? WHERE lower(series)=lower(?)').run(newValidation.value, oldValidation.value);
            const oldCompletionTracking = db.prepare('SELECT * FROM library_completion_tracking WHERE lower(series)=lower(?)').get(oldValidation.value);
            const targetCompletionTracking = db.prepare('SELECT * FROM library_completion_tracking WHERE lower(series)=lower(?)').get(newValidation.value);
            if (oldCompletionTracking) {
                if (targetCompletionTracking) {
                    db.prepare(`INSERT OR IGNORE INTO library_completed_chapters
                        (series, identity_key, chapter_label, file_name, first_seen_at, last_seen_at, missing_since, notified_at, last_attempt_at)
                        SELECT ?, identity_key, chapter_label, file_name, first_seen_at, last_seen_at, missing_since, notified_at, last_attempt_at
                        FROM library_completed_chapters WHERE lower(series)=lower(?)`).run(newValidation.value, oldValidation.value);
                    db.prepare('UPDATE library_completion_tracking SET baseline_ready=MAX(baseline_ready, ?), updated_at=? WHERE lower(series)=lower(?)')
                        .run(oldCompletionTracking.baseline_ready, now, newValidation.value);
                    db.prepare('DELETE FROM library_completed_chapters WHERE lower(series)=lower(?)').run(oldValidation.value);
                    db.prepare('DELETE FROM library_completion_tracking WHERE lower(series)=lower(?)').run(oldValidation.value);
                } else {
                    db.prepare('UPDATE library_completion_tracking SET series=?, updated_at=? WHERE lower(series)=lower(?)')
                        .run(newValidation.value, now, oldValidation.value);
                    db.prepare('UPDATE library_completed_chapters SET series=? WHERE lower(series)=lower(?)')
                        .run(newValidation.value, oldValidation.value);
                }
            }
            db.prepare("UPDATE library_catalog_queue SET series=? WHERE lower(series)=lower(?) AND status IN ('pending','scanning')")
                .run(newValidation.value, oldValidation.value);

            const movePrimarySetting = (table, keyColumn) => {
                const oldRow = db.prepare(`SELECT "${keyColumn}" AS key FROM "${table}" WHERE lower("${keyColumn}")=lower(?)`).get(oldValidation.value);
                if (!oldRow) return;
                const target = db.prepare(`SELECT 1 FROM "${table}" WHERE lower("${keyColumn}")=lower(?)`).get(newValidation.value);
                if (target) db.prepare(`DELETE FROM "${table}" WHERE lower("${keyColumn}")=lower(?)`).run(oldValidation.value);
                else db.prepare(`UPDATE "${table}" SET "${keyColumn}"=? WHERE lower("${keyColumn}")=lower(?)`).run(newValidation.value, oldValidation.value);
            };
            movePrimarySetting('series_cover_rules', 'target_series');
            movePrimarySetting('series_kavita_cover_sources', 'target_series');
            movePrimarySetting('library_kavita_matches', 'target_series');
            movePrimarySetting('series_chapter_cover_designs', 'target_series');
            renameSeriesVolumeMode(oldValidation.value, newValidation.value);
            renameSeriesIgnoredTerms(oldValidation.value, newValidation.value);

            const oldState = db.prepare('SELECT * FROM library_series_state WHERE lower(series)=lower(?)').get(oldValidation.value);
            if (oldState) {
                const targetState = db.prepare('SELECT * FROM library_series_state WHERE lower(series)=lower(?)').get(newValidation.value);
                if (targetState) {
                    const notes = [...new Set([targetState.notes, oldState.notes].map(value => String(value || '').trim()).filter(Boolean))].join('\n\n');
                    db.prepare(`UPDATE library_series_state SET completed=MAX(completed, ?), notes=?, last_scanned_at=NULL, updated_at=? WHERE lower(series)=lower(?)`)
                        .run(oldState.completed, notes, now, newValidation.value);
                    db.prepare('DELETE FROM library_series_state WHERE lower(series)=lower(?)').run(oldValidation.value);
                } else {
                    db.prepare('UPDATE library_series_state SET series=?, last_scanned_at=NULL, updated_at=? WHERE lower(series)=lower(?)')
                        .run(newValidation.value, now, oldValidation.value);
                }
            }

            db.prepare(`INSERT OR IGNORE INTO series_special_numbers
                (series, special_key, special_number, special_title, created_at, updated_at)
                SELECT ?, special_key, special_number, special_title, created_at, updated_at
                FROM series_special_numbers WHERE lower(series)=lower(?)`).run(newValidation.value, oldValidation.value);
            db.prepare('DELETE FROM series_special_numbers WHERE lower(series)=lower(?)').run(oldValidation.value);

            db.prepare(`INSERT OR IGNORE INTO missing_chapter_tracker
                (series,item_key,label,manual,state,note,updated_at)
                SELECT ?,item_key,label,manual,state,note,updated_at
                FROM missing_chapter_tracker WHERE lower(series)=lower(?)`)
                .run(newValidation.value,oldValidation.value);
            db.prepare('DELETE FROM missing_chapter_tracker WHERE lower(series)=lower(?)')
                .run(oldValidation.value);

            const templateSetting = db.prepare('SELECT value FROM settings WHERE key=?').get('comicInfoSeriesTemplates');
            if (templateSetting?.value) {
                try {
                    const templates = JSON.parse(String(templateSetting.value));
                    if (templates && typeof templates === 'object' && !Array.isArray(templates)) {
                        const oldKey = Object.keys(templates).find(key => key.toLocaleLowerCase() === oldValidation.value.toLocaleLowerCase());
                        const newKey = Object.keys(templates).find(key => key.toLocaleLowerCase() === newValidation.value.toLocaleLowerCase());
                        if (oldKey) {
                            if (!newKey) templates[newValidation.value] = templates[oldKey];
                            delete templates[oldKey];
                            db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
                                .run('comicInfoSeriesTemplates', JSON.stringify(templates));
                        }
                    }
                } catch (error) {
                    log(`[COMICINFO TEMPLATE] Could not migrate the per-manga template during rename: ${error.message}`, 'WARN');
                }
            }
        });

        try {
            migrateDbPaths();
        } catch (error) {
            if (mergeResult) await libraryMergeUtils.rollbackDirectoryMerge(mergeResult).catch(() => {});
            else if (wasSimpleRename) await fs.rename(newRoot, oldRoot).catch(() => {});
            throw new Error(`The manga folder ${mergeResult ? 'merge' : 'rename'} could not be saved to the main database. The file operation was rolled back where possible. ${error.message}`);
        }

        let qcPathMigrationWarning = '';
        try {
            const oldPrefix = path.join(oldRoot, '');
            const qcRows = qcDb.prepare('SELECT rowid AS _rowid, path FROM qc_cache WHERE substr(path, 1, length(?)) = ?').all(oldPrefix, oldPrefix);
            const qcDirectoryRows = qcDb.prepare('SELECT id, path FROM qc_scan_dirs WHERE substr(path, 1, length(?)) = ?').all(oldPrefix, oldPrefix);
            const updateQcPath = qcDb.prepare('UPDATE OR REPLACE qc_cache SET path=? WHERE rowid=?');
            const updateQcDirectory = qcDb.prepare('UPDATE OR REPLACE qc_scan_dirs SET path=? WHERE id=?');
            qcDb.transaction(() => {
                for (const row of qcRows) updateQcPath.run(mapPath(row.path), row._rowid);
                for (const row of qcDirectoryRows) updateQcDirectory.run(mapPath(row.path), row.id);
            })();
        } catch (error) {
            qcPathMigrationWarning = ` The QC cache could not be fully migrated and will be refreshed on its next scan: ${error.message}`;
            log(`[LIBRARY ${mergeResult ? 'MERGE' : 'RENAME'}] QC cache path migration deferred: ${error.message}`, 'WARN');
        }

        try { await scanLibrarySeriesDirectory(newValidation.value); }
        catch (error) { log(`[LIBRARY ${mergeResult ? 'MERGE' : 'RENAME'}] Inventory refresh was deferred: ${error.message}`, 'WARN'); }

        let conflictsCreated = 0;
        if (mergeResult?.movedFiles?.length) {
            const seen = new Set();
            for (const movedFile of mergeResult.movedFiles) {
                const chapter = parseSeriesChapter(path.basename(movedFile.sourcePath), newValidation.value);
                if (!chapter || !(await fs.pathExists(movedFile.targetPath))) continue;
                const collision = await findChapterCollision(newRoot, newValidation.value, chapter, movedFile.targetPath);
                if (!collision) continue;
                const pair = [path.resolve(movedFile.targetPath), path.resolve(collision)].sort().join('|');
                if (seen.has(pair)) continue;
                seen.add(pair);
                savePendingConflict(movedFile.targetPath, collision, newValidation.value, chapter,
                    `Folder merge preserved two files that map to ${chapter.label}. Compare the versions and choose which should remain active.`);
                conflictsCreated++;
            }
        }

        let comicInfoRenameResult = null;
        let comicInfoRenameWarning = '';
        if (getComicInfoPolicy(newValidation.value) === 'update') {
            try {
                comicInfoRenameResult = await applyComicInfoPolicyToSeries(newValidation.value, 'update');
                log(`[COMICINFO UPDATE] Manga ${mergeResult ? 'merge' : 'rename'} synchronized metadata: ${comicInfoRenameResult.changed} updated; ${comicInfoRenameResult.skipped} unchanged; ${comicInfoRenameResult.errors} errors.`);
                if (comicInfoRenameResult.errors) comicInfoRenameWarning = ` ComicInfo name synchronization had ${comicInfoRenameResult.errors} error(s); see logs and QC.`;
            } catch (error) {
                comicInfoRenameWarning = ` ComicInfo name synchronization could not run: ${error.message}`;
                log(`[COMICINFO UPDATE] Manga ${mergeResult ? 'merge' : 'rename'} completed, but metadata synchronization failed: ${error.message}`, 'WARN');
            }
        }

        const renamedCoverDesign = getChapterCoverDesign(newValidation.value);
        if (renamedCoverDesign?.enabled) {
            try {
                const refresh = saveChapterCoverDesign(newValidation.value, true, renamedCoverDesign.sourcePath, renamedCoverDesign);
                log(`[CHAPTER COVER RENAME] Queued ${refresh.job?.total || 0} chapter(s) for identity verification in ${newValidation.value}.`);
            } catch (error) {
                log(`[CHAPTER COVER RENAME] Manga rename succeeded but cover refresh could not be queued: ${error.message}`, 'WARN');
            }
        }
        recordHistory({ category: 'rename', action: mergeResult ? 'series_merged' : 'series_renamed',
            origin: 'manual', series: newValidation.value, filePath: newRoot, relatedPath: oldRoot,
            summary: mergeResult ? `Merged manga ${oldValidation.value} into ${newValidation.value}.` : `Renamed manga ${oldValidation.value} to ${newValidation.value}.` });
        if (mergeResult) {
            log(`Merged manga folder "${oldValidation.value}" into "${newValidation.value}"; ${mergeResult.moved} file(s) moved, ${mergeResult.renamed} collision(s) retained with unique names, ${conflictsCreated} chapter conflict(s) queued.`);
        } else {
            log(`Renamed manga folder "${oldValidation.value}" to "${newValidation.value}"; linked mappings and tracked paths were updated.`);
        }
        return {
            success: true,
            merged: Boolean(mergeResult),
            movedFiles: Number(mergeResult?.moved || 0),
            renamedCollisions: Number(mergeResult?.renamed || 0),
            conflictsCreated,
            oldName: oldValidation.value,
            newName: newValidation.value,
            mappingsUpdated,
            comicInfoUpdated: Number(comicInfoRenameResult?.changed || 0),
            message: mergeResult
                ? `Merged "${oldValidation.value}" into "${newValidation.value}". Moved ${mergeResult.moved} file(s); retained ${mergeResult.renamed} filename collision(s) using [merged] names. ${conflictsCreated} chapter conflict(s) were queued for review. No existing files were overwritten. Updated ${mappingsUpdated} mapping(s), cover settings, completion state, metadata templates, Recovery references, and tracked paths. Original provider source titles and download paths were preserved.${comicInfoRenameResult ? ` ComicInfo identity fields updated in ${comicInfoRenameResult.changed} CBZ file(s).` : ''}${comicInfoRenameWarning}${qcPathMigrationWarning}`
                : `Renamed manga folder to ${newValidation.value}. Updated ${mappingsUpdated} saved mapping(s), cover rules, completion status, pending queues, Recovery references, and tracked file paths. Original provider source titles and download paths were preserved.${comicInfoRenameResult ? ` ComicInfo identity fields updated in ${comicInfoRenameResult.changed} CBZ file(s).` : ''}${comicInfoRenameWarning}${qcPathMigrationWarning}`
        };
    } finally {
        endQcMutation();
    }
}

function parseChapterRangeInput(value, volumeMode = 'off') {
    const text = String(value || '').trim();
    let volumeKey = '';
    let rangeText = text;
    const colon = text.match(/^(.+?)\s*[:：]\s*(\d+(?:\.\d+)?[a-z]?)\s*(?:\.\.|-)\s*(\d+(?:\.\d+)?[a-z]?)$/i);
    if (colon) {
        const volume = parseChapter(`${colon[1]}.cbz`, '', { volumeMode: 'volume-only' });
        if (!volume?.volumeKey) return null;
        volumeKey = volume.volumeKey;
        rangeText = `${colon[2]}-${colon[3]}`;
    }
    const match = rangeText.match(/^(\d+(?:\.\d+)?[a-z]?)\s*(?:\.\.|-)\s*(\d+(?:\.\d+)?[a-z]?)$/i);
    if (!match) return null;
    const parseBound = token => {
        const parsed = token.match(/^(\d+(?:\.\d+)?)([a-z]?)$/i);
        return { number: Number(parsed[1]), suffix: String(parsed[2] || '').toLowerCase() };
    };
    const start = parseBound(match[1]), end = parseBound(match[2]);
    if (!Number.isFinite(start.number) || !Number.isFinite(end.number) || start.number > end.number) return null;
    return { start, end, volumeKey, volumeRange: volumeMode === 'volume-only' && !volumeKey };
}

function compareChapterPosition(chapter, bound) {
    if (chapter.number !== bound.number) return chapter.number < bound.number ? -1 : 1;
    const suffix = String(chapter.letterSuffix || '').toLowerCase();
    if (suffix === bound.suffix) return 0;
    if (!suffix) return bound.suffix ? -1 : 0;
    if (!bound.suffix) return 1;
    return suffix.localeCompare(bound.suffix);
}

async function deleteLibraryChaptersToRecovery(series, rangeText) {
    const validation = validateSeriesName(series);
    if (!validation.valid) throw new Error(validation.message);
    const { destRoot } = getRoots();
    const seriesPath = path.resolve(destRoot, validation.value);
    if (getPathPresence(seriesPath) !== true) throw new Error('The manga folder is not accessible.');
    const volumeMode = getSeriesVolumeMode(validation.value);
    const range = parseChapterRangeInput(rangeText, volumeMode);
    const exact = range ? null : parseChapterLabel(rangeText, { volumeMode });
    if (!range && !exact) throw new Error('Enter one chapter such as 17.1 or a numeric range such as 12-20. Specials can be renamed individually but are not included in numeric ranges.');
    if (volumeMode === 'volume-chapters' && (range || exact) && !(range?.volumeKey || exact?.volumeKey)) {
        throw new Error('This manga tracks chapters separately by volume. Include the volume to avoid removing the same chapter numbers from every volume. Example: Volume 02: 12-20.');
    }
    await yieldToPipeline();
    await waitForLibrarySeriesScan(validation.value);
    beginQcMutation();
    try {
        const matches = [];
        for (const fullPath of await listSeriesChapterFiles(seriesPath)) {
            const entryName = path.basename(fullPath);
            const chapter = parseSeriesChapter(entryName, validation.value);
            if (!chapter) continue;
            let match = false;
            if (range && !chapter.special && volumeMode === 'volume-only') {
                const start = range.start.number;
                const end = range.end.number;
                const volumeStart = Number(chapter.volumeNumber ?? chapter.number);
                const volumeEnd = Number(chapter.volumeEndNumber ?? chapter.volumeNumber ?? chapter.number);
                match = Number.isFinite(volumeStart) && Number.isFinite(volumeEnd) && volumeStart <= end && volumeEnd >= start;
            } else if (range && !chapter.special && Number.isFinite(Number(chapter.number))) {
                const sameVolume = !range.volumeKey || String(chapter.volumeKey || '') === String(range.volumeKey);
                match = sameVolume && compareChapterPosition(chapter, range.start) >= 0 && (compareChapterPosition(chapter, range.end) <= 0 || (!range.end.suffix && Number(chapter.number) === range.end.number));
            } else if (exact) {
                match = chapter.key === exact.key;
            }
            if (match) matches.push({ path: fullPath, chapter });
        }
        if (!matches.length) throw new Error(`No chapter files matched "${rangeText}". Nothing was moved.`);
        const moved = [];
        for (const item of matches) moved.push(await createRecoveryForPath(item.path, validation.value, 'available', {
            action: 'library_chapter_removed', origin: 'manual',
            reason: 'Chapter removed from Manage Library by the user.'
        }));
        await scanLibrarySeriesDirectory(validation.value);
        log(`Moved ${moved.length} selected chapter file(s) from ${validation.value} into Recovery (${rangeText}).`);
        return { success: true, count: moved.length, message: `${moved.length} chapter file(s) moved to Recovery. They can be restored from the Recovery tab.` };
    } finally {
        endQcMutation();
    }
}

async function renameLibraryChapter(series, filePath, chapterInput) {
    const validation = validateSeriesName(series);
    if (!validation.valid) throw new Error(validation.message);
    const { destRoot } = getRoots();
    const seriesPath = path.resolve(destRoot, validation.value);
    const source = path.resolve(String(filePath || ''));
    const allowedSourceParent = samePath(path.dirname(source), seriesPath)
        || samePath(path.dirname(source), path.join(seriesPath, 'Specials'));
    if (!isWithin(seriesPath, source) || !allowedSourceParent || path.extname(source).toLowerCase() !== '.cbz') throw new Error('The selected CBZ is not a direct chapter inside this manga or its Specials subfolder.');
    if (getPathPresence(source) !== true) throw new Error('The selected chapter file is not accessible.');
    const sourceChapter = parseSeriesChapter(path.basename(source), validation.value);
    const parsedOverride = parseSeriesChapterLabel(chapterInput, validation.value);
    const parsed = resolveChapterOverride(sourceChapter, parsedOverride, parsedOverride ? { chapter_label: parsedOverride.label, chapter_key: parsedOverride.key } : null, validation.value);
    if (!parsed) throw new Error('Enter a valid chapter label such as 17.1, 124b, Volume 02 Chapter 17, or Special Creators Notes.');
    await yieldToPipeline();
    await waitForLibrarySeriesScan(validation.value);
    beginQcMutation();
    try {
        const destination = buildChapterDestination(seriesPath, validation.value, parsed);
        await fs.ensureDir(destination.directory);
        const target = destination.path;
        if (source !== target) await moveChapterWithCaseSupport(source, target);
        const now = new Date().toISOString();
        const update = db.transaction(() => {
            db.prepare('UPDATE processed_files SET path=? WHERE path=?').run(path.resolve(target), source);
            db.prepare('UPDATE chapter_overrides SET path=?, chapter_label=?, chapter_key=? WHERE path=?')
                .run(path.resolve(target), parsed.label, parsed.key, source);
            db.prepare('UPDATE file_issues SET path=?, reason=?, updated_at=? WHERE path=?')
                .run(path.resolve(target), `Manually renamed to ${path.basename(target)}.`, now, source);
            db.prepare('UPDATE cover_insertions SET archive_path=? WHERE archive_path=?').run(path.resolve(target), source);
            db.prepare('UPDATE chapter_cover_insertions SET archive_path=? WHERE archive_path=?').run(path.resolve(target), source);
            db.prepare('UPDATE pending_conflicts SET source_path=? WHERE source_path=? AND status=\'pending\'').run(path.resolve(target), source);
        });
        update();
        qcDb.prepare('UPDATE qc_cache SET path=? WHERE path=?').run(path.resolve(target), source);
        if (!db.prepare('SELECT 1 FROM chapter_overrides WHERE path=?').get(path.resolve(target))) {
            db.prepare('INSERT INTO chapter_overrides (path,chapter_label,chapter_key,created_at) VALUES (?,?,?,?)')
                .run(path.resolve(target), parsed.label, parsed.key, now);
        }
        let metadataUpdated = false;
        if (getComicInfoPolicy(validation.value) === 'update') {
            try {
                const metadataResult = await applyComicInfoUpdateToArchive(target, validation.value, parsed);
                metadataUpdated = Boolean(metadataResult.changed);
            } catch (error) {
                log(`[COMICINFO UPDATE] Chapter rename completed, but metadata could not be synchronized for ${path.basename(target)}: ${error.message}`, 'WARN');
            }
        }
        await applyCoverRuleToFile(target, validation.value).catch(error => log(`[COVER RENAME WARN] ${path.basename(target)}: ${error.message}`, 'WARN'));
        await scanLibrarySeriesDirectory(validation.value);
        log(`Renamed library chapter: ${path.basename(source)} -> ${path.basename(target)}.${metadataUpdated ? ' ComicInfo identity fields updated.' : ''}`);
        if (source !== target) recordHistory({ category: 'rename', action: 'chapter_renamed', origin: 'manual',
            series: validation.value, filePath: target, relatedPath: source,
            summary: `Renamed ${path.basename(source)} to ${path.basename(target)}.` });
        return { success: true, metadataUpdated, message: `Renamed to ${path.basename(target)}.${metadataUpdated ? ' ComicInfo.xml was updated to match the new chapter identity.' : ''}` };
    } finally {
        endQcMutation();
    }
}

function parseQcChapterPath(filePath, series, ignoredTermsOverride = null) {
    const base = portableBasename(filePath);
    const parsed = parseSeriesChapter(base, series, null, ignoredTermsOverride);
    const { destRoot } = getRoots();
    if (!destRoot || !series) return parsed;
    const specialsPath = path.join(path.resolve(destRoot, series), 'Specials');
    const isInSpecials = samePath(path.dirname(path.resolve(filePath)), specialsPath);
    if (!isInSpecials || parsed?.special) return parsed;

    let title = base.replace(/\.(?:cbz|zip)$/i, '');
    const escaped = String(series).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    title = title.replace(new RegExp(`^${escaped}\\s*[-_: ]*`, 'i'), '').trim();
    title = title.replace(/^(?:chapter|chap|chp|ch|c|episode|ep)\s*\.?\s*\d+(?:\.\d+)?[a-z]?\s*[-_: ]*/i, '').trim();
    if (!title) return parseSeriesChapterLabel('Special', series, ignoredTermsOverride);
    return parseSeriesChapterLabel(`Special - ${title}`, series, ignoredTermsOverride) || {
        label: `Special ${title}`,
        key: `special:${slugSpecialKey(title)}`,
        number: null,
        specialNumber: null,
        specialTitle: title,
        additionalText: title,
        special: true
    };
}

function hasCorrectName(filePath, series) {
    const fileName = path.basename(filePath);
    return fileName.startsWith(`${series} - `);
}

async function hashFile(filePath) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        const stream = fs.createReadStream(filePath);
        stream.on('data', chunk => hash.update(chunk));
        stream.on('error', reject);
        stream.on('end', () => resolve(hash.digest('hex')));
    });
}

async function collectDirectoryDuplicateGroups(dirPath, destRoot, generationAtStart, { useGlobalIgnoredTerms = true } = {}) {
    const groups = new Map();
    let visited = 0;
    if (!(await fs.pathExists(dirPath))) return { groups, interrupted: false };
    const directory = await require('fs').promises.opendir(dirPath);
    for await (const entry of directory) {
        if (pipelinePromise || activeQcMutations > 0 || pipelineGeneration !== generationAtStart) return { groups, interrupted: true };
        if (!entry.isFile() || path.extname(entry.name).toLowerCase() !== '.cbz') continue;
        const filePath = path.join(dirPath, entry.name);
        const series = seriesNameFromPath(filePath, destRoot);
        const chapter = parseSeriesChapter(entry.name, series, null,
            useGlobalIgnoredTerms ? null : getSeriesIgnoredTerms(series));
        if (chapter) {
            const group = groups.get(chapter.key) || [];
            group.push({
                path: filePath,
                name: entry.name,
                series,
                chapter,
                copyNumber: extractDownloaderCopyNumber(entry.name),
                mtime: 0
            });
            groups.set(chapter.key, group);
        }
        visited++;
        if (visited % 100 === 0) {
            await new Promise(resolve => setImmediate(resolve));
            if (pipelinePromise || activeQcMutations > 0 || pipelineGeneration !== generationAtStart) return { groups, interrupted: true };
        }
    }

    let candidates = 0;
    for (const entries of groups.values()) {
        if (entries.length < 2) continue;
        for (const item of entries) {
            if (pipelinePromise || activeQcMutations > 0 || pipelineGeneration !== generationAtStart) return { groups, interrupted: true };
            const stats = await fs.stat(item.path).catch(() => null);
            if (!stats) continue;
            item.mtime = stats.mtimeMs || 0;
            item.size = stats.size;
            candidates++;
            if (candidates % 100 === 0) {
                await new Promise(resolve => setImmediate(resolve));
                if (pipelinePromise || activeQcMutations > 0 || pipelineGeneration !== generationAtStart) return { groups, interrupted: true };
            }
        }
    }
    return { groups, interrupted: false };
}

async function flagDirectoryDuplicateCandidates(groups, { generationAtStart } = {}) {
    const selectCache = qcDb.prepare('SELECT size, mtime, issues, reason, scanned_at, parser_version FROM qc_cache WHERE path=?');
    const updateCache = qcDb.prepare(`UPDATE qc_cache SET issues=?, reason=?, has_issues=1, core_issues=? WHERE path=?`);
    for (const entries of groups.values()) {
        if (entries.length < 2) continue;
        for (const entry of entries) {
            if (pipelinePromise || activeQcMutations > 0 || (generationAtStart !== undefined && pipelineGeneration !== generationAtStart)) {
                return { interrupted: true };
            }
            const resolved = path.resolve(entry.path);
            const row = selectCache.get(resolved);
            if (!row) continue;
            const stat = await fs.stat(resolved).catch(() => null);
            if (!stat || stat.size !== row.size || Math.floor(stat.mtimeMs) !== row.mtime) continue;
            let issues;
            try { issues = JSON.parse(row.issues); } catch (_) { continue; }
            if (!Array.isArray(issues) || issues.includes('duplicate_chapter')) continue;
            const filtered = filterQcIssuesHandledByReviewQueues(resolved, [...issues, 'duplicate_chapter']);
            if (!filtered.includes('duplicate_chapter')) continue;

            let core = null;
            try {
                const stored = qcDb.prepare('SELECT core_issues FROM qc_cache WHERE path=?').get(resolved)?.core_issues;
                if (stored !== null && stored !== undefined) core = [...new Set([...JSON.parse(stored),'duplicate_chapter'])];
            } catch (_) {}
            updateCache.run(JSON.stringify(filtered), row.reason || 'Multiple CBZ files match this chapter identity; review them before choosing a version.',
                core ? JSON.stringify(core) : null, resolved);
        }
    }
    return { interrupted: false };
}

async function processDirectoryDuplicateGroups(groups, { generationAtStart, allowRenames = true, allowReviewRouting = true, applyGlobalIgnoresToLibrary = true } = {}) {
    const { destRoot } = getRoots();
    if (!destRoot) return { archived: 0, flagged: 0, interrupted: false };
    let archived = 0;
    let flagged = 0;
    for (const [chapterKey, entries] of groups) {
        const hasCopyCounter = entries.some(item => item.copyNumber !== null);

        if (entries.length < 2 && !hasCopyCounter) continue;
        let keepers = [];
        let losers = [];

        if (hasCopyCounter) {

            const sorted = rankDownloaderCopies(entries);
            keepers = [sorted[0]];
            losers = sorted.slice(1);
        } else {

            const byHash = new Map();
            for (const item of entries) {
                if (pipelinePromise || activeQcMutations > 0 || (generationAtStart !== undefined && pipelineGeneration !== generationAtStart)) {
                    return { archived, flagged, interrupted: true };
                }
                await yieldToPipeline();
                if (pipelinePromise || activeQcMutations > 0 || (generationAtStart !== undefined && pipelineGeneration !== generationAtStart)) {
                    return { archived, flagged, interrupted: true };
                }
                let digest;
                try { digest = await hashFile(item.path); }
                catch (error) {
                    digest = `unreadable:${item.path}`;
                    log(`[QC DUPLICATE CHECK] Could not hash ${path.basename(item.path)}: ${error.message}`, 'WARN');
                }
                const same = byHash.get(digest) || [];
                same.push(item);
                byHash.set(digest, same);
            }
            const distinctContent = [];
            for (const identical of byHash.values()) {
                identical.sort((a, b) => b.mtime - a.mtime);
                keepers.push(identical[0]);
                losers.push(...identical.slice(1));
                distinctContent.push(identical[0]);
            }

            if (distinctContent.length > 1) {
                const representative = distinctContent[0];
                const activeConflict = db.prepare(`SELECT 1 FROM pending_conflicts
                    WHERE status='pending' AND lower(target_series)=lower(?) AND chapter_key=? LIMIT 1`)
                    .get(representative.series, chapterKey);
                const pendingManualAttention = distinctContent.some(item => db.prepare(`SELECT 1 FROM file_issues
                    WHERE status='pending' AND kind='manual_chapter' AND path=? LIMIT 1`).get(path.resolve(item.path)));
                if (!allowReviewRouting) {

                    await flagDirectoryDuplicateCandidates(new Map([[chapterKey, distinctContent]]), { generationAtStart });
                }
                if (allowReviewRouting && !activeConflict && !pendingManualAttention) {
                    const pairKeys = new Set();
                    for (let index = 1; index < distinctContent.length; index++) {
                        const left = distinctContent[index - 1];
                        const right = distinctContent[index];
                        if (pipelinePromise || activeQcMutations > 0 || (generationAtStart !== undefined && pipelineGeneration !== generationAtStart)) {
                            return { archived, flagged, interrupted: true };
                        }
                        const leftExists = await fs.pathExists(left.path);
                        const rightExists = await fs.pathExists(right.path);
                        if (!leftExists || !rightExists) continue;
                        const pair = [path.resolve(left.path), path.resolve(right.path)].sort().join('|');
                        if (pairKeys.has(pair)) continue;
                        pairKeys.add(pair);
                        const conflictId = savePendingConflict(right.path, left.path, right.series, right.chapter,
                            `Multiple non-identical archives map to ${right.chapter.label}. QC kept both files and transferred the choice to Chapter Conflicts.`);
                        flagged++;
                        log(`[QC → CONFLICT #${conflictId}] Non-identical copies of ${right.chapter.label} were preserved for comparison.`, 'WARN');
                    }
                }
                if (allowReviewRouting) for (const item of distinctContent) clearQcIssueFlag(item.path, 'duplicate_chapter');
            } else {
                for (const item of distinctContent) clearQcIssueFlag(item.path, 'duplicate_chapter');
            }
        }

        for (const loser of losers) {
            if (pipelinePromise || activeQcMutations > 0 || (generationAtStart !== undefined && pipelineGeneration !== generationAtStart)) {
                return { archived, flagged, interrupted: true };
            }
            await yieldToPipeline();
            if (pipelinePromise || activeQcMutations > 0 || (generationAtStart !== undefined && pipelineGeneration !== generationAtStart)) {
                return { archived, flagged, interrupted: true };
            }
            const loserExists = await fs.pathExists(loser.path);
            if (pipelinePromise || activeQcMutations > 0 || (generationAtStart !== undefined && pipelineGeneration !== generationAtStart)) {
                return { archived, flagged, interrupted: true };
            }
            if (!loserExists) continue;
            beginQcMutation();
            try {

                await createRecoveryForPath(loser.path, loser.series, 'available', {
                    action: 'qc_duplicate_archived', origin: 'automatic',
                    reason: 'Automatic QC archived a duplicate chapter copy; the selected library version was kept.',
                    details: { chapterKey, keptChapter: path.basename((keepers[0] || loser).path) }
                });
                qcDb.prepare('DELETE FROM qc_cache WHERE path=?').run(path.resolve(loser.path));
                db.prepare('DELETE FROM processed_files WHERE path=?').run(path.resolve(loser.path));
                archived++;
                log(`[QC DUPLICATE REMOVED] Kept ${path.basename((keepers[0] || loser).path)} and moved duplicate ${path.basename(loser.path)} to Recovery (${chapterKey}).`);
            } catch (error) {
                log(`[QC DUPLICATE ERROR] ${path.basename(loser.path)}: ${error.message}`, 'ERROR');
            } finally {
                endQcMutation();
            }
        }

        if (pipelinePromise || (generationAtStart !== undefined && pipelineGeneration !== generationAtStart)) {
            return { archived, flagged, interrupted: true };
        }
        if (hasCopyCounter && allowRenames && keepers[0]) {
            const keeper = keepers[0];
            const keeperSeriesPath = path.resolve(destRoot, keeper.series);
            const keeperChapter = applyGlobalIgnoresToLibrary ? keeper.chapter
                : parseSeriesChapter(path.basename(keeper.path), keeper.series, null, getSeriesIgnoredTerms(keeper.series));
            if (!keeperChapter) continue;
            const canonicalPath = buildChapterDestination(keeperSeriesPath, keeper.series, { ...keeperChapter }).path;
            if (!samePath(keeper.path, canonicalPath) && !(await fs.pathExists(canonicalPath))) {
                await yieldToPipeline();
                if (pipelinePromise || activeQcMutations > 0 || (generationAtStart !== undefined && pipelineGeneration !== generationAtStart)) {
                    return { archived, flagged, interrupted: true };
                }
                beginQcMutation();
                try {
                    await fs.ensureDir(path.dirname(canonicalPath));
                    await fs.move(keeper.path, canonicalPath, { overwrite: false });
                    updateMovedChapterCoverReferences(keeper.path, canonicalPath);
                    qcDb.prepare('DELETE FROM qc_cache WHERE path=?').run(path.resolve(keeper.path));
                    db.prepare('DELETE FROM processed_files WHERE path=?').run(path.resolve(keeper.path));
                    await applyCoverRuleToFile(canonicalPath, keeper.series)
                        .catch(error => log(`[COVER QC DUPLICATE WARN] ${path.basename(canonicalPath)}: ${error.message}`, 'WARN'));
                    log(`[QC DUPLICATE NORMALIZED] Renamed the kept highest-numbered copy to ${path.basename(canonicalPath)}.`);
                } catch (error) {
                    log(`[QC DUPLICATE RENAME] Could not normalize ${path.basename(keeper.path)}: ${error.message}`, 'WARN');
                } finally {
                    endQcMutation();
                }
            }
        }
    }
    if (archived || flagged) log(`QC duplicate pass: ${archived} duplicate copy/copies moved to Recovery; ${flagged} chapter group(s) with different contents need review.`);
    return { archived, flagged, interrupted: false };
}

async function scanLibraryHealth({ runId, onProgress = null, useCache = true, batchSize = 20, batchDelayMs = 15 } = {}) {
    const { destRoot } = getRoots();
    if (!destRoot || !(await fs.pathExists(destRoot))) throw new Error(`Library folder is unavailable: "${destRoot}"`);
    if (!runId) throw new Error('A QC scan run ID is required.');

    const scanRunReason = String(qcDb.prepare('SELECT reason FROM qc_scan_runs WHERE id=?').get(runId)?.reason || '');
    let done = Number(qcDb.prepare('SELECT done FROM qc_scan_runs WHERE id=?').get(runId)?.done || 0);
    let issueCount = Number(qcDb.prepare('SELECT issue_count FROM qc_scan_runs WHERE id=?').get(runId)?.issue_count || 0);
    let cacheHits = Number(qcDb.prepare('SELECT cache_hits FROM qc_scan_runs WHERE id=?').get(runId)?.cache_hits || 0);
    let repaired = Number(qcDb.prepare('SELECT repaired FROM qc_scan_runs WHERE id=?').get(runId)?.repaired || 0);
    const batchLimit = Math.max(5, Math.min(100, Number(batchSize) || 20));
    const pauseMs = Math.max(0, Math.min(250, Number(batchDelayMs) || 0));

    let archiveCheckCount = 0;
    let archivePageCount = 0;
    let archiveCheckMs = 0;

    const upsertCache = qcDb.prepare(`INSERT INTO qc_cache
        (path, size, mtime, issues, reason, has_issues, scanned_at, parser_version,
         page_hash_bloom, blacklist_revision, core_issues, core_reason)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(path) DO UPDATE SET size=excluded.size, mtime=excluded.mtime, issues=excluded.issues,
            reason=excluded.reason, has_issues=excluded.has_issues, scanned_at=excluded.scanned_at,
            parser_version=excluded.parser_version, page_hash_bloom=excluded.page_hash_bloom,
            blacklist_revision=excluded.blacklist_revision, core_issues=excluded.core_issues,
            core_reason=excluded.core_reason`);
    const getCache = qcDb.prepare(`SELECT size,mtime,issues,reason,has_issues,parser_version,
        page_hash_bloom,blacklist_revision,core_issues,core_reason FROM qc_cache WHERE path=?`);
    const bloomIndex = require('./utils/qc-blacklist-bloom');
    const changedImageHashesSince = qcDb.prepare('SELECT sha256 FROM qc_image_list_changes WHERE revision>?');
    const membershipChangesByRevision = new Map();
    const segmentedCache = require('./utils/qc-segmented-cache');
    const getPageAnalysis = qcDb.prepare('SELECT size,mtime,analysis_version,payload FROM qc_page_analysis WHERE path=?');
    const savePageAnalysis = qcDb.prepare(`INSERT INTO qc_page_analysis
        (path,size,mtime,analysis_version,payload,analyzed_at) VALUES (?,?,?,?,?,?)
        ON CONFLICT(path) DO UPDATE SET size=excluded.size,mtime=excluded.mtime,
            analysis_version=excluded.analysis_version,payload=excluded.payload,analyzed_at=excluded.analyzed_at`);
    const saveBlacklistMatches = qcDb.prepare(`INSERT INTO qc_blacklist_matches
        (path,size,mtime,revision,matches,checked_at) VALUES (?,?,?,?,?,?)
        ON CONFLICT(path) DO UPDATE SET size=excluded.size,mtime=excluded.mtime,
            revision=excluded.revision,matches=excluded.matches,checked_at=excluded.checked_at`);
    const deletePageAnalysis = qcDb.prepare('DELETE FROM qc_page_analysis WHERE path=?');
    const deleteBlacklistMatches = qcDb.prepare('DELETE FROM qc_blacklist_matches WHERE path=?');
    const updateIssuePresence = qcDb.prepare('UPDATE qc_cache SET has_issues=? WHERE path=?');

    const persistScanCache = qcDb.transaction(entry => {
        if (!entry.cacheValid || entry.cacheNeedsUpdate) {
            upsertCache.run(entry.path,entry.size,entry.mtime,JSON.stringify(entry.issues),entry.reason,
                entry.issues.length ? 1 : 0,entry.at,QC_ANALYSIS_VERSION,entry.bloom,
                entry.blacklistRevision,JSON.stringify(entry.coreIssues),entry.coreReason);
        } else if (entry.presenceChanged) {
            updateIssuePresence.run(entry.issues.length ? 1 : 0,entry.path);
        }
        if (!entry.cacheValid) {
            if (entry.pagePayload) savePageAnalysis.run(entry.path,entry.size,entry.mtime,
                QC_ANALYSIS_VERSION,entry.pagePayload,entry.at);
            else deletePageAnalysis.run(entry.path);
        }
        if (entry.matches) saveBlacklistMatches.run(entry.path,entry.size,entry.mtime,
            entry.blacklistRevision,JSON.stringify(entry.matches),entry.at);
        else if (!entry.cacheValid) deleteBlacklistMatches.run(entry.path);
    });
    const addDirectory = qcDb.prepare("INSERT OR IGNORE INTO qc_scan_dirs (run_id, path, status) VALUES (?, ?, 'pending')");
    const pickDirectory = qcDb.prepare("SELECT id, path, visited_count, issues_count, cache_hits_count FROM qc_scan_dirs WHERE run_id=? AND status IN ('pending','scanning') ORDER BY id LIMIT 1");
    const saveDirectoryCounts = qcDb.prepare('UPDATE qc_scan_dirs SET visited_count=?, issues_count=?, cache_hits_count=? WHERE id=?');
    const updateProgress = qcDb.prepare(`UPDATE qc_scan_runs SET done=?, issue_count=?, cache_hits=?, repaired=?, updated_at=? WHERE id=?`);
    const scanState = qcDb.prepare('SELECT status FROM qc_scan_runs WHERE id=?');

    let nextCancellationReadAt = 0;
    const checkCancelled = () => {
        const now = Date.now();
        if (now < nextCancellationReadAt) return;
        nextCancellationReadAt = now + 150;
        if (scanState.get(runId)?.status !== 'cancel_requested') return;
        updateProgress.run(done, issueCount, cacheHits, repaired, new Date().toISOString(), runId);
        const error = new Error('Full QC scan stopped by user.');
        error.code = 'QC_SCAN_CANCELLED';
        throw error;
    };

    onProgress?.({ done, total: null, issueCount, cacheHits, repaired });
    while (true) {
        checkCancelled();
        await yieldToPipeline();
        checkCancelled();
        const dirRow = pickDirectory.get(runId);
        if (!dirRow) break;

        done = Math.max(0, done - Number(dirRow.visited_count || 0));
        issueCount = Math.max(0, issueCount - Number(dirRow.issues_count || 0));
        cacheHits = Math.max(0, cacheHits - Number(dirRow.cache_hits_count || 0));
        const directoryBaseDone = done;
        const directoryBaseIssues = issueCount;
        const directoryBaseCacheHits = cacheHits;
        const persistDirectoryCounts = () => {
            saveDirectoryCounts.run(done - directoryBaseDone,
                issueCount - directoryBaseIssues, cacheHits - directoryBaseCacheHits, dirRow.id);
            updateProgress.run(done, issueCount, cacheHits, repaired, new Date().toISOString(), runId);
        };

        const relativeParts = path.relative(destRoot, dirRow.path).split(/[\\/]+/).map(part => part.toLowerCase());
        if (!isWithin(destRoot,dirRow.path) || relativeParts.some(part => part.startsWith('.panelkeeper-'))) {
            qcDb.prepare("UPDATE qc_scan_dirs SET status='done', visited_count=0, issues_count=0, cache_hits_count=0 WHERE id=?").run(dirRow.id);
            updateProgress.run(done, issueCount, cacheHits, repaired, new Date().toISOString(), runId);
            continue;
        }
        qcDb.prepare("UPDATE qc_scan_dirs SET status='scanning' WHERE id=?").run(dirRow.id);
        let processedInDirectory = 0;
        let pausedForPipeline = false;
        let directoryReadComplete = false;
        let directoryReadError = null;
        const pipelineGenerationAtStart = pipelineGeneration;
        const blacklistRevision = currentBlacklistRevision();
        const activeBlacklistMap = blacklistHashes();
        const activeWhitelistMap = whitelistHashes();
        const activeVisualWhitelistIndex = await whitelistVisualIndex();
        const activeVisualBlacklistIndex = await blacklistVisualIndex();
        const activeBlacklistHashes = [...activeBlacklistMap.keys(), ...activeWhitelistMap.keys()].map(hex => Buffer.from(hex,'hex'));
        try {

            const directory = await require('fs').promises.opendir(dirRow.path);
            for await (const entry of directory) {
                checkCancelled();

                if (pipelinePromise || activeQcMutations > 0 || pipelineGeneration !== pipelineGenerationAtStart) { pausedForPipeline = true; break; }
                const lowerName = entry.name.toLowerCase();
                if (entry.isDirectory()) {
                    if (['node_modules', '.git', '$recycle.bin', '.panelkeeper-recovery', '.panelkeeper-trash'].includes(lowerName) || lowerName.startsWith('.panelkeeper-')) continue;
                    addDirectory.run(runId, path.join(dirRow.path, entry.name));
                    continue;
                }
                if (!entry.isFile() || path.extname(entry.name).toLowerCase() !== '.cbz') continue;

                const filePath = path.join(dirRow.path, entry.name);
                done++;
                processedInDirectory++;
                const stats = await fs.stat(filePath).catch(() => null);
                if (!stats) continue;
                const file = path.basename(filePath);
                const series = seriesNameFromPath(filePath, destRoot);
                const resolvedPath = path.resolve(filePath);
                const cache = useCache ? getCache.get(resolvedPath) : null;
                let fileIssues = null;
                let reason = '';
                let cacheValid = false;
                let cacheNeedsUpdate = false;
                let pageBloom = cache?.page_hash_bloom || null;
                let cacheBlacklistRevision = blacklistRevision;
                let newPagePayload = null;
                let updatedBlacklistMatches = null;
                let coreIssuesRaw = null;
                let coreReasonRaw = null;
                let pageSummary = '';
                let newlyDetectedBrokenPages = 0;
                let scannedPageCount = 0;
                let terminalImageFinding = null;
                const blacklistChanged = cache && Number(cache.blacklist_revision || 0) !== blacklistRevision;
                const baseCacheValid = cache && Number(cache.parser_version || 1) === QC_ANALYSIS_VERSION &&
                    cache.size === stats.size && cache.mtime === Math.floor(stats.mtimeMs);

                const previouslyEmpty = Boolean(baseCacheValid &&
                    /\(no chapter pages\)|no recognizable chapter images/i.test(cache.reason || ''));
                let changedHashes = [];
                if (blacklistChanged && cache) {
                    const cachedRevision = Number(cache.blacklist_revision || 0);
                    if (!membershipChangesByRevision.has(cachedRevision)) {
                        membershipChangesByRevision.set(cachedRevision,changedImageHashesSince.all(cachedRevision)
                            .map(item => Buffer.from(item.sha256,'hex')));
                    }
                    changedHashes = membershipChangesByRevision.get(cachedRevision);
                }
                let blacklistMayAffectCache = bloomIndex.needsInspection(cache,blacklistRevision,
                    [...activeBlacklistHashes,...changedHashes]);
                if (baseCacheValid && blacklistChanged) {

                    const pageRow = getPageAnalysis.get(resolvedPath);
                    if (pageRow && pageRow.size === stats.size && pageRow.mtime === Math.floor(stats.mtimeMs) &&
                        pageRow.analysis_version === QC_ANALYSIS_VERSION) {
                        const snapshot = segmentedCache.unpack(pageRow.payload);
                        const delta = segmentedCache.reconcile(snapshot,activeBlacklistMap,activeWhitelistMap,activeVisualWhitelistIndex,activeVisualBlacklistIndex,currentImageFamilyRevision());
                        if (delta && !delta.needsInspection && cache.core_issues !== null && cache.core_reason !== null) {
                            try {
                                coreIssuesRaw = JSON.parse(cache.core_issues);
                                if (!Array.isArray(coreIssuesRaw)) throw new Error('Invalid core cache');
                                coreReasonRaw = cache.core_reason;
                                fileIssues = segmentedCache.combineIssues(coreIssuesRaw,pageQuality.issueKinds(delta.quality));
                                pageSummary = pageQuality.summarizeQuality(delta.quality);
                                if (terminalCbzQuality.isEmptyChapter(delta.quality)) terminalImageFinding = {kind:'empty',total:0};
                                else if (terminalCbzQuality.isAllBlacklistedChapter(delta.quality,true))
                                    terminalImageFinding = {kind:'blacklisted',total:delta.quality.total};
                                reason = [coreReasonRaw,pageSummary].filter(Boolean).join(' ');
                                updatedBlacklistMatches = delta.matches;
                                blacklistMayAffectCache = false;
                                cacheNeedsUpdate = true;
                                cacheHits++;
                                cacheValid = true;
                            } catch (_) { fileIssues=null; coreIssuesRaw=null; coreReasonRaw=null; }
                        } else if (delta?.needsInspection) {
                            blacklistMayAffectCache = true;
                        }
                    }

                    if (!cacheValid && String(cache.issues).includes('blacklisted_image_pages'))
                        blacklistMayAffectCache = true;

                    if (!cacheValid && activeVisualWhitelistIndex.entries.length &&
                        String(cache.issues).includes('duplicate_image_pages'))
                        blacklistMayAffectCache = true;
                }

                if (!cacheValid && baseCacheValid && !blacklistMayAffectCache && !previouslyEmpty) {
                    try {
                        fileIssues = JSON.parse(cache.issues);
                        const withoutStaleDuplicateFlag = fileIssues.filter(issue => issue !== 'duplicate_chapter');
                        cacheNeedsUpdate = withoutStaleDuplicateFlag.length !== fileIssues.length;
                        fileIssues = withoutStaleDuplicateFlag;
                        reason = cache.reason || '';
                        if (cache.core_issues !== null) {
                            try { coreIssuesRaw = JSON.parse(cache.core_issues); coreReasonRaw = cache.core_reason || ''; } catch (_) {}
                        }
                        if (blacklistChanged) cacheNeedsUpdate = true;
                        cacheHits++;
                        cacheValid = true;
                    } catch (_) { fileIssues = null; }
                }
                const hasShortSeasonTitle = hasSeasonTitleShorthand(file, series);
                if (fileIssues && hasShortSeasonTitle && !fileIssues.includes('bad_name')) {
                    fileIssues.push('bad_name');
                    cacheNeedsUpdate = true;
                    reason = [reason, 'The chapter title uses a short season marker; rename S1/S2 to Season 1/Season 2 to avoid Kavita volume confusion.'].filter(Boolean).join(' ');
                }
                if (!fileIssues) {
                    pageBloom = null;
                    fileIssues = [];
                    const parsedChapter = parseQcChapterPath(filePath, series);
                    if (!hasCorrectName(filePath, series) || hasShortSeasonTitle) {
                        fileIssues.push('bad_name');
                        if (hasShortSeasonTitle) {
                            reason = 'The chapter title uses a short season marker; rename S1/S2 to Season 1/Season 2 to avoid Kavita volume confusion.';
                        }
                    }
                    const ignoredTerms = getEffectiveIgnoredTerms(series);
                    let chapterFilenameStem = path.basename(filePath).replace(/\.(?:cbz|zip)$/i, '');
                    if (series) chapterFilenameStem = chapterFilenameStem.replace(new RegExp(String(series).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'ig'), ' ');
                    if (ignoredTerms.length && hasIgnoredChapterTerms(chapterFilenameStem, ignoredTerms)) {
                        if (!fileIssues.includes('bad_name')) fileIssues.push('bad_name');
                        reason = reason ? `${reason} Configured ignored chapter text is present and can be normalized: ${ignoredTerms.join(', ')}.`
                            : `Configured ignored chapter text is present and can be normalized: ${ignoredTerms.join(', ')}.`;
                    }
                    if (!parsedChapter) {
                        if (!fileIssues.includes('bad_name')) fileIssues.push('bad_name');
                        fileIssues.push('unparsed_chapter');
                        reason = `No safe chapter name could be derived from this filename: ${file}. Send it to Files Needing Attention to assign a chapter label or remove it if it is not a chapter.`;
                    } else if (parsedChapter.special) {
                        const specialDestination = buildChapterDestination(path.resolve(destRoot, series), series, parsedChapter, { persistSpecial: true });
                        if (!samePath(filePath, specialDestination.path)) {
                            fileIssues.push('special_needs_kavita_path');
                            reason = `Special recognized as ${specialDestination.fileName}. Kavita Specials belong in the Specials subfolder and use an SP## filename.`;
                        }
                    }
                    const archiveStartedAt = performance.now();
                    try {
                        const archive = await zip.readZipDirectory(filePath);
                        if (archive.entries.some(item => zip.isComicInfo(item.name))) fileIssues.push('has_xml');
                        const quality = await inspectPageQualityForPath(filePath, { directory: archive, shouldCancel: checkCancelled, quickScreen: true });
                        pageBloom = quality.blacklistBloom || null;
                        newPagePayload = segmentedCache.capture(quality);
                        updatedBlacklistMatches = newPagePayload ? (quality.blacklisted || []) : null;
                        archivePageCount += quality.total || 0;
                        fileIssues.push(...pageQuality.issueKinds(quality));
                        pageSummary = quality.summary || '';
                        if (terminalCbzQuality.isEmptyChapter(quality)) terminalImageFinding = {kind:'empty', total:0};
                        else if (terminalCbzQuality.isAllBlacklistedChapter(quality, true))
                            terminalImageFinding = {kind:'blacklisted', total:quality.total};
                        if (quality.broken.length) {

                            newlyDetectedBrokenPages = quality.broken.length;
                            scannedPageCount = quality.total;
                        }
                        if (pageSummary) reason = [reason, pageSummary].filter(Boolean).join(' ');
                        const unsupportedPages = unsupportedImagesInDirectory(archive);
                        if (unsupportedPages.length) {
                            fileIssues.push('unsupported_image_format');
                            reason = [reason, describeUnsupportedImages(unsupportedPages)].filter(Boolean).join(' ');
                        }
                    } catch (error) {
                        if (error.code === 'QC_SCAN_CANCELLED') throw error;
                        fileIssues.push(archiveIssueKind(error) === 'unsupported_archive' ? 'unsupported_archive' : 'bad_archive');
                        reason = reason ? `${reason} Archive check: ${error.message}` : error.message;
                    } finally {
                        archiveCheckCount++;
                        archiveCheckMs += performance.now() - archiveStartedAt;
                    }
                }

                if (cacheValid && fileIssues?.includes('broken_image_page') &&
                    !reason.includes('Severely damaged chapter:')) {
                    const pageRow = getPageAnalysis.get(resolvedPath);
                    if (pageRow && pageRow.size === stats.size &&
                        pageRow.mtime === Math.floor(stats.mtimeMs)) {
                        const saved = segmentedCache.unpack(pageRow.payload);
                        const count = saved?.facts?.broken?.length || 0;
                        const total = saved?.facts?.total || 0;
                        if (total > 0 && count / total >= 0.25) {
                            reason = `${reason} Severely damaged chapter: ${count} of ${total} pages are broken.`.trim();
                            cacheNeedsUpdate = true;
                        }
                    }
                }

                if (coreIssuesRaw === null) coreIssuesRaw = segmentedCache.coreIssues(fileIssues);
                if (coreReasonRaw === null) coreReasonRaw = pageSummary ?
                    reason.replace(pageSummary,'').trim() : reason;

                const queueFilteredIssues = filterQcIssuesHandledByReviewQueues(resolvedPath, fileIssues);
                if (queueFilteredIssues.length !== fileIssues.length) cacheNeedsUpdate = true;
                fileIssues = queueFilteredIssues;

                if (getComicInfoPolicy(series) === 'leave' && fileIssues.includes('has_xml')) {
                    fileIssues = fileIssues.filter(issue => issue !== 'has_xml');
                    cacheNeedsUpdate = true;
                }

                if (pipelinePromise || activeQcMutations > 0 || pipelineGeneration !== pipelineGenerationAtStart) {
                    pausedForPipeline = true;
                    break;
                }
                if (fileIssues.length) issueCount++;
                const presenceChanged = cacheValid && Number(cache.has_issues) !== (fileIssues.length ? 1 : 0);
                if (!cacheValid || cacheNeedsUpdate || presenceChanged) {
                    persistScanCache({path:resolvedPath,size:stats.size,mtime:Math.floor(stats.mtimeMs),
                        issues:fileIssues,reason,bloom:pageBloom,blacklistRevision:cacheBlacklistRevision,
                        coreIssues:coreIssuesRaw,coreReason:coreReasonRaw,pagePayload:newPagePayload,
                        matches:updatedBlacklistMatches,cacheValid,cacheNeedsUpdate,presenceChanged,
                        at:new Date().toISOString()});
                }
                if (terminalImageFinding) recordTerminalQualityDetected(resolvedPath, series,
                    terminalImageFinding.kind, terminalImageFinding.total, 'full_qc',
                    /automatic|scheduled/i.test(scanRunReason)?'automatic':'manual', stats);
                if (newlyDetectedBrokenPages) recordBrokenPagesDetected(resolvedPath,series,
                    newlyDetectedBrokenPages,scannedPageCount,'full_qc',
                    /automatic|scheduled/i.test(scanRunReason)?'automatic':'manual',stats);

                if (processedInDirectory % batchLimit === 0) {
                    if (pipelinePromise || activeQcMutations > 0 || pipelineGeneration !== pipelineGenerationAtStart) { pausedForPipeline = true; break; }
                    persistDirectoryCounts();
                    onProgress?.({ done, total: null, issueCount, cacheHits, repaired, current: file });

                    await new Promise(resolve => setTimeout(resolve, pauseMs));
                }
            }
            directoryReadComplete = !pausedForPipeline;
        } catch (error) {
            if (error.code === 'QC_SCAN_CANCELLED') throw error;
            directoryReadError = error;
            log(`QC cannot scan directory "${dirRow.path}": ${error.message}`, 'WARN');
        }
        if (pipelinePromise || pipelineGeneration !== pipelineGenerationAtStart) pausedForPipeline = true;

        if (!pausedForPipeline && directoryReadComplete) {
            checkCancelled();
            try {
                const duplicateScan = await collectDirectoryDuplicateGroups(dirRow.path, destRoot, pipelineGenerationAtStart);
                if (duplicateScan.interrupted) {
                    pausedForPipeline = true;
                } else {

                    const result = await flagDirectoryDuplicateCandidates(duplicateScan.groups, {
                        generationAtStart: pipelineGenerationAtStart
                    });
                    if (result.interrupted) pausedForPipeline = true;
                }
            } catch (error) {
                log(`QC duplicate check could not finish for "${dirRow.path}": ${error.message}`, 'WARN');
                directoryReadError = error;
            }
            if (pipelinePromise || pipelineGeneration !== pipelineGenerationAtStart) pausedForPipeline = true;
        }
        if (pausedForPipeline) {
            qcDb.prepare("UPDATE qc_scan_dirs SET status='pending' WHERE id=?").run(dirRow.id);
            persistDirectoryCounts();
            await yieldToPipeline();
            continue;
        }
        if (!directoryReadComplete || directoryReadError) {
            if (directoryReadError) {

                qcDb.prepare("UPDATE qc_scan_dirs SET status='error' WHERE id=?").run(dirRow.id);
                persistDirectoryCounts();
                continue;
            }
            qcDb.prepare("UPDATE qc_scan_dirs SET status='pending' WHERE id=?").run(dirRow.id);
            persistDirectoryCounts();
            await new Promise(resolve => setTimeout(resolve, 1000));
            continue;
        }
        if (pipelinePromise || pipelineGeneration !== pipelineGenerationAtStart) {
            qcDb.prepare("UPDATE qc_scan_dirs SET status='pending' WHERE id=?").run(dirRow.id);
            persistDirectoryCounts();
            await yieldToPipeline();
            continue;
        }
        checkCancelled();
        qcDb.prepare("UPDATE qc_scan_dirs SET status='done' WHERE id=?").run(dirRow.id);
        persistDirectoryCounts();
        onProgress?.({ done, total: null, issueCount, cacheHits, repaired, current: path.basename(dirRow.path) });
    }

    checkCancelled();
    const finalIssueCount = qcDb.prepare(`SELECT COUNT(*) AS count FROM qc_cache
        WHERE ${QC_VISIBLE_PREDICATE}`).get().count;
    issueCount = finalIssueCount;
    updateProgress.run(done, issueCount, cacheHits, repaired, new Date().toISOString(), runId);
    log(`QC scan complete: ${done} CBZ file(s) visited, ${issueCount} current cached issue(s), ${cacheHits} cached metadata result(s), ${repaired} repair action(s).`);
    if (archiveCheckCount) log(`[QC PERFORMANCE] Uncached archive checks: ${archiveCheckCount} CBZ(s), ${archivePageCount} chapter pages, ${Math.round(archiveCheckMs / 1000)}s total archive-check time in this process (includes ZIP reads and image inspection).`);
    if (issueCount || repaired) sendNotification(`PanelKeeper Quality Control finished: ${issueCount} issue(s) remain and ${repaired} repair action(s) completed.`, { event: 'qc' }).catch(() => {});
    return { done, total: done, issueCount, cacheHits, repaired };
}

function recordFullQcRun(job, { root, useCache, forceRecheck = false, resumed, finishedAt, error = '' }) {

    try {
        const scan = getQcScanStatus(job.id) || { progress: job.progress, root, directoryErrors: 0 };
        recordHistory(fullQcHistory({ job, scan: { ...scan, root }, useCache, forceRecheck, resumed, finishedAt, error }));
    } catch (historyError) {
        log(`Could not record QC scan in History: ${historyError.message}`, 'WARN');
    }
}

function resetQcFileCache() {

    if (pipelinePromise || pipelineQcWorkerRunning || pipelineQcWorkerRequested ||
        (activeQcJob && activeQcJob.status === 'running') ||
        qcDb.prepare("SELECT 1 FROM qc_scan_runs WHERE status='running' LIMIT 1").get()) {
        throw new Error('Cannot reset QC cache during a pipeline or QC run. Finish the current job first.');
    }

    const preResetSummary = getQcIssueSummary({ force: true });
    qcDb.prepare(`INSERT INTO qc_scan_control (key,value) VALUES ('last_complete_qc_summary',?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(JSON.stringify(preResetSummary));
    const invalidated = qcDb.transaction(() => {
        const changed = qcDb.prepare('UPDATE qc_cache SET parser_version=0 WHERE parser_version<>0').run().changes;
        qcDb.prepare(`INSERT INTO qc_scan_control (key, value) VALUES ('force_fresh_next_scan', '1')
            ON CONFLICT(key) DO UPDATE SET value='1'`).run();
        return changed;
    })();
    log(`[QC CACHE] Invalidated ${invalidated} cached inspection result(s); the next Full QC run will bypass the cache.`);
    recordHistory({ category: 'qc', action: 'cache_reset', origin: 'manual',
        summary: `Reset QC file cache: ${invalidated} cached result(s) marked for reinspection.`,
        details: { invalidated, preservedDismissals: true } });
    return { success: true, invalidated, message: `QC cache reset. The next Full QC scan will inspect every visited CBZ without cached results.` };
}

function cancelQcScan(runId) {
    const id = String(runId || '');
    const row = qcDb.prepare('SELECT status FROM qc_scan_runs WHERE id=?').get(id);
    if (!row) throw new Error('QC scan not found.');
    if (row.status === 'cancel_requested') return getQcScanStatus(id);
    if (row.status !== 'running') throw new Error('This QC scan is not running.');

    const stoppedAt = new Date().toISOString();
    qcDb.transaction(() => {
        qcDb.prepare("UPDATE qc_scan_runs SET status='cancel_requested', updated_at=? WHERE id=? AND status='running'")
            .run(stoppedAt, id);
        qcDb.prepare(`INSERT INTO qc_scan_control(key,value) VALUES('last_explicit_stop_at',?)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(stoppedAt);
    })();
    log(`[QC] Stop requested for Full QC scan ${id}. Stopping after the current chapter.`);
    return getQcScanStatus(id);
}

function startQcScan({ reason = 'manual QC scan', useCache = true, resumeId = null } = {}) {
    if (activeQcJob && activeQcJob.status === 'running') {
        const status = getQcScanStatus(activeQcJob.id);
        if (status?.status === 'cancel_requested') throw new Error('The previous QC scan is stopping. Start the next scan after it finishes.');
        return { ...activeQcJob, progress: { ...activeQcJob.progress }, alreadyRunning: true };
    }

    const reviewCacheRechecks = qcReviewCache.reconcilePreviouslyDismissedReviews(db);
    if (reviewCacheRechecks) log(`[QC CACHE] Marked ${reviewCacheRechecks} prior dismissed-review chapter(s) for targeted reinspection.`);
    const { destRoot } = getRoots();
    if (!destRoot) throw new Error('Set the Manga Library destination before starting QC.');
    const root = path.resolve(destRoot);
    let run = resumeId ? qcDb.prepare("SELECT * FROM qc_scan_runs WHERE id=? AND status='running'").get(resumeId) : null;
    if (!run) run = qcDb.prepare("SELECT * FROM qc_scan_runs WHERE root=? AND status='running' ORDER BY started_at DESC LIMIT 1").get(root);
    const resumed = Boolean(run);
    const freshScanPending = qcDb.prepare("SELECT value FROM qc_scan_control WHERE key='force_fresh_next_scan'").get()?.value === '1';

    if (run) {

        qcDb.prepare("UPDATE qc_scan_dirs SET status='pending' WHERE run_id=? AND status='scanning'").run(run.id);
        reason = run.reason || reason;

        if (run.auto_fix) qcDb.prepare('UPDATE qc_scan_runs SET auto_fix=0 WHERE id=?').run(run.id);
    } else {
        const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const now = new Date().toISOString();
        qcDb.prepare(`INSERT INTO qc_scan_runs (id, root, reason, status, auto_fix, force_recheck, started_at, updated_at)
            VALUES (?, ?, ?, 'running', ?, ?, ?, ?)`)
            .run(id, root, reason, 0, freshScanPending ? 1 : 0, now, now);
        qcDb.prepare("INSERT INTO qc_scan_dirs (run_id, path, status) VALUES (?, ?, 'pending')").run(id, root);
        run = qcDb.prepare('SELECT * FROM qc_scan_runs WHERE id=?').get(id);
    }

    const forceRecheck = Boolean(run.force_recheck);

    const effectiveUseCache = Boolean(useCache);

    if (!resumed) {

        saveQcOverviewSnapshot('running_qc_summary', preserveSettledCounts(
            getQcIssueSummary({ force: true }), readQcOverviewSnapshot('last_complete_qc_summary'), QC_OVERVIEW_COUNT_FIELDS));
        saveQcOverviewSnapshot('running_qc_library_overview', preserveSettledCounts(
            getLibraryOverviewStats(), readQcOverviewSnapshot('last_complete_qc_library_overview'), LIBRARY_OVERVIEW_COUNT_FIELDS));
    }
    const job = {
        id: run.id,
        reason: run.reason,
        autoFix: false,
        status: 'running',
        progress: { done: run.done, total: null, issueCount: run.issue_count, cacheHits: run.cache_hits, repaired: run.repaired },
        error: null,
        startedAt: run.started_at,
        finishedAt: null
    };
    activeQcJob = job;
    log(`${run.status === 'running' && run.done ? 'Resuming' : 'Starting'} background QC scan (${reason}).`);
    recordHistory({ category: 'qc', action: resumed ? 'full_scan_resumed' : 'full_scan_started',
        status: 'started', origin: job.reason === 'scheduled full QC inspection' ? 'automatic' : 'manual',
        summary: `${job.reason === 'scheduled full QC inspection' ? 'Scheduled' : 'Manual'} Full QC ${resumed ? 'resumed' : 'started'}.`,
        details: { runId: job.id, workflow: 'Full QC', mode: 'Inspection only',
            cache: forceRecheck ? 'Previously cached entries invalidated by reset; newly inspected entries reused' : (effectiveUseCache ? 'Enabled' : 'Disabled'),
            startedAt: new Date().toISOString() } });
    setImmediate(async () => {
        try {
            job.progress = await scanLibraryHealth({
                runId: job.id,
                useCache: effectiveUseCache,
                batchSize: 20,
                batchDelayMs: 15,
                onProgress: progress => { job.progress = progress; }
            });

            await looseChapters.discoverLibrary(() => {
                const state = qcDb.prepare('SELECT status FROM qc_scan_runs WHERE id=?').get(job.id)?.status;
                if (state === 'cancel_requested') {
                    const error = new Error('Full QC scan stopped by user.');
                    error.code = 'QC_SCAN_CANCELLED';
                    throw error;
                }
            });
            job.status = 'completed';
            qcDb.transaction(() => {
                qcDb.prepare("UPDATE qc_scan_runs SET status='completed', finished_at=?, updated_at=?, error=NULL WHERE id=?")
                    .run(new Date().toISOString(), new Date().toISOString(), job.id);
                if (forceRecheck) {
                    qcDb.prepare("DELETE FROM qc_scan_control WHERE key='force_fresh_next_scan'").run();
                }
            })();
            qcDb.prepare("DELETE FROM qc_scan_dirs WHERE run_id=? AND status <> 'error'").run(job.id);
            saveQcOverviewSnapshot('last_complete_qc_summary', getQcIssueSummary({ force: true }));
            saveQcOverviewSnapshot('last_complete_qc_library_overview', getLibraryOverviewStats());
            qcDb.prepare("DELETE FROM qc_scan_control WHERE key IN ('running_qc_summary','running_qc_library_overview')").run();
            recordFullQcRun(job, { root, useCache: effectiveUseCache, forceRecheck, resumed, finishedAt: new Date().toISOString() });
            if (job.reason === 'scheduled full QC inspection') {
                db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
                    .run('lastAutoQC', new Date().toISOString());
            }
        } catch (error) {
            if (error.code === 'QC_SCAN_CANCELLED') {
                job.status = 'cancelled';
                job.error = null;
                qcDb.prepare("UPDATE qc_scan_runs SET status='cancelled', error=NULL, updated_at=?, finished_at=? WHERE id=?")
                    .run(new Date().toISOString(), new Date().toISOString(), job.id);
                qcDb.prepare('DELETE FROM qc_scan_dirs WHERE run_id=?').run(job.id);
                recordHistory({ category:'qc', action:'full_scan_stopped', status:'stopped', origin:'manual',
                    summary:`Stopped Full QC scan after ${Number(job.progress?.done || 0).toLocaleString()} chapters. Saved QC findings remain available.`,
                    details:{runId:job.id, scanned:job.progress?.done || 0} });
                log(`[QC] Full QC scan stopped by user after ${job.progress?.done || 0} chapter(s).`);
            } else {
                job.status = 'failed';
                job.error = error.message;
                qcDb.prepare("UPDATE qc_scan_runs SET status='failed', error=?, updated_at=?, finished_at=? WHERE id=?")
                    .run(error.message, new Date().toISOString(), new Date().toISOString(), job.id);
                recordFullQcRun(job, { root, useCache: effectiveUseCache, forceRecheck, resumed, finishedAt: new Date().toISOString(), error: error.message });
                log(`Background QC scan failed: ${error.stack || error.message}`, 'ERROR');
            }
        } finally {
            job.finishedAt = new Date().toISOString();
            if (activeQcJob?.id === job.id) activeQcJob = null;
            flushAttentionAlerts();
            qcDb.prepare("DELETE FROM qc_scan_runs WHERE id NOT IN (SELECT id FROM qc_scan_runs ORDER BY started_at DESC LIMIT 10) AND status <> 'running'").run();
        }
    });
    return { ...job, progress: { ...job.progress } };
}

function getLastExplicitQcStopAt() {
    const saved = qcDb.prepare("SELECT value FROM qc_scan_control WHERE key='last_explicit_stop_at'").get()?.value || '';

    const legacy = qcDb.prepare("SELECT MAX(COALESCE(finished_at,updated_at)) AS at FROM qc_scan_runs WHERE status IN ('cancelled','cancel_requested')").get()?.at || '';
    return Date.parse(legacy) > Date.parse(saved || 0) ? legacy : saved;
}

function resumeInterruptedQcScan() {

    qcDb.prepare("UPDATE qc_scan_runs SET status='cancelled', finished_at=?, updated_at=? WHERE status='cancel_requested'")
        .run(new Date().toISOString(), new Date().toISOString());
    const { destRoot } = getRoots();
    if (!destRoot) return null;
    const root = path.resolve(destRoot);
    const run = qcDb.prepare("SELECT id FROM qc_scan_runs WHERE root=? AND status='running' ORDER BY started_at DESC LIMIT 1").get(root);
    return run ? startQcScan({ resumeId: run.id }) : null;
}

function getQcScanStatus(id) {
    const row = qcDb.prepare('SELECT * FROM qc_scan_runs WHERE id=?').get(String(id));
    if (!row) return null;
    const currentDirectory = row.status === 'running'
        ? qcDb.prepare("SELECT path FROM qc_scan_dirs WHERE run_id=? AND status='scanning' ORDER BY id LIMIT 1").get(row.id)?.path || null
        : null;
    const directoryErrors = Number(qcDb.prepare("SELECT COUNT(*) AS count FROM qc_scan_dirs WHERE run_id=? AND status='error'").get(row.id)?.count || 0);
    return {
        id: row.id,
        reason: row.reason,
        status: row.status,
        progress: { done: row.done, total: row.status === 'completed' ? row.done : null, issueCount: row.issue_count, cacheHits: row.cache_hits, repaired: row.repaired },
        currentDirectory,
        directoryErrors,
        updatedAt: row.updated_at,
        error: row.error,
        startedAt: row.started_at,
        finishedAt: row.finished_at
    };
}

let pendingQcAttentionLookup = null;
let pendingQcConflictLookup = null;
function filterQcIssuesHandledByReviewQueues(filePath, issueList) {
    if (!Array.isArray(issueList) || issueList.length === 0) return issueList || [];
    const resolved = path.resolve(filePath);
    pendingQcAttentionLookup ||= db.prepare("SELECT kind FROM file_issues WHERE path=? AND status='pending'");
    pendingQcConflictLookup ||= db.prepare(`SELECT 1 AS pending FROM pending_conflicts
        WHERE status='pending' AND (source_path=? OR destination_path=?) LIMIT 1`);
    const attention = pendingQcAttentionLookup.get(resolved);
    const pendingConflict = pendingQcConflictLookup.get(resolved, resolved);
    const filtered = new Set(issueList);
    if (attention) {
        const handled = {
            unparsed_chapter: ['bad_name', 'unparsed_chapter', 'special_needs_kavita_path'],
            manual_chapter: ['bad_name', 'unparsed_chapter', 'special_needs_kavita_path'],
            bad_archive: ['bad_archive'],
            unsupported_archive: ['unsupported_archive'],
            unsupported_image_format: ['unsupported_image_format'],
            broken_image_page: ['broken_image_page', 'empty_image_chapter'],
            unverified_image_pages: ['unverified_image_pages', 'empty_image_chapter'],
            empty_image_chapter: ['empty_image_chapter'],
            duplicate_image_pages: ['broken_image_page', 'unverified_image_pages', 'duplicate_image_pages', 'blank_image_pages', 'blacklisted_image_pages', 'empty_image_chapter'],
            blank_image_pages: ['broken_image_page', 'unverified_image_pages', 'duplicate_image_pages', 'blank_image_pages', 'blacklisted_image_pages', 'empty_image_chapter'],
            blacklisted_image_pages: ['broken_image_page', 'unverified_image_pages', 'duplicate_image_pages', 'blank_image_pages', 'blacklisted_image_pages', 'empty_image_chapter'],
            xml_cleanup_failed: ['has_xml', 'xml_cleanup_failed'],
            move_failed: ['move_failed']
        }[String(attention.kind)] || [];
        for (const issue of handled) filtered.delete(issue);
    }
    if (pendingConflict) {
        for (const issue of ['bad_name', 'unparsed_chapter', 'special_needs_kavita_path', 'duplicate_chapter', 'empty_image_chapter']) filtered.delete(issue);
    }
    return [...filtered];
}

const QC_VISIBLE_PREDICATE = `qc_cache.has_issues=1
    AND NOT EXISTS (SELECT 1 FROM qc_dismissed d WHERE d.path=qc_cache.path
        AND d.size=qc_cache.size AND d.mtime=qc_cache.mtime)
    AND EXISTS (SELECT 1 FROM json_each(qc_cache.issues) AS issue
        WHERE NOT EXISTS (SELECT 1 FROM qc_dismissed_issues di
            WHERE di.path=qc_cache.path AND di.issue=issue.value
              AND di.size=qc_cache.size AND di.mtime=qc_cache.mtime))`;

function qcIssueIsVisibleSql(issueExpression = 'issue.value') {
    return `EXISTS (SELECT 1 FROM json_each(qc_cache.issues) AS issue
        WHERE ${issueExpression} AND NOT EXISTS (SELECT 1 FROM qc_dismissed_issues di
            WHERE di.path=qc_cache.path AND di.issue=issue.value
                AND di.size=qc_cache.size AND di.mtime=qc_cache.mtime))`;
}

const getActiveIssuesForFile = qcDb.prepare(
    'SELECT issue FROM qc_dismissed_issues WHERE path=? AND size=? AND mtime=?'
);
function filterDismissedQcIssues(filePath, size, mtime, issues) {
    if (!Array.isArray(issues) || !issues.length) return [];
    const dismissed = new Set(getActiveIssuesForFile.all(filePath, size, mtime).map(row => row.issue));
    return issues.filter(issue => !dismissed.has(issue));
}

let lastQcOverviewSummary = null;
let lastQcOverviewSummaryAt = 0;

const QC_OVERVIEW_COUNT_FIELDS = [
    'total', 'naming', 'specials', 'comicInfo', 'archives', 'invalidCbz',
    'policyFailures', 'duplicates', 'seriesWithIssues', 'severelyBrokenCbz'
];
const LIBRARY_OVERVIEW_COUNT_FIELDS = [
    'mangaCount', 'scannedMangaCount', 'mangaWithGaps', 'totalChapters',
    'totalMissingChapterGaps', 'duplicateChapterGroups', 'unparsedFilenameCount',
    'completedMangaCount', 'trackedSpecialCount', 'volumeModeMangaCount',
    'completedMangaWithMissingChapters', 'trackedChapterCoverCount'
];
function saveQcOverviewSnapshot(key, snapshot) {
    qcDb.prepare(`INSERT INTO qc_scan_control (key, value) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(key, JSON.stringify(snapshot));
}
function readQcOverviewSnapshot(key) {
    try {
        const stored = JSON.parse(qcDb.prepare('SELECT value FROM qc_scan_control WHERE key=?').get(key)?.value || 'null');
        return stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : null;
    } catch (_) { return null; }
}
function preserveSettledCounts(current, lastSettled, fields) {
    if (!lastSettled) return current;
    const stable = { ...current };
    for (const field of fields) {
        const previous = Number(lastSettled[field]);
        if (!Number.isFinite(previous) || previous < 0) continue;
        const latest = Number(current[field]);
        stable[field] = Math.max(Number.isFinite(latest) && latest >= 0 ? latest : 0, previous);
    }
    return stable;
}

function stableRunningQcCounts(current, runningKey, completedKey, fields) {
    const running = readQcOverviewSnapshot(runningKey);
    const previous = running || readQcOverviewSnapshot(completedKey);
    const stable = preserveSettledCounts(current, previous, fields);
    if (!running || fields.some(field => Number(stable[field] || 0) > Number(running[field] || 0))) {
        saveQcOverviewSnapshot(runningKey, stable);
    }
    return stable;
}

function getOverviewLibraryStats() {
    const current = getLibraryOverviewStats();
    const scanning = qcDb.prepare("SELECT 1 FROM qc_scan_runs WHERE status IN ('running','cancel_requested') LIMIT 1").get();
    if (!scanning) return current;

    return stableRunningQcCounts(current, 'running_qc_library_overview',
        'last_complete_qc_library_overview', LIBRARY_OVERVIEW_COUNT_FIELDS);
}

function getQcIssueSummary({ force = false } = {}) {
    if (!force && lastQcOverviewSummary && Date.now() - lastQcOverviewSummaryAt < 4000) return { ...lastQcOverviewSummary };
    const activeFilter = QC_VISIBLE_PREDICATE;
    const issueRows = qcDb.prepare(`SELECT issue.value AS kind, COUNT(DISTINCT qc_cache.path) AS total
        FROM qc_cache JOIN json_each(qc_cache.issues) issue
        WHERE ${activeFilter} AND NOT EXISTS (
            SELECT 1 FROM qc_dismissed_issues di
            WHERE di.path=qc_cache.path AND di.issue=issue.value
              AND di.size=qc_cache.size AND di.mtime=qc_cache.mtime)
        GROUP BY issue.value`).all();
    const issueCounts = new Map(issueRows.map(row => [row.kind, Number(row.total || 0)]));
    const countCached = issue => issueCounts.get(issue) || 0;
    const cachedPaths = issue => qcDb.prepare(`SELECT path FROM qc_cache WHERE ${activeFilter} AND ${qcIssueIsVisibleSql('issue.value=?')}`)
        .all(issue).map(row => path.resolve(row.path));
    const total = Number(qcDb.prepare(`SELECT COUNT(*) AS count FROM qc_cache WHERE ${activeFilter}`).get()?.count || 0);
    const naming = countCached('bad_name') + countCached('unparsed_chapter');
    const specials = countCached('special_needs_kavita_path');
    const comicInfo = countCached('has_xml');
    const countAcrossQcAndAttention = (issues, attentionKinds) => {
        const paths = new Set(issues.flatMap(cachedPaths));
        if (attentionKinds.length) {
            const placeholders = attentionKinds.map(() => '?').join(',');
            for (const row of db.prepare(`SELECT path FROM file_issues WHERE status='pending' AND kind IN (${placeholders})`).all(...attentionKinds)) {
                paths.add(path.resolve(row.path));
            }
        }
        return paths.size;
    };
    const invalidCbz = countAcrossQcAndAttention(['bad_archive', 'unsupported_archive'], ['bad_archive', 'unsupported_archive']);
    const policyFailures = countAcrossQcAndAttention(['xml_cleanup_failed'], ['xml_cleanup_failed']);
    const duplicates = countCached('duplicate_chapter');

    const { destRoot } = getRoots();
    const seriesNames = new Set();
    if (destRoot) {
        for (const row of qcDb.prepare(`SELECT DISTINCT pk_path_series(path, ?) AS series FROM qc_cache WHERE ${QC_VISIBLE_PREDICATE}`).all(destRoot)) {
            if (row.series) seriesNames.add(row.series.toLowerCase());
        }
    }

    const severePaths = new Set(cachedPaths('broken_image_page').map(file => file.toLowerCase()));
    const attentionPaths = new Set();
    for (const row of db.prepare("SELECT path, target_series, kind, reason FROM file_issues WHERE status='pending'").all()) {
        attentionPaths.add(path.resolve(row.path).toLowerCase());
        const series = row.target_series || inferSeriesForFilePath(row.path);
        if (series) seriesNames.add(series.toLowerCase());

        if (row.kind === 'broken_image_page' ||
            /Broken\/unreadable pages\s*\(/i.test(row.reason || '') ||
            /Image findings:[^.]*\b(?:\d+|all)\s+broken\b/i.test(row.reason || '')) {
            severePaths.add(path.resolve(row.path).toLowerCase());
        }
    }
    const outstandingPaths = new Set(qcDb.prepare(`SELECT path FROM qc_cache WHERE ${QC_VISIBLE_PREDICATE}`).all().map(row => path.resolve(row.path).toLowerCase()));
    for (const filePath of attentionPaths) outstandingPaths.add(filePath);
    for (const loose of qcDb.prepare("SELECT path,series FROM qc_loose_chapters WHERE scope='library' AND status='pending'").all()) {
        outstandingPaths.add(path.resolve(loose.path).toLowerCase());
        if (loose.series) seriesNames.add(loose.series.toLowerCase());
    }
    const result = { total: outstandingPaths.size, naming, specials, comicInfo, archives: invalidCbz, invalidCbz,
        policyFailures, duplicates, seriesWithIssues: seriesNames.size, severelyBrokenCbz: severePaths.size };
    lastQcOverviewSummary = result;
    lastQcOverviewSummaryAt = Date.now();
    return { ...result };
}

function getLatestQcScanStatus() {
    const row = qcDb.prepare('SELECT id FROM qc_scan_runs ORDER BY started_at DESC LIMIT 1').get();
    const summary = getQcIssueSummary();
    if (row) {
        const status = getQcScanStatus(row.id)?.status;
        if (status === 'running' || status === 'cancel_requested') {
            Object.assign(summary, stableRunningQcCounts(summary, 'running_qc_summary',
                'last_complete_qc_summary', QC_OVERVIEW_COUNT_FIELDS));

            const hasCompletedScan = Boolean(qcDb.prepare("SELECT 1 FROM qc_scan_runs WHERE status='completed' LIMIT 1").get());
            summary.countsPending = !hasCompletedScan && summary.total === 0;
        }
    }
    if (!row) return { status: 'not_run', progress: { done: 0, total: null, issueCount: summary.total, cacheHits: 0, repaired: 0 }, summary };
    return { ...getQcScanStatus(row.id), summary };
}

function getSeriesPendingCounts() {
    const counts = new Map();
    for (const row of db.prepare("SELECT target_series AS series, COUNT(*) AS count FROM pending_conflicts WHERE status='pending' GROUP BY target_series").all()) {
        counts.set(row.series, (counts.get(row.series) || 0) + Number(row.count || 0));
    }
    for (const row of db.prepare("SELECT series, COUNT(*) AS count FROM recovery_items WHERE status='available' GROUP BY series").all()) {
        counts.set(row.series, (counts.get(row.series) || 0) + Number(row.count || 0));
    }

    const { destRoot } = getRoots();
    if (destRoot) {
        const qcCounts = qcDb.prepare(`SELECT pk_path_series(path, ?) AS series, COUNT(*) AS count
            FROM qc_cache WHERE ${QC_VISIBLE_PREDICATE}
            GROUP BY series HAVING series <> ''`).all(destRoot);
        for (const row of qcCounts) counts.set(row.series, (counts.get(row.series) || 0) + Number(row.count || 0));

        const issueRows = db.prepare("SELECT path, target_series FROM file_issues WHERE status='pending'").all();
        const qcPathExists = qcDb.prepare(`SELECT 1 FROM qc_cache WHERE lower(path)=lower(?) AND ${QC_VISIBLE_PREDICATE} LIMIT 1`);
        for (const row of issueRows) {
            if (qcPathExists.get(row.path)) continue;
            const series = row.target_series || inferSeriesForFilePath(row.path) || '';
            if (series) counts.set(series, (counts.get(series) || 0) + 1);
        }
    }
    return Object.fromEntries([...counts.entries()]);
}

function getIssueSeriesFilters() {
    const rows = db.prepare("SELECT id, path, target_series FROM file_issues WHERE status='pending'").all();
    const counts = new Map();
    const update = db.prepare('UPDATE file_issues SET target_series=? WHERE id=? AND target_series=\'\'');
    for (const row of rows) {
        let series = row.target_series || inferSeriesForFilePath(row.path) || '';
        if (!row.target_series && series) update.run(series, row.id);
        const key = series || '';
        counts.set(key, (counts.get(key) || 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true, sensitivity: 'base' }))
        .map(([name, count]) => ({ name, count }));
}

function getQcSeriesFilters() {
    const { destRoot } = getRoots();
    if (!destRoot) return [];

    return qcDb.prepare(`SELECT pk_path_series(path, ?) AS name, COUNT(*) AS count
        FROM qc_cache WHERE ${QC_VISIBLE_PREDICATE}
        GROUP BY name HAVING name <> '' ORDER BY pk_natural_key(name)`).all(destRoot);
}

function getQcFacets({ series = '', issue = '' } = {}) {
    const { destRoot } = getRoots();
    if (!destRoot) return {series:[],kinds:[]};
    const currentIssue = String(issue || '').trim().slice(0,80);
    const currentSeries = String(series || '').trim().slice(0,200);
    const looseOnly = currentIssue === 'loose_chapter';
    const includeLoose = !currentIssue || looseOnly;
    const seriesCounts = new Map();
    if (!looseOnly) {
        const conditions = [QC_VISIBLE_PREDICATE];
        const seriesArgs = [destRoot];
        if (/^[a-z][a-z0-9_]{0,79}$/.test(currentIssue)) {
            conditions.push(qcIssueIsVisibleSql('issue.value=?'));
            seriesArgs.push(currentIssue);
        }
        const rows = qcDb.prepare(`SELECT pk_path_series(qc_cache.path, ?) AS name,
            COUNT(*) AS count FROM qc_cache WHERE ${conditions.join(' AND ')}
            GROUP BY name HAVING name <> '' ORDER BY pk_natural_key(name)`).all(...seriesArgs);
        for (const row of rows) seriesCounts.set(row.name, Number(row.count || 0));
    }
    if (includeLoose) {

        for (const row of qcDb.prepare(`SELECT series AS name, COUNT(*) AS count
            FROM qc_loose_chapters WHERE scope='library' AND status='pending'
            GROUP BY series`).all()) {
            seriesCounts.set(row.name, (seriesCounts.get(row.name) || 0) + Number(row.count || 0));
        }
    }
    const seriesRows = [...seriesCounts.entries()].map(([name,count]) => ({name,count}));
    let kinds = [];
    if (!looseOnly) {
        const kindsWhere = [QC_VISIBLE_PREDICATE,
            `NOT EXISTS (SELECT 1 FROM qc_dismissed_issues di WHERE di.path=qc_cache.path
                AND di.issue=issue.value AND di.size=qc_cache.size AND di.mtime=qc_cache.mtime)`];
        const kindsArgs = [];
        if (currentSeries) {
            const prefix = path.join(destRoot,currentSeries) + path.sep;
            kindsWhere.push('substr(qc_cache.path,1,length(?)) = ? COLLATE NOCASE');
            kindsArgs.push(prefix,prefix);
        }
        kinds = qcDb.prepare(`SELECT issue.value AS kind, COUNT(*) AS count
            FROM qc_cache JOIN json_each(qc_cache.issues) AS issue
            WHERE ${kindsWhere.join(' AND ')} GROUP BY issue.value ORDER BY issue.value`).all(...kindsArgs);
    }
    if (includeLoose) {
        const where = ["scope='library'", "status='pending'"];
        const args = [];
        if (currentSeries) { where.push('series=? COLLATE NOCASE'); args.push(currentSeries); }
        const count = Number(qcDb.prepare(`SELECT COUNT(*) AS count FROM qc_loose_chapters WHERE ${where.join(' AND ')}`).get(...args)?.count || 0);
        if (count) kinds.push({kind:'loose_chapter', count});
    }
    return {series:seriesRows,kinds};
}

function buildSeriesProposal(targetSeries, chapter, targetDirectory, currentPath = '', { deferPresence = false } = {}) {
    if (!targetSeries || !chapter || !targetDirectory) return null;
    const destination = buildChapterDestination(targetDirectory, targetSeries, { ...chapter }, { persistSpecial: false });
    const proposedName = destination.fileName;
    const proposedPath = destination.path;
    return {
        proposedName, proposedPath,
        proposedExists: currentPath && samePath(currentPath, proposedPath) ? false : deferPresence ? null : getPathPresence(proposedPath),
        proposedIsCurrent: Boolean(currentPath && samePath(currentPath, proposedPath)),
        targetSeries, chapterLabel: chapter.label, chapterKey: chapter.key
    };
}

function getQueuedChapterForPath(fullPath, targetSeries = '') {
    const resolved = path.resolve(fullPath);
    const override = db.prepare('SELECT chapter_label, chapter_key FROM chapter_overrides WHERE path=?').get(resolved);
    const filename = portableBasename(resolved);
    const parsedFromFilename = parseSeriesChapter(filename, targetSeries);
    if (override) {
        const parsedOverride = parseSeriesChapterLabel(override.chapter_label, targetSeries);
        if (parsedOverride) return resolveChapterOverride(parsedFromFilename, parsedOverride, override, targetSeries);
    }
    return parsedFromFilename;
}

function getIssueProposal(issue, chapterInput = '', { deferPresence = false } = {}) {
    if (!issue?.path) return {
        targetSeries: '', chapterLabel: '', autoParsedChapter: false,
        proposedName: null, proposedPath: null, proposedExists: null, proposedIsCurrent: false,
        proposalMessage: 'No file path is available.'
    };
    const fullPath = path.resolve(issue.path);
    const { sourceRoot, destRoot } = getRoots();
    let targetSeries = '';
    let targetDirectory = '';
    if (destRoot && isWithin(destRoot, fullPath) && !samePath(destRoot, fullPath)) {
        targetSeries = seriesNameFromPath(fullPath, destRoot);
        targetDirectory = path.resolve(destRoot, targetSeries);
    } else if (sourceRoot && destRoot && isWithin(sourceRoot, fullPath) && !samePath(sourceRoot, fullPath)) {
        const mapping = findMappedTargetForSourceFile(fullPath);
        if (mapping) {
            targetSeries = mapping.target_series;
            targetDirectory = path.join(destRoot, targetSeries);
        }
    }

    const parsedFromFilename = getQueuedChapterForPath(fullPath, targetSeries);
    const parsedFromInput = String(chapterInput || '').trim() ? parseSeriesChapterLabel(chapterInput, targetSeries) : null;
    const parsed = (parsedFromInput && resolveChapterOverride(parsedFromFilename, parsedFromInput, {
        chapter_label: parsedFromInput.label, chapter_key: parsedFromInput.key
    }, targetSeries)) || parsedFromInput || parsedFromFilename;
    const base = {
        targetSeries,
        chapterLabel: parsed?.label || '',
        chapterKey: parsed?.key || '',
        autoParsedChapter: Boolean(parsedFromFilename),
        proposedName: null,
        proposedPath: null,
        proposedExists: null,
        proposedIsCurrent: false
    };

    if (!targetSeries || !targetDirectory) {
        return {
            ...base,
            proposalMessage: parsed
                ? `Recognized as ${parsed.label}, but no active series mapping identifies the destination. Map this source folder in Series Mapper first.`
                : 'No active series mapping identifies the destination. Map this source folder in Series Mapper first.'
        };
    }
    if (!parsed) {
        return {
            ...base,
            proposalMessage: 'A corrected chapter label is needed before a destination filename can be proposed.'
        };
    }
    return {
        ...base,
        ...(buildSeriesProposal(targetSeries, parsed, targetDirectory, fullPath, { deferPresence }) || {}),
        proposalMessage: ''
    };
}

function getConflictProposal(conflict, { deferPresence = false } = {}) {
    const { destRoot } = getRoots();
    if (!destRoot || !conflict?.target_series) {
        return { proposedName: null, proposedPath: null, proposedExists: null, proposedIsCurrent: false };
    }
    const targetDirectory = path.resolve(destRoot, conflict.target_series);
    if (!isWithin(destRoot, targetDirectory) || samePath(destRoot, targetDirectory)) {
        return { proposedName: null, proposedPath: null, proposedExists: null, proposedIsCurrent: false };
    }
    const currentChapter = conflict.source_path
        ? getQueuedChapterForPath(conflict.source_path, conflict.target_series)
        : null;
    const chapter = currentChapter || (conflict.chapter_label ? {
        label: conflict.chapter_label,
        key: conflict.chapter_key || ''
    } : null);
    if (!chapter) return { proposedName: null, proposedPath: null, proposedExists: null, proposedIsCurrent: false };
    const proposal = buildSeriesProposal(conflict.target_series, chapter, targetDirectory, conflict.source_path, { deferPresence });
    if (!proposal) return { proposedName: null, proposedPath: null, proposedExists: null, proposedIsCurrent: false };
    return {
        ...proposal,
        chapterLabel: chapter.label,
        chapter_label: chapter.label,
        chapterKey: chapter.key,
        chapter_key: chapter.key,
        parserProposalUpdated: Boolean(currentChapter && currentChapter.label !== conflict.chapter_label)
    };
}

async function reconcileQueuedChapterItems() {
    if (queuedChapterReconcileComplete) return queuedChapterReconcileResult || { complete: true, skipped: true };
    if (queuedChapterReconcilePromise) return queuedChapterReconcilePromise;

    queuedChapterReconcilePromise = (async () => {
        const stats = {
            attentionChecked: 0, attentionRenamed: 0, attentionToConflicts: 0,
            downloadsRequeued: 0, conflictsUpdated: 0, conflictsRequeued: 0,
            conflictsRenamed: 0, deferred: 0, pipelineStarted: false
        };
        const { sourceRoot, destRoot } = getRoots();
        if (!sourceRoot || !destRoot) {
            stats.deferred++;
            return stats;
        }
        const sourceRootPresent = getPathPresence(sourceRoot) === true;
        const destRootPresent = getPathPresence(destRoot) === true;
        if (!sourceRootPresent && !destRootPresent) {
            stats.deferred++;
            return stats;
        }

        await yieldToPipeline();
        const now = () => new Date().toISOString();
        const updateIssue = db.prepare("UPDATE file_issues SET status=?, reason=?, updated_at=? WHERE id=? AND status='pending'");
        const upsertOverride = db.prepare(`INSERT INTO chapter_overrides (path, chapter_label, chapter_key, created_at)
            VALUES (?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET chapter_label=excluded.chapter_label,
            chapter_key=excluded.chapter_key, created_at=excluded.created_at`);

        const directoryChapterIndexes = new Map();
        async function getDirectoryChapterIndex(directory, series) {
            const key = pathKey(directory);
            if (directoryChapterIndexes.has(key)) return directoryChapterIndexes.get(key);
            const index = new Map();
            let entries = [];
            try { entries = await fs.readdir(directory, { withFileTypes: true }); }
            catch (error) { if (error.code !== 'ENOENT') throw error; }
            for (const entry of entries) {
                if (!entry.isFile() || path.extname(entry.name).toLowerCase() !== '.cbz') continue;
                const parsed = parseSeriesChapter(entry.name, series);
                if (!parsed) continue;
                const filePath = path.join(directory, entry.name);
                if (!index.has(parsed.key)) index.set(parsed.key, []);
                index.get(parsed.key).push(filePath);
            }
            directoryChapterIndexes.set(key, index);
            return index;
        }
        async function findIndexedCollision(directory, series, chapter, sourcePath) {
            const index = await getDirectoryChapterIndex(directory, series);
            return (index.get(chapter.key) || []).find(candidate => !samePath(candidate, sourcePath)) || null;
        }
        async function trackIndexedRename(directory, series, chapter, oldPath, newPath) {
            const index = await getDirectoryChapterIndex(directory, series);
            for (const [key, paths] of index.entries()) {
                const remaining = paths.filter(candidate => !samePath(candidate, oldPath));
                if (remaining.length) index.set(key, remaining);
                else index.delete(key);
            }
            if (!index.has(chapter.key)) index.set(chapter.key, []);
            index.get(chapter.key).push(path.resolve(newPath));
        }

        const attentionRows = db.prepare("SELECT * FROM file_issues WHERE status='pending' AND kind='unparsed_chapter' ORDER BY id").all();
        for (const issue of attentionRows) {

            if (stats.attentionChecked && stats.attentionChecked % 20 === 0) {
                await new Promise(resolve => setImmediate(resolve));
            }
            stats.attentionChecked++;
            const fullPath = path.resolve(issue.path);
            const presence = getPathPresence(fullPath);
            if (presence === null) { stats.deferred++; continue; }
            if (presence === false) {
                updateIssue.run('missing', 'The file is no longer present at this path. No file was deleted by PanelKeeper.', now(), issue.id);
                continue;
            }

            const inLibrary = isWithin(destRoot, fullPath) && !samePath(destRoot, fullPath);
            const inDownloads = isWithin(sourceRoot, fullPath) && !samePath(sourceRoot, fullPath);
            if (!inLibrary && !inDownloads) { stats.deferred++; continue; }
            const mapping = inDownloads ? findMappedTargetForSourceFile(fullPath) : null;
            const targetSeries = inLibrary ? seriesNameFromPath(fullPath, destRoot) : mapping?.target_series || '';
            const chapter = getQueuedChapterForPath(fullPath, targetSeries);
            if (!chapter) continue;

            if (inDownloads) {
                if (!mapping) {
                    db.prepare('UPDATE file_issues SET reason=?, updated_at=? WHERE id=? AND status=\'pending\'')
                        .run(`The updated parser recognizes ${chapter.label}, but this download path has no active series mapping yet. Map its source folder to resume automatic processing.`, now(), issue.id);
                    continue;
                }
                upsertOverride.run(fullPath, chapter.label, chapter.key, now());
                db.prepare('UPDATE file_issues SET reason=?, updated_at=? WHERE id=? AND status=\'pending\'')
                    .run(`Updated chapter parser recognized ${chapter.label}. The file has been queued for the normal automatic pipeline.`, now(), issue.id);
                stats.downloadsRequeued++;
                continue;
            }

            if (!targetSeries) continue;
            const targetDirectory = path.dirname(fullPath);
            const proposedPath = path.join(targetDirectory, `${targetSeries} - ${chapter.label}.cbz`);
            await yieldToPipeline();
            beginQcMutation();
            try {
                const collision = await findIndexedCollision(targetDirectory, targetSeries, chapter, fullPath);
                if (collision) {
                    const conflictId = savePendingConflict(fullPath, collision, targetSeries, chapter,
                        `Re-evaluated from an older Attention item using parser version ${QC_ANALYSIS_VERSION}. The chapter is now recognized as ${chapter.label}; both files were preserved for the normal comparison workflow.`);
                    updateIssue.run('transferred', `Transferred to Chapter Conflicts #${conflictId}. Updated parser recognized ${chapter.label}; no manga files were changed.`, now(), issue.id);
                    qcDb.prepare('DELETE FROM qc_cache WHERE path=?').run(fullPath);
                    stats.attentionToConflicts++;
                    continue;
                }
                if (!samePath(fullPath, proposedPath)) {
                    await fs.move(fullPath, proposedPath, { overwrite: false });
                    await trackIndexedRename(targetDirectory, targetSeries, chapter, fullPath, proposedPath);
                    db.prepare('UPDATE chapter_overrides SET path=? WHERE path=?').run(path.resolve(proposedPath), fullPath);
                    updateMovedChapterCoverReferences(fullPath, proposedPath);
                    db.prepare('DELETE FROM processed_files WHERE path=?').run(fullPath);
                    qcDb.prepare('DELETE FROM qc_cache WHERE path IN (?, ?)').run(fullPath, path.resolve(proposedPath));
                    updateIssue.run('fixed', `Re-evaluated and renamed to ${path.basename(proposedPath)} using the updated chapter parser.`, now(), issue.id);
                    await applyCoverRuleToFile(proposedPath, targetSeries).catch(error => log(`[COVER APPLY WARN] ${path.basename(proposedPath)}: ${error.message}`, 'WARN'));
                    stats.attentionRenamed++;
                } else {
                    clearQcIssueFlag(fullPath, 'bad_name');
                    clearQcIssueFlag(fullPath, 'unparsed_chapter');
                    updateIssue.run('fixed', `Re-evaluated successfully. The existing filename already matches ${chapter.label}.`, now(), issue.id);
                }
            } catch (error) {
                db.prepare('UPDATE file_issues SET reason=?, updated_at=? WHERE id=? AND status=\'pending\'')
                    .run(`Updated parser recognized ${chapter.label}, but automatic repair failed safely: ${error.message}`, now(), issue.id);
                stats.deferred++;
            } finally {
                endQcMutation();
            }
        }

        const conflictRows = db.prepare("SELECT * FROM pending_conflicts WHERE status='pending' ORDER BY id").all();
        let conflictChecks = 0;
        for (const conflict of conflictRows) {
            if (++conflictChecks % 20 === 0) await new Promise(resolve => setImmediate(resolve));
            const sourcePath = path.resolve(conflict.source_path);
            const presence = getPathPresence(sourcePath);
            if (presence === null) { stats.deferred++; continue; }
            if (presence === false) continue;

            const inLibrary = isWithin(destRoot, sourcePath) && !samePath(destRoot, sourcePath);
            const inDownloads = isWithin(sourceRoot, sourcePath) && !samePath(sourceRoot, sourcePath);
            if (!inLibrary && !inDownloads) { stats.deferred++; continue; }
            const mapping = inDownloads ? findMappedTargetForSourceFile(sourcePath) : null;
            const targetSeries = inLibrary ? (seriesNameFromPath(sourcePath, destRoot) || conflict.target_series) : (mapping?.target_series || conflict.target_series);
            if (!targetSeries) { stats.deferred++; continue; }
            const chapter = getQueuedChapterForPath(sourcePath, targetSeries);
            if (!chapter) continue;
            const targetDirectory = path.resolve(destRoot, targetSeries);
            if (!isWithin(destRoot, targetDirectory) || samePath(destRoot, targetDirectory)) continue;
            if (getPathPresence(destRoot) !== true) { stats.deferred++; continue; }

            await yieldToPipeline();
            beginQcMutation();
            try {
                const collision = await findIndexedCollision(targetDirectory, targetSeries, chapter, sourcePath);
                if (collision) {
                    const sourceStats = await fs.stat(sourcePath).catch(() => null);
                    const destinationStats = await fs.stat(collision).catch(() => null);
                    const changed = conflict.chapter_key !== chapter.key || conflict.chapter_label !== chapter.label || !samePath(conflict.destination_path, collision) || conflict.target_series !== targetSeries;
                    if (changed) {
                        db.prepare(`UPDATE pending_conflicts SET target_series=?, chapter_key=?, chapter_label=?, destination_path=?,
                            source_size=?, destination_size=?, decision_reason=?, updated_at=? WHERE id=? AND status='pending'`)
                            .run(targetSeries, chapter.key, chapter.label, path.resolve(collision), sourceStats?.size || 0,
                                destinationStats?.size || 0,
                                `Re-evaluated from an existing Conflict using parser version ${QC_ANALYSIS_VERSION}. Current chapter identity: ${chapter.label}. Existing and incoming files remain unchanged pending your normal decision.`,
                                now(), conflict.id);
                        stats.conflictsUpdated++;
                    }
                    clearQcIssueFlag(sourcePath, 'bad_name');
                    clearQcIssueFlag(sourcePath, 'unparsed_chapter');
                    continue;
                }

                if (inDownloads && mapping) {
                    upsertOverride.run(sourcePath, chapter.label, chapter.key, now());
                    db.prepare("UPDATE pending_conflicts SET status='resolved', resolution='requeued_after_parser_update', updated_at=? WHERE id=? AND status='pending'")
                        .run(now(), conflict.id);
                    qcDb.prepare('DELETE FROM qc_cache WHERE path=?').run(sourcePath);
                    stats.conflictsRequeued++;
                    stats.downloadsRequeued++;
                    continue;
                }

                if (inLibrary) {
                    const proposedPath = path.join(targetDirectory, `${targetSeries} - ${chapter.label}.cbz`);
                    if (!samePath(sourcePath, proposedPath)) {
                        await fs.move(sourcePath, proposedPath, { overwrite: false });
                        await trackIndexedRename(targetDirectory, targetSeries, chapter, sourcePath, proposedPath);
                        db.prepare("UPDATE pending_conflicts SET status='resolved', resolution='renamed_after_parser_update', updated_at=? WHERE id=? AND status='pending'")
                            .run(now(), conflict.id);
                        db.prepare('DELETE FROM chapter_overrides WHERE path=?').run(sourcePath);
                        db.prepare('DELETE FROM processed_files WHERE path=?').run(sourcePath);
                        updateMovedChapterCoverReferences(sourcePath, proposedPath);
                        qcDb.prepare('DELETE FROM qc_cache WHERE path IN (?, ?)').run(sourcePath, path.resolve(proposedPath));
                        resolveFileIssue(sourcePath);
                        await applyCoverRuleToFile(proposedPath, targetSeries).catch(error => log(`[COVER APPLY WARN] ${path.basename(proposedPath)}: ${error.message}`, 'WARN'));
                        stats.conflictsRenamed++;
                    } else {
                        db.prepare("UPDATE pending_conflicts SET status='resolved', resolution='parser_revalidated', updated_at=? WHERE id=? AND status='pending'")
                            .run(now(), conflict.id);
                        resolveFileIssue(sourcePath);
                    }
                } else {

                    stats.deferred++;
                }
            } catch (error) {
                log(`[QUEUE RECHECK] Could not safely re-evaluate conflict #${conflict.id}: ${error.message}`, 'WARN');
                stats.deferred++;
            } finally {
                endQcMutation();
            }
        }

        reconcileMissingConflicts(10000);
        queuedChapterReconcileResult = stats;

        queuedChapterReconcileComplete = stats.deferred === 0;
        if (stats.downloadsRequeued && !pipelinePromise) {
            stats.pipelineStarted = true;
            runPipeline().catch(error => log(`[QUEUE RECHECK] Requeued files could not be processed: ${error.message}`, 'ERROR'));
        }
        if (Object.values(stats).some(value => typeof value === 'number' && value > 0)) {
            log(`[QUEUE RECHECK] Attention ${stats.attentionRenamed} renamed, ${stats.attentionToConflicts} moved to Conflicts, ${stats.downloadsRequeued} downloads requeued; Conflicts ${stats.conflictsUpdated} refreshed, ${stats.conflictsRequeued} requeued, ${stats.conflictsRenamed} renamed.`, 'INFO');
        }
        return stats;
    })().finally(() => { queuedChapterReconcilePromise = null; });
    return queuedChapterReconcilePromise;
}

function previewIssueProposal(issueId, chapterInput = '') {
    const issue = db.prepare("SELECT * FROM file_issues WHERE id=? AND status='pending'").get(Number(issueId));
    if (!issue) throw new Error('Pending Attention item not found.');
    return getIssueProposal(issue, chapterInput);
}

function resolveIssueArchive(issueId) {
    const issue = db.prepare("SELECT * FROM file_issues WHERE id=? AND status='pending'").get(Number(issueId));
    if (!issue) throw new Error('Pending Attention item not found.');
    const fullPath = path.resolve(issue.path);
    const { sourceRoot, destRoot } = getRoots();
    const allowed = [sourceRoot, destRoot].filter(Boolean).some(root => isWithin(root, fullPath) && !samePath(root, fullPath));
    if (!allowed || path.extname(fullPath).toLowerCase() !== '.cbz') throw new Error('This Attention archive is outside the configured CBZ locations.');
    const presence = getPathPresence(fullPath);
    if (presence !== true) throw new Error(presence === null ? 'The archive path is unavailable or cannot be verified.' : 'The archive is no longer present on disk.');
    return { issue, fullPath };
}

function resolveRecoveryArchive(recoveryId) {
    const item = db.prepare("SELECT * FROM recovery_items WHERE id=? AND status='available'").get(Number(recoveryId));
    if (!item) throw new Error('Recovery item not found or no longer available.');
    const { destRoot } = getRoots();
    const recoveryRoot = destRoot ? path.join(destRoot, '.panelkeeper-recovery') : '';
    const fullPath = path.resolve(item.backup_path);
    if (!recoveryRoot || !isWithin(recoveryRoot, fullPath) || path.extname(fullPath).toLowerCase() !== '.cbz') {
        throw new Error('Recovery archive failed the storage safety check.');
    }
    const presence = getPathPresence(fullPath);
    if (presence !== true) throw new Error(presence === null ? 'Recovery storage is unavailable or cannot be verified.' : 'The Recovery archive is missing from disk.');
    return { item, fullPath };
}

async function getArchivePageList(filePath, series = '') {
    const directory = await zip.readZipDirectory(filePath);
    const pages = zip.imageEntries(directory, { includeManaged: true, includeUnsupported: true }).map((entry, index) => ({
        index,
        entryIndex: entry.index,
        name: zip.displayImageName(entry.name),
        size: entry.uncompressedSize,
        managedCover: zip.isManagedFirstImage(entry.name),
        extension: path.extname(entry.name).toLowerCase(),
        unsupportedFormat: !isSupportedPageExtension(path.extname(entry.name)),
        previewable: ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif', '.bmp', '.svg', '.ico', '.jxl'].includes(path.extname(entry.name).toLowerCase())
    }));
    return {
        fileName: path.basename(filePath),
        filePath,
        series,
        archiveSize: directory.fileSize,
        pages,
        pageCount: pages.length,
        editablePageCount: pages.filter(page => !page.managedCover).length
    };
}

async function getIssueArchivePages(issueId) {
    const { issue, fullPath } = resolveIssueArchive(issueId);
    const pageList = await getArchivePageList(fullPath, issue.target_series || inferSeriesForFilePath(fullPath) || '');
    return { ...pageList, issueKind: issue.kind, issueReason: issue.reason || '' };
}

async function buildArchivePageFindings(fullPath, issueKind = '') {
    const directory = await zip.readZipDirectory(fullPath);
    const pages = zip.imageEntries(directory, { includeManaged: true, includeUnsupported: true });
    const entryByName = new Map(pages.map(page => [page.name, page.index]));
    const pageNumberByIndex = new Map(pages.map((page, position) => [page.index, position + 1]));
    const inspection = await inspectPageQualityForPath(fullPath, { directory });

    const allowVisualReview = true;
    const removable = new Set([
        ...inspection.removable,

        ...inspection.blanks.filter(item => item.verified === true).map(item => item.index),
        ...(inspection.blacklisted || []).filter(item => item.verified === true ||
            (allowVisualReview && item.matchType === 'visual' && item.verified === false)).map(item => item.index)
    ]);
    const findings = [];
    const add = (items, type, label, makeDetail) => {
        for (const item of items) {
            const entryIndex = Number(item.index);
            findings.push({
                entryIndex: Number.isInteger(entryIndex) ? entryIndex : -1,
                name: item.name || '', type, label,
                detail: String(makeDetail(item) || ''),
                pageNumber: pageNumberByIndex.get(entryIndex) || null,
                relatedEntryIndex: type === 'duplicate' ? (Number.isInteger(item.duplicateOfIndex) ? item.duplicateOfIndex : (entryByName.get(item.duplicateOf) ?? null)) : null,
                relatedPageNumber: type === 'duplicate' ? (pageNumberByIndex.get(item.duplicateOfIndex) || item.duplicateOfPage || null) : null,
                removable: removable.has(entryIndex),
                reviewRequired: type === 'unverified' ||
                    (type === 'blacklisted' && item.matchType === 'visual' && item.verified === false) ||
                    (type === 'blank' && (item.verified !== true || item.automaticSafe !== true))
            });
        }
    };
    add(inspection.broken, 'broken', 'Broken page', item => item.reason || 'Page could not be decoded.');
    add(inspection.unverified, 'unverified', 'Not verified · Reviewable', item =>
        `${item.reason || 'Page could not be fully inspected.'} Review in Attention; not eligible for automatic removal.`);
    add(inspection.duplicates, 'duplicate', 'Duplicate page', item =>
        `${item.matchType === 'visual' ? 'Visually matching' : 'Exact copy of'} page ${pageNumberByIndex.get(item.duplicateOfIndex) || item.duplicateOfPage || '?'} (${path.posix.basename(item.duplicateOf || 'unknown')})${item.adjacent ? ' · consecutive' : ' · nonconsecutive'}${item.matchType === 'visual' ? ' · review before removal' : ''}.`);

    for (const item of inspection.blanks) {
        if (item.verified !== true) {
            add([item], 'blank', 'Possible blank · Reviewable', () =>
                'Blank classification is not verified. Inspect this page in Attention; it cannot be automatically removed.');
            continue;
        }
        const tone = item.tone === 'white' ? 'White' : item.tone === 'transparent' ? 'Transparent'
            : item.tone === 'black' ? 'Solid-black' : 'Other solid-color';
        const reviewRequired = item.automaticSafe !== true;
        const label = `Verified ${tone.toLowerCase()} blank${reviewRequired ? ' · review required' : ''}`;
        add([item], 'blank', label, () => `${tone} uniform page.${reviewRequired
            ? ' Requires Blank Process without review for automatic removal.'
            : ' Eligible for blank cleanup at any chapter-page position when enabled.'}`);
    }

    add(inspection.blacklisted || [], 'blacklisted', 'Blacklisted image', item => item.verified === false
        ? item.referenceType==='crop-section'
            ? `Possible visual blacklist match to removed crop section #${item.cropBlacklistId} · follows the normal visual blacklist review/no-review settings.`
            : `Possible visual match to Studio blacklist #${item.blacklistId} · manual selection requires confirmation.`
        : `Exact SHA-256 match to Studio blacklist #${item.blacklistId}.`);
    add(inspection.unsupported, 'unsupported', 'Unsupported format', item => item.reason || 'This image format is not inspected.');
    const relatedSourceEntries = [...new Set(inspection.duplicates.map(item => item.duplicateOfIndex))].filter(Number.isInteger);
    const inspectionKind = inspection.unsupported?.length || pageQuality.issueKinds(inspection).length
        ? pageQualityAttentionKind(inspection) : '';
    return { issueKind, inspectionKind, inspectionSummary:inspection.summary || '',
        relatedSourceEntries, summary: inspection.summary || 'No image page findings were identified.',
        safelyRemovableCount: removable.size, safeToRemove: Boolean(inspection.safe && removable.size),
        inspectedPageCount: inspection.total, findings };
}

const attentionPageIssueKinds = new Set(['broken_image_page', 'unverified_image_pages',
    'duplicate_image_pages', 'blank_image_pages', 'blacklisted_image_pages', 'crop_blacklist_suggestion',
    'unsupported_image_format', 'empty_image_chapter']);
async function getIssueArchivePageFindings(issueId) {
    const { issue, fullPath } = resolveIssueArchive(issueId);
    return buildArchivePageFindings(fullPath, issue.kind);
}

async function refreshIssueArchivePageFindings(issueId) {
    const { issue, fullPath } = resolveIssueArchive(issueId);
    const found = await buildArchivePageFindings(fullPath, issue.kind);
    if (!attentionPageIssueKinds.has(issue.kind)) return found;
    if (!found.inspectionKind) return {...found, issueReason:issue.reason || ''};
    const currentKind = found.inspectionKind;
    const currentReason = String(found.inspectionSummary || '').slice(0,2000);
    if (issue.kind !== currentKind || issue.reason !== currentReason) {
        recordFileIssue(fullPath,currentKind,currentReason,await fs.stat(fullPath));
        qcDb.prepare('DELETE FROM qc_cache WHERE path=?').run(fullPath);
    }
    return {...found, issueKind:currentKind, issueReason:currentReason,
        reclassified:issue.kind !== currentKind};
}

function getQcInspectionTarget(candidate, size = null, mtime = null) {
    const fullPath = resolveLibraryArchivePath(candidate);
    const row = qcDb.prepare('SELECT size, mtime, issues, reason FROM qc_cache WHERE path=?').get(fullPath);
    if (!row) throw new Error('No QC cache entry exists for this CBZ. Refresh QC results.');
    if (size !== null && (Number(row.size) !== Number(size) || Number(row.mtime) !== Number(mtime)))
        throw new Error('QC findings changed. Refresh QC results before rechecking.');
    return { fullPath, row };
}
async function getQcArchivePageFindings(candidate) {
    const { fullPath } = getQcInspectionTarget(candidate);
    return buildArchivePageFindings(fullPath, 'qc');
}
async function recheckQcImageFindings(candidate, expectedSize, expectedMtime) {
    if (activeQcJob?.status === 'running') {
        const error = new Error('Full QC is running. Recheck this file after it finishes.');
        error.code = 'QC_SCAN_ACTIVE';
        error.status = 409;
        throw error;
    }
    const { fullPath, row } = getQcInspectionTarget(candidate, expectedSize, expectedMtime);
    const stat = await fs.stat(fullPath);
    if (stat.size !== Number(row.size) || Math.floor(stat.mtimeMs) !== Number(row.mtime))
        throw new Error('The CBZ changed since the last scan. Refresh Full QC results to update other findings too.');
    const directory = await zip.readZipDirectory(fullPath);
    const quality = await inspectPageQualityForPath(fullPath, { directory });
    const pageKinds = new Set(['broken_image_page', 'unverified_image_pages', 'duplicate_image_pages', 'blank_image_pages', 'blacklisted_image_pages', 'unsupported_image_format']);
    let previous = [];
    try { previous = JSON.parse(row.issues || '[]'); } catch (_) {}
    const current = [...new Set([...previous.filter(issue => !pageKinds.has(issue)), ...pageQuality.issueKinds(quality),
        ...(quality.unsupported?.length ? ['unsupported_image_format'] : [])])];

    const nonImageReason = String(row.reason || '').split('Image findings:')[0].trim();
    const reason = [nonImageReason, quality.summary].filter(Boolean).join(' ');
    const segmented = require('./utils/qc-segmented-cache');
    const snapshot = segmented.capture(quality);
    const revision = currentBlacklistRevision();
    const result = qcDb.transaction(() => {
        const changed = qcDb.prepare(`UPDATE qc_cache SET issues=?, reason=?, has_issues=?, scanned_at=?, parser_version=?,
            page_hash_bloom=?, blacklist_revision=?, core_issues=?, core_reason=?
            WHERE path=? AND size=? AND mtime=?`).run(JSON.stringify(current), reason, current.length ? 1 : 0,
            new Date().toISOString(), QC_ANALYSIS_VERSION, quality.blacklistBloom || null, revision,
            JSON.stringify(segmented.coreIssues(previous)),nonImageReason,
            fullPath, Number(row.size), Number(row.mtime));
        if (!changed.changes) throw new Error('The QC cache changed during inspection. Refresh the results.');
        if (snapshot) {
            qcDb.prepare(`INSERT INTO qc_page_analysis(path,size,mtime,analysis_version,payload,analyzed_at)
                VALUES(?,?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET
                size=excluded.size,mtime=excluded.mtime,analysis_version=excluded.analysis_version,
                payload=excluded.payload,analyzed_at=excluded.analyzed_at`).run(
                    fullPath,Number(row.size),Number(row.mtime),QC_ANALYSIS_VERSION,snapshot,new Date().toISOString());
            qcDb.prepare(`INSERT INTO qc_blacklist_matches(path,size,mtime,revision,matches,checked_at)
                VALUES(?,?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET
                size=excluded.size,mtime=excluded.mtime,revision=excluded.revision,
                matches=excluded.matches,checked_at=excluded.checked_at`).run(
                    fullPath,Number(row.size),Number(row.mtime),revision,
                    JSON.stringify(quality.blacklisted || []),new Date().toISOString());
        } else {
            qcDb.prepare('DELETE FROM qc_page_analysis WHERE path=?').run(fullPath);
            qcDb.prepare('DELETE FROM qc_blacklist_matches WHERE path=?').run(fullPath);
        }
        return changed;
    })();
    recordHistory({category:'image',action:'image_findings_rechecked',origin:'manual',
        filePath:fullPath,series:seriesNameFromPath(fullPath,getRoots().destRoot),
        summary:`QC page recheck: ${quality.whitelisted.length} whitelisted (${quality.whitelisted.filter(item=>item.matchType==='visual').length} visual), ${quality.broken.length} broken, ${quality.unverified.length} unverified, ${quality.blacklisted.length} blacklisted, ${quality.duplicates.length} duplicates, ${quality.blanks.length} blank, ${quality.unsupported.length} unsupported. No CBZ changed.`,
        details:{broken:quality.broken.length,unverified:quality.unverified.length,
            blacklisted:quality.blacklisted.length,whitelisted:quality.whitelisted.length,
            duplicates:quality.duplicates.length,blanks:quality.blanks.length,unsupported:quality.unsupported.length}});
    return { success:true, issues:current, summary:quality.summary, blacklisted:quality.blacklisted?.length || 0,
        whitelisted:quality.whitelisted?.length||0, visualWhitelisted:quality.whitelisted?.filter(item=>item.matchType==='visual').length||0,
        visualBlacklistSuggestions:quality.blacklisted?.filter(item=>item.verified===false).length||0,
        duplicates:quality.duplicates.length, blanks:quality.blanks.length, broken:quality.broken.length, unverified:quality.unverified.length, unsupported:quality.unsupported.length };
}

let qcBulkPageRecheckJob = null;
function qcBulkPageRecheckStatus() {
    if (!qcBulkPageRecheckJob) return null;
    return { ...qcBulkPageRecheckJob,
        errors: [...qcBulkPageRecheckJob.errors],
        progress: { ...qcBulkPageRecheckJob.progress } };
}
function startQcBulkPageRecheck(items) {
    if (!Array.isArray(items) || !items.length || items.length > 250)
        throw new Error('Select 1–250 QC results from the current page.');
    if (qcBulkPageRecheckJob?.status === 'running')
        throw new Error('A selected-page QC recheck is already running.');
    if (activeQcJob?.status === 'running') {
        const error = new Error('Full QC is running. Wait until it finishes before rechecking pages.');
        error.code = 'QC_SCAN_ACTIVE';
        error.status = 409;
        throw error;
    }
    const seen = new Set();
    const selected = items.map(item => ({
        path: String(item?.path || ''), size: Number(item?.size), mtime: Number(item?.mtime)
    })).filter(item => {
        if (!item.path || seen.has(item.path)) return false;
        seen.add(item.path);return true;
    });
    if (!selected.length) throw new Error('No unique QC results were selected.');
    const job = { id:`${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
        status:'running', startedAt:new Date().toISOString(), finishedAt:null,
        progress:{done:0,total:selected.length,updated:0,failed:0,whitelisted:0,visualWhitelisted:0,visualBlacklistSuggestions:0}, errors:[] };
    qcBulkPageRecheckJob = job;
    setImmediate(async () => {
        for (const item of selected) {
            try {
                const outcome=await recheckQcImageFindings(item.path,item.size,item.mtime);
                job.progress.updated++;
                job.progress.whitelisted+=outcome.whitelisted||0;
                job.progress.visualWhitelisted+=outcome.visualWhitelisted||0;
                job.progress.visualBlacklistSuggestions+=outcome.visualBlacklistSuggestions||0;
            } catch (error) {
                job.progress.failed++;
                if (job.errors.length < 8) job.errors.push(`${path.basename(item.path)}: ${error.message}`);
            } finally {
                job.progress.done++;
            }

            await new Promise(resolve=>setImmediate(resolve));
        }
        job.status = job.progress.failed ? 'completed_with_errors' : 'completed';
        job.finishedAt = new Date().toISOString();
        log(`[QC RECHECK] Selected-page batch finished: ${job.progress.updated} updated, ${job.progress.failed} skipped/failed.`);
    });
    return qcBulkPageRecheckStatus();
}

async function getRecoveryArchivePages(recoveryId) {
    const { item, fullPath } = resolveRecoveryArchive(recoveryId);
    return getArchivePageList(fullPath, item.series || '');
}

function resolveLibraryArchivePath(candidatePath) {
    const { destRoot } = getRoots();
    if (!destRoot) throw new Error('The manga library destination is not configured.');
    const rawPath = String(candidatePath || '').trim();
    if (!rawPath || rawPath.length > 32768) throw new Error('A valid library CBZ path is required.');
    const fullPath = path.resolve(rawPath);
    if (path.extname(fullPath).toLowerCase() !== '.cbz' || !isWithin(destRoot, fullPath) || samePath(destRoot, fullPath) ||
        path.relative(destRoot,fullPath).split(/[\\/]+/).some(part => part.toLowerCase().startsWith('.panelkeeper-'))) {
        throw new Error('The selected archive is outside the configured manga library.');
    }
    const presence = getPathPresence(fullPath);
    if (presence !== true) throw new Error(presence === null ? 'The library path is unavailable or cannot be verified.' : 'The selected chapter is no longer present in the library.');
    let stat;
    try {
        stat = fs.statSync(fullPath);

        const realRoot = fs.realpathSync(destRoot);
        const realFile = fs.realpathSync(fullPath);
        if (!isWithin(realRoot, realFile) || samePath(realRoot, realFile)) {
            throw new Error('The selected CBZ resolves outside the configured manga library.');
        }
    } catch (error) {
        if (String(error.message || '').includes('resolves outside')) throw error;
        throw new Error(`Could not access the selected chapter: ${error.message}`);
    }
    if (!stat.isFile()) throw new Error('The selected library path is not a regular file.');
    return fullPath;
}

async function getLibraryArchivePages(candidatePath, series = '') {
    const fullPath = resolveLibraryArchivePath(candidatePath);
    return getArchivePageList(fullPath, series || seriesNameFromPath(fullPath, getRoots().destRoot) || '');
}

async function getLibraryArchivePage(candidatePath, index) {
    const fullPath = resolveLibraryArchivePath(candidatePath);
    return getArchivePage(fullPath, index);
}

async function getArchivePage(filePath, entryIndex) {
    const directory = await zip.readZipDirectory(filePath);
    const targetIndex = Number(entryIndex);
    const page = zip.imageEntries(directory, { includeManaged: true, includeUnsupported: true }).find(entry => entry.index === targetIndex);
    if (!page) throw new Error('Page not found. Refresh the page list and try again.');
    return { archivePath: filePath, entry: page };
}

async function getIssueArchivePage(issueId, index) {
    const { fullPath } = resolveIssueArchive(issueId);
    return getArchivePage(fullPath, index);
}

async function getRecoveryArchivePage(recoveryId, index) {
    const { fullPath } = resolveRecoveryArchive(recoveryId);
    return getArchivePage(fullPath, index);
}

async function updateEditedArchiveStats(filePath, issue = null, recoveryItem = null, librarySeries = '') {
    const stats = await fs.stat(filePath);
    const now = new Date().toISOString();
    if (issue) {
        db.prepare('UPDATE file_issues SET size=?, mtime=?, updated_at=? WHERE id=?').run(stats.size, Math.floor(stats.mtimeMs), now, issue.id);
    }
    if (issue || librarySeries) {
        qcDb.prepare('DELETE FROM qc_cache WHERE path=?').run(path.resolve(filePath));
        db.prepare('DELETE FROM processed_files WHERE path=?').run(path.resolve(filePath));
        const { destRoot } = getRoots();
        if (destRoot && isWithin(destRoot, filePath) && !samePath(destRoot, filePath)) {
            const series = librarySeries || issue?.target_series || seriesNameFromPath(filePath, destRoot);
            await scanLibrarySeriesDirectory(series).catch(error => log(`[PAGE EDIT] Library inventory refresh failed for ${series}: ${error.message}`, 'WARN'));
        }
    }
    if (recoveryItem) db.prepare('UPDATE recovery_items SET size=? WHERE id=?').run(stats.size, recoveryItem.id);
    return stats;
}

function resolveArchiveEditorTarget(kind, id) {
    if (kind === 'issue') return resolveIssueArchive(id);
    if (kind === 'recovery') return resolveRecoveryArchive(id);
    if (kind === 'library') {
        const fullPath = resolveLibraryArchivePath(id);
        return { fullPath, librarySeries: seriesNameFromPath(fullPath, getRoots().destRoot) || '' };
    }
    throw new Error('Unsupported archive editor target.');
}

const recentPageEditSessions = new Map();
function validPageEditSession(value) {
    const token = String(value || '');
    return /^[a-z0-9-]{20,96}$/i.test(token) ? token : '';
}
async function pageEditSnapshot(filePath, series, sessionToken) {
    const token = validPageEditSession(sessionToken);
    if (!token) return createRecoverySnapshotForPath(filePath, series);
    const now = Date.now();
    for (const [key, item] of recentPageEditSessions) {
        if (now - item.touched > 30 * 60000) recentPageEditSessions.delete(key);
    }
    const key = `${pathKey(filePath)}|${token}`;
    const previous = recentPageEditSessions.get(key);
    const stat = await fs.stat(filePath);
    if (previous && previous.size === stat.size && previous.mtimeMs === stat.mtimeMs
        && previous.ctimeMs === stat.ctimeMs && previous.ino === stat.ino
        && await fs.pathExists(previous.backupPath)) {
        previous.touched = now;
        return { id: previous.id, backupPath: previous.backupPath, reused: true };
    }
    const snapshot = await createRecoverySnapshotForPath(filePath, series);
    recentPageEditSessions.set(key, { id: snapshot.id, backupPath: snapshot.backupPath,
        size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino, touched: now });
    return snapshot;
}
async function markEditedPageSession(filePath, sessionToken) {
    const token = validPageEditSession(sessionToken);
    if (!token) return;
    const item = recentPageEditSessions.get(`${pathKey(filePath)}|${token}`);
    if (item) {
        const stat = await fs.stat(filePath);
        item.size = stat.size;
        item.mtimeMs = stat.mtimeMs;
        item.ctimeMs = stat.ctimeMs;
        item.ino = stat.ino;
        item.touched = Date.now();
    }
}
async function deleteArchivePage(kind, id, entryIndex, editSession = '') {
    if (kind === 'recovery') throw new Error('Recovery archives are read-only. Restore the CBZ before editing pages.');
    const resolved = resolveArchiveEditorTarget(kind, id);
    const filePath = resolved.fullPath;
    if (activeJxlConversions.has(pathKey(filePath))) throw new Error('This CBZ is currently being converted. Try again after the conversion finishes.');
    await yieldToPipeline();
    beginQcMutation();
    try {
        const directory = await zip.readZipDirectory(filePath);
        const target = directory.entries.find(entry => entry.index === Number(entryIndex));
        const currentPages = zip.imageEntries(directory, { includeManaged: true, includeUnsupported: true });
        if (!target || !currentPages.some(entry => entry.index === target.index)) throw new Error('The selected page no longer exists. Refresh the viewer.');
        if (zip.isManagedFirstImage(target.name)) throw new Error('This is a PanelKeeper-managed chapter cover. Change it in Chapter Covers instead of deleting it here.');
        const editablePageCount = currentPages.filter(entry => !zip.isManagedFirstImage(entry.name)).length;
        if (editablePageCount <= 1) throw new Error('The last chapter page cannot be deleted. A CBZ must retain at least one chapter image.');
        const snapshot = kind === 'library' || kind === 'issue'
            ? await pageEditSnapshot(filePath, resolved.librarySeries || resolved.issue?.target_series || 'Unsorted', editSession)
            : null;
        const removed = await zip.deleteEntryInPlace(filePath, target.index);
        await updateEditedArchiveStats(filePath, resolved.issue || null, resolved.item || null, resolved.librarySeries || '');
        await markEditedPageSession(filePath, editSession);
        const locationLabel = kind === 'recovery' ? 'Recovery copy' : kind === 'library' ? 'library chapter' : 'Attention file';
        log(`[PAGE EDIT] Deleted page "${zip.displayImageName(removed.name)}" from ${path.basename(filePath)} (${locationLabel})${snapshot ? `; pre-edit copy saved to Recovery #${snapshot.id}` : ''}.`, 'WARN');
        recordHistory({ category: 'edit', action: 'page_removed', origin: 'manual', filePath,
            series: resolved.librarySeries || resolved.issue?.target_series || resolved.item?.series || '', recoveryId: snapshot?.id,
            summary: `Removed page ${zip.displayImageName(removed.name)} from ${path.basename(filePath)}.` });
        return { success: true, message: `Deleted page ${zip.displayImageName(removed.name)}.${snapshot ? ` Pre-edit copy: Recovery #${snapshot.id}.` : ''}`, pageCount: currentPages.length - 1, recoveryId: snapshot?.id || null };
    } finally { endQcMutation(); }
}

async function reorderArchivePages(kind, id, orderedEntryIndices, editSession = '') {
    if (kind === 'recovery') throw new Error('Recovery archives are read-only. Restore the CBZ before reordering pages.');
    const resolved = resolveArchiveEditorTarget(kind, id);
    const filePath = resolved.fullPath;
    if (activeJxlConversions.has(pathKey(filePath))) throw new Error('This CBZ is currently being converted. Try again after the conversion finishes.');
    await yieldToPipeline();
    beginQcMutation();
    try {
        const snapshot = kind === 'library' || kind === 'issue'
            ? await pageEditSnapshot(filePath, resolved.librarySeries || resolved.issue?.target_series || 'Unsorted', editSession)
            : null;
        const result = await zip.reorderImageEntriesInPlace(filePath, orderedEntryIndices);
        if (result.changed) {
            await updateEditedArchiveStats(filePath, resolved.issue || null, resolved.item || null, resolved.librarySeries || '');
            await markEditedPageSession(filePath, editSession);
        } else if (snapshot && !snapshot.reused) {

            let removedSnapshot = false;
            try { await fs.remove(snapshot.backupPath); removedSnapshot = true; } catch (_) {}
            if (removedSnapshot) {
                db.prepare("DELETE FROM activity_history WHERE recovery_id=? AND action='snapshot'").run(snapshot.id);
                db.prepare('DELETE FROM recovery_items WHERE id=?').run(snapshot.id);
            }
        }
        const locationLabel = kind === 'recovery' ? 'Recovery copy' : kind === 'library' ? 'library chapter' : 'Attention file';
        if (result.changed) {
            log(`[PAGE EDIT] Reordered ${result.pageCount} pages in ${path.basename(filePath)} (${locationLabel})${snapshot ? `; pre-edit copy saved to Recovery #${snapshot.id}` : ''}.`, 'WARN');
            recordHistory({ category: 'edit', action: 'pages_reordered', origin: 'manual', filePath,
                series: resolved.librarySeries || resolved.issue?.target_series || resolved.item?.series || '', recoveryId: snapshot?.id,
                summary: `Reordered ${result.pageCount} pages in ${path.basename(filePath)}.` });
        }
        return { success: true, changed: result.changed, message: result.changed ? `Saved the new order for ${result.pageCount} pages.${snapshot ? ' The original chapter was saved in Recovery before editing.' : ''}` : 'Page order was already up to date.', recoveryId: result.changed ? (snapshot?.id || null) : null };
    } finally { endQcMutation(); }
}

async function deleteIssueArchivePage(issueId, entryIndex, editSession = '') { return deleteArchivePage('issue', issueId, entryIndex, editSession); }
async function deleteRecoveryArchivePage(recoveryId, entryIndex, editSession = '') { return deleteArchivePage('recovery', recoveryId, entryIndex, editSession); }
async function deleteLibraryArchivePage(filePath, entryIndex, editSession = '') { return deleteArchivePage('library', filePath, entryIndex, editSession); }
async function reorderIssueArchivePages(issueId, orderedEntryIndices, editSession = '') { return reorderArchivePages('issue', issueId, orderedEntryIndices, editSession); }
async function reorderRecoveryArchivePages(recoveryId, orderedEntryIndices, editSession = '') { return reorderArchivePages('recovery', recoveryId, orderedEntryIndices, editSession); }
async function reorderLibraryArchivePages(filePath, orderedEntryIndices, editSession = '') { return reorderArchivePages('library', filePath, orderedEntryIndices, editSession); }

function clearStaleSpecialQcCacheFlags() {
    const { destRoot } = getRoots();
    if (!destRoot) return 0;
    const rows = qcDb.prepare("SELECT path, issues, reason FROM qc_cache WHERE has_issues=1 AND issues LIKE ?")
        .all('%"special_needs_kavita_path"%');
    const update = qcDb.prepare('UPDATE qc_cache SET issues=?, reason=?, has_issues=?, scanned_at=?, parser_version=? WHERE path=?');
    let changed = 0;
    for (const row of rows) {
        let issues = [];
        try { issues = JSON.parse(row.issues); } catch (_) { continue; }
        if (!issues.includes('special_needs_kavita_path')) continue;
        const series = seriesNameFromPath(row.path, destRoot);
        if (!series || !isWithin(destRoot, row.path)) continue;
        let parsed = null;
        let destinationPath = '';
        try {
            parsed = parseQcChapterPath(row.path, series);
            if (parsed?.special) destinationPath = buildChapterDestination(path.resolve(destRoot, series), series, parsed, { persistSpecial: false }).path;
        } catch (_) { continue; }
        const sanitized = sanitizeSpecialQcIssue({
            issues, reason: row.reason, isSpecial: Boolean(parsed?.special),
            sourcePath: row.path, destinationPath, samePath
        });
        let nextIssues = [...sanitized.issues];
        let nextReason = sanitized.reason;

        if (parsed && !parsed.special) {
            const canonicalRegularPath = path.join(path.dirname(row.path), `${series} - ${parsed.label}.cbz`);
            if (!samePath(row.path, canonicalRegularPath) && !nextIssues.includes('bad_name')) {
                nextIssues.push('bad_name');
                nextReason = `The filename was previously interpreted as a Special, but the current chapter parser identifies it as ${parsed.label}. QC can normalize the filename.`;
            }
        }
        const changedRow = sanitized.changed || JSON.stringify(nextIssues) !== JSON.stringify(issues) || nextReason !== String(row.reason || '');
        if (!changedRow) continue;
        update.run(JSON.stringify(nextIssues), nextReason, nextIssues.length ? 1 : 0,
            new Date().toISOString(), QC_ANALYSIS_VERSION, row.path);
        changed++;
    }
    return changed;
}

function dismissQcIssue(filePath, issueNames, expectedSize, expectedMtime) {
    const target = String(filePath || '').trim();
    if (!target) throw new Error('A QC file path is required.');
    if (!Array.isArray(issueNames) || !issueNames.length) throw new Error('Select which QC issue types to mark Not an Issue.');
    const row = qcDb.prepare('SELECT size, mtime, issues FROM qc_cache WHERE path=? AND has_issues=1').get(target);
    if (!row || Number(row.size) !== Number(expectedSize) || Number(row.mtime) !== Number(expectedMtime)) {
        throw new Error('This QC finding has changed since it was displayed. Refresh the results.');
    }
    const current = new Set(JSON.parse(row.issues || '[]'));
    const selected = [...new Set(issueNames.map(name => String(name || '')))].filter(Boolean);
    if (selected.some(name => !current.has(name))) throw new Error('Some selected issue types are no longer on this file. Refresh QC results.');
    const save = qcDb.prepare(`INSERT INTO qc_dismissed_issues(path,issue,size,mtime,dismissed_at)
        VALUES(?,?,?,?,?) ON CONFLICT(path,issue) DO UPDATE SET
        size=excluded.size,mtime=excluded.mtime,dismissed_at=excluded.dismissed_at`);
    const now = new Date().toISOString();
    qcDb.transaction(() => { for (const issue of selected) save.run(target, issue, row.size, row.mtime, now); })();
    recordHistory({ category: 'qc', action: 'marked_not_an_issue', origin: 'manual', filePath: target,
        summary: `Marked ${selected.join(', ').replace(/_/g, ' ')} as Not an Issue for ${path.basename(target)}. Other QC findings were not dismissed.`,
        details: { dismissedIssues: selected, size: row.size, mtime: row.mtime, dismissedAt: now } });
    return { success: true, dismissed: selected.length, remaining: current.size - selected.length };
}

function dismissQcIssues(items) {
    if (!Array.isArray(items)) throw new Error('Select QC findings and the specific issue types to dismiss.');
    const targets = items.slice(0, 250);
    if (!targets.length) throw new Error('Select one or more QC findings to mark as not an issue.');
    const find = qcDb.prepare('SELECT size, mtime, issues FROM qc_cache WHERE path=? AND has_issues=1');
    const save = qcDb.prepare(`INSERT INTO qc_dismissed_issues(path,issue,size,mtime,dismissed_at)
        VALUES(?,?,?,?,?) ON CONFLICT(path,issue) DO UPDATE SET
        size=excluded.size,mtime=excluded.mtime,dismissed_at=excluded.dismissed_at`);
    const now = new Date().toISOString();
    let dismissed = 0, skipped = 0;
    const recorded = new Map();
    qcDb.transaction(() => {
        const seen = new Set();
        for (const item of targets) {
            const target = String(item?.path || '').trim();
            const selected = [...new Set(Array.isArray(item?.issues) ? item.issues : [])];
            if (!target || !selected.length) { skipped++; continue; }
            const row = find.get(target);
            if (!row || Number(row.size) !== Number(item.size) || Number(row.mtime) !== Number(item.mtime)) { skipped++; continue; }
            const current = new Set(JSON.parse(row.issues || '[]'));
            for (const name of selected) {
                const issue = String(name || '');
                const key = `${target}\0${issue}`;
                if (!current.has(issue) || seen.has(key)) { skipped++; continue; }
                seen.add(key);
                save.run(target, issue, row.size, row.mtime, now);
                if (!recorded.has(target)) recorded.set(target, { issues: [], size: row.size, mtime: row.mtime });
                recorded.get(target).issues.push(issue);
                dismissed++;
            }
        }
    })();
    for (const [filePath, item] of recorded) recordHistory({
        category: 'qc', action: 'marked_not_an_issue', origin: 'manual', filePath,
        summary: `Marked ${item.issues.join(', ').replace(/_/g, ' ')} as Not an Issue for ${path.basename(filePath)}. Other QC findings were not dismissed.`,
        details: { dismissedIssues: item.issues, size: item.size, mtime: item.mtime, dismissedAt: now }
    });
    return { success: true, requested: targets.length, dismissed, skipped };
}

function getQcResults({ page = 0, limit = 50, search = '', series = '', issue = '' } = {}) {
    clearStaleSpecialQcCacheFlags();
    const requestedPage = Math.max(0, Math.min(100000, Number.parseInt(page, 10) || 0));
    const safeLimit = Math.max(10, Math.min(250, Number.parseInt(limit, 10) || 50));
    const term = String(search ?? '').slice(0, 200);
    const selectedSeries = String(series || '').trim().slice(0, 200);
    const selectedIssue = String(issue || '').trim();
    const allowedIssues = new Set(['bad_name', 'unparsed_chapter', 'has_xml', 'bad_archive', 'unsupported_archive', 'unsupported_image_format', 'duplicate_chapter', 'special_needs_kavita_path', 'xml_cleanup_failed', 'move_failed', 'broken_image_page', 'duplicate_image_pages', 'blank_image_pages', 'blacklisted_image_pages', 'unverified_image_pages', 'empty_image_chapter']);
    const { destRoot } = getRoots();
    const selectParts = [];
    const args = [];
    if (selectedIssue !== 'loose_chapter') {
        const conditions = [QC_VISIBLE_PREDICATE];
        if (selectedSeries && destRoot) {
            const prefix = path.join(destRoot, selectedSeries) + path.sep;
            conditions.push('substr(qc_cache.path, 1, length(?)) = ? COLLATE NOCASE');
            args.push(prefix, prefix);
        }
        if (allowedIssues.has(selectedIssue)) {
            conditions.push(qcIssueIsVisibleSql('issue.value=?'));
            args.push(selectedIssue);
        }
        if (term) {
            conditions.push('(pk_pattern_match(qc_cache.path, ?) = 1 OR pk_pattern_match(qc_cache.issues, ?) = 1 OR pk_pattern_match(qc_cache.reason, ?) = 1)');
            args.push(term, term, term);
        }
        selectParts.push(`SELECT qc_cache.path AS path, qc_cache.size AS size, qc_cache.mtime AS mtime,
            qc_cache.issues AS issues, qc_cache.reason AS reason, '' AS loose_series,
            0 AS page_count, 'cbz' AS record_type FROM qc_cache WHERE ${conditions.join(' AND ')}`);
    }
    if (!selectedIssue || selectedIssue === 'loose_chapter') {
        const conditions = ["scope='library'", "status='pending'"];
        if (selectedSeries) { conditions.push('series=? COLLATE NOCASE'); args.push(selectedSeries); }
        if (term) {
            conditions.push('(pk_pattern_match(path, ?) = 1 OR pk_pattern_match(reason, ?) = 1 OR pk_pattern_match(series, ?) = 1)');
            args.push(term, term, term);
        }
        selectParts.push(`SELECT path, 0 AS size, 0 AS mtime, '["loose_chapter"]' AS issues,
            reason, series AS loose_series, page_count, 'loose' AS record_type
            FROM qc_loose_chapters WHERE ${conditions.join(' AND ')}`);
    }

    const sourceSql = `WITH visible_results AS (${selectParts.join(' UNION ALL ')})`;
    const total = Number(qcDb.prepare(`${sourceSql} SELECT COUNT(*) AS count FROM visible_results`).get(...args)?.count || 0);
    const pages = Math.ceil(total / safeLimit);
    const safePage = pages > 0 ? Math.min(requestedPage, pages - 1) : 0;
    const rows = qcDb.prepare(`${sourceSql} SELECT * FROM visible_results
        ORDER BY pk_natural_key(path), path LIMIT ? OFFSET ?`)
        .all(...args, safeLimit, safePage * safeLimit);
    const items = rows.map(row => {
        if (row.record_type === 'loose') return {
            series: row.loose_series, file: path.basename(row.path), path: row.path,
            size: 0, mtime: 0, issues:['loose_chapter'], reason: row.reason || '',
            looseChapter: true, pageCount: Number(row.page_count || 0),
            proposedName:null, proposedPath:null, renameCollision:false
        };
        let issues = [];
        try { issues = JSON.parse(row.issues); } catch (_) {}
        const allIssues = issues;
        issues = filterDismissedQcIssues(row.path, row.size, row.mtime, issues);
        const seriesName = seriesNameFromPath(row.path, destRoot);
        let proposedName = null;
        let proposedPath = null;
        let renameCollision = false;
        if (issues.includes('bad_name') || issues.includes('special_needs_kavita_path')) {
            const chapter = parseQcChapterPath(row.path, seriesName);
            if (chapter && destRoot && isWithin(destRoot, row.path)) {
                const destination = buildChapterDestination(path.resolve(destRoot, seriesName), seriesName, chapter, { persistSpecial: true });
                proposedName = destination.fileName;
                proposedPath = destination.path;
                renameCollision = !samePath(row.path, proposedPath) && getPathPresence(proposedPath) === true;
            }
        }
        return {
            series: seriesName, file: path.basename(row.path), path: row.path,
            size: row.size, mtime: row.mtime, issues,
            reason: issues.length === allIssues.length ? (row.reason || '') : '',
            proposedName, proposedPath, renameCollision
        };
    });
    return { items, total, page: safePage, limit: safeLimit, pages, series: selectedSeries };
}

function reconcileMissingConflicts(limit = 2000) {
    const safeLimit = Math.max(1, Math.min(10000, Number(limit) || 2000));
    const { sourceRoot, destRoot } = getRoots();
    const accessibleRoots = [sourceRoot, destRoot].filter(Boolean).filter(root => {
        try { return fs.statSync(root).isDirectory(); }
        catch (_) { return false; }
    });
    if (!accessibleRoots.length) return { checked: 0, removed: 0, rootsAvailable: false };

    let rows = db.prepare("SELECT id, source_path, destination_path FROM pending_conflicts WHERE status='pending' AND id>? ORDER BY id LIMIT ?")
        .all(conflictReconcileCursor, safeLimit);
    if (!rows.length && conflictReconcileCursor) {
        conflictReconcileCursor = 0;
        rows = db.prepare("SELECT id, source_path, destination_path FROM pending_conflicts WHERE status='pending' ORDER BY id LIMIT ?").all(safeLimit);
    }
    if (rows.length) conflictReconcileCursor = rows[rows.length - 1].id;
    const update = db.prepare("UPDATE pending_conflicts SET status='resolved', resolution=?, updated_at=? WHERE id=? AND status='pending'");
    const now = new Date().toISOString();
    let removed = 0;
    const removedIds = [];
    const verifiedPresence = candidate => {
        if (!candidate || !accessibleRoots.some(root => isWithin(root, candidate) && !samePath(root, candidate))) return null;
        try { return fs.statSync(candidate).isFile(); }
        catch (error) { return ['ENOENT', 'ENOTDIR'].includes(error.code) ? false : null; }
    };
    for (const row of rows) {
        const sourcePath = path.resolve(row.source_path);
        const destinationPath = path.resolve(row.destination_path);
        const sourcePresent = verifiedPresence(sourcePath);
        const destinationPresent = verifiedPresence(destinationPath);

        const reason = sourcePresent === false ? 'source_missing'
            : sourcePresent === true && destinationPresent === false ? 'destination_missing' : null;
        if (reason) {
            const changes = update.run(reason, now, row.id).changes;
            removed += changes;
            if (changes) removedIds.push(row.id);
        }
    }
    if (removed) {
        log(`[CONFLICT CLEANUP] Retired ${removed} stale comparison(s) with a confirmed missing side. Remaining files were not changed.`, 'INFO');
    }
    return { checked: rows.length, removed, removedIds, rootsAvailable: true };
}

function getConflictSourceLocation(conflict) {
    const { sourceRoot, destRoot } = getRoots();
    const source = conflict?.source_path;
    if (!source) return 'unknown';
    if (destRoot && isWithin(destRoot, source) && !samePath(destRoot, source)) return 'library';
    if (sourceRoot && isWithin(sourceRoot, source) && !samePath(sourceRoot, source)) return 'downloads';
    return 'unknown';
}

function removeStaleConflict(id) {
    const conflict = db.prepare("SELECT * FROM pending_conflicts WHERE id=? AND status='pending'").get(Number(id));
    if (!conflict) throw new Error('Pending conflict not found. It may already have been removed.');
    const sourcePath = path.resolve(conflict.source_path);
    const { sourceRoot, destRoot } = getRoots();
    const roots = [sourceRoot, destRoot].filter(Boolean);
    const rootAvailable = roots.some(root => {
        try { return isWithin(root, sourcePath) && fs.statSync(root).isDirectory(); }
        catch (_) { return false; }
    });
    if (!rootAvailable) throw new Error('The source/library location is not accessible. The record was left unchanged to avoid mistaking a disconnected drive for a missing file.');
    let sourceExists = false;
    try { fs.statSync(sourcePath); sourceExists = true; }
    catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') {
            throw new Error(`Could not verify that the source file is missing: ${error.message}`);
        }
    }
    if (sourceExists) throw new Error('The source file still exists. Use the normal conflict actions instead of removing this record.');
    db.prepare("UPDATE pending_conflicts SET status='resolved', resolution='stale_removed', updated_at=? WHERE id=?")
        .run(new Date().toISOString(), conflict.id);
    qcReviewCache.invalidate(sourcePath);
    qcReviewCache.invalidate(path.resolve(conflict.destination_path));
    log(`[CONFLICT CLEANUP] Removed stale conflict #${conflict.id}; source file was already missing. No files were deleted.`);
    return { success: true, message: 'Stale conflict record removed. No manga files were deleted.' };
}

async function removeUnsupportedSvgIcoPages(filePath, series, queuedActions) {
    const authorized = () => String(getSetting('autoQC', 'false')) === 'true' &&
        queuedActions?.removeSvgIco === true && getAutomaticQcActions(getSetting).removeSvgIco;
    if (!authorized()) throw new Error('Automatic SVG/ICO cleanup was disabled before page removal.');
    const before = await fs.stat(filePath);
    if (!before.isFile()) throw new Error('The CBZ is no longer a regular file.');
    const { sourceRoot, destRoot } = getRoots();
    const roots = [sourceRoot,destRoot].filter(Boolean);
    const actual = await fs.realpath(filePath);
    const resolvedRoots = await Promise.all(roots.map(root => fs.realpath(root).catch(() => null)));
    if (!resolvedRoots.some(root => root && isWithin(root,actual) && !samePath(root,actual)))
        throw new Error('Refused SVG/ICO cleanup outside verified manga/download storage.');
    const directory = await zip.readZipDirectory(filePath);
    const eligible = zip.imageEntries(directory, { includeUnsupported: true });
    const selected = selectSvgIcoImageEntries(eligible);
    if (!selected.length) return { removed: 0, remaining: unsupportedImagesInDirectory(directory) };
    const originalIndices = selected.map(entry => entry.index);
    const snapshot = await createRecoverySnapshotForPath(filePath, series, 'svg-ico-cleanup');
    const afterBackup = await fs.stat(filePath);
    if (before.size !== afterBackup.size || before.mtimeMs !== afterBackup.mtimeMs || !authorized())
        throw new Error('The CBZ or Automatic QC SVG/ICO setting changed during Recovery backup. Nothing was removed.');

    const fresh = await zip.readZipDirectory(filePath);
    const nowSelected = selectSvgIcoImageEntries(zip.imageEntries(fresh, { includeUnsupported: true }));
    if (JSON.stringify(nowSelected.map(entry => [entry.index,entry.name])) !==
        JSON.stringify(selected.map(entry => [entry.index,entry.name])))
        throw new Error('The CBZ image list changed before SVG/ICO removal. No pages were removed.');
    const changed = await zip.deleteImageEntriesInPlace(filePath, originalIndices, { allowEmpty: true });
    const remaining = unsupportedImagesInDirectory(await zip.readZipDirectory(filePath));
    qcDb.prepare('DELETE FROM qc_cache WHERE path=?').run(path.resolve(filePath));
    if (destRoot && isWithin(destRoot, filePath))
        await scanLibrarySeriesDirectory(series).catch(error =>
            log(`[SVG/ICO CLEANUP] Inventory refresh failed: ${error.message}`, 'WARN'));
    recordHistory({ category: 'image', action: 'unsupported_svg_ico_removed', origin: 'automatic',
        series, filePath, recoveryId: snapshot.id,
        summary: `Removed ${changed.removed} SVG/ICO image page(s) from ${path.basename(filePath)}; original saved to Recovery #${snapshot.id}.`,
        details: { removedPages: changed.names, beforeRecoveryId: snapshot.id,
            noChapterImagesRemain: Boolean(changed.noChapterImagesRemain), formats: ['SVG','ICO'] } });
    log(`[SVG/ICO CLEANUP] Removed ${changed.removed} unsupported SVG/ICO image page(s) from ${path.basename(filePath)}; Recovery #${snapshot.id}.`);
    return { ...changed, remaining, recoveryId: snapshot.id };
}

async function fixLibraryIssues(fileList, { automaticQcActions = null } = {}) {
    const { destRoot } = getRoots();
    if (!Array.isArray(fileList)) throw new Error('Expected a list of QC issues.');
    let fixed = 0;
    let sentToAttention = 0;
    let sentToConflicts = 0;
    let inspected = 0;
    const imageQcIssues = ['broken_image_page', 'unverified_image_pages', 'duplicate_image_pages', 'blank_image_pages', 'blacklisted_image_pages', 'empty_image_chapter'];

    const allowNames = !automaticQcActions || automaticQcActions.repairNames;
    const allowSpecials = !automaticQcActions || automaticQcActions.organizeSpecials;

    const skipGlobalIgnoreLibraryRenames = Boolean(automaticQcActions && !automaticQcActions.applyGlobalIgnoresToLibrary);
    const qcRenameTerms = series => skipGlobalIgnoreLibraryRenames ? getSeriesIgnoredTerms(series) : null;
    const allowComicInfo = !automaticQcActions || automaticQcActions.applyComicInfo;
    const allowReview = !automaticQcActions || automaticQcActions.routeToReview;
    const allowUnsupportedImageReview = !automaticQcActions || automaticQcActions.routeUnsupportedImages;
    const saveQcCache = qcDb.prepare(`INSERT INTO qc_cache (path, size, mtime, issues, reason, has_issues, scanned_at, parser_version)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(path) DO UPDATE SET size=excluded.size, mtime=excluded.mtime,
            issues=excluded.issues, reason=excluded.reason, has_issues=excluded.has_issues, scanned_at=excluded.scanned_at, parser_version=excluded.parser_version`);

    for (const item of fileList) {
        await yieldToPipeline();
        inspected++;
        if (!item || !item.path || !Array.isArray(item.issues)) continue;
        const fullPath = path.resolve(String(item.path));
        if (!isWithin(destRoot, fullPath) || !fullPath.toLowerCase().endsWith('.cbz')) {
            log(`[QC BLOCKED] Refused to modify a path outside the library: ${fullPath}`, 'ERROR');
            continue;
        }
        if (!(await fs.pathExists(fullPath))) {
            qcDb.prepare('DELETE FROM qc_cache WHERE path=?').run(fullPath);
            continue;
        }

        let currentPath = fullPath;
        const series = seriesNameFromPath(fullPath, destRoot);
        const remainingIssues = new Set(item.issues);
        const startedWithPageFindings = imageQcIssues.some(issue => remainingIssues.has(issue));

        const allowCopyNameNormalization = !automaticQcActions || automaticQcActions.resolveDuplicates
            || extractDownloaderCopyNumber(path.basename(currentPath)) === null;
        let reason = String(item.reason || '');

        await yieldToPipeline();
        beginQcMutation();
        try {

            if (automaticQcActions?.removeSvgIco && remainingIssues.has('unsupported_image_format')) {
                try {
                    const removed = await removeUnsupportedSvgIcoPages(currentPath, series, automaticQcActions);
                    if (removed.removed) {
                        fixed++;
                        if (removed.remaining.length) reason = describeUnsupportedImages(removed.remaining);
                        else {
                            remainingIssues.delete('unsupported_image_format');
                            reason = '';
                        }
                        if (removed.noChapterImagesRemain) {

                            remainingIssues.add('empty_image_chapter');
                        }
                    }
                } catch (error) {

                    reason = `SVG/ICO cleanup could not finish: ${error.message}. ${reason}`;
                    log(`[SVG/ICO CLEANUP] ${path.basename(currentPath)}: ${error.message}`, 'WARN');
                }
            }

            const pageIssues = imageQcIssues;
            if (pageIssues.some(issue => remainingIssues.has(issue))) {
                let quality = await inspectPageQualityForPath(currentPath);
                if (terminalCbzQuality.isEmptyChapter(quality)) {
                    if (automaticQcActions && mayArchiveEmptyCbz({inspection:quality,actions:automaticQcActions,readSetting:getSetting})) {
                        const archived=await archiveEmptyChapter(currentPath,series,quality,automaticQcActions);
                        if (archived) { fixed++; continue; }
                    }
                    const emptyStats = await fs.stat(currentPath);
                    recordTerminalQualityDetected(currentPath,series,'empty',0,'automatic_qc',
                        automaticQcActions?'automatic':'manual',emptyStats);
                    recordFileIssue(currentPath,'empty_image_chapter',quality.summary,emptyStats);
                    sentToAttention++;
                    for (const issue of pageIssues) remainingIssues.delete(issue);
                    remainingIssues.add('empty_image_chapter');

                    const visibleAfterReview = filterQcIssuesHandledByReviewQueues(currentPath,[...remainingIssues]);
                    saveQcCache.run(path.resolve(currentPath),emptyStats.size,Math.floor(emptyStats.mtimeMs),
                        JSON.stringify(visibleAfterReview),quality.summary,visibleAfterReview.length?1:0,
                        new Date().toISOString(),QC_ANALYSIS_VERSION);
                    continue;
                }
                if (automaticQcActions && mayArchiveAllBrokenPages({inspection:quality, actions:automaticQcActions, readSetting:getSetting})) {
                    const recovered = await archiveCompletelyBrokenChapter(currentPath,series,quality,automaticQcActions);
                    if (recovered) { fixed++; continue; }
                }
                if (automaticQcActions?.removeBlacklistedPages && quality.blacklisted?.length &&
                    getSetting('autoQCRemoveBlacklistedPages','false') === 'true') {
                    try {
                        const cleaned = await removeBlacklistedImagePages(currentPath,series,quality,{automatic:true});
                        if (cleaned.archived) { fixed++; continue; }
                        if (cleaned.removed) {
                            fixed++;
                            log(`[QC BLACKLIST] ${path.basename(currentPath)}: removed ${cleaned.removed} image(s), Recovery #${cleaned.recoveryId}.`);
                            quality = await inspectPageQualityForPath(currentPath);
                        }
                    } catch (error) { log(`[QC BLACKLIST REVIEW] ${path.basename(currentPath)}: ${error.message}`,'WARN'); }
                }
                if (automaticQcActions && mayArchiveEmptyCbz({inspection:quality,actions:automaticQcActions,readSetting:getSetting})) {
                    const archived=await archiveEmptyChapter(currentPath,series,quality,automaticQcActions);
                    if (archived) { fixed++; continue; }
                }
                const stillFound = pageQuality.issueKinds(quality);
                for (const issue of pageIssues) remainingIssues.delete(issue);
                if (stillFound.length) {
                    if (automaticQcActions && mayArchiveAllBrokenPages({
                        inspection: quality, actions: automaticQcActions, readSetting: getSetting
                    })) {
                        const recovered = await archiveCompletelyBrokenChapter(currentPath, series, quality, automaticQcActions);
                        if (recovered) {
                            fixed++;
                            continue;
                        }
                    }

                    let canRemove = mayRemoveImagePages({
                        mode: automaticQcActions ? 'automatic' : 'manual-qc',
                        readSetting: getSetting, automaticQcActions
                    });
                    if (canRemove) {
                        try {
                            const directory = await zip.readZipDirectory(currentPath);
                            canRemove = planImagePageRemoval(quality, directory, { mode: 'automatic',
                                allowDuplicates: automaticQcActions.removeDuplicatePages,
                                allowBlanks: automaticQcActions.removeBlankPages,
                                duplicateKeepConsecutive: automaticQcActions.duplicateKeepConsecutive,
                                duplicateRemoveNonAdjacent: automaticQcActions.duplicateRemoveNonAdjacent,
                                duplicateRemoveBookends: automaticQcActions.duplicateRemoveBookends,
                                blankFirstOnly: automaticQcActions.blankFirstOnly,
                                noReviewDuplicates:automaticQcActions.noReviewDuplicates, noReviewBlanks:automaticQcActions.noReviewBlanks }).length > 0;
                        } catch (_) { canRemove = false; }
                    }
                    if (canRemove) {
                        const result = await removeVerifiedImagePages(currentPath, series, quality,
                            { mode: 'automatic', automaticQcActions });
                        fixed++;
                        if (result.archived) continue;
                        reason = reason.replace(quality.summary, '').trim();

                        log(`[QC IMAGE BOUNCER] ${path.basename(currentPath)}: removed ${result.removed} page(s), Recovery #${result.recoveryId}.`);
                        let afterCleanup, leftoverKinds;
                        try {
                            afterCleanup = await inspectPageQualityForPath(currentPath);
                            leftoverKinds = pageQuality.issueKinds(afterCleanup);
                        } catch (recheckError) {
                            leftoverKinds = ['unverified_image_pages'];
                            afterCleanup = { summary: `Image recheck after automatic cleanup failed: ${recheckError.message}` };
                        }
                        if (automaticQcActions && mayArchiveEmptyCbz({inspection:afterCleanup,actions:automaticQcActions,readSetting:getSetting})) {
                            const archived=await archiveEmptyChapter(currentPath,series,afterCleanup,automaticQcActions);
                            if (archived) continue;
                        }
                        if (leftoverKinds.length) {
                            const currentStats = await fs.stat(currentPath);
                            recordFileIssue(currentPath,
                                leftoverKinds.includes('unverified_image_pages') && !afterCleanup.unverified
                                    ? 'unverified_image_pages' : pageQualityAttentionKind(afterCleanup),
                                afterCleanup.summary, currentStats);
                            sentToAttention++;
                            for (const issueName of leftoverKinds) remainingIssues.add(issueName);
                            saveQcCache.run(path.resolve(currentPath), currentStats.size,
                                Math.floor(currentStats.mtimeMs), JSON.stringify([...remainingIssues]),
                                afterCleanup.summary, 1, new Date().toISOString(), QC_ANALYSIS_VERSION);
                            log(`[QC PAGE REVIEW] ${path.basename(currentPath)} still has ${leftoverKinds.join(', ')} after automatic cleanup; kept in Attention.`, 'WARN');
                            continue;
                        }

                        const pendingAttention = db.prepare("SELECT kind FROM file_issues WHERE path=? AND status='pending'")
                            .get(path.resolve(currentPath));
                        if (pendingAttention && pageIssues.includes(pendingAttention.kind)) {
                            resolveFileIssue(currentPath);
                        }
                    } else {
                        const stats = await fs.stat(currentPath);
                        recordFileIssue(currentPath, pageQualityAttentionKind(quality), quality.summary, stats);
                        sentToAttention++;

                        for (const issue of pageIssues) remainingIssues.delete(issue);
                        const newStats = await fs.stat(currentPath);
                        saveQcCache.run(path.resolve(currentPath), newStats.size, Math.floor(newStats.mtimeMs),
                            JSON.stringify([...remainingIssues]), reason, remainingIssues.size ? 1 : 0,
                            new Date().toISOString(), QC_ANALYSIS_VERSION);
                        continue;
                    }
                } else {

                    const pending = db.prepare("SELECT kind FROM file_issues WHERE path=? AND status='pending'")
                        .get(path.resolve(currentPath));
                    if (pending && pageIssues.includes(pending.kind)) resolveFileIssue(currentPath);
                }
            }
            if (allowSpecials && allowCopyNameNormalization && remainingIssues.has('special_needs_kavita_path')) {
                const special = parseQcChapterPath(currentPath, series, qcRenameTerms(series));
                if (!special?.special) {
                    remainingIssues.delete('special_needs_kavita_path');
                } else {
                    const destination = buildChapterDestination(path.resolve(destRoot, series), series, special, { persistSpecial: true });
                    await fs.ensureDir(destination.directory);
                    if (!samePath(currentPath, destination.path) && getPathPresence(destination.path) === true && !allowReview) {
                        reason = 'QC cannot normalize this Special automatically: its destination exists. Automatic review routing is disabled.';
                    } else if (!samePath(currentPath, destination.path) && getPathPresence(destination.path) === true) {
                        const id = savePendingConflict(currentPath, destination.path, series, special,
                            `QC assigned ${path.basename(destination.path)} to this Special, but that SP## destination already exists. Both files were preserved for review.`);
                        sentToConflicts++;
                        remainingIssues.delete('special_needs_kavita_path');
                        remainingIssues.delete('bad_name');
                        remainingIssues.delete('unparsed_chapter');
                        resolveFileIssue(currentPath);
                        log(`[QC SPECIAL → CONFLICT #${id}] ${path.basename(currentPath)} already has an SP## target; both copies were preserved.`, 'WARN');
                    } else if (!samePath(currentPath, destination.path)) {
                        const previousPath = currentPath;
                        await fs.move(previousPath, destination.path, { overwrite: false });
                        updateMovedFileReferences(previousPath, destination.path);
                        currentPath = destination.path;
                        await applyCoverRuleToFile(currentPath, series).catch(error => log(`[COVER RENAME WARN] ${path.basename(currentPath)}: ${error.message}`, 'WARN'));
                        remainingIssues.delete('special_needs_kavita_path');
                        remainingIssues.delete('bad_name');
                        remainingIssues.delete('unparsed_chapter');
                        resolveFileIssue(currentPath);
                        fixed++;
                        log(`[QC SPECIAL FIX] Moved and numbered Special: ${path.basename(previousPath)} -> ${path.basename(currentPath)}.`);
                        recordHistory({ category: 'rename', action: 'special_relocated', origin: automaticQcActions ? 'automatic' : 'manual',
                            series, filePath: currentPath, relatedPath: previousPath,
                            summary: `Moved Special ${path.basename(previousPath)} to ${path.basename(currentPath)}.` });
                    } else {
                        remainingIssues.delete('special_needs_kavita_path');
                    }
                }
            }

            if (allowNames && allowCopyNameNormalization && (allowSpecials || !remainingIssues.has('special_needs_kavita_path'))
                && (remainingIssues.has('bad_name') || remainingIssues.has('unparsed_chapter'))) {
                const chapter = parseQcChapterPath(currentPath, series, qcRenameTerms(series));
                if (chapter) {
                    const newPath = path.join(path.dirname(currentPath), `${series} - ${chapter.label}.cbz`);
                    const capitalizationChange = currentPath !== newPath && currentPath.toLocaleLowerCase() === newPath.toLocaleLowerCase();
                    const sameExistingFile = capitalizationChange && await Promise.all([fs.stat(currentPath),fs.stat(newPath).catch(() => null)])
                        .then(([a,b]) => Boolean(b && a.dev === b.dev && a.ino === b.ino));
                    const collisionExists = currentPath !== newPath && await fs.pathExists(newPath) && !sameExistingFile;
                    if (collisionExists && !allowReview) {
                        reason = 'QC cannot rename this chapter automatically: its destination exists. Automatic review routing is disabled.';
                    } else if (collisionExists) {
                        const id = savePendingConflict(currentPath, newPath, series, chapter,
                            'Quality Control found a filename normalization collision; both library files were preserved.');
                        sentToConflicts++;

                        remainingIssues.delete('bad_name');
                        remainingIssues.delete('unparsed_chapter');
                        remainingIssues.delete('duplicate_chapter');
                        clearQcIssueFlag(newPath, 'duplicate_chapter');
                        resolveFileIssue(currentPath);
                        log(`[QC REVIEW #${id}] Rename would collide with an existing chapter; both files were preserved and the rename/duplicate review was transferred to Conflicts.`, 'WARN');
                    } else if (currentPath !== newPath) {
                        await moveChapterWithCaseSupport(currentPath, newPath);
                        updateMovedChapterCoverReferences(currentPath, newPath);
                        qcDb.prepare('DELETE FROM qc_cache WHERE path=?').run(path.resolve(currentPath));
                        log(`[QC FIX] Renamed "${path.basename(currentPath)}" -> "${path.basename(newPath)}"`);
                        recordHistory({ category: 'rename', action: 'qc_chapter_renamed', origin: automaticQcActions ? 'automatic' : 'manual',
                            series, filePath: newPath, relatedPath: currentPath,
                            summary: `QC renamed ${path.basename(currentPath)} to ${path.basename(newPath)}.` });
                        currentPath = newPath;
                        await applyCoverRuleToFile(currentPath, series).catch(error => log(`[COVER RENAME WARN] ${path.basename(currentPath)}: ${error.message}`, 'WARN'));
                        remainingIssues.delete('bad_name');
                        remainingIssues.delete('unparsed_chapter');
                        resolveFileIssue(currentPath);
                        fixed++;
                    } else {

                        const stem = path.basename(currentPath).replace(/\.cbz$/i, '')
                            .replace(new RegExp(String(series).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'ig'), ' ');
                        const globalOnlyFinding = skipGlobalIgnoreLibraryRenames
                            && hasIgnoredChapterTerms(stem, getGlobalIgnoredTerms());
                        if (!globalOnlyFinding) {
                            remainingIssues.delete('bad_name');
                            remainingIssues.delete('unparsed_chapter');
                            resolveFileIssue(currentPath);
                        }
                    }
                } else if (allowReview) {
                    const currentStats = await fs.stat(currentPath);
                    const attentionReason = `QC could not derive a safe chapter identifier from this filename: ${path.basename(currentPath)}. Assign the correct chapter/Special label in Files Needing Attention, or delete the file if it is not a chapter.`;
                    recordFileIssue(currentPath, 'unparsed_chapter', attentionReason, currentStats);
                    sentToAttention++;
                    remainingIssues.delete('bad_name');
                    remainingIssues.delete('unparsed_chapter');
                    log(`[QC → ATTENTION] Could not safely parse "${path.basename(currentPath)}". Sent it to Files Needing Attention for manual chapter assignment or deletion.`, 'WARN');
                }
            }

            if (!allowNames && allowReview && remainingIssues.has('unparsed_chapter')) {
                const currentStats = await fs.stat(currentPath).catch(() => null);
                if (currentStats) {
                    recordFileIssue(currentPath, 'unparsed_chapter',
                        `QC cannot identify a safe chapter name for ${path.basename(currentPath)}. Automatic renaming is disabled; assign a chapter manually in Attention.`, currentStats);
                    sentToAttention++;
                    remainingIssues.delete('unparsed_chapter');
                    remainingIssues.delete('bad_name');
                }
            }

            if (allowComicInfo && remainingIssues.has('has_xml') && getComicInfoPolicy(series) !== 'leave') {
                try {
                    const result = await applyComicInfoPolicyToIncoming(currentPath, series);
                    if (result.missingTemplate) throw new Error(`The saved ${result.policy} policy requires a global or manga-specific ComicInfo template.`);
                    if (result.changed) {
                        log(`[QC FIX] Applied ComicInfo ${result.policy} to "${path.basename(currentPath)}".`);
                        recordHistory({ category: 'metadata', action: `comicinfo_${result.policy}`, origin: automaticQcActions ? 'automatic' : 'manual',
                            series, filePath: currentPath, summary: `QC applied ComicInfo ${result.policy} to ${path.basename(currentPath)}.` });
                        fixed++;
                    }

                    remainingIssues.delete('has_xml');
                } catch (error) {
                    reason = `ComicInfo ${getComicInfoPolicy(series)} policy failed: ${error.message}`;
                    remainingIssues.delete('has_xml');
                    remainingIssues.add('xml_cleanup_failed');
                    log(`[QC COMICINFO POLICY FAILED] ${path.basename(currentPath)}: ${error.message}. Sent to Files Needing Attention.`, 'ERROR');
                }
            } else if (remainingIssues.has('has_xml') && getComicInfoPolicy(series) === 'leave') {

                remainingIssues.delete('has_xml');
            }

            if (allowReview && remainingIssues.has('duplicate_chapter')) {
                const chapter = parseQcChapterPath(currentPath, series, qcRenameTerms(series));
                const collision = chapter ? await findChapterCollision(path.resolve(destRoot, series), series, chapter, currentPath) : null;
                if (collision) {
                    const conflictId = savePendingConflict(currentPath, collision, series, chapter,
                        `QC transferred this same-chapter collision to Chapter Conflicts. Both library files remain unchanged.`);
                    sentToConflicts++;
                    log(`[QC → CONFLICT #${conflictId}] Transferred ${path.basename(currentPath)} to Chapter Conflicts.`, 'WARN');
                }
                remainingIssues.delete('duplicate_chapter');
            }

            if (automaticQcActions?.convertJxl && remainingIssues.has('unsupported_image_format') &&
                String(getSetting('autoQC','false')) === 'true') {
                try {
                    const conversion = await convertJxlArchive(currentPath, { alreadyLeased: true });
                    if (conversion.changed) {
                        fixed++;
                        const stillUnsupported = unsupportedImagesInDirectory(await zip.readZipDirectory(currentPath));
                        if (!stillUnsupported.length) remainingIssues.delete('unsupported_image_format');
                        else reason = describeUnsupportedImages(stillUnsupported);
                    }
                } catch (error) {
                    reason = `JXL conversion failed: ${error.message}. ${reason}`;
                    log(`[QC JXL CONVERSION FAILED] ${path.basename(currentPath)}: ${error.message}`, 'WARN');
                }
            }

            const reviewKinds = [
                ...(allowReview ? ['bad_archive', 'unsupported_archive', 'xml_cleanup_failed', 'move_failed'] : []),
                ...(allowUnsupportedImageReview ? ['unsupported_image_format'] : [])
            ];
            for (const issueName of reviewKinds) {
                if (!remainingIssues.has(issueName)) continue;
                const stats = await fs.stat(currentPath).catch(() => null);
                if (stats) {
                    const attentionReason = reason || `Quality Control detected ${issueName.replace(/_/g, ' ')}. Review the file in Files Needing Attention.`;
                    recordFileIssue(currentPath, issueName, attentionReason, stats);
                    sentToAttention++;
                }
                remainingIssues.delete(issueName);
                log(`[QC → ATTENTION] ${path.basename(currentPath)} was transferred to Files Needing Attention (${issueName}).`, 'WARN');
            }

            const stats = await fs.stat(currentPath).catch(() => null);
            if (stats) {
                saveQcCache.run(path.resolve(currentPath), stats.size, Math.floor(stats.mtimeMs),
                    JSON.stringify([...remainingIssues]), reason, remainingIssues.size ? 1 : 0, new Date().toISOString(), QC_ANALYSIS_VERSION);
            } else {
                qcDb.prepare('DELETE FROM qc_cache WHERE path=?').run(path.resolve(currentPath));
            }
        } catch (error) {
            const stats = await fs.stat(currentPath).catch(() => null);
            if (stats) {

                if (automaticQcActions && startedWithPageFindings) {
                    let reviewKind = null;
                    let reviewReason = String(error.message || 'Automatic QC page cleanup failed.');
                    try {
                        const checked = await inspectPageQualityForPath(currentPath);
                        if (pageQuality.issueKinds(checked).length || checked.unsupported?.length) {
                            reviewKind = pageQualityAttentionKind(checked);
                            reviewReason = `${checked.summary || 'Unresolved image-page findings.'} Automatic QC could not complete cleanup: ${reviewReason}`;
                        } else {

                            for (const issue of imageQcIssues) remainingIssues.delete(issue);
                            const activeReview = db.prepare("SELECT kind FROM file_issues WHERE path=? AND status='pending'")
                                .get(path.resolve(currentPath));
                            if (activeReview && imageQcIssues.includes(activeReview.kind)) resolveFileIssue(currentPath);
                        }
                    } catch (inspectError) {
                        reviewKind = 'unverified_image_pages';
                        reviewReason = `Automatic QC could not verify remaining image pages: ${inspectError.message}. Previous cleanup failed: ${reviewReason}`;
                    }
                    if (reviewKind) {
                        try {
                            recordFileIssue(currentPath, reviewKind, reviewReason, stats);
                            sentToAttention++;
                            for (const issue of imageQcIssues) remainingIssues.delete(issue);
                            remainingIssues.add(reviewKind);
                            log(`[QC → ATTENTION] ${path.basename(currentPath)} needs image review after a failed automatic operation: ${reviewReason}`, 'WARN');
                        } catch (reviewError) {
                            log(`[QC ATTENTION ERROR] ${path.basename(currentPath)}: ${reviewError.message}`, 'ERROR');
                        }
                    }
                }
                saveQcCache.run(path.resolve(currentPath), stats.size, Math.floor(stats.mtimeMs),
                    JSON.stringify([...remainingIssues]), error.message, remainingIssues.size ? 1 : 0,
                    new Date().toISOString(), QC_ANALYSIS_VERSION);
            }
            log(`[QC ERROR] ${path.basename(currentPath)}: ${error.message}`, 'ERROR');
        } finally {
            endQcMutation();
        }
        if (inspected % 20 === 0) await new Promise(resolve => setImmediate(resolve));
    }
    log(`${automaticQcActions ? 'Automatic' : 'Manual'} QC fix pass finished. ${fixed} repair action(s) completed; ${sentToAttention} item(s) sent to Files Needing Attention; ${sentToConflicts} item(s) transferred to Chapter Conflicts.`);
    return { fixed, sentToAttention, sentToConflicts };
}

async function setManualChapterForIssueInternal(issueId, chapterInput, { deferPipeline = false } = {}) {
    if (pipelinePromise && !deferPipeline) throw new Error('A pipeline is already running. Save the chapter number after the current run finishes.');
    const issue = db.prepare("SELECT * FROM file_issues WHERE id=? AND status='pending'").get(Number(issueId));
    if (!issue) throw new Error('Pending Attention item not found.');
    if (!['unparsed_chapter', 'manual_chapter'].includes(issue.kind)) throw new Error('This item does not support manual chapter numbering.');

    const fullPath = path.resolve(issue.path);
    const { sourceRoot, destRoot } = getRoots();
    const inLibrary = Boolean(destRoot && isWithin(destRoot, fullPath) && !samePath(destRoot, fullPath));
    const inDownloads = Boolean(sourceRoot && isWithin(sourceRoot, fullPath) && !samePath(sourceRoot, fullPath));
    if (!inLibrary && !inDownloads) throw new Error('File path is outside the configured Download and Library folders. No changes were made.');
    if (path.extname(fullPath).toLowerCase() !== '.cbz' || !(await fs.pathExists(fullPath))) throw new Error('The CBZ file no longer exists at this path.');

    const mapping = inDownloads ? findMappedTargetForSourceFile(fullPath) : null;
    if (inDownloads && !mapping) throw new Error('No active mapping covers this source path. Map this source title in Series Mapper first.');
    const series = inLibrary ? seriesNameFromPath(fullPath, destRoot) : mapping.target_series;
    if (!series) throw new Error('Could not identify the target manga for this file.');
    const sourceChapter = parseSeriesChapter(portableBasename(fullPath), series);
    const parsedOverride = parseSeriesChapterLabel(chapterInput, series);
    const parsed = resolveChapterOverride(sourceChapter, parsedOverride, parsedOverride ? { chapter_label: parsedOverride.label, chapter_key: parsedOverride.key } : null, series);
    if (!parsed) throw new Error('Enter a chapter label such as 42, 42.5, 124b, Volume 02 Chapter 42, Special 1, or Special Creators Notes.');
    const now = new Date().toISOString();

    if (inLibrary) {
        if (!series) throw new Error('Could not identify the manga folder for this library file.');
        const seriesPath = path.resolve(destRoot, series);
        const destination = buildChapterDestination(seriesPath, series, parsed);
        await fs.ensureDir(destination.directory);
        const targetPath = destination.path;
        if (samePath(fullPath, targetPath)) {
            resolveFileIssue(fullPath);
            clearQcIssueFlag(fullPath, 'bad_name');
            clearQcIssueFlag(fullPath, 'duplicate_chapter');
            return { success: true, message: `The filename already matches ${parsed.label}. The Attention record was cleared.` };
        }

        if (await fs.pathExists(targetPath)) {
            const conflictId = savePendingConflict(fullPath, targetPath, series, parsed,
                `Manual chapter correction to ${parsed.label} collides with an existing file. Both versions were preserved for comparison.`);
            db.prepare("UPDATE file_issues SET status='transferred', reason=?, updated_at=? WHERE id=?")
                .run(`Transferred to Chapter Conflicts after the manual chapter correction collided with ${parsed.label}.`, now, issue.id);
            clearQcIssueFlag(fullPath, 'bad_name');
            clearQcIssueFlag(fullPath, 'duplicate_chapter');
            clearQcIssueFlag(targetPath, 'duplicate_chapter');
            log(`[ATTENTION → CONFLICT #${conflictId}] Manual chapter correction for ${path.basename(fullPath)} maps to ${series} - ${parsed.label}, which already exists. Both files were preserved.`, 'WARN');
            return { success: true, conflictId, message: `That chapter already exists. Both files were preserved and conflict #${conflictId} was created for comparison.` };
        }

        await fs.move(fullPath, targetPath, { overwrite: false });
        qcDb.prepare('DELETE FROM qc_cache WHERE path IN (?, ?)').run(fullPath, path.resolve(targetPath));
        db.prepare('DELETE FROM processed_files WHERE path=?').run(fullPath);
        db.prepare('UPDATE chapter_overrides SET path=? WHERE path=?').run(path.resolve(targetPath), fullPath);
        updateMovedChapterCoverReferences(fullPath, targetPath);
        db.prepare("UPDATE file_issues SET status='fixed', reason=?, updated_at=? WHERE id=?")
            .run(`Renamed to ${path.basename(targetPath)} using the manual chapter correction.`, now, issue.id);
        await applyCoverRuleToFile(targetPath, series).catch(error => log(`[COVER APPLY WARN] ${path.basename(targetPath)}: ${error.message}`, 'WARN'));
        log(`[ATTENTION FIX] Manually corrected chapter: "${path.basename(fullPath)}" -> "${path.basename(targetPath)}".`);
        return { success: true, message: `Renamed to ${path.basename(targetPath)}. The manga file was not recompressed.` };
    }

    db.prepare(`INSERT INTO chapter_overrides (path, chapter_label, chapter_key, created_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(path) DO UPDATE SET chapter_label=excluded.chapter_label, chapter_key=excluded.chapter_key, created_at=excluded.created_at`)
        .run(fullPath, parsed.label, parsed.key, now);
    db.prepare('UPDATE file_issues SET reason=?, updated_at=? WHERE id=?')
        .run(`Manual chapter set to ${parsed.label}; mapped to ${mapping.target_series}; waiting for processing.`, now, issue.id);
    log(`Manual chapter assigned: "${path.basename(fullPath)}" -> ${mapping.target_series} - ${parsed.label}.`);
    if (!deferPipeline) runPipeline().catch(error => log(`Manual chapter processing failed: ${error.message}`, 'ERROR'));
    return { success: true, queuedForProcessing: true, message: `Chapter set to ${parsed.label}.${deferPipeline ? ' Queued for the batch processing run.' : ' Processing started; an existing chapter will be queued for comparison.'}` };
}

async function setManualChapterForIssue(issueId, chapterInput) {
    await yieldToPipeline();
    beginQcMutation();
    try {
        return await setManualChapterForIssueInternal(issueId, chapterInput);
    } finally {
        endQcMutation();
    }
}

async function setManualChaptersForIssues(items) {
    if (!Array.isArray(items) || !items.length) throw new Error('Add at least one selected Attention item with a chapter name.');
    if (items.length > 250) throw new Error('Bulk chapter-name changes are limited to 250 items per batch.');
    await yieldToPipeline();
    let needsPipeline = false;
    let completed = 0;
    const failed = [];
    beginQcMutation();
    try {
        for (const item of items) {
            const id = Number(item?.id);
            const chapter = String(item?.chapter || '').trim();
            if (!Number.isSafeInteger(id) || id <= 0 || !chapter) {
                failed.push({ id: Number.isSafeInteger(id) ? id : null, error: 'Each item needs a valid ID and a non-empty chapter label.' });
                continue;
            }
            const issue = db.prepare("SELECT path FROM file_issues WHERE id=? AND status='pending'").get(id);
            if (!issue) {
                failed.push({ id, error: 'Pending Attention item not found.' });
                continue;
            }
            const { sourceRoot } = getRoots();
            if (sourceRoot && isWithin(sourceRoot, path.resolve(issue.path))) needsPipeline = true;
            try {
                await setManualChapterForIssueInternal(id, chapter, { deferPipeline: true });
                completed++;
            } catch (error) {
                failed.push({ id, error: error.message });
            }
            if (completed % 20 === 0) await new Promise(resolve => setImmediate(resolve));
        }
    } finally {
        endQcMutation();
    }
    if (needsPipeline && completed) runPipeline().catch(error => log(`Bulk manual chapter processing failed: ${error.message}`, 'ERROR'));
    return { success: failed.length === 0, completed, failed, pipelineStarted: Boolean(needsPipeline && completed), message: `${completed} chapter label(s) applied.${needsPipeline && completed ? ' Processing started once for the entire batch.' : ''}` };
}

const activeJxlConversions = new Set();
async function convertJxlArchive(filePath, { issue = null, alreadyLeased = false } = {}) {
    const fullPath = path.resolve(String(filePath || ''));
    const { sourceRoot, destRoot } = getRoots();
    const allowed = [sourceRoot, destRoot].filter(Boolean).some(root => isWithin(root, fullPath) && !samePath(root, fullPath));
    if (!allowed || path.extname(fullPath).toLowerCase() !== '.cbz' ||
        (destRoot && isWithin(path.join(destRoot, '.panelkeeper-recovery'), fullPath))) {
        throw new Error('Conversion is only allowed for CBZ files inside the configured Downloads or Library folders.');
    }
    if (activeJxlConversions.has(pathKey(fullPath))) throw new Error('This CBZ is already being converted.');
    if (!alreadyLeased) {
        await yieldToPipeline();
        await waitForCoverMutations();
        beginQcMutation();
    }
    if (activeJxlConversions.has(pathKey(fullPath))) {
        if (!alreadyLeased) endQcMutation();
        throw new Error('This CBZ is already being converted.');
    }
    activeJxlConversions.add(pathKey(fullPath));
    try {
        const stat = await fs.lstat(fullPath);
        if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Only ordinary CBZ files can be converted.');
        const series = issue?.target_series || (destRoot && isWithin(destRoot,fullPath) ? seriesNameFromPath(fullPath,destRoot) : '') || 'Unsorted';
        const result = await zip.convertJxlPagesInPlace(fullPath, {
            beforeCommit: () => createRecoverySnapshotForPath(fullPath,series,'jxl-conversion'),
            onStart: ({ total }) => log(`[JXL CONVERSION START] ${path.basename(fullPath)}: converting ${total} JXL page(s); the original will be saved to Recovery before replacement.`),
            onProgress: ({ done, total }) => {
                if (done % 10 === 0 && done < total) {
                    log(`[JXL CONVERSION PROGRESS] ${path.basename(fullPath)}: ${done}/${total} JXL pages encoded.`);
                }
            }
        });
        if (!result.changed) return { success: true, ...result, message: 'No JXL pages were found. No files were changed.' };

        const stats = await fs.stat(fullPath);
        const remaining = unsupportedImagesInDirectory(await zip.readZipDirectory(fullPath));

        if (destRoot && isWithin(destRoot,fullPath)) await inspectPipelineQcArchive(fullPath);
        else qcDb.prepare('DELETE FROM qc_cache WHERE path=?').run(fullPath);
        db.prepare('DELETE FROM processed_files WHERE path=?').run(fullPath);
        const pendingFormatIssue = issue?.kind === 'unsupported_image_format' ? issue
            : db.prepare("SELECT * FROM file_issues WHERE path=? AND kind='unsupported_image_format' AND status='pending'").get(fullPath);
        if (pendingFormatIssue) {
            const issueId = pendingFormatIssue.id;
            if (remaining.length) {
                db.prepare('UPDATE file_issues SET size=?, mtime=?, updated_at=?, reason=? WHERE id=? AND status=\'pending\'')
                    .run(stats.size,Math.floor(stats.mtimeMs),new Date().toISOString(),describeUnsupportedImages(remaining),issueId);
            } else {
                db.prepare('UPDATE file_issues SET status=\'resolved\', size=?, mtime=?, updated_at=?, reason=? WHERE id=? AND status=\'pending\'')
                    .run(stats.size,Math.floor(stats.mtimeMs),new Date().toISOString(),'Converted all JXL pages to compatible lossless images.',issueId);
            }
        }
        if (destRoot && isWithin(destRoot,fullPath)) {
            await scanLibrarySeriesDirectory(series).catch(error => log(`[JXL CONVERSION] Inventory refresh failed: ${error.message}`, 'WARN'));
        }
        log(`[JXL CONVERSION] ${path.basename(fullPath)}: ${result.converted} JXL page(s) → ${result.webp} lossless WebP, ${result.png} lossless PNG; pre-conversion copy in Recovery #${result.recoveryId}.`);
        recordHistory({ category: 'image', action: 'jxl_converted', origin: issue ? 'manual' : 'automatic',
            series, filePath: fullPath, recoveryId: result.recoveryId,
            summary: `Converted ${result.converted} JXL page(s) (${result.webp} lossless WebP, ${result.png} PNG).` });
        return {
            success: true, ...result, remainingUnsupported: remaining.length,
            message: `Converted ${result.converted} JXL page(s) (${result.webp} WebP, ${result.png} PNG). Pre-conversion copy of ${path.basename(fullPath)} saved to Recovery #${result.recoveryId}.${remaining.length ? ` ${remaining.length} other unsupported page(s) still require attention.` : ''}`
        };
    } finally {
        activeJxlConversions.delete(pathKey(fullPath));
        if (!alreadyLeased) endQcMutation();
    }
}

async function convertJxlAttentionIssue(issueId) {
    const issue = db.prepare("SELECT * FROM file_issues WHERE id=? AND status='pending'").get(Number(issueId));
    if (!issue) throw new Error('Pending Attention item not found.');
    if (issue.kind !== 'unsupported_image_format') throw new Error('This Attention record is not an unsupported-image finding.');
    return convertJxlArchive(issue.path, { issue });
}

async function createRecoverySnapshotForPath(originalPath, series, reason = 'page-edit') {
    const { destRoot } = getRoots();
    if (!destRoot) throw new Error('Configure a library path before saving Recovery backups.');
    const date = new Date();
    const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    const safeSeries = String(series || 'Unsorted').replace(/[\\/]/g, '_');
    const recoveryRoot = path.join(path.resolve(destRoot), '.panelkeeper-recovery', day, safeSeries);
    await fs.ensureDir(recoveryRoot);
    const stamp = `${Date.now()}-${crypto.randomBytes(8).toString('hex')}`;
    const backupPath = path.join(recoveryRoot, `${stamp}-before-${reason}-${path.basename(originalPath)}`);

    const verified = await recoveryFileIO.copyVerifiedFile(originalPath, backupPath);
    const now = new Date().toISOString();
    let recoveryId;
    try {
        const result = db.prepare(`INSERT INTO recovery_items (original_path, backup_path, series, created_at, size, status, recovery_kind, recovery_action, recovery_reason)
            VALUES (?, ?, ?, ?, ?, 'available', 'pre-edit', 'snapshot', ?)`)
            .run(path.resolve(originalPath), path.resolve(backupPath), String(series || 'Unsorted'), now, verified.size,
                `Saved original CBZ before ${String(reason).replace(/-/g,' ')}.`);
        recoveryId = Number(result.lastInsertRowid);
    } catch (error) {
        try { await fs.unlink(backupPath); }
        catch (cleanup) { log(`[RECOVERY] CRITICAL: Unindexed verified snapshot remains at ${backupPath}: ${cleanup.message}`, 'ERROR'); }
        throw error;
    }
    recordHistory({ category: 'recovery', action: 'snapshot', origin: 'system', series,
        filePath: originalPath, relatedPath: backupPath, recoveryId,
        summary: `Saved the version before ${reason.replace(/-/g, ' ')} of ${path.basename(originalPath)} in Recovery #${recoveryId}.` });
    return { id: recoveryId, originalPath: path.resolve(originalPath), backupPath, size: verified.size };
}

async function createRecoveryForPath(originalPath, series, status = 'available', history = {}, beforeMoveGuard = null) {
    const { destRoot } = getRoots();
    if (!destRoot) throw new Error('Configure a library path before moving files to Recovery.');
    const date = new Date();
    const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    const recoveryRoot = path.join(path.resolve(destRoot), '.panelkeeper-recovery', day, String(series || 'Unsorted').replace(/[\\/]/g, '_'));
    await fs.ensureDir(recoveryRoot);
    const stamp = `${Date.now()}-${crypto.randomBytes(8).toString('hex')}`;
    const backupPath = path.join(recoveryRoot, `${stamp}-${path.basename(originalPath)}`);
    if (beforeMoveGuard && beforeMoveGuard() !== true) {
        throw new Error('Automatic Recovery move is no longer authorized; nothing was moved.');
    }

    const verified = await recoveryFileIO.copyVerifiedFile(originalPath, backupPath);
    if (beforeMoveGuard && beforeMoveGuard() !== true) {
        await fs.unlink(backupPath).catch(error =>
            log(`[RECOVERY] CRITICAL: Could not remove unindexed backup at ${backupPath}: ${error.message}`, 'ERROR'));
        throw new Error('Automatic Recovery move was cancelled after verification; the original remains.');
    }
    const now = new Date().toISOString();
    let recoveryId;
    try {
        const result = db.prepare(`INSERT INTO recovery_items (original_path, backup_path, series, created_at, size, status, recovery_kind,
                recovery_action,recovery_reason,origin_issue_kind,origin_issue_reason)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(path.resolve(originalPath), path.resolve(backupPath), String(series || 'Unsorted'), now, verified.size,
                status, history.recoveryKind || 'archived', String(history.action||'moved_to_recovery').slice(0,80),
                String(history.reason||'Moved to Recovery; operation reason was not recorded.').slice(0,600),
                String(history.issueKind || (history.recoveryKind==='all-broken-pages'?'broken_image_page':'')).slice(0,80),
                String(history.issueReason||'').slice(0,500));
        recoveryId = Number(result.lastInsertRowid);
    } catch (error) {
        try { await fs.unlink(backupPath); }
        catch (cleanup) { log(`[RECOVERY] CRITICAL: Unindexed verified archive remains at ${backupPath}: ${cleanup.message}`, 'ERROR'); }
        throw error;
    }
    try {
        if (beforeMoveGuard && beforeMoveGuard() !== true) {
            throw new Error('Automatic Recovery move permission changed before original removal.');
        }
        await recoveryFileIO.unlinkUnchangedSource(originalPath, verified);
    } catch (error) {

        log(`[RECOVERY] Original was retained because removal failed; verified backup #${recoveryId} is available. ${originalPath}: ${error.message}`, 'WARN');
        recordHistory({ category: 'recovery', action: 'snapshot', origin: history.origin || 'system', series,
            filePath: originalPath, relatedPath: backupPath, recoveryId,
            summary: `Recovery #${recoveryId} preserved the original, but the archive move could not be completed: ${error.message}` });
        throw new Error(`Recovery #${recoveryId} preserved a verified backup, but could not finish archiving the original: ${error.message}`, { cause: error });
    }
    recordHistory({ category: 'recovery', action: history.action || 'moved_to_recovery',
        origin: history.origin || 'system', series,
        filePath: originalPath, relatedPath: backupPath, recoveryId,
        summary: history.reason
            ? `${String(history.reason).trim().replace(/\.+$/, '')}. ${path.basename(originalPath)} moved to Recovery #${recoveryId}.`
            : `Moved ${path.basename(originalPath)} to Recovery #${recoveryId}.`,
        details: {...(history.details||{}),
            ...(history.issueKind ? {attentionIssue:history.issueKind,attentionReason:history.issueReason||''} : {})} });
    return { id: recoveryId, originalPath: path.resolve(originalPath), backupPath, size: verified.size };
}

async function restoreArchivedCopyAfterFailure(saved) {
    if (!saved?.id || !saved?.backupPath || !saved?.originalPath) throw new Error('Missing Recovery rollback details.');
    if (await fs.pathExists(saved.originalPath)) throw new Error('The original path is occupied; the archived CBZ remains in Recovery.');

    await fs.ensureDir(path.dirname(saved.originalPath));
    await recoveryFileIO.copyVerifiedFile(saved.backupPath, saved.originalPath);
    try {
        db.prepare("UPDATE recovery_items SET status='restored_after_error' WHERE id=? AND status='available'").run(saved.id);
    } catch (error) {
        log(`[RECOVERY] CRITICAL: Rollback restored the original, but Recovery #${saved.id} could not be updated. Both copies were retained: ${error.message}`, 'ERROR');
        throw error;
    }
    await fs.unlink(saved.backupPath).catch(error =>
        log(`[RECOVERY] Rollback restored the original; redundant copy #${saved.id} could not be deleted: ${error.message}`, 'WARN'));
}

async function resolveConflictInternal(id, action) {
    const conflict = db.prepare("SELECT * FROM pending_conflicts WHERE id=? AND status='pending'").get(Number(id));
    if (!conflict) throw new Error('Pending conflict not found. It may already have been resolved.');
    const { sourceRoot, destRoot } = getRoots();
    if (!sourceRoot || !destRoot) throw new Error('Configure both paths in Settings before resolving this conflict.');
    const sourcePath = path.resolve(conflict.source_path);
    const existingPath = path.resolve(conflict.destination_path);
    const targetDir = path.resolve(destRoot, conflict.target_series);
    const sourceParsed = conflict.source_path ? getQueuedChapterForPath(conflict.source_path, conflict.target_series) : null;
    const conflictChapter = sourceParsed || parseSeriesChapterLabel(conflict.chapter_label, conflict.target_series) || {
        label: conflict.chapter_label,
        key: conflict.chapter_key,
        special: String(conflict.chapter_key || '').startsWith('special:')
    };
    const conflictDestination = buildChapterDestination(targetDir, conflict.target_series, conflictChapter);
    const canonicalPath = conflictDestination.path;
    if (!isWithin(destRoot, targetDir) || !isWithin(destRoot, canonicalPath)) throw new Error('Conflict has an invalid target path; no files were changed.');
    if (getPathPresence(sourcePath) !== true) throw new Error('The conflict source is unavailable. Refresh the queue before resolving it.');
    if (['use_download', 'keep_library'].includes(action) && (samePath(sourcePath, existingPath) || getPathPresence(existingPath) !== true)) {
        throw new Error('The other library copy is no longer available. Refresh Conflicts; the remaining file will not be deleted.');
    }
    if (['use_download', 'keep_library'].includes(action) && (!isWithin(destRoot, existingPath) || samePath(destRoot, existingPath))) {
        throw new Error('The comparison library path is outside the configured library. No files were changed.');
    }
    if (action === 'send_to_attention') {
        const allowed = [sourceRoot, destRoot].filter(Boolean).some(root => isWithin(root, sourcePath) && !samePath(root, sourcePath));
        if (!allowed || path.extname(sourcePath).toLowerCase() !== '.cbz') throw new Error('The conflict source is outside the configured CBZ locations. It was not transferred.');
        const stats = await fs.stat(sourcePath);
        recordFileIssue(sourcePath, 'manual_chapter', `Sent from Chapter Conflicts for manual review. Current chapter interpretation: ${conflict.chapter_label}. Check the filename and enter the correct chapter number here.`, stats);
        db.prepare("UPDATE pending_conflicts SET status='resolved', resolution='sent_to_attention', updated_at=? WHERE id=?")
            .run(new Date().toISOString(), conflict.id);
        clearQcIssueFlag(sourcePath, 'bad_name');
        clearQcIssueFlag(sourcePath, 'duplicate_chapter');
        clearQcIssueFlag(existingPath, 'duplicate_chapter');
        log(`[CONFLICT #${id}] Sent ${path.basename(sourcePath)} to Files Needing Attention for manual chapter correction. Neither file was changed.`);
        return { success: true, message: 'Sent to Files Needing Attention. Both files are unchanged; edit the chapter number there.' };
    }
    if (action === 'use_download') {

        const alreadyCanonical = samePath(sourcePath, canonicalPath);
        await fs.ensureDir(conflictDestination.directory);
        const recoveryItems = [];
        const currentTargets = new Set([existingPath, canonicalPath]);
        try {
            for (const target of currentTargets) {
                if (samePath(target, sourcePath) || !(await fs.pathExists(target))) continue;
                recoveryItems.push(await createRecoveryForPath(target, conflict.target_series, 'available', {
                    action: 'conflict_losing_copy_archived', origin: 'manual',
                    reason: `Chapter Conflict #${conflict.id}: selected ${path.basename(sourcePath)} as the winner; displaced library chapter ${path.basename(target)} was archived`,
                    details: { conflictId: conflict.id, selectedChapter: path.basename(sourcePath), archivedRole: 'displaced library copy' }
                }));
            }
            if (!alreadyCanonical) await fs.move(sourcePath, canonicalPath, { overwrite: false });
        } catch (error) {

            for (const recovered of recoveryItems.reverse()) {
                if (!(await fs.pathExists(recovered.originalPath)) && await fs.pathExists(recovered.backupPath)) {
                    try { await restoreArchivedCopyAfterFailure(recovered); }
                    catch (rollbackError) {
                        log(`[RECOVERY] CRITICAL: Could not roll back Chapter Conflict; previous CBZ remains in Recovery #${recovered.id}: ${rollbackError.message}`, 'ERROR');
                        throw new Error(`Conflict resolution failed: ${error.message}. Recovery #${recovered.id} still has the displaced CBZ; rollback failed: ${rollbackError.message}`, {cause:error});
                    }
                }
            }
            throw new Error(`Could not replace the library copy: ${error.message}`);
        }
        db.prepare("UPDATE pending_conflicts SET status='resolved', resolution='used_download', updated_at=? WHERE id=?")
            .run(new Date().toISOString(), conflict.id);

        for (const displaced of currentTargets) {
            if (!samePath(displaced, sourcePath)) resolveFileIssue(displaced);
        }
        db.prepare('DELETE FROM chapter_overrides WHERE path=?').run(sourcePath);
        db.prepare('DELETE FROM processed_files WHERE path=?').run(sourcePath);
        db.prepare('UPDATE cover_insertions SET archive_path=? WHERE archive_path=?').run(path.resolve(canonicalPath), sourcePath);
        const pendingIssue = db.prepare("SELECT * FROM file_issues WHERE path=? AND status='pending'").get(sourcePath);
        if (pendingIssue && ['unsupported_image_format', 'bad_archive', 'unsupported_archive', 'xml_cleanup_failed'].includes(pendingIssue.kind)) {
            if (!alreadyCanonical) {

                const existingIssue = db.prepare('SELECT id FROM file_issues WHERE path=?').get(path.resolve(canonicalPath));
                if (existingIssue && existingIssue.id !== pendingIssue.id) {
                    db.prepare(`UPDATE file_issues SET kind=?, reason=?, target_series=?, size=?, mtime=?,
                        status='pending', updated_at=? WHERE id=?`)
                        .run(pendingIssue.kind, pendingIssue.reason, pendingIssue.target_series, pendingIssue.size,
                            pendingIssue.mtime, new Date().toISOString(), existingIssue.id);
                    db.prepare("UPDATE file_issues SET status='resolved', updated_at=? WHERE id=?")
                        .run(new Date().toISOString(), pendingIssue.id);
                } else {
                    db.prepare('UPDATE file_issues SET path=?, updated_at=? WHERE id=?')
                        .run(path.resolve(canonicalPath), new Date().toISOString(), pendingIssue.id);
                }
            }
        } else {
            resolveFileIssue(sourcePath);
        }

        qcDb.prepare('DELETE FROM qc_cache WHERE path IN (?, ?, ?)').run(sourcePath, existingPath, path.resolve(canonicalPath));
        await applyCoverRuleToFile(canonicalPath, conflict.target_series).catch(error => log(`[COVER APPLY WARN] ${path.basename(canonicalPath)}: ${error.message}`, 'WARN'));
        const winnerLocation = getConflictSourceLocation(conflict);
        log(`[CONFLICT #${id}] Kept chosen ${winnerLocation === 'library' ? 'library' : 'download'} copy for ${conflict.target_series} - ${conflict.chapter_label}. Other library copy moved to Recovery.`);
        return { success: true, acceptedPath: canonicalPath, message: 'The chosen chapter is in the library. The other library copy is in Recovery.' };
    }

    if (action === 'keep_library') {

        if (destRoot && isWithin(destRoot, sourcePath)) {
            await createRecoveryForPath(sourcePath, conflict.target_series, 'available', {
                action: 'conflict_losing_copy_archived', origin: 'manual',
                reason: `Chapter Conflict #${conflict.id}: kept library chapter ${path.basename(existingPath)}; archived ${sourceRoot && isWithin(sourceRoot, sourcePath) ? 'incoming download' : 'other library copy'} ${path.basename(sourcePath)}`,
                details: { conflictId: conflict.id, selectedChapter: path.basename(existingPath), archivedRole: sourceRoot && isWithin(sourceRoot, sourcePath) ? 'incoming download' : 'other library copy' }
            });
        } else if (sourceRoot && isWithin(sourceRoot, sourcePath)) {
            await createRecoveryForPath(sourcePath, conflict.target_series, 'available', {
                action: 'conflict_losing_copy_archived', origin: 'manual',
                reason: `Chapter Conflict #${conflict.id}: kept library chapter ${path.basename(existingPath)}; archived ${sourceRoot && isWithin(sourceRoot, sourcePath) ? 'incoming download' : 'other library copy'} ${path.basename(sourcePath)}`,
                details: { conflictId: conflict.id, selectedChapter: path.basename(existingPath), archivedRole: sourceRoot && isWithin(sourceRoot, sourcePath) ? 'incoming download' : 'other library copy' }
            });
            resolveFileIssue(sourcePath);
        } else {
            throw new Error('The source file is outside both configured roots. It was not deleted. Check Settings → Test Paths.');
        }
        db.prepare("UPDATE pending_conflicts SET status='resolved', resolution='kept_library', updated_at=? WHERE id=?")
            .run(new Date().toISOString(), conflict.id);
        db.prepare('DELETE FROM chapter_overrides WHERE path=?').run(sourcePath);
        qcDb.prepare('DELETE FROM qc_cache WHERE path=?').run(sourcePath);
        db.prepare('DELETE FROM processed_files WHERE path=?').run(sourcePath);
        clearQcIssueFlag(existingPath, 'duplicate_chapter');
        resolveFileIssue(sourcePath);
        log(`[CONFLICT #${id}] Kept ${path.basename(existingPath)} and moved the other copy into Recovery.`);
        return { success: true, acceptedPath: existingPath, message: 'The chosen library copy was kept. The other copy is in Recovery.' };
    }
    throw new Error('Unknown conflict resolution.');
}

async function resolveConflict(id, action) {

    const conflict = db.prepare("SELECT target_series, source_path, destination_path FROM pending_conflicts WHERE id=? AND status='pending'").get(Number(id));

    const { sourceRoot } = getRoots();
    const originatedInDownloads = Boolean(conflict?.source_path && sourceRoot
        && isWithin(sourceRoot, path.resolve(conflict.source_path))
        && !samePath(sourceRoot, conflict.source_path));
    await yieldToPipeline();
    beginQcMutation();
    let acceptedPath = '';
    try {
        const result = await resolveConflictInternal(id, action);
        if (result?.success) {
            qcReviewCache.invalidate(conflict?.source_path);
            qcReviewCache.invalidate(conflict?.destination_path);
        }
        if (['use_download', 'keep_library'].includes(action) && result.acceptedPath) {
            acceptedPath = result.acceptedPath;
            delete result.acceptedPath;
        }

        reconcileMissingConflicts(10000);
        if (conflict?.target_series && db.prepare('SELECT 1 FROM library_series_state WHERE lower(series)=lower(?)').get(conflict.target_series)) {
            await waitForLibrarySeriesScan(conflict.target_series);
            await scanLibrarySeriesDirectory(conflict.target_series).catch(error => log(`[LIBRARY INVENTORY] Refresh failed for ${conflict.target_series}: ${error.message}`, 'WARN'));
        }
        if (result?.success) {
            const sourceName = path.basename(conflict?.source_path || '');
            const libraryName = path.basename(conflict?.destination_path || '');
            const sourceRole = originatedInDownloads ? 'incoming download' : 'library copy A';
            const decision = action === 'use_download'
                ? `kept ${sourceName} (${sourceRole}); archived displaced library copy ${libraryName} in Recovery`
                : action === 'keep_library'
                    ? `kept ${libraryName} (library copy B); archived ${sourceName} (${sourceRole}) in Recovery`
                    : `flagged ${sourceName} (${sourceRole}) for Attention; neither chapter was modified`;
            recordHistory({ category: 'conflict', action: action === 'send_to_attention' ? 'sent_to_attention' : 'resolved',
                origin: 'manual', series: conflict?.target_series || '',
                filePath: acceptedPath || conflict?.source_path || '', relatedPath: conflict?.destination_path || '',
                summary: `Chapter Conflict #${id} resolved: ${decision}.`,
                details: { conflictId: Number(id), decision: action, selectedRole: action === 'use_download' ? sourceRole : action === 'keep_library' ? 'library copy B' : null } });

            if (action === 'use_download' && acceptedPath && conflict?.target_series &&
                isKavitaRescanActionEnabled('conflict_winner_installed')) {
                queueKavitaSeriesRescan(conflict.target_series, 'conflict_winner_installed');
            }
        }
        return result;
    } finally {

        endQcMutation();
        if (acceptedPath && originatedInDownloads && queuePipelineQcWorker({ conflictPath: acceptedPath })) {
            log(`[CONFLICT #${id}] Queued post-conflict Automatic QC for incoming chapter ${path.basename(acceptedPath)}.`);
        }
    }
}

async function resolveConflictsBulk(ids, action) {
    if (!['use_download', 'keep_library', 'send_to_attention'].includes(action)) throw new Error('Bulk action must be use_download, keep_library, or send_to_attention.');
    if (!Array.isArray(ids)) throw new Error('Bulk conflict IDs are required.');
    const uniqueIds = [...new Set(ids.map(Number).filter(id => Number.isSafeInteger(id) && id > 0))].slice(0, 5000);
    let resolved = 0;
    const failed = [];
    for (let index = 0; index < uniqueIds.length; index++) {
        const id = uniqueIds[index];
        try {
            await resolveConflict(id, action);
            resolved++;
        } catch (error) {
            failed.push({ id, error: error.message });
        }
        if ((index + 1) % 5 === 0) await new Promise(resolve => setImmediate(resolve));
    }
    log(`Bulk conflict action (${action}) completed: ${resolved}/${uniqueIds.length} resolved, ${failed.length} failed.`);
    return { success: failed.length === 0, total: uniqueIds.length, resolved, failed };
}

async function deleteFileIssue(id) {
    const issue = db.prepare("SELECT * FROM file_issues WHERE id=? AND status='pending'").get(Number(id));
    if (!issue) throw new Error('Pending attention item not found.');
    const { sourceRoot, destRoot } = getRoots();
    const fullPath = path.resolve(issue.path);
    const allowed = [sourceRoot, destRoot].filter(Boolean).some(root => isWithin(root, fullPath) && !samePath(root, fullPath));
    if (!allowed || (destRoot && isWithin(path.join(destRoot, '.panelkeeper-recovery'), fullPath)) || path.extname(fullPath).toLowerCase() !== '.cbz') throw new Error('File path failed the source/library safety check; nothing was moved.');
    if (getPathPresence(fullPath) !== true) throw new Error('The Attention file is missing or its storage is unavailable. No file was deleted or moved.');
    const stat = await fs.lstat(fullPath);
    if (!stat.isFile()) throw new Error('Only regular CBZ files can be moved to Recovery. No changes were made.');
    const { destRoot: libraryRoot } = getRoots();
    if (!libraryRoot || getPathPresence(libraryRoot) !== true) throw new Error('The manga library/Recovery storage is unavailable. No file was deleted or moved.');
    const series = issue.target_series || (isWithin(libraryRoot, fullPath) ? seriesNameFromPath(fullPath, libraryRoot) : '') || 'Unsorted';
    await yieldToPipeline();
    await waitForCoverMutations();
    beginQcMutation();
    try {
        const issueName=String(issue.kind||'unknown').replace(/_/g,' ');
        const issueReason=String(issue.reason||'').slice(0,500);
        const recovered = await createRecoveryForPath(fullPath, series, 'available', {
            action: 'attention_file_removed', origin: 'manual',
            reason: `Moved from Attention because of ${issueName}${issueReason ? `: ${issueReason}` : ''}`,
            issueKind:issue.kind,issueReason,
            details: {attentionId:issue.id,attentionIssue:issue.kind,attentionReason:issueReason}
        });
        db.prepare("UPDATE file_issues SET status='transferred', updated_at=?, reason=? WHERE id=?")
            .run(new Date().toISOString(), `Moved to Recovery #${recovered.id} by the user.`, issue.id);
        qcDb.prepare('DELETE FROM qc_cache WHERE path=?').run(fullPath);
        db.prepare('DELETE FROM processed_files WHERE path=?').run(fullPath);
        db.prepare('DELETE FROM chapter_overrides WHERE path=?').run(fullPath);
        db.prepare('DELETE FROM cover_insertions WHERE archive_path=?').run(fullPath);
        db.prepare('DELETE FROM chapter_cover_insertions WHERE archive_path=?').run(fullPath);
        log(`[ATTENTION → RECOVERY #${recovered.id}] ${issue.kind}: ${fullPath}. ${issueReason}`, 'WARN');
        return { success: true, recoveryId: recovered.id,
            message: `${path.basename(fullPath)} moved to Recovery #${recovered.id} (${issueName}). Original finding and reason are preserved; inspect the warning before restoring.` };
    } finally {
        endQcMutation();
    }
}

function validateRecoveryPaths(item, { requireOriginal = true } = {}) {
    const { sourceRoot, destRoot } = getRoots();
    if (!destRoot) throw new Error('Configure a destination library before using Recovery.');
    const isFolder = item.recovery_kind === 'loose-source';
    const backup = path.resolve(item.backup_path);

    const candidateRoots = isFolder ? [destRoot,sourceRoot].filter(Boolean) : [destRoot];
    const matchedRoot = candidateRoots.find(root =>
        isWithin(path.resolve(root,'.panelkeeper-recovery'),backup));
    const recoveryRoot = path.resolve(matchedRoot || destRoot, '.panelkeeper-recovery');
    if (!isWithin(recoveryRoot, backup) || samePath(recoveryRoot, backup)) {
        throw new Error('Recovery backup path failed the safety check. Nothing was changed.');
    }
    if (isFolder) {

        const segments = path.relative(recoveryRoot,backup).split(path.sep);
        if (segments.length !== 3 || segments.some(segment => !segment || segment === '.' || segment === '..')) {
            throw new Error('Loose chapter folder Recovery path failed its depth check. Nothing was changed.');
        }
    } else if (path.extname(backup).toLowerCase() !== '.cbz') {
        throw new Error('Recovery backup path failed the CBZ safety check. Nothing was changed.');
    }
    if (requireOriginal) {
        const original = path.resolve(item.original_path);
        const originalRoot = [sourceRoot, destRoot].filter(Boolean).find(root => isWithin(root, original) && !samePath(root, original));
        if (!originalRoot || isWithin(recoveryRoot, original) ||
            (isFolder && path.relative(originalRoot, original).split(path.sep).some(part => part.toLowerCase().startsWith('.panelkeeper-'))) ||
            (!isFolder && path.extname(original).toLowerCase() !== '.cbz')) {
            throw new Error('Recovery original path is outside the configured source/library. Nothing was changed.');
        }
        if (isFolder && path.relative(originalRoot,original).split(path.sep).length < 2) {
            throw new Error('A loose chapter Recovery item must point to an original chapter subfolder. Nothing was changed.');
        }
        if (getPathPresence(originalRoot) !== true) throw new Error('The original Downloads/Library root is unavailable. Restore was not attempted.');
    }
    return { backup, recoveryRoot };
}

async function removeRecoveryLooseFolder(item) {
    const { backup, recoveryRoot } = validateRecoveryPaths(item, {requireOriginal:false});
    if (item.recovery_kind !== 'loose-source') throw new Error('Not a loose chapter source Recovery entry.');
    const [directory, actualRoot, actualBackup] = await Promise.all([
        fs.lstat(backup), fs.realpath(recoveryRoot), fs.realpath(backup)
    ]);
    if (!directory.isDirectory() || directory.isSymbolicLink() ||
        !isWithin(actualRoot, actualBackup) || samePath(actualRoot,actualBackup)) {
        throw new Error('Recovery folder cannot be verified as an ordinary folder. Nothing was deleted.');
    }
    const contents = await fs.readdir(backup,{withFileTypes:true});
    if (contents.some(entry => !entry.isFile() || entry.isSymbolicLink())) {
        throw new Error('Recovery folder contains links or nested folders. Nothing was deleted.');
    }
    await fs.remove(backup);
}

async function recoveryFilesIdentical(leftPath, rightPath) {
    const nodeFs = require('node:fs/promises');
    const [leftStat, rightStat] = await Promise.all([fs.lstat(leftPath), fs.lstat(rightPath)]);
    if (!leftStat.isFile() || !rightStat.isFile() || leftStat.isSymbolicLink() || rightStat.isSymbolicLink()) {
        throw new Error('Recovery restore will only replace ordinary files.');
    }
    if (leftStat.size !== rightStat.size) return false;
    const [left, right] = await Promise.all([nodeFs.open(leftPath, 'r'), nodeFs.open(rightPath, 'r')]);
    const blockA = Buffer.allocUnsafe(512 * 1024);
    const blockB = Buffer.allocUnsafe(512 * 1024);
    try {
        for (let offset = 0; offset < leftStat.size; ) {
            const length = Math.min(blockA.length, leftStat.size - offset);
            const [a, b] = await Promise.all([
                left.read(blockA, 0, length, offset), right.read(blockB, 0, length, offset)
            ]);
            if (a.bytesRead !== length || b.bytesRead !== length ||
                !blockA.subarray(0, length).equals(blockB.subarray(0, length))) return false;
            offset += length;
        }
        return true;
    } finally { await Promise.allSettled([left.close(), right.close()]); }
}

function recoveryNeedsDamageAcknowledgment(item) {
    return Boolean(item && (['all-broken-pages','broken-pages-any','broken-pages-no-review'].includes(item.recovery_kind) ||
        ['broken_image_page','unverified_image_pages','bad_archive','unsupported_archive',
         'unsupported_image_format'].includes(item.origin_issue_kind)));
}

async function restoreRecoveryItem(id, { confirmEditedReplace = false, acknowledgeDamagedRestore = false } = {}) {

    if (pipelinePromise) throw new Error('A pipeline is processing Downloads. Restore after that run finishes. No files were moved.');
    beginQcMutation();
    try {
        const item = db.prepare("SELECT * FROM recovery_items WHERE id=? AND status='available'").get(Number(id));
        if (!item) throw new Error('Recovery item not found or already used.');
        if (recoveryProtectsPendingLooseCleanup(item)) throw new Error('Finish the pending original-folder cleanup before restoring this Recovery item, to avoid an automatic cleanup removing your restored folder.');
        if (recoveryNeedsDamageAcknowledgment(item) && acknowledgeDamagedRestore !== true) {
            throw new Error(`Recovery #${item.id} contains a known broken, unreadable or unsupported CBZ finding (${item.origin_issue_kind || item.recovery_kind}). Explicitly acknowledge this risk before restoring. The backup remains unchanged.`);
        }
        validateRecoveryPaths(item);
        const { sourceRoot } = getRoots();
        const toDownloads = Boolean(sourceRoot && isWithin(sourceRoot, item.original_path)
            && !samePath(sourceRoot, item.original_path));
        const destinationRole = toDownloads ? 'Downloads' : 'library';
        const backupPresence = getPathPresence(item.backup_path);
        if (backupPresence === null) throw new Error('The Recovery storage location is not accessible or its contents cannot be verified. The record was left unchanged.');
        if (backupPresence === false) throw new Error('The recovery file is confirmed missing from disk. You can remove its stale Recovery record with Delete Permanently.');
        const backupStat = await fs.lstat(item.backup_path);
        if (item.recovery_kind === 'loose-source') {
            if (!backupStat.isDirectory() || backupStat.isSymbolicLink()) {
                throw new Error('Original loose chapter Recovery entry is not a normal folder. Nothing was restored.');
            }
            const {backup,recoveryRoot} = validateRecoveryPaths(item);
            const [realRoot,realFolder] = await Promise.all([fs.realpath(recoveryRoot),fs.realpath(backup)]);
            if (!isWithin(realRoot,realFolder) || samePath(realRoot,realFolder)) {
                throw new Error('Loose chapter Recovery folder points outside Recovery. Nothing was restored.');
            }
            const entries=await fs.readdir(backup,{withFileTypes:true});
            if (entries.some(entry => !entry.isFile() || entry.isSymbolicLink())) {
                throw new Error('Loose chapter Recovery folder contains unsafe entries. Nothing was restored.');
            }

            const presence=getPathPresence(item.original_path);
            if (presence !== false) throw new Error(presence === null
                ? 'The loose chapter restore destination cannot be verified.'
                : 'An original chapter folder already exists. It was not replaced.');
            await fs.ensureDir(path.dirname(item.original_path));
            const {destRoot,sourceRoot}=getRoots();
            const configuredRoot=[destRoot,sourceRoot].filter(Boolean).find(root=>isWithin(root,item.original_path));
            const [realConfiguredRoot,realDestinationParent]=await Promise.all([
                fs.realpath(configuredRoot),fs.realpath(path.dirname(item.original_path))
            ]);
            if (!isWithin(realConfiguredRoot,realDestinationParent)) {
                throw new Error('Loose chapter restore destination resolves outside the configured root. Nothing was moved.');
            }
            await fs.rename(backup,item.original_path);
            try { db.prepare("UPDATE recovery_items SET status='restored' WHERE id=? AND status='available'").run(item.id); }
            catch(error) {
                await fs.rename(item.original_path,backup).catch(rollbackError =>
                    log(`[RECOVERY] CRITICAL: Could not return source folder to Recovery #${item.id}: ${rollbackError.message}`, 'ERROR'));
                throw error;
            }
            log(`[RECOVERY] Restored original image folder from Recovery #${item.id}: ${item.original_path}.`);
            recordHistory({category:'recovery',action:'restored',origin:'manual',series:item.series,
                filePath:item.original_path,relatedPath:backup,recoveryId:item.id,
                summary:`Restored original loose chapter image folder ${path.basename(item.original_path)} from Recovery #${item.id}.`});
            return {success:true,restoredId:item.id,displacedRecoveryId:null,
                restoredFilename:path.basename(item.original_path),restoredPath:item.original_path,
                message:`Recovery #${item.id}: original image folder restored to ${destinationRole} without replacing the generated CBZ.`};
        }
        if (!backupStat.isFile() || backupStat.isSymbolicLink()) throw new Error('Recovery backup is not a regular CBZ file. Restore was not attempted.');
        await fs.ensureDir(path.dirname(item.original_path));

        const destinationPresence = getPathPresence(item.original_path);
        if (destinationPresence === null) throw new Error(`Cannot verify the ${destinationRole} restore destination: ${item.original_path}. No files were moved.`);
        if (destinationPresence === true) {
            if (await recoveryFilesIdentical(item.backup_path, item.original_path)) {

                db.prepare("UPDATE recovery_items SET status='restored' WHERE id=? AND status='available'").run(item.id);
                await fs.unlink(item.backup_path).catch(error =>
                    log(`[RECOVERY] Restored #${item.id}; redundant backup cleanup needs attention: ${error.message}`, 'WARN'));
                log(`[RECOVERY] Recovery #${item.id}: identical CBZ already exists in ${destinationRole} at ${item.original_path}; no file was displaced.`);
                recordHistory({ category: 'recovery', action: 'already_present', origin: 'manual',
                    series: item.series, filePath: item.original_path, recoveryId: item.id,
                    summary: `Recovery #${item.id} completed: an identical CBZ already exists in ${destinationRole} at ${item.original_path}. No other file was moved.`,
                    details: { destinationRole, restoredRecoveryId: item.id, displacedRecoveryId: null } });
                return { success: true, restoredId: item.id, displacedRecoveryId: null,
                    restoredFilename: path.basename(item.original_path), restoredPath: item.original_path,
                    alreadyPresent: true, message: `Recovery #${item.id}: ${path.basename(item.original_path)} already exists in ${destinationRole}. No other file was moved to Recovery.` };
            }

            if (toDownloads) {

                const linkedEdit = item.recovery_kind === 'pre-edit' && db.prepare(`SELECT id FROM activity_history
                    WHERE recovery_id=? AND file_path=? AND created_at>=?
                      AND action IN ('page_removed','pages_reordered','image_pages_removed','jxl_converted','comicinfo_edited')
                    ORDER BY id DESC LIMIT 1`)
                    .get(item.id, path.resolve(item.original_path), item.created_at);
                if (!linkedEdit || confirmEditedReplace !== true) {
                    log(`[RECOVERY] Restore #${item.id} stopped: a different file currently occupies Downloads path ${item.original_path}. No files were moved.`, 'WARN');
                    throw new Error(linkedEdit
                        ? `Recovery #${item.id} is a linked pre-edit backup. Confirm replacement to archive the current edited CBZ first.`
                        : `Cannot restore Recovery #${item.id} over a different Downloads CBZ without a matching recorded edit for that backup. The destination was left unchanged.`);
                }
            }
            if (item.recovery_kind === 'pre-edit' && !confirmEditedReplace) {
                throw new Error('Restoring a pre-edit copy over the current CBZ requires confirmation. The current edited CBZ will be saved as an Edited version in Recovery first.');
            }
        }
        let displaced = null;
        if (destinationPresence === true) displaced = await createRecoveryForPath(item.original_path, item.series, 'available', {
            action: item.recovery_kind === 'pre-edit' ? 'edited_version_archived_for_restore' : 'displaced_for_restore', origin: 'manual',
            recoveryKind: item.recovery_kind === 'pre-edit' ? 'edited-version' : 'archived',
            reason: item.recovery_kind === 'pre-edit'
                ? `Current edited CBZ saved before restoring the pre-edit version from Recovery #${item.id}`
                : `A library chapter was archived to make room for restoring Recovery #${item.id}`,
            details: { restoredRecoveryId: item.id, displacedRole: item.recovery_kind === 'pre-edit' ? 'edited CBZ' : 'library chapter' }
        });
        try {

            await recoveryFileIO.copyVerifiedFile(item.backup_path, item.original_path);
        } catch (error) {
            if (displaced && !(await fs.pathExists(displaced.originalPath)) && await fs.pathExists(displaced.backupPath)) {
                try {
                    await recoveryFileIO.copyVerifiedFile(displaced.backupPath, displaced.originalPath);
                    db.prepare("UPDATE recovery_items SET status='restored_after_error' WHERE id=?").run(displaced.id);
                    await fs.unlink(displaced.backupPath).catch(cleanup =>
                        log(`[RECOVERY] Restored displaced file, but leftover copy #${displaced.id} could not be removed: ${cleanup.message}`, 'WARN'));
                } catch (rollbackError) {
                    log(`[RECOVERY] CRITICAL: Restore rollback failed. Existing chapter is preserved as Recovery #${displaced.id}: ${rollbackError.message}`, 'ERROR');
                    throw new Error(`Restore failed: ${error.message}. The displaced chapter remains in Recovery #${displaced.id}; rollback failed: ${rollbackError.message}`, { cause: error });
                }
            }
            throw new Error(`Could not restore file: ${error.message}`);
        }
        try {
            db.prepare("UPDATE recovery_items SET status='restored' WHERE id=? AND status='available'").run(item.id);
        } catch (error) {

            log(`[RECOVERY] CRITICAL: Restore #${item.id} was copied, but its status could not be saved. Both copies were preserved: ${error.message}`, 'ERROR');
            throw new Error(`Restored CBZ was verified, but Recovery status could not be saved. Both copies were kept: ${error.message}`, { cause: error });
        }
        await fs.unlink(item.backup_path).catch(error =>
            log(`[RECOVERY] Restored #${item.id}, but its redundant backup could not be removed: ${error.message}`, 'WARN'));
        log(`[RECOVERY] Restored Recovery #${item.id} to ${destinationRole}: ${item.original_path}.${displaced ? ` ${item.recovery_kind === 'pre-edit' ? 'Current edited CBZ' : 'Displaced library chapter'} saved in Recovery #${displaced.id}.` : ''}`);
        recordHistory({ category: 'recovery', action: 'restored', origin: 'manual', series: item.series,
            filePath: item.original_path, relatedPath: item.backup_path, recoveryId: item.id,
            summary: `Restored Recovery #${item.id} to ${destinationRole}: ${item.original_path}.${displaced ? ` ${item.recovery_kind === 'pre-edit' ? 'The current edited CBZ' : 'The displaced library chapter'} was moved to Recovery #${displaced.id}.` : ''}`,
            details: {restoredRecoveryId:item.id,displacedRecoveryId:displaced?.id || null,
                destinationRole,originalIssueKind:item.origin_issue_kind||'',
                originalRecoveryAction:item.recovery_action||''} });
        return { success: true, restoredId: item.id, displacedRecoveryId: displaced?.id || null,
            restoredFilename: path.basename(item.original_path), restoredPath: item.original_path,
            message: displaced
                ? `Recovery #${item.id} was restored to ${destinationRole}: ${item.original_path}. ${item.recovery_kind === 'pre-edit' ? 'The edited CBZ' : 'The displaced library chapter'} was saved to Recovery #${displaced.id}.`
                : `Recovery #${item.id} was restored to ${destinationRole}: ${item.original_path}.` };
    } finally {
        endQcMutation();
    }
}

function recoveryProtectsPendingLooseCleanup(item) {
    if (!item || item.recovery_kind !== 'loose-source' || typeof qcDb === 'undefined') return false;
    return Boolean(qcDb.prepare(`SELECT 1 FROM qc_loose_chapters
        WHERE path=? AND status='cleanup_pending' AND reason LIKE ? LIMIT 1`)
        .get(path.resolve(item.original_path),`Recovery #${item.id}:%`));
}

async function deleteRecoveryItem(id) {
    const item = db.prepare("SELECT * FROM recovery_items WHERE id=? AND status='available'").get(Number(id));
    if (!item) throw new Error('Recovery item not found or already removed.');
    validateRecoveryPaths(item, { requireOriginal: false });
    if (recoveryProtectsPendingLooseCleanup(item)) throw new Error('This Recovery backup is protecting unfinished original-folder cleanup. It cannot be deleted until that cleanup finishes.');
    const backupPresence = getPathPresence(item.backup_path);
    if (backupPresence === null) throw new Error('The Recovery storage location is not accessible or its contents cannot be verified. The record was left unchanged.');
    if (backupPresence === false) {
        db.prepare("UPDATE recovery_items SET status='deleted' WHERE id=?").run(item.id);
        log(`[RECOVERY] Removed stale index record #${item.id}; its backup file was already missing.`, 'WARN');
        recordHistory({ category: 'recovery', action: 'deleted_stale_record', origin: 'manual', series: item.series,
            filePath: item.original_path, recoveryId: item.id, summary: `Removed missing Recovery record #${item.id}.` });
        return { success: true };
    }

    if (item.recovery_kind === 'loose-source') await removeRecoveryLooseFolder(item);
    else {
        const stat = await fs.lstat(item.backup_path);
        if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Recovery backup is not a regular CBZ file. Nothing was deleted.');
        await fs.unlink(item.backup_path);
    }
    db.prepare("UPDATE recovery_items SET status='deleted' WHERE id=?").run(item.id);
    log(`[RECOVERY] Permanently deleted "${path.basename(item.backup_path)}" at the user's request.`);
    recordHistory({ category: 'recovery', action: 'deleted_permanently', origin: 'manual', series: item.series,
        filePath: item.original_path, relatedPath: item.backup_path, recoveryId: item.id,
        summary: `Permanently deleted Recovery backup #${item.id}.` });
    return { success: true };
}

async function bulkRecoveryAction(ids, action, { acknowledgeDamagedRestore = false } = {}) {
    if (!['restore', 'delete'].includes(action)) throw new Error('Recovery action must be restore or delete.');
    if (!Array.isArray(ids)) throw new Error('Recovery item IDs are required.');
    const uniqueIds = [...new Set(ids.map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
    if (!uniqueIds.length) throw new Error('No Recovery items were selected.');
    if (uniqueIds.length > 5000) throw new Error('Bulk Recovery actions are limited to 5,000 items at a time. Narrow the filters and run another batch.');
    let completed = 0;
    const failed = [];
    for (let index = 0; index < uniqueIds.length; index++) {
        const id = uniqueIds[index];
        try {
            if (action === 'restore') await restoreRecoveryItem(id, {acknowledgeDamagedRestore});
            else await deleteRecoveryItem(id);
            completed++;
        } catch (error) {
            failed.push({ id, error: error.message });
        }
        if ((index + 1) % 5 === 0) await new Promise(resolve => setImmediate(resolve));
    }
    log(`[RECOVERY] Bulk ${action} action completed: ${completed}/${uniqueIds.length}, ${failed.length} failed.`);
    return { success: failed.length === 0, total: uniqueIds.length, completed, failed };
}

async function purgeExpiredRecovery() {
    if (String(getSetting('recoveryAutoExpire', 'true')) !== 'true') return { expired: 0, disabled: true };
    const days = Number(getSetting('backupRetentionDays', '14'));
    if (!Number.isSafeInteger(days) || days < 1 || days > 365) {
        log('[RECOVERY] Automatic expiration skipped: retention setting must be 1 to 365 days.', 'WARN');
        return { expired: 0, invalidSetting: true };
    }
    const threshold = Date.now() - days * 86400000;

    const items = db.prepare("SELECT * FROM recovery_items WHERE status='available' AND created_at < ?")
        .all(new Date(threshold).toISOString());
    let expired = 0;
    for (const item of items) {
        const created = Date.parse(item.created_at);
        if (!Number.isFinite(created) || created >= threshold) continue;
        if (recoveryProtectsPendingLooseCleanup(item)) continue;
        let recoveryRoot;
        try { ({ recoveryRoot } = validateRecoveryPaths(item, { requireOriginal: false })); }
        catch (error) {
            log(`[RECOVERY] Skipped invalid recovery record #${item.id}: ${error.message}`, 'WARN');
            continue;
        }
        const presence = getPathPresence(item.backup_path);
        if (presence === null) continue;
        if (presence === true) {
            try {
                if (item.recovery_kind === 'loose-source') {
                    await removeRecoveryLooseFolder(item);
                } else {
                    const stat = await fs.lstat(item.backup_path);
                    if (!stat.isFile() || stat.isSymbolicLink()) {
                        log(`[RECOVERY] Skipped non-regular backup file #${item.id}.`, 'WARN');
                        continue;
                    }
                    const actualRoot = await fs.realpath(recoveryRoot);
                    const actualBackup = await fs.realpath(item.backup_path);
                    if (!isWithin(actualRoot, actualBackup) || samePath(actualRoot, actualBackup)) {
                        log(`[RECOVERY] Skipped backup outside the resolved Recovery root (#${item.id}).`, 'WARN');
                        continue;
                    }
                    await fs.unlink(item.backup_path);
                }
            } catch (error) {
                log(`[RECOVERY] Could not expire backup #${item.id}: ${error.message}`, 'WARN');
                continue;
            }
        }

        db.prepare("UPDATE recovery_items SET status='expired' WHERE id=? AND status='available'").run(item.id);
        recordHistory({ category: 'recovery', action: 'expired', origin: 'automatic', series: item.series,
            filePath: item.original_path, recoveryId: item.id, summary: `Recovery backup #${item.id} expired under the saved retention policy.` });
        expired++;
    }
    if (expired) log(`[RECOVERY] Retention expired ${expired} Recovery backup(s) older than ${days} days.`);
    return { expired, days };
}

async function getPathStatus() {
    const { sourceRoot, destRoot } = getRoots();
    async function check(label, configuredPath, mustWrite = false) {
        if (!configuredPath) return { label, path: configuredPath, accessible: false, message: 'No path configured.' };
        try {
            const stats = await fs.stat(configuredPath);
            if (!stats.isDirectory()) return { label, path: configuredPath, accessible: false, message: 'The path exists but is not a directory.' };
            await fs.access(configuredPath, mustWrite ? fs.constants.R_OK | fs.constants.W_OK : fs.constants.R_OK);
            return { label, path: configuredPath, accessible: true, message: mustWrite ? 'Directory is readable and writable by this server process.' : 'Directory is readable by this server process.' };
        } catch (error) {
            let message = error.message;
            if (process.platform === 'win32' && /^[A-Za-z]:/.test(configuredPath)) {
                message += ' Mapped drives are per-user/per-session on Windows; run the server under the account that mapped this drive, or use a UNC path such as \\\\server\\share\\folder.';
            }
            return { label, path: configuredPath, accessible: false, message };
        }
    }
    return {
        source: await check('Source Root', sourceRoot, true),
        destination: await check('Destination', destRoot, true),
        server: { platform: process.platform, node: process.version, cwd: process.cwd(), appDirectory: APP_DIR, database: db.name }
    };
}

async function scanSeries() {
    const { sourceRoot, destRoot } = getRoots();
    if (!sourceRoot || !destRoot) throw new Error('Paths not set. Configure Source Root and Destination in Settings.');
    if (!(await fs.pathExists(sourceRoot))) throw new Error(`Source root is not accessible: "${sourceRoot}". Use Settings → Test Paths.`);
    if (!(await fs.pathExists(destRoot))) throw new Error(`Destination is not accessible: "${destRoot}". Use Settings → Test Paths.`);
    const destSeries = (await fs.readdir(destRoot, { withFileTypes: true }))
        .filter(entry => entry.isDirectory() && isLibrarySeriesFolderName(entry.name))
        .map(entry => entry.name)
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
    const destSet = new Set(destSeries.map(name => name.trim().toLowerCase()));

    const destinationChapterCounts = new Map();
    for (const seriesName of destSeries) {
        try {
            const entries = await fs.readdir(path.join(destRoot, seriesName), { withFileTypes: true });
            destinationChapterCounts.set(seriesName.trim().toLowerCase(), entries.filter(entry => entry.isFile() && path.extname(entry.name).toLowerCase() === '.cbz').length);
        } catch (_) { destinationChapterCounts.set(seriesName.trim().toLowerCase(), null); }
    }
    const sourceSeries = await discoverSourceSeries(path.resolve(sourceRoot), path.resolve(destRoot));
    const sourceGroups = new Map();
    for (const source of sourceSeries) {
        const key = source.name.trim().toLowerCase();
        if (!sourceGroups.has(key)) sourceGroups.set(key, []);
        sourceGroups.get(key).push(source);
    }

    autoMapExactLibraryTitles(sourceSeries, destSeries);
    let existingMappings;
    existingMappings = db.prepare('SELECT * FROM series_mappings ORDER BY pk_natural_key(target_series), pk_natural_key(source_folder)').all();
    const allSavedSources = db.prepare('SELECT * FROM series_mapping_sources ORDER BY pk_natural_key(source_folder), pk_natural_key(source_path)').all();
    const sourcesByMapping = new Map();
    const mappedPathKeys = new Set();
    for (const source of allSavedSources) {
        if (!sourcesByMapping.has(source.mapping_id)) sourcesByMapping.set(source.mapping_id, []);
        const matches = sourceSeries.find(item => samePath(item.path, source.source_path));
        const record = { ...source, exists: Boolean(matches), current_count: matches?.count ?? source.source_file_count };
        sourcesByMapping.get(source.mapping_id).push(record);
        mappedPathKeys.add(pathKey(source.source_path));
    }
    for (const mapping of existingMappings) {
        if (mapping.source_path) mappedPathKeys.add(pathKey(mapping.source_path));
    }

    const mappings = existingMappings.map(mapping => {
        const candidates = sourceGroups.get(mapping.source_folder.trim().toLowerCase()) || [];
        const sourcePaths = sourcesByMapping.get(mapping.id) || [];
        const currentPaths = sourcePaths.filter(item => item.exists);
        const unassignedCandidates = candidates.filter(item => !mappedPathKeys.has(pathKey(item.path)));
        return {
            ...mapping,
            source_paths: sourcePaths,
            source_path: currentPaths[0]?.source_path || mapping.source_path || '',
            source_path_candidates: unassignedCandidates.map(item => path.resolve(item.path)),
            source_path_ambiguous: unassignedCandidates.length > 0,
            destination_path: path.resolve(destRoot, mapping.target_series),
            destination_chapter_count: destinationChapterCounts.get(mapping.target_series.trim().toLowerCase()) ?? 0,
            source_file_count: currentPaths.reduce((sum, item) => sum + Number(item.current_count || 0), 0),
            source_exists: currentPaths.length > 0,
            destination_exists: destSet.has(mapping.target_series.trim().toLowerCase()),

            volume_mode: getSeriesVolumeMode(mapping.target_series),
            ignored_terms: getSeriesIgnoredTerms(mapping.target_series)
        };
    });
    const unmatchedSourceDetails = sourceSeries.filter(source => !mappedPathKeys.has(pathKey(source.path)))
        .map(source => ({ name: source.name, path: path.resolve(source.path), count: source.count }));
    const unmatchedSources = unmatchedSourceDetails.map(source => source.name);
    return { destinationSeries: destSeries, unmatchedSources, unmatchedSourceDetails, mappings, sourceFolders: sourceSeries.length };
}

async function inspectPipelineQcArchive(filePath) {
    const { destRoot } = getRoots();
    const absolute = path.resolve(filePath);
    if (!destRoot || !isWithin(destRoot, absolute) || path.extname(absolute).toLowerCase() !== '.cbz') return null;

    if (path.relative(destRoot,absolute).split(/[\\/]+/).some(part => part.toLowerCase().startsWith('.panelkeeper-'))) return null;
    const stats = await fs.stat(absolute).catch(() => null);
    if (!stats?.isFile()) return null;
    const series = seriesNameFromPath(absolute, destRoot);
    const name = path.basename(absolute);
    let issues = [];
    let reason = '';
    const parsed = parseQcChapterPath(absolute, series);
    if (!hasCorrectName(absolute, series) || hasSeasonTitleShorthand(path.basename(absolute), series)) {
        issues.push('bad_name');
        reason = `The filename does not start with the exact saved series capitalization "${series} - ".`;
    }
    const ignoredTerms = getEffectiveIgnoredTerms(series);
    let stem = name.replace(/\.cbz$/i, '');
    if (series) stem = stem.replace(new RegExp(String(series).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'ig'), ' ');
    if (ignoredTerms.length && hasIgnoredChapterTerms(stem, ignoredTerms)) {
        if (!issues.includes('bad_name')) issues.push('bad_name');
        reason += ` Ignored chapter terms found: ${ignoredTerms.join(', ')}.`;
    }
    if (!parsed) {
        if (!issues.includes('bad_name')) issues.push('bad_name');
        issues.push('unparsed_chapter');
        reason += ' No safe chapter identity could be derived.';
    } else if (parsed.special) {
        const destination = buildChapterDestination(path.resolve(destRoot, series), series, parsed, { persistSpecial: true });
        if (!samePath(absolute,destination.path)) {
            issues.push('special_needs_kavita_path');
            reason += ` The Special should be stored as ${destination.fileName} under Specials/.`;
        }
    }
    try {
        const archive = await zip.readZipDirectory(absolute);
        const quality = await inspectPageQualityForPath(absolute, { directory: archive });
        issues.push(...pageQuality.issueKinds(quality));
        if (quality.summary) reason += ` ${quality.summary}`;
        if (getComicInfoPolicy(series) !== 'leave' && archive.entries.some(item => zip.isComicInfo(item.name))) issues.push('has_xml');
        const unsupported = unsupportedImagesInDirectory(archive);
        if (unsupported.length) {
            issues.push('unsupported_image_format');
            reason += ` ${describeUnsupportedImages(unsupported)}`;
        }
    } catch (error) {
        issues.push(archiveIssueKind(error) === 'unsupported_archive' ? 'unsupported_archive' : 'bad_archive');
        reason += ` ${error.message}`;
    }
    issues = filterQcIssuesHandledByReviewQueues(absolute, issues);

    qcDb.prepare(`INSERT INTO qc_cache (path,size,mtime,issues,reason,has_issues,scanned_at,parser_version)
        VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET size=excluded.size,mtime=excluded.mtime,
        issues=excluded.issues,reason=excluded.reason,has_issues=excluded.has_issues,scanned_at=excluded.scanned_at,parser_version=excluded.parser_version`)
        .run(absolute,stats.size,Math.floor(stats.mtimeMs),JSON.stringify(issues),reason,issues.length?1:0,new Date().toISOString(),QC_ANALYSIS_VERSION);
    const dismissed = qcDb.prepare('SELECT 1 FROM qc_dismissed WHERE path=? AND size=? AND mtime=?')
        .get(absolute,stats.size,Math.floor(stats.mtimeMs));
    const visibleIssues = dismissed ? [] : filterDismissedQcIssues(absolute, stats.size, Math.floor(stats.mtimeMs), issues);
    return visibleIssues.length ? {series,file:name,path:absolute,issues:visibleIssues,reason} : null;
}

const looseChapters = createLooseChapterService({
    db, qcDb, getRoots, getSetting,
    parseChapter: (file, series) => parseSeriesChapter(file, series),
    findExistingLibraryChapter: async (series, chapterKey) => {
        const { destRoot } = getRoots();
        if (!destRoot || !series || !chapterKey) return null;
        return (await buildChapterIndex(path.resolve(destRoot, series), series)).get(chapterKey) || null;
    },
    buildDestination: (folder, series, chapter) => buildChapterDestination(folder,series,chapter,{persistSpecial:false}),
    queueConflict: (source,destination,series,chapter,reason,comparison) =>
        savePendingConflict(source,destination,series,chapter,reason,comparison),
    readZip: file => zip.readZipDirectory(file),

    recoveryMove: async (createdCbz, series, looseFolder, {manual=false,sourceSignature='',intendedCbz=createdCbz}={}) => {
        if (!manual && (getSetting('autoQC','false') !== 'true' || getSetting('autoQCProcessLooseChapters','false') !== 'true')) {
            throw new Error('Automatic loose chapter processing has been switched off.');
        }
        const original=path.resolve(looseFolder);
        const {destRoot,sourceRoot}=getRoots();
        const allowed=[destRoot,sourceRoot].filter(Boolean).some(root=>
            isWithin(root,original) && !samePath(root,original) &&
            !path.relative(root,original).split(/[\\/]+/).some(part=>part.toLowerCase().startsWith('.panelkeeper-')));
        if (!destRoot || !allowed) throw new Error('The loose chapter source is outside configured library/Downloads roots.');
        const stat=await fs.lstat(original);
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('The original chapter must be a normal folder.');
        const originalRoot=[destRoot,sourceRoot].filter(Boolean).find(root=>isWithin(root,original));
        const [realRoot,realOriginal]=await Promise.all([fs.realpath(originalRoot),fs.realpath(original)]);
        if (!isWithin(realRoot,realOriginal)) throw new Error('The original chapter folder resolves outside its configured root.');
        const before=await inspectLooseChapterFolder(original);
        if (!before.eligible || !sourceSignature || before.signature!==sourceSignature) {
            throw new Error('Original source folder changed before Recovery. Nothing was moved.');
        }
        const now=new Date();
        const day=`${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`;
        const backupRoot=path.join(path.resolve(destRoot),'.panelkeeper-recovery',day,String(series||'Unsorted').replace(/[\\/]/g,'_'));
        await fs.ensureDir(backupRoot);
        const [realRecoveryRoot,realBackupParent]=await Promise.all([
            fs.realpath(path.join(path.resolve(destRoot),'.panelkeeper-recovery')),
            fs.realpath(backupRoot)
        ]);
        if (!isWithin(realRecoveryRoot,realBackupParent)) throw new Error('The Recovery destination resolves outside configured library Recovery.');
        const backupPath=path.join(backupRoot,`${Date.now()}-${crypto.randomBytes(4).toString('hex')}-loose-${path.basename(original)}`);
        let savedId=null;
        let manifest=null;
        try {

            manifest=await looseRecoveryCopy.createVerifiedCopy(original,backupPath);
            const latest=await inspectLooseChapterFolder(original);
            if (!latest.eligible || latest.signature!==sourceSignature) throw new Error('Loose chapter changed during backup verification.');
            await looseRecoveryCopy.verifyDirectory(backupPath,manifest);
            const size=manifest.reduce((total,item)=>total+item.size,0);
            const entry=db.prepare(`INSERT INTO recovery_items
                (original_path,backup_path,series,created_at,size,status,recovery_kind,recovery_action,recovery_reason)
                VALUES (?,?,?,?,?,'available','loose-source','loose_chapter_source_archived',?)`).run(
                    original,backupPath,series,now.toISOString(),size,
                    `Verified original image folder ${path.basename(original)} copied before publishing ${path.basename(intendedCbz)}.`);
            savedId=Number(entry.lastInsertRowid);
            try { recordHistory({category:'recovery',action:'loose_chapter_source_archived',origin:manual?'manual':'automatic',
                series,filePath:original,relatedPath:backupPath,recoveryId:savedId,
                summary:`Original folder verified and copied to Recovery #${savedId} before publishing ${path.basename(intendedCbz)}.`}); }
            catch(error) { log(`[RECOVERY] Backup #${savedId} saved; History write failed: ${error.message}`,'WARN'); }
            return {id:savedId,originalPath:original,backupPath,size,manifest};
        } catch(error) {

            if (savedId===null && manifest) {
                try { await fs.remove(backupPath); }
                catch(cleanupError) { log(`[RECOVERY] Unindexed provisional backup retained at ${backupPath}: ${cleanupError.message}`,'ERROR'); }
            }
            throw error;
        }
    },
    recoveryUndo: async (saved,looseFolder) => {
        if (!saved?.id || !saved.backupPath || path.resolve(saved.originalPath)!==path.resolve(looseFolder)) {
            throw new Error('Invalid loose-chapter Recovery rollback request.');
        }
        validateRecoveryPaths({original_path:saved.originalPath,backup_path:saved.backupPath,recovery_kind:'loose-source'});

        await looseRecoveryCopy.verifyDirectory(saved.originalPath,saved.manifest);
        await looseRecoveryCopy.verifyDirectory(saved.backupPath,saved.manifest);
        await removeRecoveryLooseFolder({original_path:saved.originalPath,backup_path:saved.backupPath,recovery_kind:'loose-source'});
        db.prepare("UPDATE recovery_items SET status='restored_after_error' WHERE id=? AND status='available'").run(saved.id);
        recordHistory({category:'recovery',action:'loose_chapter_source_rollback',origin:'system',
            filePath:saved.originalPath,relatedPath:saved.backupPath,recoveryId:saved.id,
            summary:`Uncommitted loose-chapter conversion cancelled; provisional Recovery #${saved.id} removed, original folder untouched.`});
    },
    recoveryFinalize: async (saved,looseFolder) => {
        if (!saved?.id || path.resolve(saved.originalPath)!==path.resolve(looseFolder)) throw new Error('Invalid source-cleanup request.');
        const row=db.prepare("SELECT * FROM recovery_items WHERE id=? AND status='available' AND recovery_kind='loose-source'").get(saved.id);
        if (!row || path.resolve(row.original_path)!==path.resolve(looseFolder) ||
            path.resolve(row.backup_path)!==path.resolve(saved.backupPath)) {
            throw new Error('Verified available Recovery record not found; original folder was not cleaned.');
        }
        validateRecoveryPaths(row);
        const {destRoot,sourceRoot}=getRoots();
        const configuredRoot=[destRoot,sourceRoot].filter(Boolean).find(root=>isWithin(root,looseFolder));
        const parent=path.dirname(path.resolve(looseFolder));
        const [realRoot,realParent]=await Promise.all([fs.realpath(configuredRoot),fs.realpath(parent)]);
        if (!isWithin(realRoot,realParent)) throw new Error('Source folder parent resolves outside configured storage; cleanup refused.');

        const looseRecord=qcDb.prepare("SELECT folder_birthtime,updated_at,status FROM qc_loose_chapters WHERE path=?").get(path.resolve(looseFolder));
        if (!looseRecord || looseRecord.status!=='cleanup_pending') throw new Error('Source-cleanup state is not pending; deletion refused.');
        const sourceStat=await fs.lstat(looseFolder).catch(error => {
            if (error.code==='ENOENT') return null;
            throw error;
        });
        const currentBirthtime=folderBirthtime(sourceStat);
        if (sourceStat && looseRecord.folder_birthtime > 0 && currentBirthtime > 0 && currentBirthtime!==looseRecord.folder_birthtime) {
            throw new Error('Source folder was replaced by a new download; prior cleanup must not delete it.');
        }

        if (sourceStat && !looseRecord.folder_birthtime &&
            (!currentBirthtime || currentBirthtime > Date.parse(looseRecord.updated_at) + 1000)) {
            throw new Error('The original source folder could not be identified safely; cleanup refused.');
        }

        const result=await looseRecoveryCopy.cleanupVerifiedSource(looseFolder,row.backup_path,{expectedBirthtime:looseRecord.folder_birthtime||currentBirthtime||0});
        recordHistory({category:'recovery',action:'loose_chapter_source_cleaned',origin:'system',
            series:row.series,filePath:looseFolder,relatedPath:row.backup_path,recoveryId:row.id,
            summary:`Removed original image folder after verified CBZ handoff; Recovery #${row.id} remains available.`});
        return result;
    },
    getLooseRecovery: id => db.prepare("SELECT * FROM recovery_items WHERE id=? AND status='available' AND recovery_kind='loose-source'").get(id),
    incomingCommitted: async cbzPath => {

        let present;
        try { present=await fs.lstat(cbzPath); }
        catch(error) {
            if (error.code!=='ENOENT') throw error;
            return true;
        }
        if (!present.isFile() || present.isSymbolicLink()) return false;
        return Boolean(db.prepare("SELECT 1 FROM pending_conflicts WHERE source_path=? AND status='pending' LIMIT 1").get(path.resolve(cbzPath)));
    },
    recordIssue: recordFileIssue,
    applyComicInfoPolicy: (filePath, series, chapter) => applyComicInfoPolicyToIncoming(filePath, series, chapter, {generatedArchive:true}),
    resolveIssue: folder => db.prepare("UPDATE file_issues SET status='resolved', updated_at=? WHERE path=? AND kind='loose_chapter' AND status='pending'")
        .run(new Date().toISOString(),path.resolve(folder)),
    recordHistory, log,
    processIncoming: (folder, series, file) => incomingChapterContext.run({ isIncomingImport:true }, () =>
        processFiles(folder,series,getRoots().destRoot,{ onlyFiles:[file], verifiedGeneratedCbz:true })),
    runMutation: async task => { beginQcMutation(); try { return await task(); } finally { endQcMutation(); } }
});

async function runPipelineQcWorker() {
    if (pipelineQcWorkerRunning) return;
    pipelineQcWorkerRunning = true;
    let scanned = 0, repaired = 0, routed = 0;
    let includedPipelinePass = false;
    let activePass = null;
    try {
        while (pipelineQcWorkerRequested && String(getSetting('autoQC','false')) === 'true') {
            pipelineQcWorkerRequested = false;
            const includeExistingFindings = pipelineQcExistingFindingsRequested;
            pipelineQcExistingFindingsRequested = false;
            const incomingConflicts = includeExistingFindings ? pipelineConflictsAwaitingQcSummary : 0;
            const existingConflictsEncountered = includeExistingFindings ? pipelineExistingConflictsAwaitingQcSummary : 0;
            if (includeExistingFindings) { pipelineConflictsAwaitingQcSummary = 0; pipelineExistingConflictsAwaitingQcSummary = 0; }
            const conflictsBeforePass = automaticQcConflictsQueued;
            includedPipelinePass ||= includeExistingFindings;
            const candidates = [...new Set([...pipelineQcCandidates, ...conflictQcCandidates])];
            activePass = { startedAt: new Date().toISOString(), mode: includeExistingFindings ? 'post_pipeline' : 'post_conflict',
                candidateFiles: candidates.length, reviewed: 0, selected: 0, duplicatesArchived: 0, duplicateGroupsForReview: 0, directoryErrors: 0,
                startingScanned: scanned, startingRepaired: repaired, startingRouted: routed, visited: 0,
                incomingConflicts, existingConflictsEncountered, conflictsBeforePass };
            pipelineQcCandidates.clear();
            conflictQcCandidates.clear();
            recordHistory({ category: 'qc', action: 'automatic_qc_started', status: 'started',
                origin: 'automatic', summary: `${activePass.mode === 'post_pipeline' ? 'Post-pipeline' : 'Post-conflict'} Automatic QC started.`,
                details: { workflow: activePass.mode === 'post_pipeline' ? 'Post-pipeline Automatic QC' : 'Post-conflict Automatic QC',
                    startedAt: activePass.startedAt, candidateFiles: candidates.length } });
            if (candidates.length && !includeExistingFindings) {
                log(`[CONFLICT QC START] Checking ${candidates.length} accepted chapter(s) with the enabled Automatic QC actions.`);
            }
            const handled = new Set();
            const duplicateDirs = new Set();
            const pending = [];
            const flush = async () => {
                if (!pending.length) return;

                if (String(getSetting('autoQC','false')) !== 'true') {
                    pending.length = 0;
                    return;
                }
                const batch = pending.splice(0,pending.length);
                const actions = getAutomaticQcActions(getSetting);
                const actionable = batch.filter(item => hasAutomaticQcActionableIssue(item.issues, actions, getComicInfoPolicy(item.series)));
                if (!actionable.length) return;
                const result = await fixLibraryIssues(actionable, { automaticQcActions: actions });
                repaired += result.fixed || 0;
                routed += (result.sentToAttention || 0) + (result.sentToConflicts || 0);
            };
            const inspect = async target => {
                await yieldToPipeline();
                if (String(getSetting('autoQC','false')) !== 'true') return;
                const resolved = path.resolve(target);
                if (handled.has(resolved)) return;
                handled.add(resolved);
                activePass.visited++;

                const actions = getAutomaticQcActions(getSetting);
                if (actions.convertJxl) {
                    const review = db.prepare("SELECT id FROM file_issues WHERE path=? AND status='pending' AND kind='unsupported_image_format'").get(resolved);
                    if (review) {
                        try {
                            const directory = await zip.readZipDirectory(resolved);
                            if (unsupportedImagesInDirectory(directory).some(page => page.extension === '.jxl')) {
                                const conversion = await convertJxlArchive(resolved);
                                if (conversion.changed) repaired++;
                            }
                        } catch (error) {
                            log(`[CONFLICT QC JXL] Could not convert ${path.basename(resolved)}: ${error.message}`, 'WARN');
                        }
                    }
                }
                const item = await inspectPipelineQcArchive(resolved);
                if (!item) return;
                scanned++;
                if (getAutomaticQcActions(getSetting).resolveDuplicates) duplicateDirs.add(path.dirname(resolved));
                if (item.issues.length) pending.push(item);
                if (pending.length >= 15) await flush();
            };

            for (const target of candidates) await inspect(target);

            if (includeExistingFindings) {
                let cursor = '';
                const select = qcDb.prepare(`SELECT path,size,mtime,issues FROM qc_cache WHERE ${QC_VISIBLE_PREDICATE} AND path>?
                    ORDER BY path LIMIT 100`);
                while (String(getSetting('autoQC','false')) === 'true') {
                    await yieldToPipeline();
                    const rows = select.all(cursor);
                    if (!rows.length) break;
                    for (const row of rows) {
                        cursor = row.path;
                        activePass.reviewed++;
                        let existingIssues = [];
                        try { existingIssues = filterDismissedQcIssues(row.path, row.size, row.mtime, JSON.parse(row.issues)); } catch (_) {}
                        const actions = getAutomaticQcActions(getSetting);
                        if (existingIssues.includes('duplicate_chapter') && actions.resolveDuplicates) {
                            duplicateDirs.add(path.dirname(row.path));
                        }
                        if (handled.has(path.resolve(row.path))) continue;
                        if (!hasAutomaticQcActionableIssue(existingIssues, actions, getComicInfoPolicy(seriesNameFromPath(row.path,getRoots().destRoot)))) continue;
                        activePass.selected++;
                        await inspect(row.path);
                    }
                    await flush();
                    await new Promise(resolve => setImmediate(resolve));
                }
            }
            await flush();

            if (includeExistingFindings && getAutomaticQcActions(getSetting).removeBlacklistedPages) {
                let afterPath = '';
                const selectRechecked = qcDb.prepare(`SELECT path,issue_id,size,mtime FROM qc_blacklist_recheck_queue
                    WHERE path>? ORDER BY path LIMIT 100`);
                const dropRechecked = qcDb.prepare('DELETE FROM qc_blacklist_recheck_queue WHERE path=?');
                while (String(getSetting('autoQC','false')) === 'true' &&
                    getSetting('autoQCRemoveBlacklistedPages','false') === 'true') {
                    await yieldToPipeline();
                    const rows = selectRechecked.all(afterPath);
                    if (!rows.length) break;
                    for (const record of rows) {
                        afterPath = record.path;
                        await yieldToPipeline();
                        if (String(getSetting('autoQC','false')) !== 'true' ||
                            getSetting('autoQCRemoveBlacklistedPages','false') !== 'true') break;
                        try {
                            const result = await processRecheckedBlacklistAttention(record);
                            if (result.removed) repaired++;
                        } catch (error) {
                            log(`[QC RECHECK BLACKLIST] ${path.basename(record.path)} left for Attention: ${error.message}`, 'WARN');
                        } finally {

                            dropRechecked.run(record.path);
                        }
                    }
                    if (rows.length < 100) break;
                    await new Promise(resolve=>setImmediate(resolve));
                }
            }
            if (getAutomaticQcActions(getSetting).resolveDuplicates) {
                for (const directory of duplicateDirs) {
                    await yieldToPipeline();
                    if (String(getSetting('autoQC','false')) !== 'true') break;
                    try {
                        const result = await collectDirectoryDuplicateGroups(directory,getRoots().destRoot,pipelineGeneration,
                            { useGlobalIgnoredTerms: getAutomaticQcActions(getSetting).applyGlobalIgnoresToLibrary });
                        if (result.interrupted) continue;
                        const actions = getAutomaticQcActions(getSetting);
                        if (!actions.resolveDuplicates) break;
                        const duplicateResult = await processDirectoryDuplicateGroups(result.groups,{
                            generationAtStart:pipelineGeneration,allowRenames:actions.repairNames,
                            allowReviewRouting:actions.routeToReview, applyGlobalIgnoresToLibrary:actions.applyGlobalIgnoresToLibrary
                        });
                        activePass.duplicatesArchived += Number(duplicateResult?.archived || 0);
                        activePass.duplicateGroupsForReview += Number(duplicateResult?.flagged || 0);
                    } catch (error) {
                        activePass.directoryErrors++;
                        log(`[PIPELINE QC DUPLICATES] ${directory}: ${error.message}`, 'WARN');
                    }
                    await new Promise(resolve => setImmediate(resolve));
                }
            }

            if (includeExistingFindings && getSetting('autoQC','false') === 'true' &&
                getSetting('autoQCProcessLooseChapters','false') === 'true') {
                const loose = await looseChapters.processPending({
                    includeLibrary: getSetting('autoQCLooseLibrary','true') === 'true',
                    includeDownloads: getSetting('autoQCLooseDownloads','false') === 'true',

                    onLibraryPackaged: async file => { await inspect(file); await flush(); }
                });
                repaired += loose.processed;
                routed += loose.review;
                if (loose.processed || loose.review) sendNotification(
                    `PanelKeeper Automatic QC processed ${loose.processed} loose chapter folder(s), and sent ${loose.review} folder(s) to Attention or Chapter Conflicts for review. Original image folders were archived to Recovery.`,
                    {event:'loose_chapters_processed'}).catch(error => log(`Loose chapter summary notification failed: ${error.message}`, 'WARN'));
            }
            recordHistory(automaticQcHistory({ mode: activePass.mode, startedAt: activePass.startedAt,
                candidateFiles: activePass.candidateFiles, filesVisited: activePass.visited,
                conflictsQueuedByPipeline: activePass.incomingConflicts, existingConflictsEncountered: activePass.existingConflictsEncountered, conflictsQueuedByAutomaticQc: automaticQcConflictsQueued - activePass.conflictsBeforePass,
                filesWithFindings: scanned - activePass.startingScanned,
                cachedFindingsReviewed: activePass.reviewed, cachedFindingsSelected: activePass.selected,
                repairs: repaired - activePass.startingRepaired, reviewItemsRouted: routed - activePass.startingRouted,
                duplicateCopiesArchived: activePass.duplicatesArchived, duplicateGroupsForReview: activePass.duplicateGroupsForReview,
                directoryErrors: activePass.directoryErrors,
                stopped: String(getSetting('autoQC','false')) !== 'true' }));
            activePass = null;
        }
        if (scanned || repaired || routed) {
            log(`[${includedPipelinePass ? 'PIPELINE QC' : 'CONFLICT QC'}] Checked ${scanned} chapter(s), applied ${repaired} repair(s), routed ${routed} review item(s). No full-library scan was started.`);
        }
    } catch (error) {
        if (activePass) recordHistory(automaticQcHistory({ mode: activePass.mode, startedAt: activePass.startedAt,
            candidateFiles: activePass.candidateFiles, filesVisited: activePass.visited,
            conflictsQueuedByPipeline: activePass.incomingConflicts, existingConflictsEncountered: activePass.existingConflictsEncountered, conflictsQueuedByAutomaticQc: automaticQcConflictsQueued - activePass.conflictsBeforePass,
            filesWithFindings: scanned - activePass.startingScanned,
            cachedFindingsReviewed: activePass.reviewed, cachedFindingsSelected: activePass.selected,
            repairs: repaired - activePass.startingRepaired, reviewItemsRouted: routed - activePass.startingRouted,
            duplicateCopiesArchived: activePass.duplicatesArchived, duplicateGroupsForReview: activePass.duplicateGroupsForReview,
            directoryErrors: activePass.directoryErrors, error: error.message }));
        log(`[AUTOMATIC QC] Pass could not complete: ${error.stack || error.message}`, 'ERROR');
    } finally {
        pipelineQcWorkerRunning = false;
        flushBrokenRecoveryAlerts();
        if (pipelineQcWorkerRequested) setImmediate(runPipelineQcWorker);
    }
}

function queuePipelineQcWorker({ conflictPath = '' } = {}) {
    if (String(getSetting('autoQC','false')) !== 'true') {
        pipelineQcCandidates.clear();
        conflictQcCandidates.clear();
        pipelineQcExistingFindingsRequested = false;

        pipelineConflictsAwaitingQcSummary = 0;
        pipelineExistingConflictsAwaitingQcSummary = 0;
        return false;
    }
    if (conflictPath) {
        const resolved = path.resolve(conflictPath);
        const { destRoot } = getRoots();
        if (!destRoot || !isWithin(destRoot,resolved) || path.extname(resolved).toLowerCase() !== '.cbz') return false;
        conflictQcCandidates.add(resolved);
    } else {
        pipelineQcExistingFindingsRequested = true;
    }
    pipelineQcWorkerRequested = true;
    if (!pipelineQcWorkerRunning) setImmediate(runPipelineQcWorker);
    return true;
}

async function runPipeline({ origin = 'automatic' } = {}) {
    if (pipelinePromise) {
        log('Pipeline request ignored because another pipeline run is already in progress.', 'WARN');
        return pipelinePromise;
    }
    pipelineGeneration++;
    currentPipelineConflictsQueued = 0;
    currentPipelineExistingConflicts = 0;
    existingConflictsSeenThisPipeline.clear();
    pipelineOrigin = origin === 'manual' ? 'manual' : 'automatic';
    pipelinePromise = (async () => {
        let completedNormally = false;
        const startedAt = Date.now();
        log('Pipeline started.');
        recordHistory({ category: 'pipeline', action: 'pipeline_started', origin: pipelineOrigin,
            status: 'started', summary: 'Started download processing.',
            details: { runId: pipelineGeneration, startedAt: new Date(startedAt).toISOString() } });
        try {

            await waitForQcMutations();
            await waitForCoverMutations();
            const moveResult = await moveAndRename();
            if (moveResult && moveResult.processed === false) {
                log(`Pipeline stopped before modifying the library (${moveResult.reason || 'path check failed'}).`, 'ERROR');
                const reason = moveResult.reason || 'path_check_failed';
                const alert = await sendNotification('', { event: 'pipeline_not_run', details: { reason } });
                if (!alert.sent && !alert.skipped && alert.reason && !alert.reason.startsWith('No Home Assistant')) log(`Failure webhook not sent: ${alert.reason}`, 'WARN');
                return { success: false, reason };
            }
            await auditAndFixLibrary();
            await normalizeRootSpecialFiles();
            await refreshTouchedLibrarySeries();

            if (String(getSetting('autoQC','false')) === 'true') {
                log(`Automatic pipeline QC will check ${pipelineQcCandidates.size} touched chapter(s) and previously flagged QC findings after the pipeline releases its paths.`);
            }

            await purgeExpiredRecovery();
            const elapsed = Math.round((Date.now() - startedAt) / 1000);
            log(`Pipeline finished in ${elapsed}s.`);
            recordHistory({ category: 'pipeline', action: 'pipeline_completed', origin: pipelineOrigin,
                summary: `Completed pipeline processing in ${elapsed} second(s).`,
                details: { durationSeconds: elapsed, conflictsQueued: currentPipelineConflictsQueued, existingConflictsEncountered: currentPipelineExistingConflicts } });
            if (getSetting('historyAutoPrune', 'false') === 'true') {
                try {
                    const removed = activityHistory.pruneOlderThan(Number(getSetting('historyRetentionDays', '365')));
                    if (removed) log(`[HISTORY] Removed ${removed} entries beyond the configured History retention period.`);
                } catch (error) { log(`[HISTORY] Retention cleanup skipped: ${error.message}`, 'WARN'); }
            }
            await sendNotification('', {
                event: 'pipeline_completed',
                details: { elapsedSeconds: elapsed, folders: moveResult?.folders, matched: moveResult?.matched }
            }).then(result => {
                if (result.sent) log(`Home Assistant webhook request returned HTTP ${result.status}; automation execution is not confirmed by the webhook response (test/event ID ${result.testId || 'n/a'}).`);
                else if (!result.skipped && result.reason && !result.reason.startsWith('No Home Assistant webhook URL is configured')) log(`Webhook request not completed: ${result.reason}`, 'WARN');
            });
            completedNormally = true;
            return { success: true, elapsedSeconds: elapsed };
        } catch (error) {
            log(`Pipeline failed: ${error.stack || error.message}`, 'ERROR');
            recordHistory({ category: 'pipeline', action: 'pipeline_failed', origin: pipelineOrigin,
                summary: `Pipeline failed: ${String(error.message || 'Unknown error').slice(0, 350)}` });
            try {
                const alert = await sendNotification('', { event: 'pipeline_failed', details: { reason: error.message } });
                if (alert.sent) log(`Failure webhook request returned HTTP ${alert.status}; Home Assistant automation execution is not confirmed.`);
                else if (!alert.skipped && alert.reason && !alert.reason.startsWith('No Home Assistant')) log(`Failure webhook request not completed: ${alert.reason}`, 'WARN');
            } catch (notifyError) { log(`Could not send pipeline failure webhook: ${notifyError.message}`, 'WARN'); }
            throw error;
        } finally {
            pipelinePromise = null;
            pipelineOrigin = 'automatic';
            flushAttentionAlerts();
            setImmediate(processCoverJobs);
            if (completedNormally) {

                if (String(getSetting('autoQC','false')) === 'true') {
                    pipelineConflictsAwaitingQcSummary += currentPipelineConflictsQueued;
                    pipelineExistingConflictsAwaitingQcSummary += currentPipelineExistingConflicts;
                }
                queuePipelineQcWorker();
            } else pipelineQcCandidates.clear();
        }
    })();
    return pipelinePromise;
}

function isPipelineRunning() {
    return Boolean(pipelinePromise);
}

module.exports = {
    runPipeline,
    isPipelineRunning,
    moveAndRename,
    auditAndFixLibrary,
    applyComicInfoPolicyToLibrary,
    scanLibraryHealth,
    listLooseChapterFindings: options => looseChapters.list(options),
    processQcLooseChapter: async filePath => {
        const target = path.resolve(String(filePath || ''));
        const row = qcDb.prepare("SELECT path FROM qc_loose_chapters WHERE path=? AND scope='library' AND status='pending'").get(target);
        if (!row) throw new Error('This loose chapter is no longer pending in QC. Refresh results.');
        const result = await looseChapters.processAttentionFolder(row.path);
        return {success:result === 'processed' || result === 'conflict', result};
    },
    processAttentionLooseChapter: async issueId => {
        const id = Number(issueId);
        if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Choose a valid Attention record.');
        const issue = db.prepare("SELECT id,path,kind FROM file_issues WHERE id=? AND status='pending'").get(id);
        if (!issue || issue.kind !== 'loose_chapter') throw new Error('The selected Attention record is not a pending loose chapter.');
        const result = await looseChapters.processAttentionFolder(issue.path);
        return {success: result==='processed' || result==='conflict', result,
            message: result==='processed' ? 'Loose chapter packaged. Original image folder moved to Recovery; generated CBZ follows normal chapter processing.' :
                result==='conflict' ? 'Packaged chapter was sent to Chapter Conflicts for the winner to be selected.' :
                result==='retry' ? 'Temporary storage lock. The original folder is unchanged and will be retried by the next scheduled pipeline.' :
                'This loose chapter still requires review. See its updated reason in Attention.'};
    },
    dismissLooseChapterFinding: filePath => {
        const target = path.resolve(String(filePath || ''));
        const row = qcDb.prepare("SELECT * FROM qc_loose_chapters WHERE path=? AND status IN ('pending','review')").get(target);
        if (!row) throw new Error('Loose chapter finding not found.');
        const now = new Date().toISOString();
        const linkedAttention = db.prepare("SELECT id FROM file_issues WHERE path=? AND kind='loose_chapter' AND status='pending'").get(target);
        qcDb.prepare("UPDATE qc_loose_chapters SET status='ignored', updated_at=? WHERE path=?")
            .run(now,target);
        const attentionChanged = db.prepare("UPDATE file_issues SET status='ignored', updated_at=? WHERE path=? AND kind='loose_chapter' AND status='pending'")
            .run(now,target).changes;
        recordHistory({category:'qc',action:'loose_chapter_ignored',origin:'manual',series:row.series,filePath:row.path,
            summary:`Marked loose chapter folder ${path.basename(row.path)} as Not an Issue.`,
            details:{previousQcStatus:row.status,sourceSignature:row.signature,
                attentionId:attentionChanged ? linkedAttention?.id : null,
                attentionDismissedAt:attentionChanged ? now : null}});
        return {success:true};
    },
    startQcScan,
    cancelQcScan,
    resetQcFileCache,
    isQcScanRunning: () => Boolean(activeQcJob && activeQcJob.status === 'running'),
    resumeInterruptedQcScan,
    getLastExplicitQcStopAt,
    getQcScanStatus,
    getLatestQcScanStatus,
    getQcIssueSummary,
    getQcResults,
    invalidateQcAfterReviewDismiss: qcReviewCache.invalidate,
    dismissQcIssue,
    dismissQcIssues,
    getIssueProposal,
    previewIssueProposal,
    reconcileQueuedChapterItems,
    getConflictProposal,
    getConflictSourceLocation,
    getQcSeriesFilters,
    getQcFacets,
    getIssueSeriesFilters,
    getSeriesPendingCounts,
    fixLibraryIssues,
    reconcileMissingConflicts,
    removeStaleConflict,
    resolveConflict,
    resolveConflictsBulk,
    setManualChapterForIssue,
    setManualChaptersForIssues,
    deleteFileIssue,
    convertJxlAttentionIssue,
    cleanAttentionImagePages,
    decideAttentionImagePage,
    undoAttentionImagePageFine,
    inspectPageQualityForPath,
    changeImageFamily,
    listBlacklistedImages,
    addStudioQueueItems,
    listStudioQueue,
    moveStudioQueueSelectionToRecovery,
    listStudioQueueGroup,
    previewStudioMergeQueue,
    commitStudioMerge,
    previewStudioSplit,
    commitStudioSplit,
    studioCropSource,
    suggestStudioCropSections,
    renderStudioCrop,
    commitStudioCrop,
    listCropBlacklistSections,
    cropBlacklistThumbnail,
    deleteCropBlacklistSection,
    getStudioQueuePage,
    changeStudioQueueItem,
    saveStudioMergeDraft,
    getStudioMergeDraft,
    discardStudioMergeDraft,
    moveStudioQueueItem,
    groupStudioQueueItems,
    removeStudioQueueItem,
    removeStudioQueueItems,
    blacklistedImageThumbnail,
    editBlacklistedImage,
    deleteBlacklistedImage,
    addBlacklistedImagePage,
    listWhitelistedImages,
    whitelistedImageThumbnail,
    editWhitelistedImage,
    deleteWhitelistedImage,
    addWhitelistedImagePage,
    queueRecheckedBlacklistAttention,
    getIssueArchivePages,
    getIssueArchivePageFindings, refreshIssueArchivePageFindings,
    getQcArchivePageFindings,
    recheckQcImageFindings,
    startQcBulkPageRecheck,
    qcBulkPageRecheckStatus,
    getIssueArchivePage,
    deleteIssueArchivePage,
    reorderIssueArchivePages,
    getLibraryArchivePages,
    getLibraryArchivePage,
    deleteLibraryArchivePage,
    reorderLibraryArchivePages,
    getRecoveryArchivePages,
    getRecoveryArchivePage,
    deleteRecoveryArchivePage,
    reorderRecoveryArchivePages,
    restoreRecoveryItem,
    deleteRecoveryItem,
    bulkRecoveryAction,
    recoveryNeedsDamageAcknowledgment,
    getPathStatus,
    getPathPresence,
    scanSeries,
    listLibrarySeries,
    getLibraryOverviewStats,
    getOverviewLibraryStats,
    getLibrarySeriesDetail,
    startLibraryCatalogScan,
    resumeLibraryCatalogScan,
    catalogJobStatus,
    scanLibrarySeriesDirectory,
    refreshLibrarySeriesForCompletion,
    setLibrarySeriesMetadata,
    getSeriesVolumeMode,
    calculateVolumeAwareMissingChapterNumbers,
    setSeriesVolumeMode,
    getGlobalIgnoredTerms,
    setGlobalIgnoredTerms,
    getSeriesIgnoredTerms,
    getEffectiveIgnoredTerms,
    setSeriesIgnoredTerms,
    renameSeriesIgnoredTerms,
    parseQcChapterPath,
    parseChapterRangeInput,
    renameSeriesVolumeMode,
    parseSeriesChapter,
    parseSeriesChapterLabel,
    renameLibrarySeries,
    deleteLibraryChaptersToRecovery,
    renameLibraryChapter,
    listCoverSeries,
    getComicInfoTemplates,
    saveComicInfoTemplate,
    listComicInfoSeries,
    listComicInfoArchives,
    getComicInfoArchive,
    previewComicInfoTemplateForArchive,
    getComicInfoChapterContext,
    saveComicInfoArchive,
    applyComicInfoPolicyToSeries,
    applyComicInfoPolicyToArchive,
    applyComicInfoPolicyToReviewFile,
    fetchComicInfoKavitaMetadata,
    getComicInfoPolicy,
    getKavitaConnectionStatus,
    listLibraryKavitaMatches,
    findLibraryKavitaMatch,
    setLibraryKavitaMatch,
    clearLibraryKavitaMatch,
    startLibraryKavitaMatchScan,
    libraryKavitaJobStatus,
    kavitaManualFullScanStatus,
    requestKavitaManualFullScan,
    saveKavitaConnection,
    searchKavitaSeries,
    findKavitaSeriesMatch,
    getKavitaCoverSettings,
    getKavitaSeriesCoverPreview,
    saveChapterCoverSettings,
    saveKavitaSeriesCoverSource,
    downloadKavitaMainCover,
    setKavitaAutoCover,
    getKavitaAutoCoverDefaults,
    saveKavitaAutoCoverDefaults,
    importSeriesCoverImage,
    getCoverPreview,
    getCoverPreviewCandidate,
    getCoverPreviewPage,
    startCoverUpdateJob,
    getCoverJobStatus,
    getLatestCoverJob,
    startKavitaAutoCoverBulkJob,
    getKavitaAutoCoverBulkJob,
    cancelKavitaAutoCoverBulkJob,
    resumeKavitaAutoCoverBulkJobs,
    resumeCoverUpdateJobs,
    renameSeriesCoverRule,
    processCoverJobs,
    getChapterCoverDesign,
    getChapterCoverDesignPreview,
    saveChapterCoverDesign,
    getChapterCoverJobStatus,
    getLatestChapterCoverJob,
    resumeChapterCoverJobs,
    processChapterCoverJobs,
    walkCbzFiles,
    getSetting,
    log,
    sendNotification,
    parseChapter,
    parseChapterLabel,
    extractDownloaderCopyNumber,
    extractChapterInfo,
    validateSeriesName,
    isWithin,
    getRoots,
    zip
};

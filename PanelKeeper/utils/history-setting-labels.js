'use strict';

const LABELS = Object.freeze({
    sourceRoot: 'Manga downloads folder', destination: 'Manga library folder',
    sourceFolderMode: 'Download folder organization', webhookUrl: 'Home Assistant webhook',
    cronSchedule: 'Processing schedule', pipelineOrder: 'Processing order',
    autoQC: 'Automatic QC', automaticFullQCEnabled: 'Full QC library scanning',
    autoQCIntervalHours: 'Full QC scan interval',
    autoQCRepairNames: 'Automatic chapter name repair',
    autoQCApplyGlobalIgnoresToLibrary: 'Global ignore rules for library QC',
    autoQCOrganizeSpecials: 'Automatic Specials organization',
    autoQCApplyComicInfo: 'Automatic ComicInfo updates',
    autoQCResolveDuplicates: 'Automatic duplicate resolution',
    autoQCRouteToReview: 'Automatic review routing',
    autoQCRouteUnsupportedImages: 'Unsupported image review routing',
    autoQCConvertJxl: 'Automatic JXL conversion',
    autoQCRemoveImagePages: 'Legacy duplicate and blank page removal',
    autoQCDuplicateNoReview: 'Duplicate-page handling: Process without review',
    autoQCBlankNoReview: 'Blank-page handling: Process without review',
    autoQCBlacklistNoReview: 'Blacklist handling: Process without review',
    autoQCBrokenNoReview: 'Broken-page handling: Process without review',
    autoQCBrokenAnyPage: 'Broken-page handling: Any page is broken (instead of All pages)',
    autoQCBlacklistIncludeVisual: 'Blacklist-page handling: Include visual matches',
    autoQCRemoveBlacklistedPages: 'Automatically remove blacklisted image pages',
    autoQCRemoveDuplicatePages: 'Automatically remove duplicate pages',
    autoQCDuplicateKeepConsecutive: 'Keep first consecutive duplicate page',
    autoQCDuplicateRemoveNonAdjacent: 'Remove nonconsecutive repeated pages',
    autoQCDuplicateRemoveBookends: 'Remove matching first and last pages',
    autoQCRemoveBlankPages: 'Automatically remove blank pages',
    autoQCProcessLooseChapters: 'Automatic loose chapter processing',
    autoQCLooseLibrary: 'Process loose chapters found by Full QC',
    autoQCLooseDownloads: 'Find and process loose chapters in mapped Downloads',
    autoQCBlankFirstOnly: 'Remove only first eligible blank page',
    autoQCRecoverAllBrokenPages: 'Automatic Recovery for broken-page chapters',
    autoQCArchiveEmptyCbz: 'Automatic Recovery for CBZs without chapter images',
    removeComicInfo: 'Incoming ComicInfo removal',
    comicInfoPolicy: 'Saved ComicInfo policy',
    comicInfoGlobalTemplate: 'Global ComicInfo template',
    comicInfoSeriesTemplates: 'Manga-specific ComicInfo templates',
    backupRetentionDays: 'Recovery retention', recoveryAutoExpire: 'Automatic Recovery expiration',
    coverRecoverySnapshots: 'Save original CBZ to Recovery before chapter cover changes',
    historyAutoPrune: 'Automatic History pruning', historyRetentionDays: 'History retention',
    kavitaRescanOnChanges: 'Kavita series rescanning',
    kavitaRescanImports: 'Kavita rescans for chapter imports',
    kavitaRescanEdits: 'Kavita rescans for chapter edits',
    kavitaRescanCovers: 'Kavita rescans for cover changes',
    kavitaRescanUseLibraryForImports: 'Batch chapter-import scans by Kavita library',
    kavitaRescanLibraryThreshold: 'Kavita imported-series library scan threshold',
    logRetention: 'System log retention', logFileMaxMB: 'System log size limit',
    schedulerTimezone: 'Schedule time zone', minimumFileAgeSeconds: 'Download stability delay',
    notifyPipelineCompleted: 'Notification on completed processing',
    notifyPipelineFailed: 'Notification on failed processing',
    notifyPipelineNotRun: 'Notification when processing is skipped',
    notifyAttention: 'Attention notifications', notifyConflicts: 'Conflict notifications',
    notifyQC: 'QC notifications', notifyCompletedChapterMissing: 'Missing chapters notifications',
    notifyIncludeDuration: 'Notification duration details',
    notifyIncludeFolderSummary: 'Notification folder summaries',
    notifyIncludeFailureDetails: 'Notification failure details',
    notifyIncludeMetadata: 'Notification metadata details',
    notifyIncludeTimestamp: 'Notification timestamps',
    notifyIncludeTestId: 'Notification test identifiers'
});
const SAFE_VALUES = new Set([
    'sourceFolderMode', 'autoQC', 'automaticFullQCEnabled', 'autoQCIntervalHours',
    'autoQCRepairNames', 'autoQCApplyGlobalIgnoresToLibrary', 'autoQCOrganizeSpecials',
    'autoQCApplyComicInfo', 'autoQCResolveDuplicates', 'autoQCRouteToReview',
    'autoQCRouteUnsupportedImages', 'autoQCConvertJxl', 'autoQCDuplicateNoReview', 'autoQCBlankNoReview', 'autoQCBlacklistNoReview', 'autoQCBrokenNoReview', 'autoQCBrokenAnyPage', 'autoQCBlacklistIncludeVisual', 'autoQCRemoveBlacklistedPages', 'autoQCRemoveDuplicatePages', 'autoQCRemoveBlankPages', 'autoQCBlankFirstOnly', 'autoQCProcessLooseChapters', 'autoQCLooseLibrary', 'autoQCLooseDownloads', 'autoQCRecoverAllBrokenPages', 'autoQCArchiveEmptyCbz', 'autoQCDuplicateKeepConsecutive', 'autoQCDuplicateRemoveNonAdjacent', 'autoQCDuplicateRemoveBookends', 'removeComicInfo',
    'comicInfoPolicy', 'backupRetentionDays', 'recoveryAutoExpire', 'coverRecoverySnapshots',
    'historyAutoPrune', 'historyRetentionDays', 'kavitaRescanOnChanges',
    'kavitaRescanImports', 'kavitaRescanEdits', 'kavitaRescanCovers', 'kavitaRescanUseLibraryForImports', 'kavitaRescanLibraryThreshold',
    'logRetention', 'logFileMaxMB', 'minimumFileAgeSeconds', 'schedulerTimezone',
    'notifyPipelineCompleted', 'notifyPipelineFailed', 'notifyPipelineNotRun',
    'notifyAttention', 'notifyConflicts', 'notifyQC', 'notifyCompletedChapterMissing',
    'notifyIncludeDuration', 'notifyIncludeFolderSummary', 'notifyIncludeFailureDetails',
    'notifyIncludeMetadata', 'notifyIncludeTimestamp', 'notifyIncludeTestId'
]);
const units = Object.freeze({ autoQCIntervalHours: 'hours', backupRetentionDays: 'days',
    historyRetentionDays: 'days', logRetention: 'entries',
    logFileMaxMB: 'MB', minimumFileAgeSeconds: 'seconds' });
const policies = Object.freeze({ leave: 'Leave alone', update: 'Update', remove: 'Remove',
    replace: 'Replace', upgrade: 'Upgrade' });
function displayValue(key, value) {
    if (value == null) return 'not previously set';
    if (value === 'true') return 'On';
    if (value === 'false') return 'Off';
    if (key === 'comicInfoPolicy') return policies[value] || 'Updated';
    if (key === 'sourceFolderMode') return { auto: 'Automatic', direct: 'Direct folders', nested: 'Grouped folders' }[value] || 'Updated';
    if (key === 'schedulerTimezone') return value === 'system' ? 'System local time' : String(value).slice(0, 80);
    if (units[key]) return `${Number(value)} ${units[key]}`;
    return String(value).slice(0, 80);
}
function settingHistory(key, before, after) {
    const label = LABELS[key] || 'Application setting';
    if (!SAFE_VALUES.has(key)) return { summary: `Updated ${label}.`, details: { settingLabel: label } };
    const previous = displayValue(key, before), next = displayValue(key, after);
    return { summary: `Changed ${label}: ${previous} → ${next}.`,
        details: { settingLabel: label, previous, next } };
}
module.exports = { LABELS, settingHistory };

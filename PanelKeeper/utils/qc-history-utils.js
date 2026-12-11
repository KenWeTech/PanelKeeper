'use strict';

const count = value => Math.max(0, Math.trunc(Number(value) || 0));
const duration = ms => {
    const rawMilliseconds = Math.max(0, Number(ms) || 0);
    if (rawMilliseconds > 0 && rawMilliseconds < 1000) return '<1s';
    const totalSeconds = Math.max(0, Math.round(rawMilliseconds / 1000));
    if (totalSeconds < 60) return `${totalSeconds}s`;
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    return [hours ? `${hours}h` : '', minutes ? `${minutes}m` : '', seconds || (!hours && !minutes) ? `${seconds}s` : ''].filter(Boolean).join(' ');
};
const plural = (n, singular, many = `${singular}s`) => `${count(n)} ${count(n) === 1 ? singular : many}`;

function fullQcHistory({ job, scan, useCache = true, forceRecheck = false, resumed = false, finishedAt = new Date().toISOString(), error = '' }) {
    const checked = count(scan?.progress?.done ?? job?.progress?.done);
    const cached = count(scan?.progress?.cacheHits ?? job?.progress?.cacheHits);
    const issues = count(scan?.progress?.issueCount ?? job?.progress?.issueCount);
    const repaired = count(scan?.progress?.repaired ?? job?.progress?.repaired);
    const directoryErrors = count(scan?.directoryErrors);
    const startedAt = job?.startedAt || scan?.startedAt || finishedAt;
    const durationMs = Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt)) || 0;
    const scheduled = job?.reason === 'scheduled full QC inspection';
    const failed = Boolean(error);
    const cacheText = useCache ? `${plural(cached, 'cache hit')}; ${plural(checked - cached, 'file')} rechecked${forceRecheck ? ' (reset: previously invalidated files checked)' : ''}`
        : `${plural(checked, 'file')} rechecked (cache bypassed)`;
    const summary = `${scheduled ? 'Scheduled' : 'Manual'} Full QC ${failed ? 'failed' : 'completed'}: ${plural(checked, 'CBZ')} visited, ${cacheText}, ${plural(issues, 'file')} with current findings; ${duration(durationMs)}.${directoryErrors ? ` ${plural(directoryErrors, 'directory error')}.` : ''}${failed ? ` ${String(error).slice(0, 180)}` : ''}`;
    return {
        category: 'qc', action: failed ? 'full_scan_failed' : 'full_scan_completed',
        origin: scheduled ? 'automatic' : 'manual', status: failed ? 'failed' : 'completed',
        filePath: scan?.root || job?.root || '', summary,
        details: { workflow: scheduled ? 'Scheduled Full QC' : 'Manual Full QC', mode: 'Inspection only',
            runId: String(job?.id || ''), startedAt, finishedAt, duration: duration(durationMs),
            filesVisited: checked, cache: forceRecheck ? 'Reset: invalidated rows checked; fresh entries reused' : (useCache ? 'Enabled' : 'Disabled'), cacheHits: cached,
            filesRechecked: useCache ? Math.max(0, checked - cached) : checked,
            currentFilesWithFindings: issues, repairs: repaired, directoryErrors,
            resumed: Boolean(resumed), result: failed ? 'Failed' : (directoryErrors ? 'Completed with directory errors' : 'Completed'),
            ...(failed ? { error: String(error).slice(0, 500) } : {}) }
    };
}

function automaticQcHistory({ mode = 'post_pipeline', startedAt, finishedAt = new Date().toISOString(),
    candidateFiles = 0, filesVisited = 0, filesWithFindings = 0, cachedFindingsReviewed = 0,
    cachedFindingsSelected = 0, repairs = 0, reviewItemsRouted = 0,
    duplicateCopiesArchived = 0, duplicateGroupsForReview = 0, directoryErrors = 0,
    conflictsQueuedByPipeline = 0, conflictsQueuedByAutomaticQc = 0, existingConflictsEncountered = 0,
    stopped = false, error = '' }) {
    const durationMs = Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt || finishedAt)) || 0;
    const failed = Boolean(error);
    const label = mode === 'post_conflict' ? 'Post-conflict Automatic QC' : 'Post-pipeline Automatic QC';
    const status = failed ? 'failed' : stopped ? 'stopped' : 'completed';
    const conflicts = count(conflictsQueuedByPipeline) + count(conflictsQueuedByAutomaticQc);
    const newConflicts = [];
    if (mode === 'post_pipeline' && count(conflictsQueuedByPipeline)) {
        newConflicts.push(`${plural(conflictsQueuedByPipeline, 'conflict')} queued during incoming processing`);
    }
    if (count(conflictsQueuedByAutomaticQc)) {
        newConflicts.push(`${plural(conflictsQueuedByAutomaticQc, 'conflict')} queued by Automatic QC`);
    }
    if (count(existingConflictsEncountered)) newConflicts.push(`${plural(existingConflictsEncountered, 'existing conflict')} encountered during incoming processing`);
    const conflictText = newConflicts.length ? ` ${newConflicts.join('; ')};` : '';
    const summary = `${label} ${status}: ${plural(filesVisited, 'candidate')} visited, ${plural(filesWithFindings, 'file')} with findings, ${plural(repairs, 'repair')}, ${plural(reviewItemsRouted, 'review item')} routed; ${plural(cachedFindingsReviewed, 'cached finding')} reviewed;${conflictText} ${duration(durationMs)}.${failed ? ` ${String(error).slice(0, 180)}` : ''}`;
    return {
        category: 'qc', action: `automatic_qc_${status}`, origin: 'automatic', status, summary,
        details: { workflow: label, mode: 'Configured automatic actions', startedAt: startedAt || finishedAt,
            finishedAt, duration: duration(durationMs), candidateFiles: count(candidateFiles),
            filesVisited: count(filesVisited), filesWithFindings: count(filesWithFindings),
            cache: mode === 'post_conflict'
                ? 'No cached-finding sweep; accepted chapter inspected directly'
                : 'Existing QC findings reused to select candidates; touched files inspected directly',
            cachedFindingsReviewed: count(cachedFindingsReviewed), cachedFindingsSelected: count(cachedFindingsSelected),
            repairs: count(repairs), reviewItemsRouted: count(reviewItemsRouted),
            conflictsQueued: conflicts, conflictsQueuedByPipeline: count(conflictsQueuedByPipeline),
            conflictsQueuedByAutomaticQc: count(conflictsQueuedByAutomaticQc), existingConflictsEncountered: count(existingConflictsEncountered),
            duplicateCopiesArchived: count(duplicateCopiesArchived), duplicateGroupsForReview: count(duplicateGroupsForReview),
            directoryErrors: count(directoryErrors), result: status,
            ...(failed ? { error: String(error).slice(0, 500) } : {}) }
    };
}

module.exports = { duration, fullQcHistory, automaticQcHistory };

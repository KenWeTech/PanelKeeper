'use strict';

const path = require('path');
const db = require('../database');
const qcDb = require('../qc-database');
const { historyTimeBoundary } = require('./history-time-utils');
const { settingHistory } = require('./history-setting-labels');

const CATEGORIES = Object.freeze(['pipeline', 'conflict', 'attention', 'recovery', 'rename', 'image', 'metadata', 'cover', 'edit', 'qc', 'settings', 'integration']);
const librarySeriesExists = db.prepare('SELECT 1 FROM library_series_state WHERE lower(series)=lower(?) LIMIT 1');
const libraryFileExists = db.prepare('SELECT 1 FROM library_chapter_inventory WHERE path=? LIMIT 1');
const activeIssueExists = db.prepare("SELECT 1 FROM file_issues WHERE path=? AND status='pending' LIMIT 1");
const activeConflictExists = db.prepare("SELECT 1 FROM pending_conflicts WHERE id=? AND status='pending' LIMIT 1");
const findHistoryDismissal = db.prepare(`SELECT id, created_at, category, action, series, file_path, details_json
    FROM activity_history WHERE id=? AND category='qc' AND action='marked_not_an_issue'`);
const findCurrentQcFile = qcDb.prepare('SELECT size, mtime, issues FROM qc_cache WHERE path=?');
const findHistoryLooseDismissal = db.prepare(`SELECT id, created_at, series, file_path, details_json
    FROM activity_history WHERE id=? AND category='qc' AND action='loose_chapter_ignored'`);
const latestLooseDecision = db.prepare(`SELECT id FROM activity_history WHERE category='qc' AND file_path=?
    AND action IN ('loose_chapter_ignored','loose_chapter_not_an_issue_undone') ORDER BY id DESC LIMIT 1`);
const findCurrentLooseChapter = qcDb.prepare('SELECT status, signature FROM qc_loose_chapters WHERE path=?');
const findLooseAttention = db.prepare("SELECT id, status, updated_at FROM file_issues WHERE path=? AND kind='loose_chapter'");
const laterAttentionDismiss = db.prepare(`SELECT 1 FROM activity_history WHERE category='attention'
    AND action='dismissed_record' AND file_path=? AND id>? LIMIT 1`);
const restoreLooseQc = qcDb.prepare(`UPDATE qc_loose_chapters SET status=?, updated_at=?
    WHERE path=? AND status='ignored' AND signature=?`);
const restoreLooseAttention = db.prepare(`UPDATE file_issues SET status='pending', updated_at=?
    WHERE id=? AND path=? AND kind='loose_chapter' AND status='ignored' AND updated_at=?`);
const findQcDismissal = qcDb.prepare('SELECT size, mtime, dismissed_at FROM qc_dismissed_issues WHERE path=? AND issue=?');
const laterQcDecisions = db.prepare(`SELECT action, details_json FROM activity_history
    WHERE category='qc' AND file_path=? AND id>? AND action IN ('marked_not_an_issue', 'not_an_issue_undone')
    ORDER BY id ASC`);
const findFineImagePage = qcDb.prepare('SELECT created_at FROM qc_image_page_ignores WHERE path=? AND entry_name=? AND issue_type=?');
const deleteQcDismissal = qcDb.prepare('DELETE FROM qc_dismissed_issues WHERE path=? AND issue=? AND size=? AND mtime=? AND dismissed_at=?');

function activeQcDismissals(row) {
    if (!row || !row.file_path) return [];
    let details = {};
    try { details = row.details || JSON.parse(row.details_json || '{}'); } catch (_) { return []; }
    const selected = Array.isArray(details.dismissedIssues)
        ? [...new Set(details.dismissedIssues.filter(issue => typeof issue === 'string' && issue.length <= 80))]
        : [];
    if (!selected.length) return [];

    const superseded = new Set();
    if (row.id) {
        for (const newer of laterQcDecisions.all(row.file_path, row.id)) {
            let data = {};
            try { data = JSON.parse(newer.details_json || '{}'); } catch (_) {}
            const affected = newer.action === 'marked_not_an_issue' ? data.dismissedIssues : data.restoredIssues;
            if (Array.isArray(affected)) for (const issue of affected) superseded.add(issue);
        }
    }
    const cached = findCurrentQcFile.get(row.file_path);
    if (!cached) return [];
    let detected = [];
    try { detected = JSON.parse(cached.issues || '[]'); } catch (_) { return []; }
    const date = Date.parse(details.dismissedAt || row.created_at);
    return selected.flatMap(issue => {
        if (superseded.has(issue) || !detected.includes(issue)) return [];
        const record = findQcDismissal.get(row.file_path, issue);
        if (!record || record.size !== cached.size || record.mtime !== cached.mtime) return [];
        if (details.size != null && Number(details.size) !== Number(record.size)) return [];
        if (details.mtime != null && Number(details.mtime) !== Number(record.mtime)) return [];

        if (!Number.isFinite(date) || !Number.isFinite(Date.parse(record.dismissed_at))) return [];
        if (Math.abs(Date.parse(record.dismissed_at) - date) > (details.dismissedAt ? 1 : 120000)) return [];
        return [{ issue, size: record.size, mtime: record.mtime, dismissedAt: record.dismissed_at }];
    });
}

function undoQcDismissal(historyId) {
    const id = Number(historyId);
    if (!Number.isSafeInteger(id) || id < 1) throw new Error('Invalid History record.');
    const loose = findHistoryLooseDismissal.get(id);
    if (loose) return undoLooseChapterDismissal(loose);
    const row = findHistoryDismissal.get(id);
    if (!row) throw new Error('This History record is not a Not an Issue decision.');
    const matches = activeQcDismissals(row);
    if (!matches.length) throw new Error('This dismissal is no longer active for the current file. No changes were made.');
    const changed = qcDb.transaction(() => matches.reduce((total, item) => total +
        deleteQcDismissal.run(row.file_path, item.issue, item.size, item.mtime, item.dismissedAt).changes, 0))();
    if (changed) record({ category: 'qc', action: 'not_an_issue_undone', origin: 'manual',
        series: row.series || '', filePath: row.file_path,
        summary: `Undid Not an Issue for ${path.basename(row.file_path)}: ${matches.map(x => x.issue.replace(/_/g,' ')).join(', ')}. The findings are available for QC review again.`,
        details: { previousHistoryId: id, restoredIssues: matches.map(x => x.issue) } });
    return { success: true, restored: changed };
}

function activeLooseChapterDismissal(row) {
    if (!row || !row.file_path || latestLooseDecision.get(row.file_path)?.id !== row.id) return null;
    let details = {};
    try { details = row.details || JSON.parse(row.details_json || '{}'); } catch (_) { return null; }
    const qc = findCurrentLooseChapter.get(row.file_path);
    if (!qc || qc.status !== 'ignored' || (details.sourceSignature && details.sourceSignature !== qc.signature)) return null;
    const prior = ['pending','review'].includes(details.previousQcStatus) ? details.previousQcStatus : null;
    const attention = findLooseAttention.get(row.file_path);
    const hasLaterAttentionDismiss = Boolean(laterAttentionDismiss.get(row.file_path,row.id));

    const timestamp = Date.parse(details.attentionDismissedAt || row.created_at);
    const currentTimestamp = Date.parse(attention?.updated_at || '');
    const originalAttention = attention?.status === 'ignored' && !hasLaterAttentionDismiss &&
        (!Object.hasOwn(details, 'attentionId') || Number(details.attentionId) === attention.id) &&
        Number.isFinite(timestamp) && Number.isFinite(currentTimestamp) &&
        Math.abs(timestamp-currentTimestamp) <= (details.attentionDismissedAt ? 1 : 120000);
    return { qc, priorStatus:prior || (attention?.status === 'ignored' ? 'review' : 'pending'),
        attention: originalAttention ? attention : null };
}

function undoLooseChapterDismissal(row) {
    const active = activeLooseChapterDismissal(row);
    if (!active) throw new Error('This loose-chapter Not an Issue decision is no longer active. No changes were made.');
    const now = new Date().toISOString();
    const changed = restoreLooseQc.run(active.priorStatus,now,row.file_path,active.qc.signature).changes;
    if (!changed) throw new Error('This loose-chapter decision changed while undoing it. Refresh History.');
    const attentionRestored = active.attention
        ? restoreLooseAttention.run(now,active.attention.id,row.file_path,active.attention.updated_at).changes : 0;
    record({category:'qc',action:'loose_chapter_not_an_issue_undone',origin:'manual',
        series:row.series || '',filePath:row.file_path,
        summary:`Undid Not an Issue for loose chapter folder ${path.basename(row.file_path)}. The QC finding is active again.`,
        details:{previousHistoryId:row.id,restoredQcStatus:active.priorStatus,attentionRestored:Boolean(attentionRestored)}});
    return {success:true,restored:1,attentionRestored};
}

const insert = db.prepare(`INSERT INTO activity_history
    (created_at, category, action, origin, status, series, file_path, related_path, summary, details_json, recovery_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
let warnings = 0;

function record(event = {}) {
    try {
        const category = CATEGORIES.includes(event.category) ? event.category : 'pipeline';
        const action = String(event.action || '').slice(0, 80);
        const summary = String(event.summary || '').slice(0, 600);
        if (!action || !summary) return false;

        insert.run(new Date().toISOString(), category, action,
            ['automatic', 'manual', 'system'].includes(event.origin) ? event.origin : 'system',
            ['failed', 'stopped', 'started'].includes(event.status) || action === 'pipeline_failed' ? (event.status === 'stopped' ? 'stopped' : event.status === 'started' ? 'started' : 'failed') : 'completed',
            String(event.series || '').slice(0, 250),
            event.filePath ? path.resolve(String(event.filePath)).slice(0, 2048) : '',
            event.relatedPath ? path.resolve(String(event.relatedPath)).slice(0, 2048) : '',
            summary, JSON.stringify(event.details && typeof event.details === 'object' ? event.details : {}),
            Number.isSafeInteger(Number(event.recoveryId)) && Number(event.recoveryId) > 0 ? Number(event.recoveryId) : null);
        return true;
    } catch (error) {

        if (++warnings <= 3) console.warn(`[HISTORY] Could not save activity: ${error.message}`);
        return false;
    }
}

    const HISTORY_ACTION_GROUPS = {
        'image:conversion': { categories: ['image'], actions: ['jxl_converted'] },
        'image:blacklist': { categories: ['image','recovery'], actions: ['image_blacklisted', 'image_blacklist_updated', 'image_blacklist_removed', 'blacklisted_pages_removed', 'all_blacklisted_chapter_detected', 'all_blacklisted_pages_archived'] },
        'image:whitelist': { categories: ['image'], actions: ['image_whitelisted', 'image_whitelist_updated', 'image_whitelist_removed'] },
        'image:cleanup': { categories: ['image','recovery'], actions: ['image_pages_removed','all_selected_image_pages_removed'] },
        'image:recheck': { categories: ['image'], actions: ['image_findings_rechecked'] },
        'image:review': { categories: ['image'], actions: ['image_page_marked_fine', 'image_page_review_restored', 'image_page_fine_undone'] },
        'qc:not_issue': { categories: ['qc'], actions: ['marked_not_an_issue', 'not_an_issue_undone', 'loose_chapter_ignored', 'loose_chapter_not_an_issue_undone'] },
        'qc:loose_cbz': { categories: ['qc'], actions: ['loose_chapter_packaged', 'loose_chapter_conflict_queued'] }
    };

function historyConditions({ category = '', origin = '', status = '', series = '', search = '', dateFrom = '', dateTo = '', timeZone = 'UTC' } = {}) {
    const where = [];
    const params = [];

    if (Object.prototype.hasOwnProperty.call(HISTORY_ACTION_GROUPS,category)) {
        const group = HISTORY_ACTION_GROUPS[category];
        where.push(`category IN (${group.categories.map(() => '?').join(',')}) AND action IN (${group.actions.map(() => '?').join(',')})`);
        params.push(...group.categories,...group.actions);
    } else if (category === 'image:terminal') {

        where.push(`((category='image' AND action IN ('empty_chapter_detected','all_blacklisted_chapter_detected')) OR
            (category='recovery' AND action IN ('all_blacklisted_pages_archived','empty_chapter_archived','all_selected_image_pages_removed')) OR
            (category='attention' AND action IN ('flagged_for_review','issue_reclassified') AND
                CASE WHEN json_valid(details_json) THEN
                    COALESCE(json_extract(details_json,'$.issueType'),json_extract(details_json,'$.after'))
                ELSE '' END = 'empty_image_chapter'))`);
    } else if (category === 'image:broken') {

        where.push(`(
            (category='image' AND action='broken_pages_detected') OR
            (category='image' AND action='image_findings_rechecked' AND
                CASE WHEN json_valid(details_json) THEN CAST(json_extract(details_json,'$.broken') AS INTEGER) ELSE 0 END > 0) OR
            (category='recovery' AND action IN ('all_broken_pages_archived','damaged_chapter_no_review_archived','damaged_chapter_auto_archived')) OR
            (category='attention' AND action='flagged_for_review' AND
                CASE WHEN json_valid(details_json) THEN json_extract(details_json,'$.issueType') END = 'broken_image_page') OR
            (category='attention' AND action='issue_reclassified' AND
                CASE WHEN json_valid(details_json) THEN json_extract(details_json,'$.after') END = 'broken_image_page') OR
            (category='recovery' AND action='attention_file_removed' AND (
                (CASE WHEN json_valid(details_json) THEN json_extract(details_json,'$.attentionIssue') END = 'broken_image_page') OR
                EXISTS (SELECT 1 FROM recovery_items r WHERE r.id=activity_history.recovery_id
                    AND r.origin_issue_kind='broken_image_page')))
        )`);
    } else if (CATEGORIES.includes(category)) {
        where.push('category = ?'); params.push(category);
    }
    if (['automatic', 'manual', 'system'].includes(origin)) { where.push('origin = ?'); params.push(origin); }
    if (['completed', 'failed', 'stopped', 'started'].includes(status)) { where.push('status = ?'); params.push(status); }

    if (dateFrom) { where.push('created_at >= ?'); params.push(historyTimeBoundary(dateFrom, timeZone)); }
    if (dateTo) { where.push('created_at < ?'); params.push(historyTimeBoundary(dateTo, timeZone, true)); }
    if (String(series).trim()) {
        where.push('lower(series) = lower(?)');
        params.push(String(series).trim().slice(0, 160));
    }
    if (String(search).trim()) {
        const value = String(search).trim().slice(0, 180);

        where.push(`(instr(lower(file_path), lower(?)) > 0 OR instr(lower(related_path), lower(?)) > 0 OR
            instr(lower(summary), lower(?)) > 0 OR instr(lower(series), lower(?)) > 0 OR
            (category='recovery' AND action='attention_file_removed' AND
                (instr(lower(CASE WHEN json_valid(details_json) THEN
                    COALESCE(json_extract(details_json,'$.attentionIssue'),'') ELSE '' END), lower(?)) > 0 OR
                 EXISTS (SELECT 1 FROM recovery_items r WHERE r.id=activity_history.recovery_id AND
                    instr(lower(r.origin_issue_kind),lower(?)) > 0))))`);
        params.push(value, value, value, value, value, value);
    }
    return {where,params};
}

function list({ page = 0, limit = 50, category = '', origin = '', status = '', series = '', search = '', dateFrom = '', dateTo = '', timeZone = 'UTC' } = {}) {
    const currentPage = Math.max(0, Math.min(100000, Number(page) || 0));
    const pageSize = [25, 50, 100, 250].includes(Number(limit)) ? Number(limit) : 50;
    const {where,params}=historyConditions({category,origin,status,series,search,dateFrom,dateTo,timeZone});
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = db.prepare(`SELECT count(*) AS count FROM activity_history ${clause}`).get(...params).count;
    const offset = currentPage * pageSize;
    const items = db.prepare(`SELECT id, created_at, category, action, origin, status, series, file_path, related_path, summary, details_json, recovery_id,
        (SELECT status FROM recovery_items WHERE id=activity_history.recovery_id) AS recovery_status,
        (SELECT origin_issue_kind FROM recovery_items WHERE id=activity_history.recovery_id) AS recovery_issue_kind
        FROM activity_history ${clause} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...params, pageSize, offset);
    for (const item of items) {
        try { item.details = JSON.parse(item.details_json || '{}'); } catch (_) { item.details = {}; }
        if (item.category === 'recovery' && item.action === 'attention_file_removed' &&
            (item.details?.attentionIssue || item.recovery_issue_kind)) {
            const kind=String(item.details?.attentionIssue || item.recovery_issue_kind).replace(/_/g,' ');
            const detail=String(item.details.attentionReason||'').slice(0,350);
            const file=path.basename(item.file_path||'chapter.cbz');
            item.summary=`Moved ${file} from Attention to Recovery #${item.recovery_id || '?'} because of ${kind}${detail ? `: ${detail}` : ''}.`;
        }
        if (item.category === 'qc' && item.action === 'marked_not_an_issue') {
            item.undo_qc_issues = activeQcDismissals(item).map(match => match.issue);
        }
        if (item.category === 'qc' && item.action === 'loose_chapter_ignored') {
            item.undo_loose_chapter_not_issue = Boolean(activeLooseChapterDismissal(item));
        }
        if (item.category === 'image' && item.action === 'image_page_marked_fine') {
            const details = item.details || {};
            const fine = details.entryName && details.issueType && details.ignoredAt
                ? findFineImagePage.get(item.file_path, details.entryName, details.issueType) : null;
            item.undo_image_page_fine = Boolean(fine && fine.created_at === details.ignoredAt);
        }

        if (item.category === 'settings' && item.action === 'setting_changed' && item.details?.setting) {
            const display = settingHistory(item.details.setting, item.details.before ?? null, item.details.after ?? null);
            item.summary = display.summary;
            item.details = display.details;
        }

        item.series_link = Boolean(item.series && librarySeriesExists.get(item.series));
        item.file_link = null;
        if (item.file_path) {
            const conflictId = Number(item.details?.conflictId || 0);
            if (item.category === 'recovery' && item.recovery_id && item.recovery_status === 'available') {
                item.file_link = 'recovery';
            } else if (item.category === 'conflict' && Number.isSafeInteger(conflictId) && conflictId > 0
                && activeConflictExists.get(conflictId)) {
                item.file_link = 'conflict';
            } else if (item.category === 'attention' && activeIssueExists.get(item.file_path)) {
                item.file_link = 'attention';
            } else if (libraryFileExists.get(item.file_path)) {
                item.file_link = 'library';
            }
        }
        delete item.details_json;
    }
    return { items, total, page: currentPage, limit: pageSize, pages: Math.max(1, Math.ceil(total / pageSize)) };
}

function facets({ category = '', series = '', origin = '', status = '', search = '',
    dateFrom = '', dateTo = '', timeZone = 'UTC' } = {}) {
    const common = {category,series,origin,status,search,dateFrom,dateTo,timeZone};
    const forSeries = historyConditions({...common,series:''});
    const seriesSql = forSeries.where.length ? `WHERE ${forSeries.where.join(' AND ')} AND series<>''` : "WHERE series<>''";
    const seriesRows = db.prepare(`SELECT series AS name,COUNT(*) AS count FROM activity_history
        ${seriesSql} GROUP BY series ORDER BY pk_natural_key(series)`).all(...forSeries.params);
    const forCategories = historyConditions({...common,category:''});
    const categorySql = forCategories.where.length ? `WHERE ${forCategories.where.join(' AND ')}` : '';
    const rows = db.prepare(`SELECT category,action,COUNT(*) AS count FROM activity_history
        ${categorySql} GROUP BY category,action`).all(...forCategories.params);
    const counts = new Map();
    for (const row of rows) {
        counts.set(row.category,(counts.get(row.category)||0)+Number(row.count));
        for (const [key,group] of Object.entries(HISTORY_ACTION_GROUPS)) {
            if (group.categories.includes(row.category) && group.actions.includes(row.action))
                counts.set(key,(counts.get(key)||0)+Number(row.count));
        }
    }
    const forBroken = historyConditions({...common,category:'image:broken'});
    const brokenSql = forBroken.where.length ? `WHERE ${forBroken.where.join(' AND ')}` : '';
    const broken = Number(db.prepare(`SELECT COUNT(*) AS count FROM activity_history ${brokenSql}`).get(...forBroken.params)?.count||0);
    if(broken) counts.set('image:broken',broken);
    const forTerminal = historyConditions({...common,category:'image:terminal'});
    const terminalSql = forTerminal.where.length ? `WHERE ${forTerminal.where.join(' AND ')}` : '';
    const terminal = Number(db.prepare(`SELECT COUNT(*) AS count FROM activity_history ${terminalSql}`).get(...forTerminal.params)?.count||0);
    if(terminal) counts.set('image:terminal',terminal);
    return {series:seriesRows, categories:[...counts].filter(([,count])=>count>0)
        .map(([value,count])=>({value,count}))};
}

function pruneOlderThan(days) {
    const interval = Number(days);
    if (!Number.isInteger(interval) || interval < 1 || interval > 3650) throw new Error('History retention must be 1–3650 days.');
    const cutoff = new Date(Date.now() - interval * 86400000).toISOString();
    return db.prepare('DELETE FROM activity_history WHERE created_at < ?').run(cutoff).changes;
}

module.exports = { record, list, facets, pruneOlderThan, undoQcDismissal, CATEGORIES };

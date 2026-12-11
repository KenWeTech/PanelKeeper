'use strict';

const path = require('node:path');

const RECONCILIATION_KEY = 'dismissed_review_cache_recheck_v1_12_61';

function createQcReviewCache(qcDb) {
    const markStale = qcDb.prepare('UPDATE qc_cache SET parser_version=0 WHERE path=? AND parser_version<>0');
    const findMarker = qcDb.prepare('SELECT value FROM qc_scan_control WHERE key=?');
    const setMarker = qcDb.prepare(`INSERT INTO qc_scan_control (key,value) VALUES (?, '1')
        ON CONFLICT(key) DO UPDATE SET value='1'`);

    function invalidate(filePath) {
        if (typeof filePath !== 'string' || path.extname(filePath).toLowerCase() !== '.cbz') return 0;
        return Number(markStale.run(path.resolve(filePath)).changes || 0);
    }

    function reconcilePreviouslyDismissedReviews(mainDb) {
        if (findMarker.get(RECONCILIATION_KEY)) return 0;
        const paths = new Set();
        for (const record of mainDb.prepare(`SELECT path FROM file_issues WHERE status='ignored'`).iterate()) {
            if (record.path && path.extname(record.path).toLowerCase() === '.cbz') paths.add(record.path);
        }
        for (const record of mainDb.prepare(`SELECT source_path,destination_path FROM pending_conflicts
            WHERE status='resolved'`).iterate()) {
            if (record.source_path && path.extname(record.source_path).toLowerCase() === '.cbz') paths.add(record.source_path);
            if (record.destination_path && path.extname(record.destination_path).toLowerCase() === '.cbz') paths.add(record.destination_path);
        }
        let updated = 0;
        for (const filePath of paths) updated += invalidate(filePath);

        setMarker.run(RECONCILIATION_KEY);
        return updated;
    }

    return { invalidate, reconcilePreviouslyDismissedReviews };
}

module.exports = { createQcReviewCache };

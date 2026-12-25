'use strict';

const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const mainDb = require('./database');
const { registerSqliteTextFunctions } = require('./utils/text-utils');

const mainPath = path.resolve(mainDb.dbPath || path.join(__dirname, 'panelkeeper.db'));
const defaultQcPath = path.join(
    path.dirname(mainPath),
    `${path.basename(mainPath, path.extname(mainPath))}_qc.db`
);
const qcDbPath = path.resolve(process.env.QC_DB_PATH || defaultQcPath);
if (qcDbPath === mainPath) {
    throw new Error('QC_DB_PATH must point to a separate database file from DB_PATH.');
}
fs.mkdirSync(path.dirname(qcDbPath), { recursive: true });

const qcDb = new Database(qcDbPath);
qcDb.pragma('journal_mode = WAL');
qcDb.pragma('foreign_keys = ON');
qcDb.pragma('busy_timeout = 5000');
registerSqliteTextFunctions(qcDb);

qcDb.exec(`
    CREATE TABLE IF NOT EXISTS qc_cache (
        path TEXT PRIMARY KEY,
        size INTEGER NOT NULL,
        mtime INTEGER NOT NULL,
        issues TEXT NOT NULL DEFAULT '[]',
        reason TEXT NOT NULL DEFAULT '',
        has_issues INTEGER NOT NULL DEFAULT 0,
        scanned_at TEXT NOT NULL,
        parser_version INTEGER NOT NULL DEFAULT 1,
        page_hash_bloom BLOB,
        blacklist_revision INTEGER NOT NULL DEFAULT 0,
        core_issues TEXT,
        core_reason TEXT
    );

    CREATE TABLE IF NOT EXISTS qc_page_analysis (
        path TEXT PRIMARY KEY,
        size INTEGER NOT NULL,
        mtime INTEGER NOT NULL,
        analysis_version INTEGER NOT NULL,
        payload BLOB NOT NULL,
        analyzed_at TEXT NOT NULL,
        FOREIGN KEY(path) REFERENCES qc_cache(path) ON DELETE CASCADE ON UPDATE CASCADE
    );

    CREATE TABLE IF NOT EXISTS qc_blacklist_matches (
        path TEXT PRIMARY KEY,
        size INTEGER NOT NULL,
        mtime INTEGER NOT NULL,
        revision INTEGER NOT NULL,
        matches TEXT NOT NULL DEFAULT '[]',
        checked_at TEXT NOT NULL,
        FOREIGN KEY(path) REFERENCES qc_cache(path) ON DELETE CASCADE ON UPDATE CASCADE
    );

    CREATE TABLE IF NOT EXISTS qc_loose_chapters (
        path TEXT PRIMARY KEY,
        series TEXT NOT NULL,
        scope TEXT NOT NULL CHECK (scope IN ('library','downloads')),
        signature TEXT NOT NULL,
        page_count INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending',
        reason TEXT NOT NULL DEFAULT '',
        discovered_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        folder_birthtime INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_qc_loose_status ON qc_loose_chapters(scope, status, updated_at);

    CREATE TABLE IF NOT EXISTS qc_studio_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        path TEXT NOT NULL UNIQUE,
        origin TEXT NOT NULL CHECK (origin IN ('library','issue','qc')),
        origin_id TEXT NOT NULL,
        series TEXT NOT NULL DEFAULT '',
        intent TEXT NOT NULL DEFAULT 'undecided' CHECK (intent IN ('undecided','merge_split','page_edit')),
        group_id INTEGER,
        sort_order INTEGER NOT NULL,
        file_size INTEGER NOT NULL,
        file_mtime INTEGER NOT NULL,
        queued_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_qc_studio_order ON qc_studio_queue(sort_order,id);

    CREATE TABLE IF NOT EXISTS qc_studio_merge_draft (
        id INTEGER PRIMARY KEY CHECK (id=1),
        source_ids TEXT NOT NULL,
        pages TEXT NOT NULL,
        page_number INTEGER NOT NULL DEFAULT 0,
        revision INTEGER NOT NULL,
        updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS qc_image_blacklist (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sha256 TEXT NOT NULL UNIQUE CHECK (length(sha256)=64),
        category TEXT NOT NULL DEFAULT 'ad',
        label TEXT NOT NULL DEFAULT '',
        source_path TEXT NOT NULL,
        source_entry TEXT NOT NULL,
        thumbnail BLOB NOT NULL,
        visual_pixels BLOB,
        visual_signature TEXT,
        visual_ratio INTEGER,
        visual_insufficient INTEGER NOT NULL DEFAULT 0,
        family_id INTEGER,
        created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS qc_crop_blacklist (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sha256 TEXT NOT NULL UNIQUE CHECK (length(sha256)=64),
        category TEXT NOT NULL DEFAULT 'crop-section',
        source_path TEXT NOT NULL,
        source_entry TEXT NOT NULL,
        entry_index INTEGER NOT NULL,
        start_y INTEGER NOT NULL,
        end_y INTEGER NOT NULL,
        source_width INTEGER NOT NULL,
        source_height INTEGER NOT NULL,
        thumbnail BLOB NOT NULL,
        visual_pixels BLOB,
        visual_signature TEXT,
        visual_ratio INTEGER,
        visual_insufficient INTEGER NOT NULL DEFAULT 0,
        seen_count INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        last_used_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS qc_image_list_changes (
        revision INTEGER PRIMARY KEY,
        sha256 TEXT NOT NULL CHECK (length(sha256)=64)
    );

    CREATE TABLE IF NOT EXISTS qc_image_whitelist (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sha256 TEXT NOT NULL UNIQUE CHECK (length(sha256)=64),
        label TEXT NOT NULL DEFAULT '',
        source_path TEXT NOT NULL,
        source_entry TEXT NOT NULL,
        thumbnail BLOB NOT NULL,
        visual_pixels BLOB,
        visual_signature TEXT,
        visual_ratio INTEGER,
        visual_insufficient INTEGER NOT NULL DEFAULT 0,
        family_id INTEGER,
        created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS qc_blacklist_recheck_queue (
        path TEXT PRIMARY KEY,
        issue_id INTEGER NOT NULL,
        size INTEGER NOT NULL,
        mtime INTEGER NOT NULL,
        queued_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_qc_blacklist_recheck_id ON qc_blacklist_recheck_queue(issue_id);

    CREATE TABLE IF NOT EXISTS qc_image_page_ignores (
        path TEXT NOT NULL,
        entry_name TEXT NOT NULL,
        issue_type TEXT NOT NULL,
        entry_crc INTEGER NOT NULL,
        entry_size INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(path, entry_name, issue_type)
    );
    CREATE INDEX IF NOT EXISTS idx_qc_image_page_ignores_path ON qc_image_page_ignores(path);

    CREATE TABLE IF NOT EXISTS qc_scan_control (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS qc_scan_runs (
        id TEXT PRIMARY KEY,
        root TEXT NOT NULL,
        reason TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'running',
        auto_fix INTEGER NOT NULL DEFAULT 0,
        force_recheck INTEGER NOT NULL DEFAULT 0,
        started_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        finished_at TEXT,
        done INTEGER NOT NULL DEFAULT 0,
        issue_count INTEGER NOT NULL DEFAULT 0,
        cache_hits INTEGER NOT NULL DEFAULT 0,
        repaired INTEGER NOT NULL DEFAULT 0,
        error TEXT
    );

    CREATE TABLE IF NOT EXISTS qc_scan_dirs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        path TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        visited_count INTEGER NOT NULL DEFAULT 0,
        issues_count INTEGER NOT NULL DEFAULT 0,
        cache_hits_count INTEGER NOT NULL DEFAULT 0,
        UNIQUE(run_id, path),
        FOREIGN KEY(run_id) REFERENCES qc_scan_runs(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS qc_dismissed (
        path TEXT PRIMARY KEY,
        size INTEGER NOT NULL,
        mtime INTEGER NOT NULL,
        dismissed_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS qc_dismissed_issues (
        path TEXT NOT NULL,
        issue TEXT NOT NULL,
        size INTEGER NOT NULL,
        mtime INTEGER NOT NULL,
        dismissed_at TEXT NOT NULL,
        PRIMARY KEY (path, issue)
    );

    CREATE INDEX IF NOT EXISTS idx_qc_dismissed_issues_path ON qc_dismissed_issues(path, size, mtime);
    CREATE INDEX IF NOT EXISTS idx_qc_cache_has_issues ON qc_cache(has_issues, path);
    CREATE INDEX IF NOT EXISTS idx_qc_runs_root_status ON qc_scan_runs(root, status, started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_qc_scan_dirs_queue ON qc_scan_dirs(run_id, status, id);
`);

const looseColumns = new Set(qcDb.prepare('PRAGMA table_info(qc_loose_chapters)').all().map(row => row.name));
if (!looseColumns.has('folder_birthtime')) {
    qcDb.exec('ALTER TABLE qc_loose_chapters ADD COLUMN folder_birthtime INTEGER NOT NULL DEFAULT 0');
}

const directoryColumns = new Set(qcDb.prepare('PRAGMA table_info(qc_scan_dirs)').all().map(row => row.name));
for (const column of ['visited_count','issues_count','cache_hits_count']) {
    if (!directoryColumns.has(column)) qcDb.exec(`ALTER TABLE qc_scan_dirs ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`);
}
const cacheColumns = new Set(qcDb.prepare('PRAGMA table_info(qc_cache)').all().map(row => row.name));
if (!cacheColumns.has('page_hash_bloom')) qcDb.exec('ALTER TABLE qc_cache ADD COLUMN page_hash_bloom BLOB');
if (!cacheColumns.has('blacklist_revision')) qcDb.exec('ALTER TABLE qc_cache ADD COLUMN blacklist_revision INTEGER NOT NULL DEFAULT 0');
if (!cacheColumns.has('core_issues')) qcDb.exec('ALTER TABLE qc_cache ADD COLUMN core_issues TEXT');
if (!cacheColumns.has('core_reason')) qcDb.exec('ALTER TABLE qc_cache ADD COLUMN core_reason TEXT');

const whitelistColumns = new Set(qcDb.prepare('PRAGMA table_info(qc_image_whitelist)').all().map(row => row.name));
if (!whitelistColumns.has('visual_pixels')) qcDb.exec('ALTER TABLE qc_image_whitelist ADD COLUMN visual_pixels BLOB');
if (!whitelistColumns.has('visual_signature')) qcDb.exec('ALTER TABLE qc_image_whitelist ADD COLUMN visual_signature TEXT');
if (!whitelistColumns.has('visual_ratio')) qcDb.exec('ALTER TABLE qc_image_whitelist ADD COLUMN visual_ratio INTEGER');
if (!whitelistColumns.has('visual_insufficient')) qcDb.exec('ALTER TABLE qc_image_whitelist ADD COLUMN visual_insufficient INTEGER NOT NULL DEFAULT 0');
if (!whitelistColumns.has('family_id')) qcDb.exec('ALTER TABLE qc_image_whitelist ADD COLUMN family_id INTEGER');
const blacklistColumns = new Set(qcDb.prepare('PRAGMA table_info(qc_image_blacklist)').all().map(row => row.name));
for (const [name, declaration] of [['visual_pixels','BLOB'],['visual_signature','TEXT'],
    ['visual_ratio','INTEGER'],['visual_insufficient','INTEGER NOT NULL DEFAULT 0'],['family_id','INTEGER']]) {
    if (!blacklistColumns.has(name)) qcDb.exec(`ALTER TABLE qc_image_blacklist ADD COLUMN ${name} ${declaration}`);
}

for (const name of ['qc_image_blacklist','qc_image_whitelist']) {
    qcDb.prepare(`UPDATE ${name} SET family_id=id WHERE family_id IS NULL`).run();
}

if (!qcDb.prepare('PRAGMA table_info(qc_scan_runs)').all().some(column => column.name === 'force_recheck')) {
    qcDb.exec('ALTER TABLE qc_scan_runs ADD COLUMN force_recheck INTEGER NOT NULL DEFAULT 0');
}

qcDb.dbPath = qcDbPath;
module.exports = qcDb;

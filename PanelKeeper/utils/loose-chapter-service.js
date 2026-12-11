'use strict';

const fs = require('fs-extra');
const path = require('node:path');
const crypto = require('node:crypto');
const { inspectFolder, packageChapter, publishStagedChapter, within } = require('./loose-chapter-utils');
const { folderBirthtime } = require('./loose-folder-identity');

const SKIP_FOLDERS = new Set(['specials','extras','art','artwork','covers','images','__macosx','.panelkeeper-recovery','.panelkeeper-trash']);

const RETRYABLE_STORAGE_ERRORS = /\b(?:EBUSY|ETXTBSY|EAGAIN|EPERM|EACCES|EXDEV|ENOTSUP|EOPNOTSUPP|ENOSYS|ESTALE|ETIMEDOUT|EIO|ENOTCONN|ENETUNREACH|ECONNRESET|ENOSPC|EDQUOT|EROFS|EMFILE|ENFILE)\b/i;
function retryableStorageFailure(error) {
    return RETRYABLE_STORAGE_ERRORS.test(String(error?.code || '')) ||
        RETRYABLE_STORAGE_ERRORS.test(String(error?.message || ''));
}

function createLooseChapterService({ db, qcDb, getRoots, getSetting, parseChapter, buildDestination, readZip, recoveryMove, recoveryUndo, recoveryFinalize, getLooseRecovery, incomingCommitted, recordIssue, recordHistory, log, processIncoming, findExistingLibraryChapter, queueConflict, resolveIssue, applyComicInfoPolicy, runMutation }) {
    const upsert = qcDb.prepare(`INSERT INTO qc_loose_chapters
        (path,series,scope,signature,page_count,status,reason,discovered_at,updated_at,folder_birthtime)
        VALUES (?,?,?,?,?,'pending',?,?,?,?)
        ON CONFLICT(path) DO UPDATE SET series=excluded.series, scope=excluded.scope,
        signature=excluded.signature,
        page_count=excluded.page_count,
        folder_birthtime=excluded.folder_birthtime,
        status=CASE
            WHEN qc_loose_chapters.status IN ('ignored','review','conflict')
              AND qc_loose_chapters.signature=excluded.signature
              AND (qc_loose_chapters.folder_birthtime=0
                   OR excluded.folder_birthtime=0
                   OR qc_loose_chapters.folder_birthtime=excluded.folder_birthtime)
            THEN qc_loose_chapters.status
            ELSE 'pending' END,
        reason=excluded.reason, updated_at=excluded.updated_at`);
    const setStatus = qcDb.prepare('UPDATE qc_loose_chapters SET status=?, reason=?, updated_at=? WHERE path=?');
    const pending = qcDb.prepare("SELECT * FROM qc_loose_chapters WHERE scope='library' AND status='pending' ORDER BY path LIMIT ?");
    const find = qcDb.prepare('SELECT signature,status,folder_birthtime,updated_at,reason FROM qc_loose_chapters WHERE path=?');
    const isAllowed = () => getSetting('autoQC','false') === 'true' && getSetting('autoQCProcessLooseChapters','false') === 'true';
    const processingFolders = new Set();

    async function discoverSeriesFolder(root, series, scope, checkCancelled = () => {}) {
        const resolved = path.resolve(root);
        const { sourceRoot, destRoot } = getRoots();
        const expected = scope === 'library' ? destRoot : sourceRoot;
        if (!expected || !within(expected, resolved)) return { found:0, skipped:0 };
        const stat = await fs.lstat(resolved).catch(()=>null);
        if (!stat?.isDirectory() || stat.isSymbolicLink()) return { found:0, skipped:0 };
        const entries = await fs.readdir(resolved, { withFileTypes:true }).catch(()=>[]);
        let found=0, skipped=0;
        for (const entry of entries) {
            checkCancelled();
            if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.') || SKIP_FOLDERS.has(entry.name.toLowerCase())) continue;
            const folder = path.join(resolved,entry.name);
            let inspection;
            try { inspection = await inspectFolder(folder); }
            catch(error) { log(`[LOOSE QC] Could not inspect ${folder}: ${error.message}`, 'WARN'); skipped++; continue; }
            if (inspection.count < 2) continue;
            const chapter = parseChapter(`${entry.name}.cbz`,series);
            const reason = !chapter ? 'No safe chapter identity could be determined.' : inspection.reason;

            const old = find.get(folder);
            const birthtime = folderBirthtime(await fs.lstat(folder));
            if (old?.status==='cleanup_pending') {

                const replaced = (old.folder_birthtime > 0 && birthtime > 0 && old.folder_birthtime !== birthtime) ||
                    (old.folder_birthtime === 0 && birthtime > Date.parse(old.updated_at) + 1000);
                if (!replaced) { skipped++; continue; }
                log(`[LOOSE QC] A new folder replaced a source awaiting cleanup. Retaining the earlier Recovery copy; evaluating the new folder: ${folder}`,'WARN');
            } else if (['ignored','review','conflict'].includes(old?.status) &&
                old.signature===inspection.signature &&
                (!old.folder_birthtime || !birthtime || old.folder_birthtime===birthtime)) {
                skipped++; continue;
            }
            const now = new Date().toISOString();
            upsert.run(folder,series,scope,inspection.signature,inspection.count,reason || '',now,now,birthtime);
            found++;
        }
        return { found, skipped };
    }

    async function discoverLibrary(checkCancelled = () => {}) {
        const { destRoot } = getRoots();
        if (!destRoot || !await fs.pathExists(destRoot)) return { found:0, skipped:0 };
        const names = new Set([
            ...db.prepare('SELECT series AS name FROM library_series_state').all().map(r=>r.name),
            ...db.prepare('SELECT DISTINCT target_series AS name FROM series_mappings WHERE active=1').all().map(r=>r.name)
        ]);
        let found=0, skipped=0;
        for (const name of names) {
            checkCancelled();
            if (!name || name==='.' || name==='..' || name.toLowerCase().startsWith('.panelkeeper-') || name.includes('/') || name.includes('\\')) continue;
            const root = path.resolve(destRoot,name);
            if (!within(destRoot,root)) continue;
            const result = await discoverSeriesFolder(root,name,'library',checkCancelled);
            found+=result.found; skipped+=result.skipped;
            await new Promise(resolve=>setImmediate(resolve));
        }
        log(`[LOOSE QC] Full QC found ${found} loose chapter folder(s) inside listed or mapped library series.`);
        return {found,skipped};
    }

    async function discoverDownloads() {
        const { sourceRoot } = getRoots();
        if (!sourceRoot || !await fs.pathExists(sourceRoot)) return {found:0, skipped:0};
        const paths = db.prepare(`SELECT m.target_series AS series, s.source_path AS source
            FROM series_mapping_sources s JOIN series_mappings m ON m.id=s.mapping_id WHERE m.active=1
            UNION SELECT target_series AS series, source_path AS source FROM series_mappings WHERE active=1 AND source_path<>''`).all();
        let found=0, skipped=0;
        const seen = new Set();
        for (const row of paths) {
            if (!isAllowed() || getSetting('autoQCLooseDownloads','false')!=='true') break;
            const root = path.resolve(row.source);
            if (seen.has(root) || !within(sourceRoot,root)) continue;
            seen.add(root);
            const result = await discoverSeriesFolder(root,row.series,'downloads');
            found+=result.found; skipped+=result.skipped;
            await new Promise(resolve=>setImmediate(resolve));
        }
        return {found,skipped};
    }

    async function processOneUnlocked(row, { manual = false } = {}) {
        const {destRoot,sourceRoot} = getRoots();
        const parent = path.dirname(row.path);
        const allowed = row.scope==='library'
            ? (destRoot && path.resolve(parent) === path.resolve(destRoot,row.series) &&
               Boolean(db.prepare('SELECT 1 FROM library_series_state WHERE lower(series)=lower(?) UNION SELECT 1 FROM series_mappings WHERE active=1 AND lower(target_series)=lower(?) LIMIT 1').get(row.series,row.series)))
            : (sourceRoot && within(sourceRoot,parent) &&
               Boolean(db.prepare(`SELECT 1 FROM series_mapping_sources s JOIN series_mappings m ON m.id=s.mapping_id
                   WHERE m.active=1 AND s.source_path=? AND m.target_series=?
                   UNION SELECT 1 FROM series_mappings WHERE active=1 AND source_path=? AND target_series=? LIMIT 1`)
                    .get(path.resolve(parent),row.series,path.resolve(parent),row.series)));
        const permitted = () => manual || (isAllowed() &&
            getSetting(row.scope==='library'?'autoQCLooseLibrary':'autoQCLooseDownloads',row.scope==='library'?'true':'false') === 'true');
        if (!allowed || !permitted()) return 'skipped';

        if (row.status==='cleanup_pending') {

            const sourceStat = await fs.lstat(row.path).catch(error => {
                if (error.code === 'ENOENT') return null;
                throw error;
            });
            const currentBirthtime=folderBirthtime(sourceStat);
            const replaced = sourceStat && (
                (row.folder_birthtime > 0 && currentBirthtime > 0 && row.folder_birthtime !== currentBirthtime) ||
                (row.folder_birthtime === 0 && currentBirthtime > Date.parse(row.updated_at) + 1000)
            );
            if (replaced) {
                log(`[LOOSE QC] Source folder was replaced after CBZ handoff; old cleanup must not touch the new download: ${row.path}`,'WARN');
                return 'skipped';
            }
            const match=/\bRecovery #(\d+)\b/.exec(String(row.reason||''));
            const saved=match && typeof getLooseRecovery==='function' ? getLooseRecovery(Number(match[1])) : null;
            if (!saved) {
                log(`[LOOSE QC] Cleanup cannot continue without the available Recovery record for ${row.path}. Source untouched.`, 'ERROR');
                return 'skipped';
            }
            if (row.scope==='downloads') {
                const chapter=parseChapter(`${path.basename(row.path)}.cbz`,row.series);
                const output=chapter && buildDestination(path.join(path.resolve(destRoot),row.series),row.series,chapter);
                const incoming=output && path.join(parent,output.fileName);
                if (!incoming) return 'skipped';
                let accepted=false;
                try { accepted=await incomingCommitted(incoming); }
                catch(error) { log(`[LOOSE QC] Cannot verify earlier Downloads handoff yet: ${error.message}`,'WARN'); }
                if (!accepted) return 'skipped';
            }
            try {
                await recoveryFinalize({id:saved.id,originalPath:saved.original_path,backupPath:saved.backup_path},row.path);
                const conflict=/Chapter Conflict #(\d+)/.exec(String(row.reason||''));
                if (conflict) setStatus.run('conflict',`Chapter Conflict #${conflict[1]} queued for the existing library chapter. Recovery #${saved.id} retains the original folder.`,new Date().toISOString(),row.path);
                else setStatus.run('processed',`Original folder cleaned after successful CBZ handoff; Recovery #${saved.id} remains available.`,new Date().toISOString(),row.path);
                return 'cleanup-completed';
            } catch(error) {
                log(`[LOOSE QC] Original folder cleanup remains pending (Recovery #${saved.id}): ${error.message}`, 'WARN');
                return 'skipped';
            }
        }
        const sourceStat=await fs.lstat(row.path);
        const currentBirthtime=folderBirthtime(sourceStat);
        if (row.folder_birthtime > 0 && currentBirthtime > 0 && row.folder_birthtime !== currentBirthtime) {
            log(`[LOOSE QC] Source folder was replaced after discovery; recheck on the next normal scan: ${row.path}`,'WARN');
            return 'skipped';
        }

        if (!row.folder_birthtime && currentBirthtime) {
            qcDb.prepare("UPDATE qc_loose_chapters SET folder_birthtime=? WHERE path=? AND status IN ('pending','review')")
                .run(currentBirthtime,row.path);
        }
        const snapshot = await inspectFolder(row.path,{verifyPages:true});

        if (!snapshot.eligible || (!manual && snapshot.signature !== row.signature)) {
            const reason = snapshot.signature !== row.signature ? 'Source files changed since discovery. Recheck this folder.' : (snapshot.reason || 'Could not verify every image page.');
            setStatus.run('review',reason,new Date().toISOString(),row.path);
            recordIssue(row.path,'loose_chapter',reason,await fs.stat(row.path));
            return 'review';
        }
        const chapter = parseChapter(`${path.basename(row.path)}.cbz`,row.series);
        if (!chapter) {
            const reason='No safe chapter identity. Folder was left unchanged.';
            setStatus.run('review',reason,new Date().toISOString(),row.path);
            recordIssue(row.path,'loose_chapter',reason,await fs.stat(row.path));
            return 'review';
        }
        const chapterDestination=buildDestination(path.join(path.resolve(destRoot),row.series),row.series,chapter);
        const intended = row.scope==='library' ? chapterDestination.path : path.join(parent,chapterDestination.fileName);

        const existing = row.scope === 'library' ? await findExistingLibraryChapter(row.series, chapter.key) : null;
        let collision = existing && await fs.pathExists(existing) ? existing :
            row.scope==='library' && await fs.pathExists(intended) ? intended : null;

        const inRoot = row.scope==='library' ? destRoot : sourceRoot;
        const stageRoot = path.join(path.resolve(inRoot),
            collision ? '.panelkeeper-loose-conflicts' : '.panelkeeper-loose-staging',row.series);
        const out = path.join(stageRoot,
            `${path.parse(chapterDestination.fileName).name}-${crypto.randomBytes(8).toString('hex')}.cbz`);
        if (!within(inRoot,out) || !within(inRoot,intended) || await fs.pathExists(out) ||
            (collision && (!collision.toLowerCase().endsWith('.cbz') || !within(destRoot,collision)))) {
            const reason='The proposed CBZ destination cannot be safely used. Manual review is required.';
            setStatus.run('review',reason,new Date().toISOString(),row.path);
            recordIssue(row.path,'loose_chapter',reason,await fs.stat(row.path));
            return 'review';
        }
        if (!permitted()) return 'skipped';
        await fs.ensureDir(stageRoot);
        let sourceBackup=null;
        let committed=false;
        const cleanupAfterCommit=async (ready=true,{conflictId=null}={}) => {

            const conflictMarker=conflictId ? `; Chapter Conflict #${conflictId}` : '';
            setStatus.run('cleanup_pending',`Recovery #${sourceBackup.id}: original-folder cleanup pending after CBZ handoff${conflictMarker}.`,new Date().toISOString(),row.path);
            if (!ready) return false;
            try {
                await recoveryFinalize(sourceBackup,row.path);
                if (conflictId) setStatus.run('conflict',`Chapter Conflict #${conflictId} queued for existing library chapter. Original folder retained in Recovery #${sourceBackup.id}.`,new Date().toISOString(),row.path);
                else setStatus.run('processed',`Packaged ${path.basename(intended)}; original folder cleaned, Recovery #${sourceBackup.id} available.`,new Date().toISOString(),row.path);
                return true;
            } catch(error) {

                log(`[LOOSE QC] Original-folder cleanup deferred; verified Recovery #${sourceBackup.id} retained: ${row.path}: ${error.message}`, 'WARN');
                return false;
            }
        };
        try {

            sourceBackup=await recoveryMove(out,row.series,row.path,{ manual, sourceSignature:snapshot.signature, intendedCbz:intended });
            await packageChapter(snapshot,out,{beforeCommit:permitted});

            if (typeof applyComicInfoPolicy === 'function') {
                try {
                    const metadata = await applyComicInfoPolicy(out, row.series, chapter);
                    if (metadata?.missingTemplate) throw new Error(`The saved ComicInfo ${metadata.policy} policy requires a template.`);
                } catch (error) {
                    await fs.remove(out).catch(() => {});
                    throw new Error(`ComicInfo policy could not be applied: ${error.message}`);
                }
            }
            const archive=await readZip(out);
            const entries=archive.entries.filter(entry=>!entry.isDirectory && /\.(?:jpe?g|png|webp|gif|bmp|tiff?|avif)$/i.test(entry.name));
            if (entries.length!==snapshot.count) throw new Error('Generated CBZ failed image entry validation.');
            const latest=await inspectFolder(row.path);
            if (!latest.eligible || latest.signature!==snapshot.signature) throw new Error('Source changed during packaging.');

            if (!permitted()) throw new Error('Loose chapter processing was disabled before publication.');
            if (!collision) {
                try { await publishStagedChapter(out,intended); }
                catch (publishError) {
                    if (publishError.code === 'EEXIST' && row.scope === 'library' && await fs.pathExists(intended)) {

                        collision = intended;
                    } else throw publishError;
                }
            }
            if (collision) {

                const id = queueConflict(out,collision,row.series,chapter,
                    `Loose chapter folder ${path.basename(row.path)} matches an existing library chapter; choose the version to keep.`,
                    { sourcePageCount:snapshot.count });

                committed = true;
                const reason=`Chapter Conflict #${id} queued for the existing library chapter. Original image folder backed up in Recovery #${sourceBackup.id}.`;
                await cleanupAfterCommit(true,{conflictId:id});
                if (typeof resolveIssue === 'function') resolveIssue(row.path);
                try { recordHistory({category:'qc',action:'loose_chapter_conflict_queued',origin:manual?'manual':'automatic',series:row.series,filePath:out,
                    relatedPath:collision,recoveryId:sourceBackup.id,summary:reason,details:{ conflictId:id,looseFolder:row.path }}); }
                catch(historyError) { log(`[LOOSE QC] Conflict #${id} saved but History failed: ${historyError.message}`, 'WARN'); }
                return 'conflict';
            }

            committed = true;

            await cleanupAfterCommit(false);
            if (typeof resolveIssue === 'function') resolveIssue(row.path);
            try { recordHistory({category:'qc',action:'loose_chapter_packaged',origin:manual?'manual':'automatic',series:row.series,filePath:intended,
                recoveryId:sourceBackup.id,summary:`Packaged loose chapter ${path.basename(row.path)} as ${path.basename(intended)}. Original image folder backed up in Recovery #${sourceBackup.id}.`}); }
            catch(historyError) { log(`[LOOSE QC] ${path.basename(out)} committed but History failed: ${historyError.message}`, 'WARN'); }
            if (row.scope==='downloads') {
                try { await processIncoming(parent,row.series,path.basename(intended)); }
                catch(error) { log(`[LOOSE QC] Import handoff could not complete; original folder retained: ${error.message}`, 'WARN'); }

                let handoffReady=false;
                try { handoffReady=await incomingCommitted(intended); }
                catch(error) { log(`[LOOSE QC] Cannot confirm Downloads handoff yet; original folder retained: ${error.message}`,'WARN'); }
                await cleanupAfterCommit(handoffReady);
                return handoffReady ? 'processed' : 'staged';
            }
            await cleanupAfterCommit();
            return 'processed';
        } catch(error) {

            if (committed) {
                log(`[LOOSE QC] Chapter already committed but finalization failed: ${error.message}`, 'WARN');
                return collision ? 'conflict' : 'processed';
            }

            if (!committed) {
                if (sourceBackup && typeof recoveryUndo === 'function') {
                    try { await recoveryUndo(sourceBackup,row.path); }
                    catch (rollbackError) {
                        log(`[LOOSE QC] CRITICAL: Could not return source folder from Recovery #${sourceBackup.id}: ${rollbackError.message}`, 'ERROR');
                    }
                }

                await fs.remove(out).catch(err => log(`[LOOSE QC] Could not clean staged CBZ ${out}: ${err.message}`, 'WARN'));
            }

            if (retryableStorageFailure(error) && await fs.pathExists(row.path)) {
                const reason=`Recovery/storage temporarily unavailable (${error.code || 'filesystem lock'}). Retry on the next scheduled pipeline.`;
                setStatus.run('pending',reason,new Date().toISOString(),row.path);
                if (typeof resolveIssue === 'function') resolveIssue(row.path);
                log(`[LOOSE QC] ${reason} ${row.path}: ${error.message}`, 'WARN');
                return 'retry';
            }
            const reason=`Loose chapter could not be completed: ${error.message}`;
            setStatus.run('review',reason,new Date().toISOString(),row.path);
            recordIssue(row.path,'loose_chapter',reason,await fs.stat(row.path).catch(()=>null));
            return 'review';
        }
    }

    async function processOne(row, options = {}) {
        const key = path.resolve(row.path);
        if (processingFolders.has(key)) return 'skipped';
        processingFolders.add(key);
        try { return await processOneUnlocked(row,options); }
        finally { processingFolders.delete(key); }
    }

    async function processPending({ includeLibrary=true, includeDownloads=false, onLibraryPackaged=null }={}) {
        if (!isAllowed()) return { processed:0, review:0, skipped:0 };
        if (includeDownloads && getSetting('autoQCLooseDownloads','false')==='true') await discoverDownloads();
        let processed=0, review=0, skipped=0;
        for (const scope of ['library','downloads']) {
            if (scope==='library' && (!includeLibrary || getSetting('autoQCLooseLibrary','true')!=='true')) continue;
            if (scope==='downloads' && (!includeDownloads || getSetting('autoQCLooseDownloads','false')!=='true')) continue;

            let cursor='';
            const query = qcDb.prepare("SELECT * FROM qc_loose_chapters WHERE scope=? AND status IN ('pending','cleanup_pending') AND path>? ORDER BY path LIMIT 50");
            while (isAllowed()) {
                const rows=query.all(scope,cursor);
                if (!rows.length) break;
                for (const row of rows) {
                    cursor=row.path;
                    try {
                        const outcome=await runMutation(() => processOne(row));
                        if (outcome==='processed') {
                            processed++;

                            if (scope === 'library' && typeof onLibraryPackaged === 'function') {
                                try {
                                    const chapter = parseChapter(`${path.basename(row.path)}.cbz`,row.series);
                                    if (chapter) {
                                        const output = buildDestination(path.join(path.resolve(getRoots().destRoot),row.series),row.series,chapter).path;
                                        if (await fs.pathExists(output)) await onLibraryPackaged(output);
                                    }
                                } catch (error) {
                                    log(`[LOOSE QC] Newly packaged CBZ could not be inspected during Automatic QC: ${error.message}`, 'WARN');
                                }
                            }
                        }
                        else if (outcome==='review' || outcome==='conflict') review++;
                        else skipped++;
                    } catch(error) {
                        if (retryableStorageFailure(error) && await fs.pathExists(row.path)) {
                            setStatus.run('pending',`Storage temporarily unavailable (${error.code || 'filesystem lock'}). Retry on the next scheduled pipeline.`,new Date().toISOString(),row.path);
                            if (typeof resolveIssue === 'function') resolveIssue(row.path);
                            log(`[LOOSE QC] Temporary storage failure while packaging ${row.path}: ${error.message}`, 'WARN');
                            skipped++;
                        } else {
                            const reason=`Loose chapter needs review: ${error.message}`;
                            setStatus.run('review',reason,new Date().toISOString(),row.path);
                            recordIssue(row.path,'loose_chapter',reason,await fs.stat(row.path).catch(()=>null));
                            review++;
                        }
                    }
                    if (!isAllowed()) break;
                    await new Promise(resolve=>setImmediate(resolve));
                }
            }
        }
        if(processed || review) log(`[LOOSE QC] ${processed} packaged; ${review} sent for review.`);
        return {processed, review, skipped};
    }

    async function processAttentionFolder(filePath) {
        const target = path.resolve(String(filePath || ''));
        const row = qcDb.prepare("SELECT * FROM qc_loose_chapters WHERE path=? AND status IN ('pending','review')").get(target);
        if (!row) throw new Error('The loose chapter is no longer available for processing. Recheck the record.');
        const result = await runMutation(() => processOne(row, { manual: true }));
        if (result === 'skipped') throw new Error('The chapter is outside the configured library/Downloads mapping, or its destination is not permitted.');
        return result;
    }
    function list({limit=50}={}) {
        const cap=Math.max(1,Math.min(200,Number(limit)||50));

        const conflicts = qcDb.prepare("SELECT path,reason FROM qc_loose_chapters WHERE status='conflict' LIMIT 500").all();
        const conflictStatus = db.prepare("SELECT status FROM pending_conflicts WHERE id=?");
        const resolveLoose = qcDb.prepare("UPDATE qc_loose_chapters SET status='processed', updated_at=? WHERE path=? AND status='conflict'");
        for (const row of conflicts) {
            const match = /^Chapter Conflict #(\d+) queued/.exec(String(row.reason || ''));
            if (match && conflictStatus.get(Number(match[1]))?.status === 'resolved') {
                resolveLoose.run(new Date().toISOString(),row.path);
            }
        }
        return {items:qcDb.prepare("SELECT path,series,scope,page_count,status,reason,updated_at FROM qc_loose_chapters WHERE status IN ('pending','review','conflict') ORDER BY updated_at DESC LIMIT ?").all(cap),
            pending:Number(qcDb.prepare("SELECT COUNT(*) AS total FROM qc_loose_chapters WHERE status IN ('pending','cleanup_pending')").get()?.total||0),
            review:Number(qcDb.prepare("SELECT COUNT(*) AS total FROM qc_loose_chapters WHERE status IN ('review','conflict')").get()?.total||0)};
    }
    return { discoverLibrary, discoverDownloads, processPending, processAttentionFolder, list };
}
module.exports={createLooseChapterService};

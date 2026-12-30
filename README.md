<p align="center">
  <img src="https://github.com/KenWeTech/PanelKeeper/blob/main/logo.png?raw=true" alt="PanelKeeper Logo" width="200"/>
</p>

# PanelKeeper

**PanelKeeper is a self-hosted Manga Library Manager.** It organizes CBZ collections, automates incoming chapter processing, and provides tools for metadata, covers, inventory, quality control, and recovery.

PanelKeeper organizes CBZ files from configured download folders into a managed manga library. It combines source-folder mapping, chapter and volume identification, conservative chapter replacement, library inventory, quality control, metadata maintenance, recovery, and optional integrations in one local web application.

PanelKeeper works with files that already exist in your configured folders. It does not search for or download manga, and it is not a general-purpose manga reader. Its page viewer is intended for comparing and editing CBZ archives during library maintenance.

## Features

- **Automated CBZ processing:** Map incoming source folders to destination manga folders. Scheduled processing handles new files and applies the configured naming, metadata, and cover rules. Multiple source folders with different titles are allowed to be mapped to a manga.
- **Chapter-aware organization:** Recognizes chapter numbers, decimals, lettered parts, named Specials, and optional per-manga volume modes. Global ignored words and phrases apply across the library; additional per-series rules are stored separately and apply only to the selected manga. Both are combined during chapter parsing and QC.
- **Conservative chapter upgrades:** Compares image content and reading order before replacing an existing chapter. Verified upgrades move the previous version to Recovery. Uncertain comparisons are sent to Chapter Conflicts so both copies can be reviewed.
- **Quality Control:** Detects naming, Special-folder, ComicInfo, archive, duplicate-chapter, unsupported-image, blank-page, broken-page, and image-blacklist issues. Findings can be repaired manually or dismissed as **Not an Issue**.
- **Image Blacklist and Whitelist:** Manage exact-image matches and visual suggestions to identify unwanted pages, while keeping approved images from being flagged by matching checks.
- **Loose chapter folders:** Detect eligible image folders and package them as CBZ chapters through the existing QC, processing, and Recovery workflows.
- **JPEG XL conversion:** Preview JXL pages and convert JXL images inside individual or multiple CBZ files to lossless WebP, with PNG fallback for oversized or incompatible pages. The original archive is retained in Recovery.
- **Library Manager:** Tracks manga folders and chapter inventory, identifies missing chapters and duplicates, and supports file maintenance and optional Kavita series matching.
- **Wanted Chapters:** A separate `/wanted` page tracks missing and broken chapters, pending replacements, additional incoming downloads, and a personal checklist.
- **Curator:** A dedicated `/curator` page for Kavita collections, Smart Filters, individual presets, dashboard/sidebar placements, and importing or exporting collection memberships.
- **Studio Merge, Split & Crop:** Assemble selected chapter pages into a new CBZ or split a CBZ/volume into multiple chapters, with page previews, custom split points and output names, or manually remove multiple unwanted internal sections from long webtoon pages. Page edits retain a verified original in Recovery.
- **Completed-series tracking:** Mark a manga complete to protect existing chapters from automatic replacement and save a fresh chapter baseline. Later successful inventory scans detect previously tracked files that have disappeared, including trailing chapters beyond the current highest number.
- **Chapter covers:** Select or import a local image and insert it as the first page of existing or new CBZ files. Optional Kavita integration to pull current cover.
- **ComicInfo metadata:** Choose a global handling policy for CBZ files, **Leave alone** is the default. Update, Remove, Replace, and Upgrade are opt-in policies. Global and per-series templates are available for Replace and Upgrade.
- **Recovery and review queues:** Preserve displaced files and provide dedicated Conflicts, Attention, and Recovery work areas.
- **History:** Review processing and QC runs, file changes, review decisions, Recovery activity, and settings or metadata updates. Filter activity, open available related items, and undo eligible **Not an Issue** decisions.
- **Scheduling and integrations:** Schedule processing and detection-only Full QC scans, integrate with Kavita for series matching, covers and metadata, and send optional Home Assistant notifications.

## Requirements

- Node.js **22.13 or newer**
- npm
- Read/write access to the source and destination folders
- A writable location for the SQLite databases

PanelKeeper can run on Windows, macOS, or Linux. The Node.js process must run under an account that can access the configured folders.

**Windows network drives:** Windows maps drive letters separately for each user session. If PanelKeeper runs as a Windows service or scheduled task under another account, that session may not see your mapped drives. Run the server under the account that owns the drive mapping, or configure the full network (UNC) path, for example `\\server\share\Mangas`. Verify the account has read/write access, then use **Settings → Test Paths**. This guidance lives in the README rather than occupying space in the Settings tab.

**Kavita Users:** Add the following exclude pattern to your Kavita library settings to prevent Kavita from scanning PanelKeeper's recovery folder:

```text
**/.panelkeeper-recovery/*
```

## Installation

1. Download and extract the latest `⁠PanelKeeper-vX.X.X.zip`⁠ archive from [GitHub Releases](https://github.com/KenWeTech/PanelKeeper/releases).
2. Open a terminal in the project directory.
3. Install dependencies and start the server:

   ```sh
   npm install
   npm start
   ```

4. Open `http://localhost:7001` in a browser. Set `PORT` to use a different port.
5. Open **Settings**, configure the source and destination folders, and use **Test Paths** to confirm that both locations are accessible before processing files.

### Environment variables

| Variable | Purpose |
| --- | --- |
| `PORT` | Web server port. Defaults to `7001`. |
| `DB_PATH` | Main SQLite database path; Docker example: `/app/data/panelkeeper.db`. |
| `QC_DB_PATH` | Separate QC database path; Docker example: `/app/data/panelkeeper_qc.db`. |
| `LOG_PATH` | Rolling application history log; Docker example: `/app/data/manager_history.log`. |
| `MANGA_SOURCE_ROOT`* | Initial source folder for a new database; Docker example: `/downloads`. |
| `MANGA_DESTINATION`* | Initial destination folder for a new database; Docker example: `/manga`. |

*: Verify it in Settings. Can be configured in Settings if installed using source, not docker.

Saved database settings take precedence over the two initial folder environment variables. The source and destination settings are intentionally blank on a fresh installation so each installation can be configured for its own storage layout.

PanelKeeper stores its application data in `panelkeeper.db` and `panelkeeper_qc.db`. Before upgrading an existing installation, back up **both databases** and the manga library.

## Docker Deployment

This is the simplest way to get PanelKeeper running using Docker Compose.

1. **Create a `docker-compose.yml` file:** Create a new file named `docker-compose.yml` and paste the following:

   ```yaml
   services:
     panelkeeper:
       image: ghcr.io/kenwetech/panelkeeper:latest
       container_name: panelkeeper
       restart: unless-stopped
       ports:
         - "7001:7001"
       environment:
         PORT: 7001
         DB_PATH: /app/data/panelkeeper.db
         QC_DB_PATH: /app/data/panelkeeper_qc.db
         LOG_PATH: /app/data/manager_history.log
         MANGA_SOURCE_ROOT: /downloads
         MANGA_DESTINATION: /manga
       volumes:
         # PanelKeeper databases and application history
         - ./data:/app/data
         # Incoming manga/download source folder
         - /path/to/your/downloads:/downloads
         # Managed manga library
         - /path/to/your/manga-library:/manga
   ```

   **Volume configuration:**
   - `./data:/app/data` stores the application databases and history log persistently.
   - `/path/to/downloads:/downloads` maps your host's manga download folder.
   - `/path/to/manga:/manga` maps your host's manga library folder.

   Replace `/path/to/downloads` and `/path/to/manga` with the actual paths on your host system. The container-side paths (`/downloads` and `/manga`) must match the corresponding values in your `.env` file if used.

   **Important:** The manga paths are used to initialize a new database. Once these settings have been saved in PanelKeeper, the database settings take precedence over changes to the `.env` file. Update existing paths through PanelKeeper Settings.

2. **Start the container:** Open a terminal in the directory containing your `docker-compose.yml` file and run:

   ```bash
   docker compose up -d
   ```

   Docker will download the image and start PanelKeeper. The `data` folder will be created alongside your Compose file to persist the databases and application history across container updates and recreations.

3. **Access PanelKeeper:** Open your browser and navigate to:

   `http://localhost:7001`

   To access PanelKeeper from another device on your network, use the IP address of the machine running Docker:

   `http://YOUR-SERVER-IP:7001`

**Note:** Ensure the downloads and manga library folders have read/write permissions for the container. PanelKeeper needs access to both locations to process and organize manga files.

## First-time configuration

1. **Configure paths.** In Settings, choose the folder that receives downloads and the destination manga library. Test both paths before running the pipeline.
2. **Review Series Mapper.** Match each incoming source folder to its destination manga. Use **Pull Source Title** to fill the target-series title for a new mapping, then edit it before saving. Multiple source folders can point to the same destination series.
3. **Set ignored filename text.** In Series Mapper, use **Global Chapter Filename Ignore Rules** for release tags or phrases shared by multiple manga. Select a destination manga to load and edit its separately stored per-series rules. When editing an existing mapping and changing its destination, PanelKeeper loads the new destination’s rules before saving. The two lists remain separate and are combined only when PanelKeeper processes that manga. A term shown in the global editor currently applies to every manga; remove it there before adding it as a per-series-only rule.
4. **Choose metadata and cover behavior.** ComicInfo defaults to **Leave alone**. Opt in to a different policy only when intended; review cover designs and optional Kavita integration before enabling processing.
5. **Choose schedules.** Configure the pipeline schedule. Independently enable **Full QC library scanning** in Settings if you want periodic inspection-only scans. The QC Scanner **Run Automatic QC during pipeline** switch controls post-pipeline repairs, not scheduled full-library scans.
6. **Configure notifications if needed.** Add a Home Assistant webhook URL and choose which events should send a notification.

Start with a small test set or a backup of the destination library before enabling unattended processing on an established collection.

## How processing handles existing chapters

When an incoming file matches a chapter already in the destination library, PanelKeeper compares the archive's image entries and their order rather than using archive size or page count as proof of completeness.

- If the incoming file contains all the existing page images in the same order and adds additional pages, PanelKeeper can install it as an upgrade and move the displaced library copy into Recovery.
- If the incoming file is an exact duplicate or an incomplete subset of the current library copy, the incoming copy is moved into Recovery rather than permanently erased.
- If the contents differ, cannot be verified safely, or multiple library files match the same chapter identity, PanelKeeper preserves both files and creates a Chapter Conflict for review.

This is a conservative comparison, not an image-understanding system. Differently cropped, re-encoded, or rearranged pages may require manual comparison even when they depict the same content.

## Quality Control and library maintenance

**JXL conversion (optional):** Convert every JXL page in one CBZ or multiple selected findings in a background batch. **Configure Automatic QC** also offers an off-by-default **Automatically convert JXL pages** switch. It runs after a pipeline or after choosing the downloaded version in Chapter Conflicts, before unsupported-image routing for the accepted chapter. Only JXL images are replaced, using lossless WebP or lossless PNG for oversized pages; the original archive is saved in Recovery. Other unsupported formats remain flagged. ImageScript converts color profiles to sRGB when decoding, so conversion may not preserve every original HDR or high-bit-depth feature. Scheduled Full QC scanning never converts files.


| Control | When it runs | What it does |
| --- | --- | --- |
| **Settings → Enable Full QC library scanning** | On the separate **Full QC scan interval (hours)** schedule; defaults to 168 hours (weekly). | Scans the library and reports issues. **Never automatically repairs, renames, moves, or edits files.** |
| **QC Scanner → Run Automatic QC during pipeline** | After a download pipeline run. | Rechecks files touched by the pipeline and existing unresolved cached QC findings, then applies only the actions enabled in **Configure Automatic QC**. It does **not** trigger a full scan. |
| **Scan Library** / **Repair Selected Issues** | When started manually. | Scanning only reports; manual repair applies the selected actions intentionally. |

Image-page checks also identify blank, duplicate, blacklisted, broken, and unsupported pages, along with CBZs containing no chapter images. **Configure Automatic QC** has separate controls for each cleanup type, including applicable page-selection rules and **Process without review** options. An enabled option can clean eligible verified pages while findings requiring review go to Attention. The original CBZ is preserved through the applicable Recovery-first file operations. Empty CBZs have a separate optional **Move empty CBZ files to Recovery** setting; when disabled, they go to Attention. Scheduled Full QC scanning remains detection-only.

Quality Control checks filenames, chapter parsing, Special-folder placement, ComicInfo metadata actions, archive integrity, unsupported CBZ image formats, and duplicate chapter identities. **Not an Issue** applies only to the selected issue type(s) for each CBZ; other findings remain active. JXL pages can be previewed in the CBZ page viewer using ImageScript without modifying the archive (lossless WebP previews when dimensions allow, otherwise lossless PNG for tall pages); Kavita still requires those pages to be converted to a supported format. ComicInfo findings are evaluated against the saved policy: Leave alone makes no changes, Update corrects existing chapter identity fields, Remove deletes ComicInfo.xml, Replace writes the saved template, and Upgrade fills missing template fields. Replace and Upgrade require a global or manga-specific template. Policy failures are listed in Files Needing Attention and can be rechecked using the currently saved policy. Findings can be repaired, dismissed individually or in bulk as **Not an Issue**, or moved to the appropriate review workflow. Dismissals are tied to the file's current path and file state; a changed file can be checked again.

The saved ComicInfo policy is the library-wide default for incoming files, scheduled metadata maintenance, and QC repairs. Changing the selected policy does not immediately rewrite existing chapters; use **Apply selected ComicInfo policy to this manga** to run it against one manga now. The available modes are **Leave alone** (make no automatic metadata changes), **Update** (synchronize existing series/chapter identity fields), **Remove** (delete ComicInfo.xml), **Replace** (write the saved template), and **Upgrade** (fill missing template fields while preserving existing values). Replace and Upgrade require a global or manga-specific template. If a policy operation fails, the CBZ is listed in Files Needing Attention with the failed policy identified, and Recheck retries the currently saved policy rather than always removing XML.

Library Manager maintains a separate inventory of each destination manga folder. Filter the chapter inventory by regular chapters, Specials, whole-volume files, volume-assigned chapters, unparsed filenames, or duplicate chapter IDs. Numbered pagination, adjustable page sizes, and direct page navigation make large inventories easier to browse. Volume handling can be enabled per manga when a series is organized by volumes instead of—or alongside—chapters.

### Completed manga and missing-chapter alerts

When **Mark this manga as complete** is enabled, PanelKeeper first performs a fresh inventory of the accessible manga folder and saves the chapter identities that are present at that time. Later successful inventory scans compare the folder with that saved baseline. This detects chapters that disappear even when the missing chapter is beyond the highest remaining chapter number.

A folder that is missing or inaccessible is not treated as an empty manga, and an unsuccessful scan does not update the missing-chapter history. When a tracked chapter disappears, PanelKeeper can send a Home Assistant notification if a webhook is configured and **Missing chapters in completed manga** notifications are enabled in Settings. An alert is sent once for each disappearance episode; if the chapter returns and later disappears again, it can trigger another alert. Turning off the completed flag removes that series' completion baseline and restores normal replacement behavior.

## Wanted Chapters

Open **Wanted Chapters** using the page switcher by clicking the app name next to the logo, or visit `http://YOUR-PANELKEEPER-HOST:7001/wanted` directly. It uses PanelKeeper's library inventory to show missing chapter numbers and ranges, including per-manga volume handling and missing chapters previously recorded for completed series.

**Missing** and **Broken** are counted separately. Broken chapters can be identified from QC findings in the Library or Downloads, or from damaged chapters previously moved to Recovery. The broken-chapter list shows where each copy is located (**In Library**, **In Downloads**, **In Recovery**, or **Recovery expired**). If a broken chapter also occupies a missing-gap position, Wanted identifies the overlap without adding it to the Missing total twice. When removing a higher-numbered broken chapter makes an earlier gap disappear from the inferred range, Wanted can show a separate **possible hidden-gap warning**. You can mark the warning as expected or reopen it later; it does not alter the Missing count.

The page monitors mapped download sources for both **pending replacements** (downloads matching a missing or broken chapter) and **additional incoming chapters**, including manga awaiting their first import. Those totals stay separate, so a replacement is not counted as new incoming content. Search, filter, sort, copy series titles, and maintain a personal chapter checklist with notes. Live monitoring updates the download view while the page is open; **Rescan inventory** uses the existing inventory scan and shows progress beside Live monitoring only while a scan is active. Viewing Wanted does not start the processing pipeline.

## Curator — Kavita Collections & Smart Filters

A dedicated PanelKeeper page for managing Kavita collections, Smart Filters, and their presentation in the dashboard and sidebar. You can open **Curator** using the page switcher by clicking the app name next to the logo, or visit `http://YOUR-PANELKEEPER-HOST:7001/curator` directly.

### Features

- **Collections:** Create, rename, merge, split, and delete collections. Search for series and manage collection memberships individually or in bulk.
- **Smart Filters:** Create, edit, and manage native Kavita Smart Filters using a readable editor.
- **Shareable Presets:** Save, import, and export individual Smart Filter presets in JSON format.
- **Dashboard & Sidebar:** Manage Smart Filter placement, visibility, and ordering.
- **Import & Export:** Import and export collection data in JSON, CSV, and TXT formats, with matching previews and manual review for ambiguous series.
- **Paperback Collections:** Import collections extracted from Paperback 0.8 (`.pas4`) and 0.9 (`.pas5`) backups using the [Paperback Collection Extractor](https://kenwetech.github.io/Paperback-Collection-Extractor/).

Curator works with Kavita's native collections and Smart Filters without replacing Kavita's library management or reading features.

## Studio — Merge, Split, and Page Section Removal

Use the **Studio** tab to work with CBZ chapters queued from Library Manager or eligible Attention records. Studio has independent **Merge**, **Split**, and **Crop** workspaces.

- **Merge Chapters:** Select **2–8 queued chapters from the same manga**, arrange their pages, and include or exclude images before creating a new CBZ. Merge drafts preserve page order and selections; you can hide deselected pages and preview the included pages in the continuous-scroll viewer. Choose an unused chapter label for the output.
- **Split Chapters:** Split a queued CBZ or multi-chapter volume into **2–24 new chapters**. Set the number of outputs, adjust page boundaries, preview each section, and give every output its own chapter label. **Clear Loaded Chapter** resets the Split workspace without altering the queue or original files.
- **Crop Pages:** Load a queued **library** CBZ to remove unwanted horizontal sections inside long pages. Use **Mark Start**, **Mark End**, row positioning, draggable boundaries, and individual section controls. The page picker defaults to 24 thumbnails per page, highlights pending edits, and retains per-page selections. **Preview All Pages** opens the chapter in the existing shared viewer, including proposed edits. **Clear Loaded Chapter** resets the Crop workspace without removing the queued file.
- **Optional crop blacklist recording:** Each marked section has an **Add to crop blacklist** checkbox, enabled by default. Uncheck it to remove the section without storing a blacklist reference. The blacklist gallery separates **Whole-page images** and **Crop sections**.
- **Experimental section matching:** **Auto-select Blacklisted Sections** scans the currently loaded chapter for matching crop-section references and proposes editable regions. Suggestions require manual review and an explicit Apply action; this is not unattended series-wide cleanup. A crop-section reference that visually matches a whole page can also enter the existing whole-page blacklist/QC workflow, subject to its normal review and **Process without review** permissions. Studio never automatically crops an embedded section merely because QC detected a match. Applying edits validates the replacement and creates a verified Recovery snapshot before changing the original CBZ. Managed covers remain protected, and Downloads CBZs must be imported first.

**Merge and Split** create new, verified CBZ files without overwriting the originals. **Crop / Section Removal** intentionally edits an existing library CBZ only after a verified Recovery snapshot. Studio validates source integrity, protects unrelated pages and metadata, and records successful operations in History. Use Recovery to restore a prior version if needed.

## Chapter covers and Kavita

**Kavita scans after imports:** When the Kavita rescan master switch, **Chapter imports**, and **Use one Kavita library scan for larger chapter-import batches** are enabled, PanelKeeper uses the saved imported-series threshold. When the threshold is reached, it can request one incremental scan to discover newly imported series that Kavita has not yet indexed. Known-series chapter edits and cover changes retain their separate forced series-rescan rules. The manual **Full Kavita Rescan** button remains independent.

The standard cover workflow uses an image stored in the manga folder. Choose an existing image or import one from your computer, enable the local cover rule, and save it for the selected manga. PanelKeeper can insert that image as the first page of existing and future chapter CBZ files. Optional chapter-specific designs can add a chapter number, title, volume, or manga name to the local image. Neither workflow requires a Kavita connection.

When Kavita is connected, you can also use **Download Kavita Main Cover** to save its series cover as a normal image in the manga folder. Kavita serves a resized series-cover image based on **Settings → Media → Cover Image Size** (default 320×455). If you plan to use Kavita covers for chapter covers, choose a larger size in Kavita and regenerate its cover media **before downloading/refreshing the cover in PanelKeeper**. PanelKeeper displays the returned cover dimensions in the preview and saves it with lossless WebP encoding, but cannot reconstruct detail missing from Kavita's thumbnail. That download does not enable Auto Cover, select the image, or modify any chapter CBZ. After downloading, choose the image from the local cover selector and apply it with the regular cover rule if you want to use it for chapter first pages.

Kavita Auto Cover is a separate optional integration. Enable it only when you want PanelKeeper to generate chapter-specific first pages from Kavita's main manga cover. Its setting and bulk-management controls do not replace the local image workflow. You can download a Kavita cover for manual use without enabling Auto Cover, or enable Auto Cover separately when you want generated chapter covers. Managed/generated chapter covers are refreshed when supported chapter filenames, chapter numbers, or series titles change, including changes to Specials.

Under **Settings → Processing & Storage**, **Save original CBZ to Recovery before chapter cover changes** is optional and off by default. When enabled, PanelKeeper keeps a restorable original CBZ whenever a chapter cover is added, replaced, or removed. When disabled, cover changes do not create that additional permanent Recovery backup.

## History

The **History** tab provides a searchable record of pipeline and QC runs, chapter and file operations, Conflicts and Attention decisions, Recovery activity, and settings or ComicInfo changes. Unlike System Logs, History organizes these actions into records with their results and relevant details. You can filter by manga or filename, activity type, source (manual, automatic, or system), result, and date range. Manga names and files link to their current Library Manager, Conflict, Attention, or Recovery destinations when those items are still available.

**Not an Issue** decisions are tracked in History. Use **Not an Issue decisions** to find dismissals, and **Undo Not an Issue** to restore an eligible, still-active dismissal to QC without changing the CBZ. The original decision and its reversal remain in History. An older decision cannot undo a newer one.

Under **Settings → History**, **Automatically prune History** is off by default. If enabled, **History retention (days)** defaults to 365 days and can be set from 1 to 3650 days. History retention is separate from Recovery backup expiration and System Log retention. History entries are stored in PanelKeeper's main database, not in the rolling text log.

## Recovery expiration

Under **Settings → Processing & Storage**, **Automatically expire Recovery backups** controls whether the pipeline cleans Recovery after its configured retention period. It defaults to on and **Recovery retention (days)** accepts 1–365 (default 14). Turning the switch off **does not erase or reset** the saved number of days. If automatic expiration is enabled, any Recovery backups already older than that period may be removed on the **next successful pipeline run**. Review the setting before running the pipeline after an upgrade. Cleanup skips records when their Recovery storage is unavailable, and skips paths that fail the Recovery safety checks.

## Optional integrations

### Home Assistant notifications

Configure a full Home Assistant webhook URL in Settings, using the `/api/webhook/<webhook_id>` path. Enable the event types you want to receive. The webhook request contains a `message` field for compatibility with existing automations and can include event metadata, a timestamp, and a test identifier according to the notification preferences.

An HTTP success response means Home Assistant responded to the request; it does not confirm that a matching automation ran or that a notification was created. Home Assistant can return an HTTP success response even when a webhook ID does not match an active automation. To receive a persistent or mobile notification, create an automation that listens for the webhook and includes the desired notification action.

### Kavita

Kavita connection settings are optional. Under **Settings → Kavita Integration**, configure Kavita matching and scan requests. **Library Manager → Library Matching** compares manga folders with Kavita series using verified IDs, compatible library types, bracket-aware titles, and matching folder paths when available. You can review ambiguous matches and link a folder manually. Saved matches also help identify series for cover artwork, ComicInfo metadata, and Kavita rescans. Automatic matching never chooses a Book or Light Novel as a manga solely because the titles agree.

The **Curator** page manages Kavita collections and their members, individual Smart Filters and shareable presets, and dashboard/sidebar placement. Kavita owns the native filter definitions, while Curator provides a readable editor and export format. Kavita integration is not required for PanelKeeper’s regular library processing.

## Data, backups, and security

PanelKeeper stores settings, mappings, inventory, review queues, Recovery records, cover rules, and logs in the main SQLite database. QC scan state and cache data are stored in a separate SQLite database. Back up **both** database files and the manga library before upgrading or making large batches of changes. Keep database files on storage that supports reliable SQLite locking; avoid placing active SQLite databases on unreliable network shares.

PanelKeeper can move, replace, and modify CBZ files as part of library management. Attention removal and automatic duplicate/conflict cleanup preserve the discarded archive in Recovery. Recovery backups can be restored or deleted manually. Recovery is not a substitute for an independent backup.

**Security:** The application does not currently provide user authentication or multi-user access control. Run it only on a trusted machine or private network. Do not expose the web interface directly to the public internet. Use an appropriately secured VPN or authenticated reverse proxy if remote access is required.

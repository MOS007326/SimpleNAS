import fs from 'fs/promises';
import { spawn } from 'child_process';
import {
    isMountHealthy,
    isSnapraidProcessRunning,
    removeProtectedMountPoint,
    runCommand,
    withStorageLock
} from '../utils/exec.js';
import { updateFstab } from '../utils/fstab.js';
import { DISK_META_FILENAME, isValidSnapraidDiskId, parseCronTime } from '../utils/validation.js';
import { loadSettings } from '../utils/settings.js';
import { rebuildMergerFsMount, remountPool } from './mergerfs.js';

const SNAPRAID_CONF_PATH = '/etc/snapraid.conf';
const SNAPRAID_LOG_PATH = '/var/log/snapraid_sync.log';
const CRON_SCRIPT_PATH = '/usr/local/bin/simplenas-snapraid.sh';
const CRON_FILE_PATH = '/etc/cron.d/simplenas-snapraid';
const DIFF_CACHE_TTL_MS = 5 * 60 * 1000;

const jobState = {
    running: false,
    type: null,
    pid: null,
    startedAt: null,
    finishedAt: null,
    exitCode: null,
    progress: 0,
    logLines: [],
    lastJob: null,
    diffCache: {
        checkedAt: 0,
        inFlight: false,
        inSync: false,
        summary: { added: 0, removed: 0, updated: 0, moved: 0, copied: 0, restored: 0, relocated: 0 },
        raw: ''
    }
};

/**
 * Parse SnapRAID stdout/stderr log output for unrecoverable block/file counts and errors.
 * @param {string} logText
 * @returns {{ unrecoverableCount: number, errorCount: number, hasIntegrityErrors: boolean }}
 */
export function parseSnapraidJobOutput(logText = '', jobType = '') {
    let unrecoverableCount = 0;
    let errorCount = 0;

    const unrecSummary = logText.match(/(\d+)\s+unrecoverable\s+errors?/i);
    if (unrecSummary) {
        unrecoverableCount = Number(unrecSummary[1]);
    } else {
        const unrecLines = logText.match(/^unrecoverable\s+/gim);
        if (unrecLines) unrecoverableCount = unrecLines.length;
    }

    const isRecoveryJob = jobType === 'fix' || jobType === 'undelete';
    if (isRecoveryJob) {
        // SnapRAID fix/undelete logs `N errors / N recovered errors / 0 unrecoverable errors` on clean recovery
        errorCount = unrecoverableCount;
    } else {
        const errSummary = logText.match(/(\d+)\s+errors?\b/gi);
        if (errSummary) {
            for (const entry of errSummary) {
                if (/recovered|unrecoverable/i.test(entry)) continue;
                const m = entry.match(/(\d+)/);
                if (m) errorCount = Math.max(errorCount, Number(m[1]));
            }
        }
        if (/DANGER!|silent error|input\/output error|Data error/i.test(logText) && errorCount === 0) {
            errorCount = 1;
        }
    }

    return {
        unrecoverableCount,
        errorCount: Math.max(errorCount, unrecoverableCount),
        hasIntegrityErrors: unrecoverableCount > 0 || errorCount > 0
    };
}

function appendLog(text) {
    const lines = text.split('\n');
    for (const line of lines) {
        if (!line && jobState.logLines.length === 0) continue;
        jobState.logLines.push(line);
        const pctMatch = line.match(/(\d{1,3})%/);
        if (pctMatch) {
            const pct = Number(pctMatch[1]);
            if (pct >= 0 && pct <= 100) jobState.progress = pct;
        }
    }
    if (jobState.logLines.length > 500) {
        jobState.logLines = jobState.logLines.slice(-500);
    }
}

export function sortDiskKeysNumerically(keys) {
    return [...keys].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
}

/**
 * Parse a SnapRAID version string from `snapraid --version` or `dpkg-query`.
 */
export function parseSnapraidVersionString(text = '') {
    const match = String(text).trim().match(/^(?:snapraid\s+v?)?(\d+)\.(\d+)(?:\.(\d+))?/i);
    if (!match) return null;
    return {
        raw: `${match[1]}.${match[2]}${match[3] !== undefined ? `.${match[3]}` : ''}`,
        major: Number(match[1]),
        minor: Number(match[2]),
        patch: Number(match[3] || 0)
    };
}

/**
 * Detect installed SnapRAID version (`snapraid --version`, falling back to dpkg-query when `vnone`).
 */
export async function getSnapraidVersion() {
    try {
        const { stdout } = await runCommand('snapraid', ['--version'], { timeout: 3000 });
        const parsed = parseSnapraidVersionString(stdout);
        if (parsed) return parsed;
    } catch { /* ignore */ }

    try {
        const { stdout } = await runCommand('dpkg-query', ['-W', '-f=${Version}', 'snapraid'], { timeout: 3000 });
        const parsed = parseSnapraidVersionString(stdout);
        if (parsed) return parsed;
    } catch { /* ignore */ }

    return null;
}

/**
 * Return installed SnapRAID capabilities and active protection settings.
 */
export async function getSnapraidCapabilities() {
    const [version, settings] = await Promise.all([getSnapraidVersion(), loadSettings()]);
    const isV13Plus = Boolean(version && version.major >= 13);
    return {
        version: version ? version.raw : '12.x',
        supportsTempLimit: isV13Plus,
        supportsSpinDownOnError: isV13Plus,
        supportsProbe: isV13Plus,
        settings: settings.snapraid
    };
}

/**
 * Pure generator for /etc/snapraid.conf so it can be unit-tested cleanly.
 * Preserves both data disk slots (`d1..dN`) and parity slot levels (`parity`, `2-parity`..`6-parity`).
 */
export function buildSnapraidConfig({
    existingConfig = '',
    activeDataMounts = [],
    activeParityMounts = [],
    slotHints = {},
    paritySlotHints = {},
    missingPlaceholders = [],
    settings = { autosaveGb: 250, tempLimitC: 50, tempSleepMin: 5 },
    supportsTempLimit = false
} = {}) {
    const existingDisks = {};
    const existingParitySlots = {};
    if (existingConfig) {
        for (const line of existingConfig.split('\n')) {
            const dMatch = line.match(/^disk\s+(d[0-9]+)\s+(.+)$/);
            if (dMatch) existingDisks[dMatch[1]] = dMatch[2].trim();
            const pMatch = line.match(/^(?:([2-6])-)?parity\s+(.+)$/);
            if (pMatch) {
                const level = pMatch[1] ? Number(pMatch[1]) : 1;
                const pFile = pMatch[2].trim();
                existingParitySlots[level] = pFile.replace(/\/snapraid\.parity$/, '');
            }
        }
    }

    // Preserve active parity drives in their existing or hinted slots (never shift 2-parity -> parity!)
    const activeParitySet = new Set(activeParityMounts);
    const finalParitySlots = {};
    const assignedParityMounts = new Set();

    for (const [levelStr, mount] of Object.entries(existingParitySlots)) {
        if (activeParitySet.has(mount)) {
            finalParitySlots[Number(levelStr)] = mount;
            assignedParityMounts.add(mount);
        }
    }
    for (const [mount, level] of Object.entries(paritySlotHints)) {
        const lvl = Number(level);
        if (activeParitySet.has(mount) && !assignedParityMounts.has(mount) && lvl >= 1 && lvl <= 6 && !finalParitySlots[lvl]) {
            finalParitySlots[lvl] = mount;
            assignedParityMounts.add(mount);
        }
    }
    let nextParityLevel = 1;
    for (const mount of [...activeParityMounts].sort()) {
        if (assignedParityMounts.has(mount)) continue;
        while (finalParitySlots[nextParityLevel]) {
            nextParityLevel++;
        }
        if (nextParityLevel <= 6) {
            finalParitySlots[nextParityLevel] = mount;
            assignedParityMounts.add(mount);
        }
    }

    const parityEntries = Object.keys(finalParitySlots)
        .map(Number)
        .sort((a, b) => a - b)
        .map((level) => ({
            level,
            filePath: `${finalParitySlots[level]}/snapraid.parity`
        }));

    // Preserve existing data slots and honor explicit slot hints (updating stale paths if a drive changed port/letter)
    const finalDisks = { ...existingDisks };
    const activeDataSet = new Set(activeDataMounts);

    for (const [diskId, mount] of Object.entries(slotHints)) {
        if (!activeDataSet.has(mount)) continue;
        const currentPath = finalDisks[diskId];
        if (!currentPath || !activeDataSet.has(currentPath)) {
            finalDisks[diskId] = mount;
        }
    }

    const configuredPaths = new Set(Object.values(finalDisks));
    for (const placeholder of missingPlaceholders) {
        if (placeholder?.name && placeholder?.mountPoint && !finalDisks[placeholder.name]) {
            finalDisks[placeholder.name] = placeholder.mountPoint;
            configuredPaths.add(placeholder.mountPoint);
        }
    }

    const unassignedMounts = [...activeDataMounts].sort().filter((m) => !configuredPaths.has(m));
    let nextDiskNum = 1;
    for (const mount of unassignedMounts) {
        while (finalDisks[`d${nextDiskNum}`]) {
            nextDiskNum++;
        }
        finalDisks[`d${nextDiskNum}`] = mount;
    }

    const sortedKeys = sortDiskKeysNumerically(Object.keys(finalDisks));

    let config = `# SnapRAID Configuration\n# Automatically generated by SimpleNAS\n\n`;

    config += `# Parity drives\n`;
    for (const { level, filePath } of parityEntries) {
        config += level === 1 ? `parity ${filePath}\n` : `${level}-parity ${filePath}\n`;
    }

    config += `\n# Content files (copies of the index)\n`;
    config += `content /var/snapraid.content\n`;
    for (const dKey of sortedKeys) {
        config += `content ${finalDisks[dKey]}/snapraid.content\n`;
    }

    config += `\n# Data disks\n`;
    for (const dKey of sortedKeys) {
        config += `disk ${dKey} ${finalDisks[dKey]}\n`;
    }

    config += `\n# Safety & Thermal Protection\n`;
    if (settings.autosaveGb > 0) {
        config += `autosave ${settings.autosaveGb}\n`;
    }
    if (supportsTempLimit && settings.tempLimitC > 0) {
        config += `temp_limit ${settings.tempLimitC}\n`;
        config += `temp_sleep ${settings.tempSleepMin || 5}\n`;
    }

    config += `\n# Excludes\n`;
    config += [
        'exclude *.unrecoverable',
        'exclude /tmp/',
        'exclude /lost+found/',
        'exclude Thumbs.db',
        'exclude .DS_Store',
        'exclude $RECYCLE.BIN/',
        'exclude System Volume Information/',
        'exclude *.tmp',
        'exclude *.part',
        'exclude snapraid.content.lock',
        `exclude ${DISK_META_FILENAME}`
    ].join('\n') + '\n';

    return config;
}

/**
 * Update both the `disk dX <mount>` AND `content <oldMount>/snapraid.content` lines
 * when replacing a failed drive in /etc/snapraid.conf (fixes DATA-2).
 */
export function rewriteSnapraidDiskMount(configText, diskId, newMountPoint) {
    let oldMountPoint = null;
    const lines = configText.split('\n');
    for (const line of lines) {
        const match = line.match(new RegExp(`^disk\\s+${diskId}\\s+(.+)$`));
        if (match) {
            oldMountPoint = match[1].trim();
            break;
        }
    }

    const updated = lines.map((line) => {
        if (line.match(new RegExp(`^disk\\s+${diskId}\\s+`))) {
            return `disk ${diskId} ${newMountPoint}`;
        }
        if (oldMountPoint && line.trim() === `content ${oldMountPoint}/snapraid.content`) {
            return `content ${newMountPoint}/snapraid.content`;
        }
        return line;
    });

    return { configText: updated.join('\n'), oldMountPoint };
}

export async function generateSnapraidConfig({
    slotHints = {},
    paritySlotHints = {},
    missingPlaceholders = []
} = {}) {
    let existingConfig = '';
    try {
        existingConfig = await fs.readFile(SNAPRAID_CONF_PATH, 'utf8');
    } catch { /* no existing config yet */ }

    const { stdout: findmntOut } = await runCommand('findmnt', ['-rn', '-t', 'ext4', '-o', 'TARGET']);
    const candidateMounts = [...new Set(findmntOut.split('\n').map((m) => m.trim()).filter(Boolean))];

    const activeDataMounts = [];
    const activeParityMounts = [];
    for (const mp of candidateMounts) {
        if (mp.startsWith('/mnt/disk_') && (await isMountHealthy(mp))) {
            activeDataMounts.push(mp);
        } else if (mp.startsWith('/mnt/parity_') && (await isMountHealthy(mp))) {
            activeParityMounts.push(mp);
        }
    }
    activeDataMounts.sort();
    activeParityMounts.sort();

    const caps = await getSnapraidCapabilities();
    const nextConfig = buildSnapraidConfig({
        existingConfig,
        activeDataMounts,
        activeParityMounts,
        slotHints,
        paritySlotHints,
        missingPlaceholders,
        settings: caps.settings,
        supportsTempLimit: caps.supportsTempLimit
    });

    await fs.writeFile(SNAPRAID_CONF_PATH, nextConfig, 'utf8');
    console.log('Successfully generated /etc/snapraid.conf');
}

/**
 * Regenerate /etc/snapraid.conf if it contains directives (e.g. temp_limit) unsupported by the installed SnapRAID version.
 */
export async function ensureSnapraidConfigCompatible() {
    let existingConfig = '';
    try {
        existingConfig = await fs.readFile(SNAPRAID_CONF_PATH, 'utf8');
    } catch {
        return false;
    }
    const caps = await getSnapraidCapabilities();
    if (!caps.supportsTempLimit && /^temp_(?:limit|sleep)\b/m.test(existingConfig)) {
        await generateSnapraidConfig();
        return true;
    }
    return false;
}

export function parseSnapraidDiffOutput(stdout) {
    const summary = {
        added: 0,
        removed: 0,
        updated: 0,
        moved: 0,
        copied: 0,
        restored: 0,
        relocated: 0
    };
    for (const key of Object.keys(summary)) {
        const m = stdout.match(new RegExp(`^\\s*(\\d+)\\s+${key}\\b`, 'm'));
        if (m) summary[key] = Number(m[1]);
    }
    return summary;
}

export async function parseSnapraidConf() {
    let config = '';
    try {
        config = await fs.readFile(SNAPRAID_CONF_PATH, 'utf8');
    } catch {
        return { exists: false, dataDisks: [], parityFiles: [], parityMounts: [], contentFiles: [] };
    }

    const dataDisks = [];
    const parityFiles = [];
    const parityMounts = [];
    const contentFiles = [];

    for (const line of config.split('\n')) {
        const pMatch = line.match(/^([2-6]-)?parity\s+(.+)$/);
        if (pMatch) {
            const filePath = pMatch[2].trim();
            parityFiles.push(filePath);
            parityMounts.push(filePath.substring(0, filePath.lastIndexOf('/')));
        }
        const cMatch = line.match(/^content\s+(.+)$/);
        if (cMatch) {
            contentFiles.push(cMatch[1].trim());
        }
        const dMatch = line.match(/^disk\s+(d[0-9]+)\s+(.+)$/);
        if (dMatch) {
            dataDisks.push({ name: dMatch[1], mountPoint: dMatch[2].trim() });
        }
    }

    return { exists: true, dataDisks, parityFiles, parityMounts, contentFiles, raw: config };
}

export async function hasValidSnapraidContent(conf = null) {
    const parsed = conf || (await parseSnapraidConf());
    const candidates = parsed.contentFiles?.length ? parsed.contentFiles : ['/var/snapraid.content'];
    for (const cFile of candidates) {
        try {
            const stat = await fs.stat(cFile);
            if (stat.size > 16) return true;
        } catch { /* missing */ }
    }
    return false;
}

export async function getSnapraidHealth() {
    const conf = await parseSnapraidConf();
    if (!conf.exists) {
        return {
            missingDisks: [],
            parityCount: 0,
            mountedParityCount: 0,
            hasParity: false,
            parityInitialized: false,
            isRecoverable: false,
            integrityError: false
        };
    }

    let mountedParityCount = 0;
    let parityInitialized = false;
    for (let i = 0; i < conf.parityMounts.length; i++) {
        const pm = conf.parityMounts[i];
        const pFile = conf.parityFiles[i];
        if (await isMountHealthy(pm)) {
            mountedParityCount++;
            try {
                const stat = await fs.stat(pFile);
                if (stat.size > 0) parityInitialized = true;
            } catch { /* parity file not yet created */ }
        }
    }

    const contentValid = await hasValidSnapraidContent(conf);
    if (!contentValid) {
        parityInitialized = false;
    }

    const missingDisks = [];
    for (const disk of conf.dataDisks) {
        if (!(await isMountHealthy(disk.mountPoint))) {
            missingDisks.push(disk);
        }
    }

    const parityCount = conf.parityFiles.length;
    const hasParity = mountedParityCount > 0;
    const isRecoverable =
        missingDisks.length === 0
            ? true
            : hasParity && parityInitialized && missingDisks.length <= mountedParityCount;

    const integrityError = Boolean(
        jobState.lastJob &&
            (jobState.lastJob.type === 'check' || jobState.lastJob.type === 'scrub') &&
            (jobState.lastJob.exitCode !== 0 || jobState.lastJob.hasIntegrityErrors)
    );

    return {
        missingDisks,
        parityCount,
        mountedParityCount,
        hasParity,
        parityInitialized,
        isRecoverable,
        integrityError
    };
}

export async function runSnapraidDiff({ force = false } = {}) {
    if (jobState.running || jobState.diffCache.inFlight) {
        return {
            inSync: jobState.diffCache.inSync,
            summary: jobState.diffCache.summary,
            checkedAt: jobState.diffCache.checkedAt,
            cached: true
        };
    }

    const now = Date.now();
    if (!force && jobState.diffCache.checkedAt > 0 && now - jobState.diffCache.checkedAt < DIFF_CACHE_TTL_MS) {
        return {
            inSync: jobState.diffCache.inSync,
            summary: jobState.diffCache.summary,
            checkedAt: jobState.diffCache.checkedAt,
            cached: true
        };
    }

    const health = await getSnapraidHealth();
    if (!health.hasParity) {
        jobState.diffCache = {
            checkedAt: now,
            inFlight: false,
            inSync: false,
            summary: { added: 0, removed: 0, updated: 0, moved: 0, copied: 0, restored: 0, relocated: 0 },
            raw: ''
        };
        return { ...jobState.diffCache, cached: false };
    }

    jobState.diffCache.inFlight = true;
    try {
        await ensureSnapraidConfigCompatible().catch(() => {});
        const { stdout } = await runCommand('snapraid', ['diff'], { timeout: 60000 });
        jobState.diffCache = {
            checkedAt: Date.now(),
            inFlight: false,
            inSync: true,
            summary: parseSnapraidDiffOutput(stdout),
            raw: stdout
        };
    } catch (err) {
        const out = `${err.stdout || ''}\n${err.stderr || ''}`;
        // Exit code 2 means changes exist (not an error)
        jobState.diffCache = {
            checkedAt: Date.now(),
            inFlight: false,
            inSync: false,
            summary: parseSnapraidDiffOutput(out),
            raw: out
        };
    }

    return {
        inSync: jobState.diffCache.inSync,
        summary: jobState.diffCache.summary,
        checkedAt: jobState.diffCache.checkedAt,
        cached: false
    };
}

/**
 * Start a SnapRAID background job (sync, scrub, check, fix, undelete) safely via spawn.
 */
export async function startSnapraidJob({ type, args, remountAfter = false }) {
    if (jobState.running) {
        const err = new Error(`A SnapRAID ${jobState.type} job is already running.`);
        err.statusCode = 409;
        throw err;
    }

    // Check if an external snapraid process (e.g. cron) is running
    if (await isSnapraidProcessRunning()) {
        const err = new Error('A SnapRAID process is already running in the background.');
        err.statusCode = 409;
        throw err;
    }

    await ensureSnapraidConfigCompatible().catch(() => {});

    jobState.running = true;
    jobState.type = type;
    jobState.startedAt = new Date().toISOString();
    jobState.finishedAt = null;
    jobState.exitCode = null;
    jobState.progress = 0;
    jobState.logLines = [`--- SnapRAID ${type} started at ${jobState.startedAt} ---`];

    await fs.writeFile(SNAPRAID_LOG_PATH, jobState.logLines[0] + '\n', 'utf8');

    const logFd = await fs.open(SNAPRAID_LOG_PATH, 'a');
    const child = spawn('snapraid', args, {
        stdio: ['ignore', logFd.fd, logFd.fd],
        detached: true
    });
    jobState.pid = child.pid;
    child.unref();

    // Tail log file while job runs so in-memory progress stays current without pipe SIGPIPE risk
    const tailTimer = setInterval(async () => {
        try {
            const content = await fs.readFile(SNAPRAID_LOG_PATH, 'utf8');
            const lines = content.split('\n').slice(-500);
            jobState.logLines = lines;
            const matches = content.match(/(\d{1,3})%/g);
            if (matches) {
                const pct = Number(matches[matches.length - 1].replace('%', ''));
                if (pct >= 0 && pct <= 100) jobState.progress = pct;
            }
        } catch { /* ignore */ }
    }, 500);

    child.on('close', async (code) => {
        clearInterval(tailTimer);
        await logFd.close().catch(() => {});
        try {
            const content = await fs.readFile(SNAPRAID_LOG_PATH, 'utf8');
            jobState.logLines = content.split('\n').slice(-500);
        } catch { /* ignore */ }

        jobState.exitCode = code;
        jobState.finishedAt = new Date().toISOString();

        if (remountAfter) {
            const msg = `\n--- Flushing MergerFS directory cache ---\n`;
            appendLog(msg);
            await fs.appendFile(SNAPRAID_LOG_PATH, msg).catch(() => {});
            await remountPool().catch((err) => {
                appendLog(`Remount warning: ${err.message}`);
            });
        }

        const doneMsg = `\n--- SnapRAID ${type} finished (exit code ${code}) ---\n`;
        appendLog(doneMsg);
        await fs.appendFile(SNAPRAID_LOG_PATH, doneMsg).catch(() => {});

        const parsedOutcome = parseSnapraidJobOutput(jobState.logLines.join('\n'), type);
        jobState.lastJob = {
            type,
            exitCode: code,
            startedAt: jobState.startedAt,
            finishedAt: jobState.finishedAt,
            ...parsedOutcome
        };

        jobState.running = false;
        jobState.pid = null;
        if (code === 0) jobState.progress = 100;

        // Refresh diff cache once after job completes
        runSnapraidDiff({ force: true }).catch(() => {});
    });

    child.on('error', async (err) => {
        clearInterval(tailTimer);
        await logFd.close().catch(() => {});
        appendLog(`Process error: ${err.message}`);
        jobState.running = false;
        jobState.pid = null;
        jobState.exitCode = -1;
        jobState.lastJob = {
            type,
            exitCode: -1,
            startedAt: jobState.startedAt,
            finishedAt: new Date().toISOString(),
            unrecoverableCount: 0,
            errorCount: 1,
            hasIntegrityErrors: true
        };
    });
}

export async function getSnapraidStatus() {
    let running = jobState.running;
    if (!running) {
        running = await isSnapraidProcessRunning();
    }

    let log = jobState.logLines.join('\n');
    if (!log) {
        try {
            const fileLog = await fs.readFile(SNAPRAID_LOG_PATH, 'utf8');
            log = fileLog.split('\n').slice(-500).join('\n');
        } catch {
            log = 'No sync log found.';
        }
    }

    let progress = jobState.progress;
    if (!running && !progress) {
        const matches = log.match(/(\d+)%/g);
        if (matches) progress = Number(matches[matches.length - 1].replace('%', ''));
    }

    let lastJob = jobState.lastJob;
    if (!lastJob && !running && log && log !== 'No sync log found.') {
        const hdr = log.match(/--- SnapRAID (\w+) started at ([^\s]+) ---/);
        const ftr = log.match(/--- SnapRAID (\w+) finished \(exit code (-?\d+)\) ---/);
        if (ftr) {
            const parsed = parseSnapraidJobOutput(log, ftr[1]);
            lastJob = {
                type: ftr[1],
                exitCode: Number(ftr[2]),
                startedAt: hdr ? hdr[2] : null,
                finishedAt: null,
                ...parsed
            };
        }
    }

    const health = await getSnapraidHealth();

    // Never run `snapraid diff` on every 2s poll! Use cache, refreshing at most every 5 min.
    if (health.hasParity && !running && jobState.diffCache.checkedAt === 0 && !jobState.diffCache.inFlight) {
        runSnapraidDiff({ force: false }).catch(() => {});
    }

    const inSync = health.hasParity && health.parityInitialized && !health.integrityError ? jobState.diffCache.inSync : false;

    return {
        log,
        running,
        jobType: jobState.type,
        progress,
        exitCode: jobState.exitCode ?? lastJob?.exitCode ?? null,
        lastJob,
        inSync,
        parityMounted: health.hasParity,
        parityInitialized: health.parityInitialized,
        diff: {
            summary: jobState.diffCache.summary,
            checkedAt: jobState.diffCache.checkedAt
        }
    };
}

export async function isSnapraidBusy() {
    return jobState.running || (await isSnapraidProcessRunning());
}

export async function startSync({ force = false, full = false, forceUuid = false } = {}) {
    const conf = await parseSnapraidConf();
    if (!conf.exists || conf.parityMounts.length === 0) {
        const err = new Error('No parity drive configured. Please add a parity drive first before syncing.');
        err.statusCode = 400;
        throw err;
    }

    let parityMounted = 0;
    for (const pp of conf.parityMounts) {
        if (await isMountHealthy(pp)) {
            parityMounted++;
        }
    }
    if (parityMounted === 0) {
        const err = new Error('No parity drive is currently mounted. Please add or reconnect a parity drive before syncing.');
        err.statusCode = 400;
        throw err;
    }

    for (const disk of conf.dataDisks) {
        if (!(await isMountHealthy(disk.mountPoint))) {
            const err = new Error(`Safety Error: Drive at ${disk.mountPoint} is not mounted! Syncing now would risk your parity.`);
            err.statusCode = 400;
            throw err;
        }
    }

    const args = [];
    if (full) {
        args.push('--force-empty', '--force-full');
    } else if (force) {
        args.push('--force-empty');
    }
    if (forceUuid || full || force) {
        args.push('--force-uuid');
    }
    args.push('sync');

    await startSnapraidJob({ type: 'sync', args });
}

export async function startScrub({ plan = 8, olderThan = 10, spinDownOnError = true } = {}) {
    const health = await getSnapraidHealth();
    if (!health.hasParity) {
        const err = new Error('No parity drive is mounted.');
        err.statusCode = 400;
        throw err;
    }
    const caps = await getSnapraidCapabilities();
    const args = ['scrub', '-p', String(plan), '-o', String(olderThan)];
    if (spinDownOnError && caps.supportsSpinDownOnError) args.push('--spin-down-on-error');
    await startSnapraidJob({ type: 'scrub', args });
}

export async function startCheck() {
    const health = await getSnapraidHealth();
    if (!health.hasParity) {
        const err = new Error('No parity drive is mounted.');
        err.statusCode = 400;
        throw err;
    }
    await startSnapraidJob({ type: 'check', args: ['check'] });
}

export async function runTouch() {
    const { stdout } = await runCommand('snapraid', ['touch'], { timeout: 120000 });
    return stdout;
}

export async function getSnapraidProbe() {
    const conf = await parseSnapraidConf();
    if (!conf.exists || conf.dataDisks.length === 0) return { disks: [] };
    const caps = await getSnapraidCapabilities();
    if (!caps.supportsProbe) return { disks: [], supported: false };
    try {
        const { stdout } = await runCommand('snapraid', ['probe'], { timeout: 10000 });
        const disks = [];
        for (const line of stdout.split('\n')) {
            const match = line.trim().match(/^(\S+)\s+(active|standby|unknown)\b/i);
            if (match) {
                disks.push({ name: match[1], state: match[2].toLowerCase() });
            }
        }
        return { disks, raw: stdout };
    } catch {
        return { disks: [] };
    }
}

export async function getSnapraidSummary() {
    const conf = await parseSnapraidConf();
    if (!conf.exists || conf.dataDisks.length === 0) {
        return { hasConfig: false, scrubbedPercent: null, oldestScrubDays: null, smart: [] };
    }

    let scrubbedPercent = null;
    let oldestScrubDays = null;
    try {
        const { stdout } = await runCommand('snapraid', ['status'], { timeout: 15000 });
        const notScrubbed = stdout.match(/(\d+)%\s+of the array is not scrubbed/i);
        if (notScrubbed) {
            scrubbedPercent = 100 - Number(notScrubbed[1]);
        } else if (stdout.includes('The full array has been scrubbed')) {
            scrubbedPercent = 100;
        }
        const oldest = stdout.match(/oldest block was scrubbed (\d+) days ago/i);
        if (oldest) oldestScrubDays = Number(oldest[1]);
    } catch { /* status failed */ }

    const smart = [];
    try {
        const { stdout } = await runCommand('snapraid', ['smart'], { timeout: 15000 });
        for (const line of stdout.split('\n')) {
            // Typical line: "   35       0     -   -    0%  d1  /dev/sdb"
            const m = line.trim().match(/^(\d+|-)\s+(\d+|-)\s+\S+\s+\S+\s+(\d+%|N\/A|-)\s+(d\d+|parity|[2-6]-parity)\s+(\S+)/);
            if (m) {
                smart.push({
                    tempC: m[1] === '-' ? null : Number(m[1]),
                    powerOnDays: m[2] === '-' ? null : Number(m[2]),
                    failProb: m[3],
                    name: m[4],
                    device: m[5]
                });
            }
        }
    } catch { /* smart failed */ }

    return { hasConfig: true, scrubbedPercent, oldestScrubDays, smart };
}

export async function validateFixTarget(missingDiskName) {
    if (!isValidSnapraidDiskId(missingDiskName)) {
        const err = new Error('Invalid SnapRAID disk ID.');
        err.statusCode = 400;
        throw err;
    }
    const conf = await parseSnapraidConf();
    const exists = conf.dataDisks.some((d) => d.name === missingDiskName);
    if (!exists) {
        const err = new Error(`Disk ${missingDiskName} was not found in /etc/snapraid.conf.`);
        err.statusCode = 404;
        throw err;
    }

    const health = await getSnapraidHealth();
    if (!health.missingDisks.some((d) => d.name === missingDiskName)) {
        const err = new Error(`Disk ${missingDiskName} is currently mounted and healthy; no rebuild is needed.`);
        err.statusCode = 400;
        throw err;
    }
    if (!health.hasParity) {
        const err = new Error('No parity drive is mounted. Data cannot be reconstructed.');
        err.statusCode = 400;
        throw err;
    }
    if (!(await hasValidSnapraidContent(conf))) {
        const err = new Error('No valid SnapRAID content index (snapraid.content) found. Data cannot be reconstructed.');
        err.statusCode = 400;
        throw err;
    }
    if (!health.parityInitialized) {
        const err = new Error(`Parity has never been synced. Data on ${missingDiskName} cannot be reconstructed.`);
        err.statusCode = 400;
        throw err;
    }
    if (!health.isRecoverable) {
        const err = new Error(
            `Unrecoverable failure: ${health.missingDisks.length} drive(s) missing with only ${health.mountedParityCount} active parity drive(s).`
        );
        err.statusCode = 400;
        throw err;
    }

    return conf;
}

/**
 * Pure helper to remove retired disk entries (`disk dX` and `content <mount>/snapraid.content`) from snapraid.conf.
 */
export function removeDisksFromSnapraidConfig(configText, diskIds = []) {
    const idSet = new Set(diskIds);
    const removedMounts = [];
    const lines = configText.split('\n');

    for (const line of lines) {
        const m = line.match(/^disk\s+(d[0-9]+)\s+(.+)$/);
        if (m && idSet.has(m[1])) {
            removedMounts.push(m[2].trim());
        }
    }

    const mountSet = new Set(removedMounts);
    const filtered = lines.filter((line) => {
        const dMatch = line.match(/^disk\s+(d[0-9]+)\s+(.+)$/);
        if (dMatch && idSet.has(dMatch[1])) return false;
        const cMatch = line.match(/^content\s+(.+)\/snapraid\.content$/);
        if (cMatch && mountSet.has(cMatch[1].trim())) return false;
        return true;
    });

    return { configText: filtered.join('\n'), removedMounts };
}

/**
 * Permanently retire/drop missing data drive(s) from SnapRAID & fstab (for intentional shrink
 * or acknowledging unrecoverable loss so remaining drives can be re-synced).
 */
export async function retireMissingDisks(diskIds = []) {
    return withStorageLock('retire', async () => {
        if (await isSnapraidBusy()) {
            const err = new Error('Cannot retire drives while a SnapRAID job is running.');
            err.statusCode = 409;
            throw err;
        }

        const conf = await parseSnapraidConf();
        if (!conf.exists) {
            const err = new Error('SnapRAID configuration does not exist.');
            err.statusCode = 404;
            throw err;
        }

        const health = await getSnapraidHealth();
        const missingIds = new Set(health.missingDisks.map((d) => d.name));
        const targets = Array.isArray(diskIds) && diskIds.length > 0 ? diskIds : [...missingIds];

        if (targets.length === 0) {
            const err = new Error('No missing drives specified to retire.');
            err.statusCode = 400;
            throw err;
        }

        for (const id of targets) {
            if (!isValidSnapraidDiskId(id)) {
                const err = new Error(`Invalid SnapRAID disk ID: ${id}`);
                err.statusCode = 400;
                throw err;
            }
            if (!conf.dataDisks.some((d) => d.name === id)) {
                const err = new Error(`Disk ${id} was not found in /etc/snapraid.conf.`);
                err.statusCode = 404;
                throw err;
            }
            if (!missingIds.has(id)) {
                const err = new Error(`Disk ${id} is currently mounted. Remove it from the pool before retiring it.`);
                err.statusCode = 400;
                throw err;
            }
        }

        const { configText, removedMounts } = removeDisksFromSnapraidConfig(conf.raw, targets);
        await fs.writeFile(SNAPRAID_CONF_PATH, configText, 'utf8');

        // Clear stale content & parity files that still reference retired disk UUIDs
        // so the next SnapRAID sync builds a clean baseline for remaining disks.
        for (const cFile of conf.contentFiles || []) {
            await fs.unlink(cFile).catch(() => {});
            await fs.unlink(`${cFile}.lock`).catch(() => {});
        }
        for (const pFile of conf.parityFiles || []) {
            await fs.unlink(pFile).catch(() => {});
        }

        for (const mp of removedMounts) {
            await runCommand('umount', ['-l', mp]).catch(() => {});
            await removeProtectedMountPoint(mp);
        }
        if (removedMounts.length > 0) {
            await updateFstab({ removeMountPoints: removedMounts });
        }

        await rebuildMergerFsMount();
        jobState.diffCache.checkedAt = 0;

        return {
            retired: targets,
            message: `Retired ${targets.join(', ')} from the array. Run Sync Now to build a fresh parity baseline for your remaining drives.`
        };
    });
}

export async function getLargestParityBytes() {
    const conf = await parseSnapraidConf();
    let maxBytes = 0;
    for (const pFile of conf.parityFiles) {
        try {
            const stat = await fs.stat(pFile);
            if (stat.size > maxBytes) maxBytes = stat.size;
        } catch { /* parity file missing or unmounted */ }
    }
    return maxBytes;
}

export async function getCronStatus() {
    try {
        const content = await fs.readFile(CRON_FILE_PATH, 'utf8');
        const match = content.trim().match(/^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*/m);
        if (!match) return { enabled: false, time: '02:00' };
        const minute = match[1].padStart(2, '0');
        const hour = match[2].padStart(2, '0');
        return { enabled: true, time: `${hour}:${minute}` };
    } catch {
        return { enabled: false, time: '02:00' };
    }
}

export async function setCronSchedule({ enable, time }) {
    if (!enable) {
        await fs.unlink(CRON_FILE_PATH).catch(() => {});
        await fs.unlink(CRON_SCRIPT_PATH).catch(() => {});
        return { message: 'Automated SnapRAID sync disabled.' };
    }

    const parsed = parseCronTime(time || '02:00');
    if (!parsed) {
        const err = new Error('Invalid time format. Use HH:MM (00:00 - 23:59).');
        err.statusCode = 400;
        throw err;
    }

    const [settings, caps] = await Promise.all([loadSettings(), getSnapraidCapabilities()]);
    const threshold = settings.snapraid.deleteThreshold || 50;
    const spinFlag = caps.supportsSpinDownOnError ? '--spin-down-on-error ' : '';

    const cronScript = `#!/bin/bash
LOG="${SNAPRAID_LOG_PATH}"
# 1. Verify all configured data and parity mountpoints exist
while read -r mp; do
    if [ -n "$mp" ] && ! mountpoint -q "$mp"; then
        echo "$(date) ABORTED: $mp is not mounted. Not syncing." >> "$LOG"
        exit 1
    fi
done < <(grep -E '^(disk\\s+d[0-9]+|([2-6]-)?parity)\\s+' /etc/snapraid.conf | awk '{print $NF}' | sed 's|/snapraid\\.parity$||')

# 2. Dry-run diff to enforce deleted-file safety valve
DIFF_OUT=$(snapraid diff 2>&1)
DELETED=$(echo "$DIFF_OUT" | awk '/removed$/ {print $1}' | head -n1)
THRESHOLD=${threshold}
if [ "\${DELETED:-0}" -gt "$THRESHOLD" ]; then
    echo "$(date) ABORTED: $DELETED files deleted (threshold: $THRESHOLD)." >> "$LOG"
    exit 1
fi

# 3. Sync
snapraid ${spinFlag}sync >> "$LOG" 2>&1

# 4. Weekly scrub (8% of data older than 30 days on Sundays)
DAY=$(date +%u)
if [ "$DAY" -eq 7 ]; then
    snapraid ${spinFlag}scrub -p 8 -o 30 >> "$LOG" 2>&1
fi
`;
    await fs.writeFile(CRON_SCRIPT_PATH, cronScript, { mode: 0o755 });
    const cronJob = `${parsed.minute} ${parsed.hour} * * * root ${CRON_SCRIPT_PATH}\n`;
    await fs.writeFile(CRON_FILE_PATH, cronJob, { mode: 0o644 });
    await fs.unlink('/etc/cron.daily/simplenas-snapraid').catch(() => {});

    const hh = String(parsed.hour).padStart(2, '0');
    const mm = String(parsed.minute).padStart(2, '0');
    return { message: `Robust daily sync scheduled for ${hh}:${mm}.` };
}

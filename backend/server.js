import express from 'express';
import cors from 'cors';
import si from 'systeminformation';
import path from 'path';
import { fileURLToPath } from 'url';

import {
    formatDataDisk,
    formatParityDisk,
    importExistingDisks,
    listDisks,
    recoverMissingDisk,
    removeDiskFromPool,
    scanAdoptableDisks
} from './services/disks.js';
import {
    getMergerFsCapabilities,
    isPoolMounted,
    rebuildMergerFsMount,
    reconcileMergerFsBranches
} from './services/mergerfs.js';
import {
    ensureSnapraidConfigCompatible,
    generateSnapraidConfig,
    getCronStatus,
    getSnapraidCapabilities,
    getSnapraidHealth,
    getSnapraidProbe,
    getSnapraidStatus,
    getSnapraidSummary,
    retireMissingDisks,
    runSnapraidDiff,
    runTouch,
    setCronSchedule,
    startCheck,
    startScrub,
    startSnapraidJob,
    startSync
} from './services/snapraid.js';
import { applySambaConfig, getShareStatus } from './services/samba.js';
import { saveSettings } from './utils/settings.js';
import { getActiveStorageOperation } from './utils/exec.js';
import { getConfiguredFstabDataMounts } from './utils/fstab.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT) || 80;
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || null;

// Restrict CORS: allow same-origin (including module script/fetch Origin headers) and optional ALLOWED_ORIGIN.
// Block cross-origin state-changing API requests cleanly with 403.
app.use((req, res, next) => {
    const origin = req.headers.origin;
    const host = req.headers.host;
    const isSameOrigin = Boolean(
        origin && host && (origin === `http://${host}` || origin === `https://${host}`)
    );
    const isAllowed = !origin || isSameOrigin || (ALLOWED_ORIGIN && origin === ALLOWED_ORIGIN);

    if (!isAllowed && req.path.startsWith('/api') && req.method !== 'GET' && req.method !== 'HEAD') {
        return res.status(403).json({
            success: false,
            error: 'Cross-origin requests are blocked by SimpleNAS security policy.'
        });
    }

    return cors({
        origin: isAllowed ? (origin || false) : false
    })(req, res, next);
});
app.use(express.json());
app.use(express.static(path.join(__dirname, '../frontend/dist')));

function sendError(res, error, fallbackMessage = 'Operation failed') {
    const status = error.statusCode || 500;
    const payload = {
        success: false,
        error: error.message || fallbackMessage
    };
    if (error.code) payload.code = error.code;
    res.status(status).json(payload);
}

// ─── System & Hardware ─────────────────────────────────────────────────────────

app.get('/api/disks', async (req, res) => {
    try {
        await reconcileMergerFsBranches().catch(() => {});
        const disks = await listDisks();
        res.json({ success: true, disks });
    } catch (error) {
        console.error('Error fetching disks:', error);
        sendError(res, error);
    }
});

app.get('/api/system/storage', async (req, res) => {
    try {
        const fsSize = await si.fsSize();
        const pool = fsSize.find((f) => f.mount === '/mnt/pool');
        if (pool) {
            res.json({ success: true, total: pool.size, used: pool.used, use: pool.use });
        } else {
            res.json({ success: true, total: 0, used: 0, use: 0, message: 'Pool not mounted' });
        }
    } catch (error) {
        console.error('Error fetching storage:', error);
        sendError(res, error);
    }
});

app.get('/api/system/stats', async (req, res) => {
    try {
        const [cpu, mem, net] = await Promise.all([
            si.currentLoad(),
            si.mem(),
            si.networkStats()
        ]);
        const activeNet = net.find((n) => n.rx_bytes > 0 || n.tx_bytes > 0) || net[0];
        res.json({
            success: true,
            cpu: cpu.currentLoad,
            memory: { total: mem.total, used: mem.active, percent: (mem.active / mem.total) * 100 },
            network: { rx_sec: activeNet?.rx_sec || 0, tx_sec: activeNet?.tx_sec || 0 },
            activeOperation: getActiveStorageOperation()
        });
    } catch (error) {
        console.error('Error fetching stats:', error);
        sendError(res, error);
    }
});

// ─── Disk Management ───────────────────────────────────────────────────────────

app.post('/api/disks/format', async (req, res) => {
    try {
        const result = await formatDataDisk(req.body?.disk, Boolean(req.body?.force));
        res.json({ success: true, ...result });
    } catch (error) {
        console.error(`Error formatting ${req.body?.disk}:`, error);
        sendError(res, error, 'Formatting failed');
    }
});

app.post('/api/disks/parity', async (req, res) => {
    try {
        const result = await formatParityDisk(req.body?.disk, Boolean(req.body?.force));
        res.json({ success: true, ...result });
    } catch (error) {
        console.error(`Error setting parity ${req.body?.disk}:`, error);
        sendError(res, error, 'Parity setup failed');
    }
});

app.post('/api/disks/remove', async (req, res) => {
    try {
        const result = await removeDiskFromPool(req.body?.disk);
        res.json({ success: true, ...result });
    } catch (error) {
        console.error(`Error removing ${req.body?.disk}:`, error);
        sendError(res, error, 'Remove failed');
    }
});

app.post('/api/disks/import-scan', async (req, res) => {
    try {
        const result = await scanAdoptableDisks();
        res.json({ success: true, ...result });
    } catch (error) {
        console.error('Error scanning adoptable disks:', error);
        sendError(res, error, 'Scan failed');
    }
});

app.post('/api/disks/import', async (req, res) => {
    try {
        const result = await importExistingDisks(req.body?.disks);
        res.json({ success: true, ...result });
    } catch (error) {
        console.error('Error importing disks:', error);
        sendError(res, error, 'Import failed');
    }
});

// ─── MergerFS Settings ─────────────────────────────────────────────────────────

app.get('/api/mergerfs/settings', async (req, res) => {
    try {
        const caps = await getMergerFsCapabilities();
        res.json({ success: true, ...caps });
    } catch (error) {
        sendError(res, error);
    }
});

app.post('/api/mergerfs/settings', async (req, res) => {
    try {
        const caps = await getMergerFsCapabilities();
        const { createPolicy, passthroughIo } = req.body || {};

        if (createPolicy && !caps.availablePolicies.includes(createPolicy)) {
            return res.status(400).json({
                success: false,
                error: `Policy '${createPolicy}' is not supported by installed MergerFS (${caps.version}).`
            });
        }

        const updated = await saveSettings({
            mergerfs: {
                ...(createPolicy ? { createPolicy } : {}),
                ...(typeof passthroughIo === 'boolean' ? { passthroughIo } : {})
            }
        });

        await rebuildMergerFsMount({ forceRemount: true });
        res.json({ success: true, settings: updated.mergerfs, message: 'MergerFS pool settings updated.' });
    } catch (error) {
        sendError(res, error);
    }
});

// ─── Samba Shares ──────────────────────────────────────────────────────────────

app.get('/api/shares', async (req, res) => {
    try {
        const data = await getShareStatus();
        res.json({ success: true, ...data });
    } catch (error) {
        sendError(res, error);
    }
});

app.post('/api/shares/enable', async (req, res) => {
    const { shareName = 'SimpleNAS_Pool' } = req.body || {};
    try {
        await applySambaConfig(shareName, true);
        res.json({ success: true, message: `Public share [${shareName}] enabled!` });
    } catch (error) {
        sendError(res, error);
    }
});

app.post('/api/shares/credentials', async (req, res) => {
    const { password, shareName = 'SimpleNAS_Pool' } = req.body || {};
    if (!password || typeof password !== 'string' || password.length < 4) {
        return res.status(400).json({ success: false, error: 'Password must be at least 4 characters' });
    }
    try {
        await applySambaConfig(shareName, false, password);
        res.json({ success: true, message: `Private share [${shareName}] enabled for user 'simplenas'.` });
    } catch (error) {
        sendError(res, error);
    }
});

// ─── SnapRAID Management ───────────────────────────────────────────────────────

app.post('/api/snapraid/sync', async (req, res) => {
    const { force = false, full = false, forceUuid = false } = req.body || {};
    try {
        await startSync({ force, full, forceUuid });
        res.json({
            success: true,
            message: `SnapRAID sync started ${full ? '(FULL REBUILD)' : force ? '(FORCED)' : ''} in the background.`
        });
    } catch (error) {
        sendError(res, error);
    }
});

app.get('/api/snapraid/status', async (req, res) => {
    try {
        const status = await getSnapraidStatus();
        res.json({ success: true, ...status });
    } catch {
        res.json({
            success: true,
            log: 'Error fetching status',
            running: false,
            progress: 0,
            inSync: false,
            parityMounted: false
        });
    }
});

app.get('/api/snapraid/diff', async (req, res) => {
    try {
        const force = req.query.force === '1' || req.query.force === 'true';
        const diff = await runSnapraidDiff({ force });
        res.json({ success: true, ...diff });
    } catch (error) {
        sendError(res, error);
    }
});

app.get('/api/snapraid/summary', async (req, res) => {
    try {
        const summary = await getSnapraidSummary();
        res.json({ success: true, ...summary });
    } catch (error) {
        sendError(res, error);
    }
});

app.get('/api/snapraid/probe', async (req, res) => {
    try {
        const probe = await getSnapraidProbe();
        res.json({ success: true, ...probe });
    } catch (error) {
        sendError(res, error);
    }
});

app.post('/api/snapraid/scrub', async (req, res) => {
    const { plan = 8, olderThan = 10, spinDownOnError = true } = req.body || {};
    try {
        await startScrub({ plan, olderThan, spinDownOnError });
        res.json({ success: true, message: `SnapRAID scrub started (${plan}% of blocks older than ${olderThan} days).` });
    } catch (error) {
        sendError(res, error);
    }
});

app.post('/api/snapraid/check', async (req, res) => {
    try {
        await startCheck();
        res.json({ success: true, message: 'SnapRAID read-only integrity check started.' });
    } catch (error) {
        sendError(res, error);
    }
});

app.post('/api/snapraid/touch', async (req, res) => {
    try {
        await runTouch();
        res.json({ success: true, message: 'SnapRAID timestamps normalized.' });
    } catch (error) {
        sendError(res, error);
    }
});

app.get('/api/snapraid/settings', async (req, res) => {
    try {
        const caps = await getSnapraidCapabilities();
        res.json({ success: true, ...caps });
    } catch (error) {
        sendError(res, error);
    }
});

app.post('/api/snapraid/settings', async (req, res) => {
    try {
        const { autosaveGb, tempLimitC, tempSleepMin, deleteThreshold } = req.body || {};
        const updated = await saveSettings({
            snapraid: {
                ...(Number.isFinite(Number(autosaveGb)) ? { autosaveGb: Math.max(0, Number(autosaveGb)) } : {}),
                ...(Number.isFinite(Number(tempLimitC)) ? { tempLimitC: Math.max(0, Number(tempLimitC)) } : {}),
                ...(Number.isFinite(Number(tempSleepMin)) ? { tempSleepMin: Math.max(1, Number(tempSleepMin)) } : {}),
                ...(Number.isFinite(Number(deleteThreshold)) ? { deleteThreshold: Math.max(1, Number(deleteThreshold)) } : {})
            }
        });
        await generateSnapraidConfig();
        const caps = await getSnapraidCapabilities();
        res.json({ ...caps, success: true, settings: updated.snapraid, message: 'SnapRAID protection settings updated.' });
    } catch (error) {
        sendError(res, error);
    }
});

app.get('/api/snapraid/cron', async (req, res) => {
    try {
        const cron = await getCronStatus();
        res.json({ success: true, ...cron });
    } catch (error) {
        sendError(res, error);
    }
});

app.post('/api/snapraid/cron', async (req, res) => {
    try {
        const result = await setCronSchedule(req.body || {});
        res.json({ success: true, ...result });
    } catch (error) {
        sendError(res, error);
    }
});

app.get('/api/snapraid/health', async (req, res) => {
    try {
        await reconcileMergerFsBranches().catch(() => {});
        const health = await getSnapraidHealth();
        res.json({ success: true, ...health });
    } catch (error) {
        sendError(res, error);
    }
});

app.post('/api/snapraid/fix', async (req, res) => {
    const { missingDiskName, newDiskDevice } = req.body || {};
    try {
        const result = await recoverMissingDisk(missingDiskName, newDiskDevice);
        res.json({ success: true, ...result });
    } catch (error) {
        console.error('Error starting fix:', error);
        sendError(res, error);
    }
});

app.post('/api/snapraid/undelete', async (req, res) => {
    try {
        await startSnapraidJob({
            type: 'undelete',
            args: ['fix', '-m'],
            remountAfter: true
        });
        res.json({ success: true, message: 'Recovery of deleted files started. Files will reappear automatically when done.' });
    } catch (error) {
        sendError(res, error);
    }
});

app.post('/api/snapraid/retire', async (req, res) => {
    try {
        const result = await retireMissingDisks(req.body?.diskIds);
        res.json({ success: true, ...result });
    } catch (error) {
        console.error('Error retiring missing disks:', error);
        sendError(res, error, 'Retire failed');
    }
});

// ─── General ───────────────────────────────────────────────────────────────────

app.get('/api/health', (req, res) => {
    res.json({ status: 'ok', uptime: process.uptime() });
});

app.get('*', (req, res) => {
    res.sendFile(path.join(__dirname, '../frontend/dist/index.html'));
});

async function ensurePoolMountedOnBoot() {
    try {
        const potentialMounts = await getConfiguredFstabDataMounts();
        if (potentialMounts.length > 0 && !(await isPoolMounted())) {
            await rebuildMergerFsMount();
        }
    } catch (err) {
        console.warn('Startup MergerFS reconciliation warning:', err.message);
    }
    try {
        await ensureSnapraidConfigCompatible();
    } catch (err) {
        console.warn('Startup SnapRAID config reconciliation warning:', err.message);
    }
}

app.listen(PORT, '0.0.0.0', () => {
    console.log(`SimpleNAS Backend API listening on port ${PORT}`);
    ensurePoolMountedOnBoot();
});

import fs from 'fs/promises';
import path from 'path';

const SETTINGS_DIR = '/etc/simplenas';
const SETTINGS_PATH = path.join(SETTINGS_DIR, 'settings.json');

export const DEFAULT_SETTINGS = {
    mergerfs: {
        createPolicy: 'mfs',       // mfs | epmfs | pfrd | lup (2.42+)
        passthroughIo: false       // true enables passthrough.io=rw (disables moveonenospc)
    },
    snapraid: {
        autosaveGb: 250,           // 0 disables autosave
        tempLimitC: 50,            // 0 disables thermal protection (v13+)
        tempSleepMin: 5,
        deleteThreshold: 50        // max deleted files before cron sync aborts
    }
};

export async function loadSettings(settingsPath = SETTINGS_PATH) {
    try {
        const raw = await fs.readFile(settingsPath, 'utf8');
        const parsed = JSON.parse(raw);
        return {
            mergerfs: { ...DEFAULT_SETTINGS.mergerfs, ...(parsed.mergerfs || {}) },
            snapraid: { ...DEFAULT_SETTINGS.snapraid, ...(parsed.snapraid || {}) }
        };
    } catch {
        return {
            mergerfs: { ...DEFAULT_SETTINGS.mergerfs },
            snapraid: { ...DEFAULT_SETTINGS.snapraid }
        };
    }
}

export async function saveSettings(partial, settingsPath = SETTINGS_PATH) {
    const current = await loadSettings(settingsPath);
    const merged = {
        mergerfs: { ...current.mergerfs, ...(partial.mergerfs || {}) },
        snapraid: { ...current.snapraid, ...(partial.snapraid || {}) }
    };
    await fs.mkdir(path.dirname(settingsPath), { recursive: true });
    await fs.writeFile(settingsPath, JSON.stringify(merged, null, 2) + '\n', { mode: 0o644 });
    return merged;
}

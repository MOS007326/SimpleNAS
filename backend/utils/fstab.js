import fs from 'fs/promises';

const FSTAB_PATH = '/etc/fstab';
const FSTAB_BACKUP_PATH = '/etc/fstab.simplenas.bak';
const FSTAB_TMP_PATH = '/etc/.fstab.simplenas.tmp';

/**
 * Parse /etc/fstab lines into structured entries, keeping comments/blank lines intact.
 */
export function parseFstabEntries(content) {
    return content.split('\n').map((raw) => {
        const trimmed = raw.trim();
        if (!trimmed || trimmed.startsWith('#')) {
            return { raw, isEntry: false };
        }
        const fields = trimmed.split(/\s+/);
        return {
            raw,
            isEntry: fields.length >= 4,
            fsSpec: fields[0] || '',
            mountPoint: fields[1] || '',
            fsType: fields[2] || '',
            options: fields[3] || '',
            dump: fields[4] || '0',
            pass: fields[5] || '0'
        };
    });
}

/**
 * Return all non-pool data disk mountpoints currently listed in /etc/fstab.
 */
export async function getConfiguredFstabDataMounts(fstabPath = FSTAB_PATH) {
    const content = await fs.readFile(fstabPath, 'utf8');
    return parseFstabEntries(content)
        .filter((e) => e.isEntry && e.fsType !== 'fuse.mergerfs' && e.mountPoint.startsWith('/mnt/disk_'))
        .map((e) => e.mountPoint)
        .sort();
}

/**
 * Atomically update /etc/fstab by removing entries matching `removeMountPoints`
 * and optionally appending `addLine`.
 */
export async function updateFstab({ removeMountPoints = [], addLine = null, fstabPath = FSTAB_PATH } = {}) {
    const current = await fs.readFile(fstabPath, 'utf8');
    if (!current.trim()) {
        throw new Error('Refusing to update an empty /etc/fstab');
    }

    // Keep a backup of the last known-good fstab before modifying
    if (fstabPath === FSTAB_PATH) {
        await fs.writeFile(FSTAB_BACKUP_PATH, current, 'utf8');
    }

    const removeSet = new Set(removeMountPoints);
    const filteredLines = current
        .split('\n')
        .filter((line) => {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) return true;
            const fields = trimmed.split(/\s+/);
            return !removeSet.has(fields[1]);
        });

    // Trim trailing blank lines cleanly
    while (filteredLines.length > 0 && filteredLines[filteredLines.length - 1] === '') {
        filteredLines.pop();
    }

    if (addLine) {
        filteredLines.push(addLine.trim());
    }

    const nextContent = filteredLines.join('\n') + '\n';
    const tmpPath = fstabPath === FSTAB_PATH ? FSTAB_TMP_PATH : `${fstabPath}.tmp`;
    await fs.writeFile(tmpPath, nextContent, { mode: 0o644 });
    await fs.rename(tmpPath, fstabPath);
}

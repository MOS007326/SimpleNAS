/**
 * Input validation and block-device tree inspection helpers.
 */

const DISK_NAME_RE = /^(sd[a-z]+|vd[a-z]+|hd[a-z]+|nvme\d+n\d+|mmcblk\d+)$/;
const SNAPRAID_DISK_ID_RE = /^d[1-9]\d*$/;
const SHARE_NAME_RE = /^[a-zA-Z0-9_-]{1,32}$/;
const RESERVED_SHARE_NAMES = new Set(['global', 'homes', 'printers', 'print$', 'ipc$']);
export const DISK_META_FILENAME = '.simplenas-meta.json';

/**
 * Validate a Linux block disk name (e.g. sdb, vda, nvme0n1, mmcblk0).
 */
export function isValidDiskName(name) {
    return typeof name === 'string' && DISK_NAME_RE.test(name);
}

/**
 * Validate a SnapRAID disk identifier (e.g. d1, d2, d12).
 */
export function isValidSnapraidDiskId(id) {
    return typeof id === 'string' && SNAPRAID_DISK_ID_RE.test(id);
}

/**
 * Validate a Samba share name to prevent smb.conf section/directive injection.
 */
export function isValidShareName(name) {
    if (typeof name !== 'string' || !SHARE_NAME_RE.test(name)) return false;
    return !RESERVED_SHARE_NAMES.has(name.toLowerCase());
}

/**
 * Parse and validate an HH:MM cron schedule string.
 * @param {string} time
 * @returns {{ hour: number, minute: number } | null}
 */
export function parseCronTime(time) {
    if (typeof time !== 'string') return null;
    const match = time.trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!match) return null;
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    if (!Number.isInteger(hour) || !Number.isInteger(minute)) return null;
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
    return { hour, minute };
}

/**
 * Return the first partition device path for a given disk name.
 * Handles NVMe/MMC (`nvme0n1p1`, `mmcblk0p1`) as well as SATA/SCSI/VirtIO (`sdb1`, `vda1`).
 */
export function getPartitionPath(diskName) {
    const suffix = /\d$/.test(diskName) ? 'p1' : '1';
    return `/dev/${diskName}${suffix}`;
}

/**
 * Recursively collect all non-null mountpoints across a block device and all
 * nested descendants (partitions, LVM LVs, LUKS mappers, MDRAID arrays).
 */
export function collectMountpoints(deviceNode) {
    const mountpoints = [];
    if (!deviceNode || typeof deviceNode !== 'object') return mountpoints;

    if (Array.isArray(deviceNode.mountpoints)) {
        for (const mp of deviceNode.mountpoints) {
            if (typeof mp === 'string' && mp.length > 0) {
                mountpoints.push(mp);
            }
        }
    } else if (typeof deviceNode.mountpoint === 'string' && deviceNode.mountpoint.length > 0) {
        mountpoints.push(deviceNode.mountpoint);
    }

    if (Array.isArray(deviceNode.children)) {
        for (const child of deviceNode.children) {
            mountpoints.push(...collectMountpoints(child));
        }
    }
    return mountpoints;
}

/**
 * Recursively collect all filesystem labels from a block device and its descendants.
 */
export function collectLabels(deviceNode) {
    const labels = [];
    if (!deviceNode || typeof deviceNode !== 'object') return labels;
    if (typeof deviceNode.label === 'string' && deviceNode.label.length > 0) {
        labels.push(deviceNode.label);
    }
    if (Array.isArray(deviceNode.children)) {
        for (const child of deviceNode.children) {
            labels.push(...collectLabels(child));
        }
    }
    return labels;
}

/**
 * Determine whether a disk hosts the OS (any descendant mounted at /, /boot, /boot/efi, or [SWAP]).
 */
export function isOsDisk(deviceNode) {
    const mps = collectMountpoints(deviceNode);
    return mps.some((mp) => mp === '/' || mp === '/boot' || mp === '/boot/efi' || mp === '[SWAP]');
}

/**
 * Build a VM-safe composite serial identifier for persistent mount paths.
 * Appends the device name so virtual disks sharing a generic serial don't collide.
 */
export function buildCompositeSerialId(serial, diskName) {
    const cleanSerial = (serial || '').replace(/[^a-zA-Z0-9]/g, '');
    return cleanSerial ? `${cleanSerial}_${diskName}` : diskName;
}

/**
 * Recursively collect all filesystem UUIDs from a block device and its descendants.
 */
export function collectUuids(deviceNode) {
    const uuids = [];
    if (!deviceNode || typeof deviceNode !== 'object') return uuids;
    if (typeof deviceNode.uuid === 'string' && deviceNode.uuid.length > 0) {
        uuids.push(deviceNode.uuid);
    }
    if (Array.isArray(deviceNode.children)) {
        for (const child of deviceNode.children) {
            uuids.push(...collectUuids(child));
        }
    }
    return uuids;
}

/**
 * Recursively collect all filesystem types from a block device and its descendants.
 */
export function collectFstypes(deviceNode) {
    const fstypes = [];
    if (!deviceNode || typeof deviceNode !== 'object') return fstypes;
    if (typeof deviceNode.fstype === 'string' && deviceNode.fstype.length > 0) {
        fstypes.push(deviceNode.fstype);
    }
    if (Array.isArray(deviceNode.children)) {
        for (const child of deviceNode.children) {
            fstypes.push(...collectFstypes(child));
        }
    }
    return fstypes;
}

/**
 * Parse SnapRAID SNAPCNT1/SNAPCNT2 content file header to extract disk slot <-> UUID
 * mappings and parity UUIDs (used for bare-metal transplants & missing-disk detection).
 * @param {Buffer} buffer
 * @returns {{ valid: boolean, dataDisks: Array<{name: string, uuid: string}>, parityUuids: Array<{level: number, uuid: string}> }}
 */
export function parseSnapraidContentHeader(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 16) {
        return { valid: false, dataDisks: [], parityUuids: [] };
    }
    const magic = buffer.subarray(0, 8).toString('ascii');
    if (magic !== 'SNAPCNT2' && magic !== 'SNAPCNT1') {
        return { valid: false, dataDisks: [], parityUuids: [] };
    }

    // Header disk/parity mapping records live near the start of the content file
    const headerSlice = buffer.subarray(0, Math.min(buffer.length, 65536)).toString('latin1');
    const dataDisks = [];
    const seenData = new Set();
    const parityUuids = [];
    const seenParity = new Set();

    // Map record: 'M' (0x4d), length-tagged disk id (0x80+len), metadata bytes, 0xa4 (0x80+36), 36-char UUID
    const dataRe = /\x4d([\x82-\x88])(d[1-9]\d*)[\s\S]{0,32}?\xa4([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
    let m;
    while ((m = dataRe.exec(headerSlice)) !== null) {
        const expectedLen = m[1].charCodeAt(0) - 0x80;
        if (m[2].length === expectedLen && !seenData.has(m[2])) {
            seenData.add(m[2]);
            dataDisks.push({ name: m[2], uuid: m[3].toLowerCase() });
        }
    }

    // Parity record: 'P' (0x50), optional level tag (0x80 for parity 1, or '2'..'6'), metadata, 0xa4, 36-char UUID
    const parityRe = /\x50([\x80-\x8f])([^\xa4]{0,32}?)\xa4([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
    let pIndex = 1;
    while ((m = parityRe.exec(headerSlice)) !== null) {
        const uuid = m[3].toLowerCase();
        if (!seenParity.has(uuid)) {
            seenParity.add(uuid);
            const levelMatch = m[2].match(/^([2-6])/);
            const level = levelMatch ? Number(levelMatch[1]) : pIndex;
            parityUuids.push({ level, uuid });
            pIndex++;
        }
    }

    return { valid: true, dataDisks, parityUuids };
}

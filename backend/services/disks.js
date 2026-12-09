import fs from 'fs/promises';
import path from 'path';
import {
    createProtectedMountPoint,
    isMountPoint,
    removeProtectedMountPoint,
    runCommand,
    withStorageLock
} from '../utils/exec.js';
import {
    buildCompositeSerialId,
    collectFstypes,
    collectLabels,
    collectMountpoints,
    collectUuids,
    DISK_META_FILENAME,
    getPartitionPath,
    isOsDisk,
    isValidDiskName,
    isValidSnapraidDiskId,
    parseSnapraidContentHeader
} from '../utils/validation.js';
import { parseFstabEntries, updateFstab } from '../utils/fstab.js';
import { rebuildMergerFsMount } from './mergerfs.js';
import {
    generateSnapraidConfig,
    getLargestParityBytes,
    isSnapraidBusy,
    parseSnapraidConf,
    rewriteSnapraidDiskMount,
    startSnapraidJob,
    validateFixTarget
} from './snapraid.js';

async function assertNoSnapraidRunning() {
    if (await isSnapraidBusy()) {
        const err = new Error('Cannot modify disks while a SnapRAID job is running. Please wait for it to finish.');
        err.statusCode = 409;
        throw err;
    }
}

async function getBlockDevicesRaw() {
    const { stdout } = await runCommand('lsblk', [
        '-b',
        '-J',
        '-o',
        'NAME,SIZE,TYPE,MOUNTPOINTS,FSTYPE,MODEL,SERIAL,LABEL,UUID'
    ]);
    return JSON.parse(stdout).blockdevices || [];
}

function findExt4TargetNode(diskNode) {
    if (!diskNode) return null;
    if (Array.isArray(diskNode.children)) {
        const ext4Child = diskNode.children.find((c) => c.fstype === 'ext4');
        if (ext4Child) return ext4Child;
        if (diskNode.children.length > 0 && diskNode.children[0].type === 'part') {
            return diskNode.children[0];
        }
    }
    if (diskNode.fstype === 'ext4') return diskNode;
    return null;
}

async function writeDiskMeta(mountPoint, meta) {
    const metaPath = path.join(mountPoint, DISK_META_FILENAME);
    await fs.writeFile(metaPath, JSON.stringify({ version: 1, ...meta }, null, 2) + '\n', 'utf8');
}

async function readDiskMeta(mountPoint) {
    try {
        const raw = await fs.readFile(path.join(mountPoint, DISK_META_FILENAME), 'utf8');
        return JSON.parse(raw);
    } catch {
        return null;
    }
}

async function getFstabSpecToMountMap() {
    const map = new Map();
    try {
        const content = await fs.readFile('/etc/fstab', 'utf8');
        for (const entry of parseFstabEntries(content)) {
            if (!entry.isEntry) continue;
            if (entry.fsSpec.startsWith('UUID=')) {
                map.set(entry.fsSpec.slice(5).toLowerCase(), entry.mountPoint);
            }
        }
    } catch { /* ignore */ }
    return map;
}

/**
 * List physical block disks with recursive OS/pool/parity classification, SMART data,
 * and existing-filesystem detection for bare-metal drive adoption.
 */
export async function listDisks() {
    const allDevices = await getBlockDevicesRaw();
    const blockDevices = allDevices.filter(
        (dev) => dev.type === 'disk' && !dev.name.startsWith('loop') && !dev.name.startsWith('sr') && !dev.name.startsWith('zram')
    );
    const fstabUuidMap = await getFstabSpecToMountMap();

    return Promise.all(
        blockDevices.map(async (disk) => {
            let health = 'Unknown';
            let temperature = 'Unknown';
            try {
                const { stdout: smart } = await runCommand('smartctl', ['-A', '-H', '-j', `/dev/${disk.name}`], { timeout: 3000 });
                const smartData = JSON.parse(smart);
                health = smartData.smart_status?.passed ? 'passed' : (smartData.smart_status ? 'FAILING' : 'Unknown');
                temperature = smartData.temperature?.current ?? 'Unknown';
            } catch { /* smartctl unavailable or virtual disk */ }

            const allMountpoints = collectMountpoints(disk);
            const labels = collectLabels(disk);
            const fstypes = collectFstypes(disk);
            const uuids = collectUuids(disk);

            const osDisk = isOsDisk(disk);
            const inPool = allMountpoints.some((mp) => mp.startsWith('/mnt/disk_'));
            const isParity = allMountpoints.some((mp) => mp.startsWith('/mnt/parity_'));
            const isMounted = allMountpoints.length > 0;
            const role = osDisk ? 'os' : isParity ? 'parity' : inPool ? 'data' : 'available';

            let detectedRole = null;
            const hasExistingFilesystem = !osDisk && !isMounted && fstypes.some((ft) => ft && ft !== 'swap');
            if (!osDisk && !isMounted) {
                if (labels.some((l) => l.startsWith('parity_'))) {
                    detectedRole = 'parity';
                } else if (labels.some((l) => l.startsWith('data_'))) {
                    detectedRole = 'data';
                } else if (fstypes.includes('ext4')) {
                    detectedRole = 'unknown';
                }
            }

            const isKnownInFstab = !isMounted && uuids.some((u) => fstabUuidMap.has(u.toLowerCase()));

            return {
                ...disk,
                temperature,
                health,
                isOS: osDisk,
                isInPool: inPool,
                isParity,
                isMounted,
                role,
                labels,
                fstypes,
                uuids,
                hasExistingFilesystem,
                detectedRole,
                isKnownInFstab
            };
        })
    );
}

async function partitionAndFormatExt4(devicePath, partitionPath, label) {
    await runCommand('parted', ['-s', devicePath, 'mklabel', 'gpt']);
    await runCommand('parted', ['-s', devicePath, 'mkpart', 'primary', 'ext4', '0%', '100%']);
    await runCommand('partprobe', [devicePath]).catch(() => {});
    await runCommand('udevadm', ['settle', '--timeout=10']).catch(() => {});
    await runCommand('mkfs.ext4', ['-F', '-m', '0', '-L', label, partitionPath]);

    const { stdout: uuidOut } = await runCommand('blkid', ['-s', 'UUID', '-o', 'value', partitionPath]);
    return uuidOut.trim();
}

export async function formatDataDisk(disk, force = false) {
    if (!isValidDiskName(disk)) {
        const err = new Error('Invalid disk name');
        err.statusCode = 400;
        throw err;
    }

    return withStorageLock(`format:${disk}`, async () => {
        await assertNoSnapraidRunning();

        const devicePath = `/dev/${disk}`;
        const partitionPath = getPartitionPath(disk);
        const devices = await getBlockDevicesRaw();
        const targetDisk = devices.find((d) => d.name === disk);
        if (!targetDisk) {
            const err = new Error('Drive not found');
            err.statusCode = 404;
            throw err;
        }

        if (isOsDisk(targetDisk)) {
            const err = new Error('Cannot format the OS drive!');
            err.statusCode = 403;
            throw err;
        }

        if (collectMountpoints(targetDisk).length > 0) {
            const err = new Error('Disk has mounted partitions. Unmount first.');
            err.statusCode = 403;
            throw err;
        }

        const labels = collectLabels(targetDisk);
        const fstypes = collectFstypes(targetDisk);
        if (!force && labels.some((l) => l.startsWith('parity_'))) {
            const err = new Error('This drive is already configured as a Parity drive. You cannot add it to the Data pool without clearing it first.');
            err.statusCode = 403;
            err.code = 'ROLE_CONFLICT';
            throw err;
        }
        if (!force && (labels.some((l) => l.startsWith('data_')) || fstypes.includes('ext4'))) {
            const err = new Error('This drive already contains an existing filesystem/data. Use "Import Existing Drives" to mount it without erasing, or Force Wipe to erase all data.');
            err.statusCode = 403;
            err.code = 'EXISTING_DATA';
            throw err;
        }

        // Enforce SnapRAID requirement: data drive cannot exceed smallest active parity drive
        const parityDriveSizes = devices
            .filter((d) => collectMountpoints(d).some((mp) => mp.startsWith('/mnt/parity_')))
            .map((d) => Number(d.size));
        if (parityDriveSizes.length > 0) {
            const smallestParity = Math.min(...parityDriveSizes);
            if (Number(targetDisk.size) > smallestParity) {
                const fmtData = (Number(targetDisk.size) / 1e9).toFixed(1);
                const fmtParity = (smallestParity / 1e9).toFixed(1);
                const err = new Error(
                    `Data drive (${fmtData} GB) cannot be larger than your smallest parity drive (${fmtParity} GB). Upgrade your parity drive first.`
                );
                err.statusCode = 400;
                throw err;
            }
        }

        const uuid = await partitionAndFormatExt4(devicePath, partitionPath, `data_${disk}`);
        const serialId = buildCompositeSerialId(targetDisk.serial, disk);
        const mountPoint = `/mnt/disk_${serialId}`;

        await createProtectedMountPoint(mountPoint);

        await updateFstab({
            removeMountPoints: [mountPoint],
            addLine: `UUID=${uuid} ${mountPoint} ext4 defaults,nofail 0 2`
        });

        await runCommand('mount', [mountPoint]);
        await rebuildMergerFsMount();
        await generateSnapraidConfig();

        const conf = await parseSnapraidConf();
        const assigned = conf.dataDisks.find((d) => d.mountPoint === mountPoint);
        await writeDiskMeta(mountPoint, {
            role: 'data',
            ...(assigned ? { snapraidId: assigned.name } : {}),
            serialId,
            uuid,
            updatedAt: new Date().toISOString()
        }).catch(() => {});

        return { message: `Successfully added ${disk} to the storage pool!` };
    });
}

export async function formatParityDisk(disk, force = false) {
    if (!isValidDiskName(disk)) {
        const err = new Error('Invalid disk name');
        err.statusCode = 400;
        throw err;
    }

    return withStorageLock(`parity:${disk}`, async () => {
        await assertNoSnapraidRunning();

        const devicePath = `/dev/${disk}`;
        const partitionPath = getPartitionPath(disk);
        const devices = await getBlockDevicesRaw();
        const targetDrive = devices.find((d) => d.name === disk);
        if (!targetDrive) {
            const err = new Error('Drive not found');
            err.statusCode = 404;
            throw err;
        }

        if (isOsDisk(targetDrive)) {
            const err = new Error('Cannot use the OS drive!');
            err.statusCode = 403;
            throw err;
        }

        if (collectMountpoints(targetDrive).length > 0) {
            const err = new Error('Disk is mounted. Unmount first.');
            err.statusCode = 403;
            throw err;
        }

        const labels = collectLabels(targetDrive);
        const fstypes = collectFstypes(targetDrive);
        if (!force && labels.some((l) => l.startsWith('data_'))) {
            const err = new Error('This drive is already configured as a Data drive. You cannot add it to Parity without clearing it first.');
            err.statusCode = 403;
            err.code = 'ROLE_CONFLICT';
            throw err;
        }
        if (!force && (labels.some((l) => l.startsWith('parity_')) || fstypes.includes('ext4'))) {
            const err = new Error('This drive already contains an existing filesystem/parity data. Use "Import Existing Drives" to keep it, or Force Wipe to erase it.');
            err.statusCode = 403;
            err.code = 'EXISTING_DATA';
            throw err;
        }

        const paritySize = Number(targetDrive.size);
        const dataDriveSizes = devices
            .filter((d) => collectMountpoints(d).some((mp) => mp.startsWith('/mnt/disk_')))
            .map((d) => Number(d.size));

        if (dataDriveSizes.length > 0) {
            const largestData = Math.max(...dataDriveSizes);
            if (paritySize < largestData) {
                const fmtParity = (paritySize / 1e9).toFixed(1);
                const fmtData = (largestData / 1e9).toFixed(1);
                const err = new Error(`Parity drive (${fmtParity} GB) must be at least as large as your biggest data drive (${fmtData} GB). This is a SnapRAID requirement.`);
                err.statusCode = 400;
                throw err;
            }
        }

        const uuid = await partitionAndFormatExt4(devicePath, partitionPath, `parity_${disk}`);
        const serialId = buildCompositeSerialId(targetDrive.serial, disk);
        const mountPoint = `/mnt/parity_${serialId}`;

        await createProtectedMountPoint(mountPoint);

        await updateFstab({
            removeMountPoints: [mountPoint],
            addLine: `UUID=${uuid} ${mountPoint} ext4 defaults,nofail 0 2`
        });

        await runCommand('mount', [mountPoint]);
        await generateSnapraidConfig();

        const conf = await parseSnapraidConf();
        const pIdx = conf.parityMounts.indexOf(mountPoint);
        await writeDiskMeta(mountPoint, {
            role: 'parity',
            ...(pIdx >= 0 ? { parityLevel: pIdx + 1 } : {}),
            serialId,
            uuid,
            updatedAt: new Date().toISOString()
        }).catch(() => {});

        return { message: `Successfully set ${disk} as Parity drive!` };
    });
}

export async function removeDiskFromPool(disk) {
    if (!isValidDiskName(disk)) {
        const err = new Error('Invalid disk name');
        err.statusCode = 400;
        throw err;
    }

    return withStorageLock(`remove:${disk}`, async () => {
        await assertNoSnapraidRunning();

        const devices = await getBlockDevicesRaw();
        const target = devices.find((d) => d.name === disk);
        if (!target) {
            const err = new Error(`Drive ${disk} not found.`);
            err.statusCode = 404;
            throw err;
        }

        const mountPoint = collectMountpoints(target).find(
            (mp) => mp.startsWith('/mnt/disk_') || mp.startsWith('/mnt/parity_')
        );
        if (!mountPoint) {
            const err = new Error(`Drive ${disk} is not currently mounted at a managed SimpleNAS path.`);
            err.statusCode = 400;
            throw err;
        }

        const isData = mountPoint.startsWith('/mnt/disk_');
        const isParity = mountPoint.startsWith('/mnt/parity_');

        let snapraidDiskName = null;
        if (isData) {
            const conf = await parseSnapraidConf();
            const found = conf.dataDisks.find((d) => d.mountPoint === mountPoint);
            if (found) snapraidDiskName = found.name;
        }

        // Attempt clean unmount first so dirty buffers are flushed before physical removal
        await runCommand('sync').catch(() => {});
        try {
            await runCommand('umount', [mountPoint]);
        } catch {
            // If pool is holding a reference, remove branch from MergerFS first, then retry clean unmount
            if (isData) {
                await updateFstab({ removeMountPoints: [mountPoint] });
                await rebuildMergerFsMount({ forceRemount: true });
                try {
                    await runCommand('umount', [mountPoint]);
                } catch {
                    await runCommand('umount', ['-l', mountPoint]);
                }
            } else {
                await runCommand('umount', ['-l', mountPoint]);
            }
        }

        await updateFstab({ removeMountPoints: [mountPoint] });
        await removeProtectedMountPoint(mountPoint);

        if (isData) {
            await rebuildMergerFsMount();
            // Keep missing disk in /etc/snapraid.conf so SnapRAID detects it for recovery or explicit retirement
        } else if (isParity) {
            await generateSnapraidConfig();
        }

        return {
            message: `Drive ${disk} (${isData ? 'Data' : 'Parity'}) removed. You can now physically replace it.`,
            snapraidDiskName
        };
    });
}

export async function recoverMissingDisk(missingDiskName, newDiskDevice) {
    if (!isValidDiskName(newDiskDevice)) {
        const err = new Error('Invalid replacement disk name.');
        err.statusCode = 400;
        throw err;
    }

    return withStorageLock(`fix:${missingDiskName}`, async () => {
        await assertNoSnapraidRunning();
        const conf = await validateFixTarget(missingDiskName);

        const devices = await getBlockDevicesRaw();
        const newDisk = devices.find((d) => d.name === newDiskDevice);
        if (!newDisk) {
            const err = new Error('Replacement drive not found');
            err.statusCode = 404;
            throw err;
        }
        if (isOsDisk(newDisk)) {
            const err = new Error('Cannot use the OS drive as a replacement disk!');
            err.statusCode = 403;
            throw err;
        }
        if (collectMountpoints(newDisk).length > 0) {
            const err = new Error('Replacement drive has mounted partitions. Select an unused drive.');
            err.statusCode = 403;
            throw err;
        }

        const minParityBytes = await getLargestParityBytes();
        if (minParityBytes > 0 && Number(newDisk.size) < minParityBytes) {
            const reqGiB = (minParityBytes / (1024 ** 3)).toFixed(1);
            const err = new Error(`The replacement drive is too small. It must be at least ${reqGiB} GiB to fit the parity data.`);
            err.statusCode = 400;
            throw err;
        }

        const oldEntry = conf.dataDisks.find((d) => d.name === missingDiskName);
        const oldMountPoint = oldEntry?.mountPoint || null;
        if (oldMountPoint && (await isMountPoint(oldMountPoint))) {
            await runCommand('umount', ['-l', oldMountPoint]).catch(() => {});
        }

        const devicePath = `/dev/${newDiskDevice}`;
        const partitionPath = getPartitionPath(newDiskDevice);
        const uuid = await partitionAndFormatExt4(devicePath, partitionPath, `data_${newDiskDevice}`);

        const serialId = buildCompositeSerialId(newDisk.serial, newDiskDevice);
        const mountPoint = `/mnt/disk_${serialId}`;

        if (oldMountPoint && oldMountPoint !== mountPoint) {
            await removeProtectedMountPoint(oldMountPoint);
        }

        await createProtectedMountPoint(mountPoint);

        await updateFstab({
            removeMountPoints: [...new Set([oldMountPoint, mountPoint].filter(Boolean))],
            addLine: `UUID=${uuid} ${mountPoint} ext4 defaults,nofail 0 2`
        });
        await runCommand('mount', [mountPoint]);
        await writeDiskMeta(mountPoint, {
            role: 'data',
            snapraidId: missingDiskName,
            serialId,
            uuid,
            updatedAt: new Date().toISOString()
        }).catch(() => {});

        await rebuildMergerFsMount();

        const currentConf = await fs.readFile('/etc/snapraid.conf', 'utf8');
        const { configText } = rewriteSnapraidDiskMount(currentConf, missingDiskName, mountPoint);
        await fs.writeFile('/etc/snapraid.conf', configText, 'utf8');

        await startSnapraidJob({
            type: 'fix',
            args: ['fix', '-d', missingDiskName, '--force-uuid', '--force-device'],
            remountAfter: true
        });

        return {
            message: `Recovery started! Rebuilding data onto ${newDiskDevice}. Files will appear automatically when complete.`
        };
    });
}

/**
 * Safely inspect unmounted non-OS ext4 drives read-only to identify existing SimpleNAS/SnapRAID
 * data and parity disks for bare-metal transplants or loose-cable reconnection.
 */
export async function scanAdoptableDisks() {
    const devices = await getBlockDevicesRaw();
    const candidates = devices.filter(
        (dev) =>
            dev.type === 'disk' &&
            !dev.name.startsWith('loop') &&
            !dev.name.startsWith('sr') &&
            !dev.name.startsWith('zram') &&
            !isOsDisk(dev) &&
            collectMountpoints(dev).length === 0
    );

    const contentDiskMap = new Map(); // uuid -> snapraidId
    const contentParityMap = new Map(); // uuid -> level
    const scanned = [];

    for (const dev of candidates) {
        const targetNode = findExt4TargetNode(dev);
        if (!targetNode || targetNode.fstype !== 'ext4') continue;

        const partPath = `/dev/${targetNode.name}`;
        const tmpMount = `/tmp/simplenas-scan-${targetNode.name}`;
        let meta = null;
        let hasParityFile = false;
        let hasSnapraidContent = false;
        let entryCount = 0;

        try {
            await fs.mkdir(tmpMount, { recursive: true });
            await runCommand('mount', ['-o', 'ro,noload', partPath, tmpMount]);

            meta = await readDiskMeta(tmpMount);
            try {
                const pStat = await fs.stat(path.join(tmpMount, 'snapraid.parity'));
                if (pStat.isFile()) hasParityFile = true;
            } catch { /* no parity file */ }

            try {
                const cPath = path.join(tmpMount, 'snapraid.content');
                const handle = await fs.open(cPath, 'r');
                try {
                    const buf = Buffer.alloc(65536);
                    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
                    const parsed = parseSnapraidContentHeader(buf.subarray(0, bytesRead));
                    if (parsed.valid) {
                        hasSnapraidContent = true;
                        for (const d of parsed.dataDisks) {
                            contentDiskMap.set(d.uuid.toLowerCase(), d.name);
                        }
                        for (const p of parsed.parityUuids) {
                            contentParityMap.set(p.uuid.toLowerCase(), p.level);
                        }
                    }
                } finally {
                    await handle.close();
                }
            } catch { /* no snapraid.content */ }

            try {
                const entries = await fs.readdir(tmpMount);
                entryCount = entries.filter(
                    (e) =>
                        e !== 'lost+found' &&
                        e !== DISK_META_FILENAME &&
                        !e.startsWith('snapraid.content') &&
                        e !== 'snapraid.parity'
                ).length;
            } catch { /* ignore */ }
        } catch (err) {
            console.warn(`Adopt scan skipped ${partPath}: ${err.message}`);
            continue;
        } finally {
            await runCommand('umount', [tmpMount]).catch(() => {});
            await fs.rmdir(tmpMount).catch(() => {});
        }

        const uuid = (targetNode.uuid || '').toLowerCase();
        const label = targetNode.label || '';
        let detectedRole = 'data';
        if (meta?.role === 'parity' || hasParityFile || label.startsWith('parity_') || contentParityMap.has(uuid)) {
            detectedRole = 'parity';
        } else if (meta?.role === 'data' || label.startsWith('data_') || contentDiskMap.has(uuid)) {
            detectedRole = 'data';
        }

        const snapraidId =
            detectedRole === 'data'
                ? contentDiskMap.get(uuid) || meta?.snapraidId || null
                : null;
        const parityLevel =
            detectedRole === 'parity'
                ? contentParityMap.get(uuid) || meta?.parityLevel || 1
                : null;

        scanned.push({
            disk: dev.name,
            partition: targetNode.name,
            size: Number(dev.size),
            model: dev.model || 'Unknown Model',
            serial: dev.serial || '',
            uuid,
            label,
            detectedRole,
            snapraidId,
            parityLevel,
            hasSnapraidContent,
            hasParityFile,
            entryCount
        });
    }

    // Re-apply contentDiskMap after scanning all disks (in case parity/last disk held content)
    const presentUuids = new Set(scanned.map((s) => s.uuid).filter(Boolean));
    for (const item of scanned) {
        if (item.detectedRole === 'data' && !item.snapraidId && contentDiskMap.has(item.uuid)) {
            item.snapraidId = contentDiskMap.get(item.uuid);
        }
        if (item.detectedRole === 'parity' && contentParityMap.has(item.uuid)) {
            item.parityLevel = contentParityMap.get(item.uuid);
        }
    }

    // Identify any disk IDs referenced in snapraid.content whose UUID is physically missing (TC-1.3)
    const missingFromContent = [];
    for (const [uuid, name] of contentDiskMap.entries()) {
        if (!presentUuids.has(uuid)) {
            missingFromContent.push({ name, uuid });
        }
    }

    return { disks: scanned, missingFromContent };
}

/**
 * Mount existing SimpleNAS/SnapRAID data and parity drives non-destructively (zero formatting),
 * reconstructing /etc/fstab, /etc/snapraid.conf, /var/snapraid.content, and MergerFS /mnt/pool.
 */
export async function importExistingDisks(items = []) {
    if (!Array.isArray(items) || items.length === 0) {
        const err = new Error('Select at least one existing drive to import.');
        err.statusCode = 400;
        throw err;
    }

    return withStorageLock('import', async () => {
        await assertNoSnapraidRunning();

        const devices = await getBlockDevicesRaw();
        const fstabUuidMap = await getFstabSpecToMountMap();
        const slotHints = {};
        const paritySlotHints = {};
        const contentDiskMap = new Map();
        const mountedUuids = new Set();
        const imported = [];

        // Collect currently mounted data/parity UUIDs so we don't flag healthy disks as missing
        for (const dev of devices) {
            if (collectMountpoints(dev).some((mp) => mp.startsWith('/mnt/disk_') || mp.startsWith('/mnt/parity_'))) {
                for (const u of collectUuids(dev)) {
                    mountedUuids.add(u.toLowerCase());
                }
            }
        }

        for (const reqItem of items) {
            const { disk, role, snapraidId, parityLevel } = reqItem || {};
            if (!isValidDiskName(disk)) {
                const err = new Error(`Invalid disk name: ${disk}`);
                err.statusCode = 400;
                throw err;
            }
            if (role !== 'data' && role !== 'parity') {
                const err = new Error(`Invalid role for ${disk}: must be 'data' or 'parity'.`);
                err.statusCode = 400;
                throw err;
            }
            if (snapraidId && !isValidSnapraidDiskId(snapraidId)) {
                const err = new Error(`Invalid SnapRAID slot ID: ${snapraidId}`);
                err.statusCode = 400;
                throw err;
            }

            const targetDev = devices.find((d) => d.name === disk);
            if (!targetDev) {
                const err = new Error(`Drive ${disk} not found.`);
                err.statusCode = 404;
                throw err;
            }
            if (isOsDisk(targetDev)) {
                const err = new Error(`Cannot import OS drive ${disk}.`);
                err.statusCode = 403;
                throw err;
            }
            if (collectMountpoints(targetDev).length > 0) {
                const err = new Error(`Drive ${disk} is already mounted.`);
                err.statusCode = 409;
                throw err;
            }

            const ext4Node = findExt4TargetNode(targetDev);
            if (!ext4Node || ext4Node.fstype !== 'ext4') {
                const err = new Error(`Drive ${disk} does not contain a valid ext4 filesystem to import.`);
                err.statusCode = 400;
                throw err;
            }

            const partPath = `/dev/${ext4Node.name}`;
            const { stdout: uuidOut } = await runCommand('blkid', ['-s', 'UUID', '-o', 'value', partPath]);
            const uuid = uuidOut.trim().toLowerCase();
            if (!uuid) {
                const err = new Error(`Could not determine filesystem UUID for ${partPath}.`);
                err.statusCode = 400;
                throw err;
            }

            const serialId = buildCompositeSerialId(targetDev.serial, disk);
            const mountPoint = role === 'parity' ? `/mnt/parity_${serialId}` : `/mnt/disk_${serialId}`;

            // Clean up any stale dead mount or old fstab line for this UUID (e.g. after cable swap)
            const previousMount = fstabUuidMap.get(uuid) || null;
            for (const mp of [previousMount, mountPoint]) {
                if (mp && (await isMountPoint(mp))) {
                    await runCommand('umount', ['-l', mp]).catch(() => {});
                }
                if (mp && mp !== mountPoint) {
                    await removeProtectedMountPoint(mp);
                }
            }

            await createProtectedMountPoint(mountPoint);
            await updateFstab({
                removeMountPoints: [...new Set([previousMount, mountPoint].filter(Boolean))],
                addLine: `UUID=${uuid} ${mountPoint} ext4 defaults,nofail 0 2`
            });
            await runCommand('mount', [mountPoint]);
            mountedUuids.add(uuid);

            const meta = await readDiskMeta(mountPoint);
            const resolvedDiskId = snapraidId || (role === 'data' ? meta?.snapraidId : null);
            const resolvedParityLevel = parityLevel || (role === 'parity' ? meta?.parityLevel : null);

            if (role === 'data' && resolvedDiskId) {
                slotHints[resolvedDiskId] = mountPoint;
            }
            if (role === 'parity' && resolvedParityLevel) {
                paritySlotHints[mountPoint] = Number(resolvedParityLevel);
            }

            // Inspect snapraid.content on mounted data drive
            try {
                const contentPath = path.join(mountPoint, 'snapraid.content');
                const handle = await fs.open(contentPath, 'r');
                try {
                    const buf = Buffer.alloc(65536);
                    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
                    const parsed = parseSnapraidContentHeader(buf.subarray(0, bytesRead));
                    if (parsed.valid) {
                        for (const d of parsed.dataDisks) {
                            contentDiskMap.set(d.uuid.toLowerCase(), d.name);
                        }
                    }
                } finally {
                    await handle.close();
                }

                // Restore /var/snapraid.content on fresh OS if absent
                try {
                    await fs.stat('/var/snapraid.content');
                } catch {
                    await fs.copyFile(contentPath, '/var/snapraid.content').catch(() => {});
                }
            } catch { /* no snapraid.content on this disk */ }

            // Ensure disk has an up-to-date metadata marker
            await writeDiskMeta(mountPoint, {
                role,
                ...(resolvedDiskId ? { snapraidId: resolvedDiskId } : {}),
                ...(resolvedParityLevel ? { parityLevel: Number(resolvedParityLevel) } : {}),
                serialId,
                uuid,
                updatedAt: new Date().toISOString()
            }).catch(() => {});

            imported.push({ disk, role, mountPoint, uuid });
        }

        // Apply snapraid.content UUID->slot mapping for any imported data disk without explicit slotHint
        for (const item of imported) {
            if (item.role === 'data' && contentDiskMap.has(item.uuid)) {
                const slot = contentDiskMap.get(item.uuid);
                if (!slotHints[slot]) slotHints[slot] = item.mountPoint;
            }
        }

        // Detect any missing disks from snapraid.content that aren't already in /etc/snapraid.conf (TC-1.3)
        const existingConf = await parseSnapraidConf();
        const existingSlotSet = new Set(existingConf.dataDisks.map((d) => d.name));
        const missingPlaceholders = [];
        for (const [uuid, name] of contentDiskMap.entries()) {
            if (!mountedUuids.has(uuid) && !slotHints[name] && !existingSlotSet.has(name)) {
                missingPlaceholders.push({
                    name,
                    mountPoint: `/mnt/disk_missing_${name}`
                });
            }
        }

        await rebuildMergerFsMount();
        await generateSnapraidConfig({
            slotHints,
            paritySlotHints,
            missingPlaceholders
        });

        return {
            imported,
            missingPlaceholders,
            message: `Successfully imported ${imported.length} existing drive(s) without erasing data.`
        };
    });
}

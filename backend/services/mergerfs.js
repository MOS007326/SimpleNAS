import {
    createProtectedMountPoint,
    isMountHealthy,
    isMountPoint,
    runCommand
} from '../utils/exec.js';
import { getConfiguredFstabDataMounts, updateFstab } from '../utils/fstab.js';
import { loadSettings } from '../utils/settings.js';

const POOL_MOUNT = '/mnt/pool';
const BASE_POLICIES = ['mfs', 'epmfs', 'pfrd'];

/**
 * Parse MergerFS version from `mergerfs -V` output (returns null if vunknown).
 */
export async function getMergerFsVersion() {
    try {
        const { stdout } = await runCommand('mergerfs', ['-V'], { timeout: 3000 });
        const match = stdout.match(/mergerfs v(\d+)\.(\d+)(?:\.(\d+))?/i);
        if (!match) return null;
        return {
            raw: `${match[1]}.${match[2]}.${match[3] || 0}`,
            major: Number(match[1]),
            minor: Number(match[2]),
            patch: Number(match[3] || 0)
        };
    } catch {
        return null;
    }
}

export async function isPoolMounted() {
    return isMountPoint(POOL_MOUNT);
}

/**
 * Compute a safe minfreespace value based on the smallest mounted branch.
 * Uses 4G on production disks (>= 20G), or 256M on small VM test disks.
 */
export async function computeMinFreeSpace(dataMounts) {
    if (!dataMounts || dataMounts.length === 0) return '256M';
    try {
        const { stdout } = await runCommand('df', ['-B1', '--output=size', ...dataMounts]);
        const sizes = stdout
            .split('\n')
            .slice(1)
            .map((s) => Number(s.trim()))
            .filter((n) => Number.isFinite(n) && n > 0);
        if (sizes.length === 0) return '256M';
        const smallest = Math.min(...sizes);
        return smallest < 20 * 1024 * 1024 * 1024 ? '256M' : '4G';
    } catch {
        return '256M';
    }
}

/**
 * Build modern MergerFS mount options (dropping deprecated defaults, allow_other, use_ino).
 */
export function buildMergerFsOptions({
    createPolicy = 'mfs',
    passthroughIo = false,
    minFreeSpace = '256M',
    supportsPassthrough = false,
    branchMounts = []
} = {}) {
    const opts = [
        'cache.files=off',
        'dropcacheonclose=false',
        'func.getattr=newest',
        `category.create=${createPolicy}`,
        `minfreespace=${minFreeSpace}`,
        'fsname=SimpleNAS_Pool',
        'nofail'
    ];

    if (passthroughIo && supportsPassthrough) {
        // passthrough.io=rw is incompatible with moveonenospc
        opts.push('passthrough.io=rw');
    } else {
        opts.push('moveonenospc=true');
    }

    for (const mp of branchMounts) {
        opts.push(`x-systemd.requires-mounts-for=${mp}`);
    }

    return opts.join(',');
}

/**
 * Return MergerFS capabilities and active policy settings.
 */
export async function getMergerFsCapabilities() {
    const version = await getMergerFsVersion();
    const settings = await loadSettings();
    const supportsLup = Boolean(version && (version.major > 2 || (version.major === 2 && version.minor >= 42)));
    const supportsPassthrough = Boolean(version && (version.major > 2 || (version.major === 2 && version.minor >= 41)));

    return {
        version: version ? version.raw : 'distro-2.40+',
        mounted: await isPoolMounted(),
        availablePolicies: supportsLup ? [...BASE_POLICIES, 'lup'] : BASE_POLICIES,
        supportsPassthrough,
        settings: settings.mergerfs
    };
}

/**
 * Flush MergerFS directory/entry cache cleanly without disconnecting SMB clients.
 */
export async function remountPool() {
    if (await isPoolMounted()) {
        try {
            await runCommand('systemctl', ['restart', 'mnt-pool.mount']);
        } catch {
            await rebuildMergerFsMount({ forceRemount: true });
        }
    }
}

/**
 * Rebuild /etc/fstab pool entry from verified hardware mountpoints and mount /mnt/pool.
 * If forceRemount is false and the pool is already mounted, attempts live runtime branch sync
 * via .mergerfs xattr (`setfattr`) so active Samba transfers aren't interrupted.
 */
export async function rebuildMergerFsMount({ forceRemount = false } = {}) {
    try {
        const potentialMounts = await getConfiguredFstabDataMounts();

        const dataMounts = [];
        for (const mp of potentialMounts) {
            if (await isMountHealthy(mp)) {
                dataMounts.push(mp);
            } else {
                if (!(await isMountPoint(mp))) {
                    await createProtectedMountPoint(mp).catch(() => {});
                }
                console.warn(`⚠️ Safety Warning: ${mp} is in fstab but NOT healthy/mounted. Excluding from pool to prevent Ghost Drive!`);
            }
        }

        if (dataMounts.length === 0) {
            await updateFstab({ removeMountPoints: [POOL_MOUNT] });
            await runCommand('systemctl', ['daemon-reload']).catch(() => {});
            if (await isPoolMounted()) {
                try {
                    await runCommand('systemctl', ['stop', 'mnt-pool.mount']);
                } catch {
                    try {
                        await runCommand('umount', [POOL_MOUNT]);
                    } catch {
                        await runCommand('umount', ['-l', POOL_MOUNT]);
                    }
                }
            }
            console.log('No data drives found — pool not mounted.');
            return;
        }

        const settings = await loadSettings();
        const caps = await getMergerFsCapabilities();
        const minFreeSpace = await computeMinFreeSpace(dataMounts);
        const options = buildMergerFsOptions({
            createPolicy: caps.availablePolicies.includes(settings.mergerfs.createPolicy)
                ? settings.mergerfs.createPolicy
                : 'mfs',
            passthroughIo: settings.mergerfs.passthroughIo,
            minFreeSpace,
            supportsPassthrough: caps.supportsPassthrough,
            branchMounts: dataMounts
        });

        const branches = dataMounts.join(':');
        const entry = `${branches} ${POOL_MOUNT} fuse.mergerfs ${options} 0 0`;

        const alreadyMounted = await isPoolMounted();
        if (alreadyMounted && !forceRemount) {
            await updateFstab({ removeMountPoints: [POOL_MOUNT], addLine: entry });
            await runCommand('systemctl', ['daemon-reload']).catch(() => {});
            // Try non-disruptive live branch update via .mergerfs xattr
            try {
                await runCommand('setfattr', ['-n', 'user.mergerfs.branches', '-v', branches, `${POOL_MOUNT}/.mergerfs`]);
                console.log(`MergerFS branches updated live via xattr: ${branches}`);
                return;
            } catch {
                // Fall back to clean unmount + remount if setfattr isn't installed or fails
            }
        }

        if (alreadyMounted) {
            try {
                await runCommand('systemctl', ['stop', 'mnt-pool.mount']);
            } catch {
                try {
                    await runCommand('umount', [POOL_MOUNT]);
                } catch {
                    await runCommand('umount', ['-l', POOL_MOUNT]);
                }
            }
        }

        // Protect mountpoint BEFORE updating fstab / daemon-reload so systemd cannot race-mount /mnt/pool first
        await createProtectedMountPoint(POOL_MOUNT);
        await updateFstab({ removeMountPoints: [POOL_MOUNT], addLine: entry });
        await runCommand('systemctl', ['daemon-reload']).catch(() => {});

        // Prefer systemd mnt-pool.mount so mergerfs runs in its own cgroup and survives `systemctl restart simplenas`
        try {
            await runCommand('systemctl', ['restart', 'mnt-pool.mount']);
        } catch {
            await runCommand('mount', [POOL_MOUNT]);
        }
        console.log(`MergerFS pool mounted with branches: ${branches}`);
    } catch (err) {
        console.error('Failed to rebuild MergerFS mount:', err.message);
        throw err;
    }
}

let reconcilingPool = false;

/**
 * Ensure MergerFS live branches match currently healthy fstab data mounts
 * (e.g. self-healing after a loose-cable drive auto-remounts or hot-unplugs).
 */
export async function reconcileMergerFsBranches() {
    if (reconcilingPool) return;
    reconcilingPool = true;
    try {
        const potentialMounts = await getConfiguredFstabDataMounts();
        const healthyMounts = [];
        for (const mp of potentialMounts) {
            if (await isMountHealthy(mp)) healthyMounts.push(mp);
        }

        const mounted = await isPoolMounted();
        if (healthyMounts.length === 0) {
            if (mounted) await rebuildMergerFsMount();
            return;
        }
        if (!mounted) {
            await rebuildMergerFsMount();
            return;
        }

        try {
            const { stdout } = await runCommand('getfattr', ['--only-values', '-n', 'user.mergerfs.branches', `${POOL_MOUNT}/.mergerfs`], { timeout: 2000 });
            const liveBranches = stdout
                .trim()
                .split(':')
                .map((b) => b.replace(/=(RW|RO|NC)$/i, ''))
                .filter(Boolean)
                .sort();
            const expected = [...healthyMounts].sort();
            if (liveBranches.length !== expected.length || liveBranches.some((b, i) => b !== expected[i])) {
                await rebuildMergerFsMount();
            }
        } catch {
            // getfattr unavailable or pool unresponsive
        }
    } finally {
        reconcilingPool = false;
    }
}

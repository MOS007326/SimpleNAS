import { execFile, spawn } from 'child_process';
import fs from 'fs/promises';
import path from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

/**
 * Safely execute a command without invoking a shell.
 * @param {string} command
 * @param {string[]} args
 * @param {object} [options]
 * @returns {Promise<{stdout: string, stderr: string}>}
 */
export async function runCommand(command, args = [], options = {}) {
    return execFileAsync(command, args, {
        maxBuffer: 10 * 1024 * 1024,
        ...options
    });
}

/**
 * Spawn a command without a shell and write string input to its stdin.
 * Used for passing passwords safely (e.g. smbpasswd) without shell interpolation.
 * @param {string} command
 * @param {string[]} args
 * @param {string} stdinText
 * @returns {Promise<{stdout: string, stderr: string, code: number}>}
 */
export function spawnWithStdin(command, args = [], stdinText = '') {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';

        child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
        child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });

        child.on('error', (err) => reject(err));
        child.on('close', (code) => {
            if (code === 0) {
                resolve({ stdout, stderr, code });
            } else {
                const err = new Error(stderr.trim() || `${command} exited with code ${code}`);
                err.code = code;
                err.stdout = stdout;
                err.stderr = stderr;
                reject(err);
            }
        });

        if (stdinText) {
            child.stdin.write(stdinText);
        }
        child.stdin.end();
    });
}

let activeStorageOp = null;

/**
 * Serialize destructive storage / array operations so two requests cannot
 * mutate fstab, partitions, MergerFS, or SnapRAID simultaneously.
 * @template T
 * @param {string} operationName
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withStorageLock(operationName, fn) {
    if (activeStorageOp) {
        const err = new Error(`Another storage operation (${activeStorageOp}) is already in progress. Please wait.`);
        err.statusCode = 409;
        throw err;
    }
    activeStorageOp = operationName;
    try {
        return await fn();
    } finally {
        activeStorageOp = null;
    }
}

export function getActiveStorageOperation() {
    return activeStorageOp;
}

/**
 * Return true if a `pgrep -a` command line represents a mutating/long-running
 * SnapRAID job (ignoring read-only telemetry like diff, status, smart, probe).
 * @param {string} cmdLine
 * @returns {boolean}
 */
export function isMutatingSnapraidCmdLine(cmdLine = '') {
    if (!cmdLine.trim()) return false;
    const isReadOnly = /\b(diff|status|smart|probe|--version|-V)\b/.test(cmdLine);
    return !isReadOnly;
}

/**
 * Check whether any mutating/long-running `snapraid` process is currently running.
 * @returns {Promise<boolean>}
 */
export async function isSnapraidProcessRunning() {
    try {
        const { stdout } = await runCommand('pgrep', ['-a', '-x', 'snapraid']);
        return stdout
            .split('\n')
            .map((l) => l.trim())
            .filter(Boolean)
            .some(isMutatingSnapraidCmdLine);
    } catch {
        return false;
    }
}

/**
 * Check whether `mountPoint` is an active mountpoint.
 * @param {string} mountPoint
 * @returns {Promise<boolean>}
 */
export async function isMountPoint(mountPoint) {
    try {
        await runCommand('mountpoint', ['-q', mountPoint]);
        return true;
    } catch {
        return false;
    }
}

/**
 * Verify a mountpoint is actively mounted, its backing block device still exists
 * (catches live hot-unplugs before reboot), and its directory is readable without I/O errors.
 * @param {string} mountPoint
 * @returns {Promise<boolean>}
 */
export async function isMountHealthy(mountPoint) {
    if (!(await isMountPoint(mountPoint))) {
        return false;
    }
    try {
        const { stdout } = await runCommand('findmnt', ['-rn', '-M', mountPoint, '-o', 'SOURCE'], { timeout: 3000 });
        const source = stdout.trim();
        if (!source) return false;

        if (source.startsWith('/dev/')) {
            const devName = path.basename(source);
            await fs.stat(source);
            await fs.stat(`/sys/class/block/${devName}`);
        }

        await fs.readdir(mountPoint);
        return true;
    } catch {
        return false;
    }
}

/**
 * Create an empty mountpoint protected against Ghost Drive writes (even by `root`/Samba)
 * using chmod 000 + `chattr +i` ONLY when nothing is mounted there.
 * @param {string} mountPoint
 */
export async function createProtectedMountPoint(mountPoint) {
    if (await isMountPoint(mountPoint)) {
        return;
    }
    await runCommand('chattr', ['-i', mountPoint]).catch(() => {});
    await fs.mkdir(mountPoint, { recursive: true });
    await fs.chmod(mountPoint, 0o000);
    await runCommand('chattr', ['+i', mountPoint]).catch(() => {});
}

/**
 * Remove an unmounted, empty protected mountpoint directory cleanly.
 * @param {string} mountPoint
 */
export async function removeProtectedMountPoint(mountPoint) {
    if (await isMountPoint(mountPoint)) {
        return;
    }
    await runCommand('chattr', ['-i', mountPoint]).catch(() => {});
    await fs.rmdir(mountPoint).catch(() => {});
}

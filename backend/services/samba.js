import fs from 'fs/promises';
import os from 'os';
import { runCommand, spawnWithStdin } from '../utils/exec.js';
import { isValidShareName } from '../utils/validation.js';
import { isPoolMounted, rebuildMergerFsMount } from './mergerfs.js';

const SMB_CONF_PATH = '/etc/samba/smb.conf';

export async function getShareStatus() {
    let conf = '';
    try {
        conf = await fs.readFile(SMB_CONF_PATH, 'utf8');
    } catch {
        return { shares: [], managedShare: { name: 'SimpleNAS_Pool', path: '/mnt/pool', enabled: false, mode: 'disabled' }, wsddActive: false };
    }

    const shares = [];
    let currentShare = null;

    for (const rawLine of conf.split('\n')) {
        const line = rawLine.trim();
        const sectionMatch = line.match(/^\[(.*)\]$/);
        if (sectionMatch) {
            if (currentShare) shares.push(currentShare);
            currentShare = { name: sectionMatch[1], enabled: true, path: '', guestOk: false };
        } else if (currentShare && line.startsWith('path =')) {
            currentShare.path = line.split('=')[1].trim();
        } else if (currentShare && line.startsWith('guest ok =')) {
            currentShare.guestOk = line.split('=')[1].trim().toLowerCase() === 'yes';
        }
    }
    if (currentShare) shares.push(currentShare);

    const found = shares.find((s) => s.path === '/mnt/pool');
    const managedShare = found
        ? { ...found, mode: found.guestOk ? 'public' : 'private' }
        : { name: 'SimpleNAS_Pool', path: '/mnt/pool', enabled: false, mode: 'disabled' };

    let wsddActive = false;
    for (const unit of ['wsdd-server', 'wsdd']) {
        try {
            const { stdout } = await runCommand('systemctl', ['is-active', unit]);
            if (stdout.trim() === 'active') {
                wsddActive = true;
                break;
            }
        } catch {
            // Try next unit name
        }
    }

    return { shares, managedShare, wsddActive };
}

export function buildSambaConfig({ hostname, shareName, isPublic }) {
    const netbios = hostname.toUpperCase().replace(/[^A-Z0-9-]/g, '').substring(0, 15) || 'SIMPLENAS';
    const baseConfig = `[global]
   workgroup = WORKGROUP
   netbios name = ${netbios}
   server string = ${hostname} SimpleNAS
   server role = standalone server
   map to guest = bad user
   log file = /var/log/samba/log.%m
   max log size = 1000
   logging = file
   panic action = /usr/share/samba/panic-action %d
   obey pam restrictions = yes
   unix password sync = yes
   passwd program = /usr/bin/passwd %u
   passwd chat = *Enter\\snew\\s*\\spassword:* %n\\n *Retype\\snew\\s*\\spassword:* %n\\n *password\\supdated\\ssuccessfully* .
   pam password change = yes
   usershare allow guests = yes
`;

    let shareConfig = `
[${shareName}]
   path = /mnt/pool
   browseable = yes
   read only = no
   create mask = 0775
   directory mask = 0775
   force user = root
   veto files = /snapraid.content/snapraid.content.lock/.snapraid.content*/.simplenas-meta.json/lost+found/
   delete veto files = no
`;

    if (isPublic) {
        shareConfig += `   guest ok = yes\n`;
    } else {
        shareConfig += `   guest ok = no\n   valid users = simplenas\n`;
    }

    return baseConfig + shareConfig;
}

export async function applySambaConfig(shareName, isPublic, password = null) {
    if (!isValidShareName(shareName)) {
        const err = new Error('Invalid share name. Use 1-32 letters, numbers, underscores, or hyphens.');
        err.statusCode = 400;
        throw err;
    }

    if (!isPublic && password) {
        try {
            await runCommand('id', ['-u', 'simplenas']);
        } catch {
            await runCommand('useradd', ['-M', '-s', '/usr/sbin/nologin', 'simplenas']);
        }
        // Pass password via stdin — zero shell interpolation (fixes SEC-1)
        await spawnWithStdin('smbpasswd', ['-s', '-a', 'simplenas'], `${password}\n${password}\n`);
    }

    const configText = buildSambaConfig({
        hostname: os.hostname(),
        shareName,
        isPublic
    });

    // Validate generated Samba config before replacing live smb.conf
    const tmpPath = '/etc/samba/.smb.conf.simplenas.tmp';
    await fs.writeFile(tmpPath, configText, { mode: 0o644 });
    try {
        await runCommand('testparm', ['-s', tmpPath]);
    } catch (err) {
        await fs.unlink(tmpPath).catch(() => {});
        throw new Error(`Invalid Samba configuration: ${err.message}`);
    }
    await fs.rename(tmpPath, SMB_CONF_PATH);

    await runCommand('systemctl', ['restart', 'smbd', 'nmbd']);
    for (const unit of ['wsdd-server', 'wsdd']) {
        try {
            await runCommand('systemctl', ['restart', unit]);
            break;
        } catch {
            // Unit may not exist on this distro
        }
    }

    // Only mount pool if not already mounted — never disrupt active clients
    if (!(await isPoolMounted())) {
        await rebuildMergerFsMount();
    }
}

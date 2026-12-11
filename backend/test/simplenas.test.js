import test from 'node:test';
import assert from 'node:assert/strict';

import {
    buildCompositeSerialId,
    collectFstypes,
    collectMountpoints,
    collectUuids,
    DISK_META_FILENAME,
    getPartitionPath,
    isOsDisk,
    isValidDiskName,
    isValidShareName,
    isValidSnapraidDiskId,
    parseCronTime,
    parseSnapraidContentHeader
} from '../utils/validation.js';
import { buildMergerFsOptions } from '../services/mergerfs.js';
import {
    buildSnapraidConfig,
    parseSnapraidDiffOutput,
    parseSnapraidJobOutput,
    parseSnapraidVersionString,
    removeDisksFromSnapraidConfig,
    rewriteSnapraidDiskMount,
    sortDiskKeysNumerically
} from '../services/snapraid.js';
import { buildSambaConfig } from '../services/samba.js';
import { isMutatingSnapraidCmdLine } from '../utils/exec.js';

test('isOsDisk detects nested LVM root mount on Ubuntu Server (Proxmox VM regression)', () => {
    const vmSda = {
        name: 'sda',
        mountpoints: [],
        children: [
            { name: 'sda1', mountpoints: [] },
            { name: 'sda2', mountpoints: ['/boot'] },
            {
                name: 'sda3',
                mountpoints: [],
                children: [
                    { name: 'ubuntu--vg-ubuntu--lv', mountpoints: ['/'] }
                ]
            }
        ]
    };
    const vmSdb = { name: 'sdb', mountpoints: [], children: [] };
    const poolDisk = {
        name: 'sdc',
        mountpoints: [],
        children: [{ name: 'sdc1', mountpoints: ['/mnt/disk_drivescsi2_sdc'] }]
    };

    assert.equal(isOsDisk(vmSda), true);
    assert.equal(isOsDisk(vmSdb), false);
    assert.equal(isOsDisk(poolDisk), false);
    assert.deepEqual(collectMountpoints(vmSda), ['/boot', '/']);
});

test('getPartitionPath handles SATA/VirtIO vs NVMe/MMC drives', () => {
    assert.equal(getPartitionPath('sdb'), '/dev/sdb1');
    assert.equal(getPartitionPath('vda'), '/dev/vda1');
    assert.equal(getPartitionPath('nvme0n1'), '/dev/nvme0n1p1');
    assert.equal(getPartitionPath('mmcblk0'), '/dev/mmcblk0p1');
});

test('validators block shell injection and malformed inputs', () => {
    assert.equal(isValidDiskName('sdb'), true);
    assert.equal(isValidDiskName('nvme0n1'), true);
    assert.equal(isValidDiskName('sdb; rm -rf /'), false);
    assert.equal(isValidDiskName('../sda'), false);

    assert.equal(isValidSnapraidDiskId('d1'), true);
    assert.equal(isValidSnapraidDiskId('d12'), true);
    assert.equal(isValidSnapraidDiskId('d0'), false);
    assert.equal(isValidSnapraidDiskId('d1; id'), false);

    assert.equal(isValidShareName('SimpleNAS_Pool'), true);
    assert.equal(isValidShareName('global'), false);
    assert.equal(isValidShareName('Pool]\nroot preexec = id'), false);

    assert.deepEqual(parseCronTime('02:30'), { hour: 2, minute: 30 });
    assert.equal(parseCronTime('25:00'), null);
    assert.equal(parseCronTime('bad'), null);
});

test('buildCompositeSerialId sanitizes serials and appends device name', () => {
    assert.equal(buildCompositeSerialId('drive-scsi1', 'sdb'), 'drivescsi1_sdb');
    assert.equal(buildCompositeSerialId('', 'sdc'), 'sdc');
});

test('buildMergerFsOptions drops deprecated flags and handles passthrough vs moveonenospc', () => {
    const standard = buildMergerFsOptions({
        createPolicy: 'mfs',
        passthroughIo: false,
        minFreeSpace: '256M',
        supportsPassthrough: true
    });
    assert.ok(!standard.includes('defaults'));
    assert.ok(!standard.includes('allow_other'));
    assert.ok(!standard.includes('use_ino'));
    assert.ok(standard.includes('cache.files=off'));
    assert.ok(standard.includes('func.getattr=newest'));
    assert.ok(standard.includes('moveonenospc=true'));

    const passthrough = buildMergerFsOptions({
        createPolicy: 'lup',
        passthroughIo: true,
        minFreeSpace: '4G',
        supportsPassthrough: true
    });
    assert.ok(passthrough.includes('passthrough.io=rw'));
    assert.ok(!passthrough.includes('moveonenospc=true'));
});

test('SnapRAID config sorts numerically, clears removed parity, gates temp_limit by version, and rewrites both disk and content on fix', () => {
    assert.deepEqual(sortDiskKeysNumerically(['d10', 'd2', 'd1']), ['d1', 'd2', 'd10']);

    assert.equal(parseSnapraidVersionString('snapraid vnone by Andrea Mazzoleni'), null);
    assert.deepEqual(parseSnapraidVersionString('12.4-1'), { raw: '12.4', major: 12, minor: 4, patch: 0 });
    assert.deepEqual(parseSnapraidVersionString('snapraid v13.1 by Andrea Mazzoleni'), {
        raw: '13.1',
        major: 13,
        minor: 1,
        patch: 0
    });

    const confV12 = buildSnapraidConfig({
        existingConfig: 'parity /mnt/parity_old/snapraid.parity\ndisk d1 /mnt/disk_a\n',
        activeDataMounts: ['/mnt/disk_a', '/mnt/disk_b'],
        activeParityMounts: [],
        settings: { autosaveGb: 250, tempLimitC: 50, tempSleepMin: 5 },
        supportsTempLimit: false
    });
    assert.ok(!confV12.includes('parity /mnt/parity_old'));
    assert.ok(confV12.includes('disk d1 /mnt/disk_a'));
    assert.ok(confV12.includes('disk d2 /mnt/disk_b'));
    assert.ok(!confV12.includes('temp_limit'));
    assert.ok(!confV12.includes('temp_sleep'));
    assert.ok(confV12.includes('autosave 250'));

    const conf = buildSnapraidConfig({
        existingConfig: 'parity /mnt/parity_old/snapraid.parity\ndisk d1 /mnt/disk_a\n',
        activeDataMounts: ['/mnt/disk_a', '/mnt/disk_b'],
        activeParityMounts: [],
        settings: { autosaveGb: 250, tempLimitC: 50, tempSleepMin: 5 },
        supportsTempLimit: true
    });
    assert.ok(conf.includes('temp_limit 50'));
    assert.ok(conf.includes('temp_sleep 5'));
    assert.ok(conf.includes('autosave 250'));

    const rewritten = rewriteSnapraidDiskMount(conf, 'd2', '/mnt/disk_new_sde');
    assert.equal(rewritten.oldMountPoint, '/mnt/disk_b');
    assert.ok(rewritten.configText.includes('disk d2 /mnt/disk_new_sde'));
    assert.ok(rewritten.configText.includes('content /mnt/disk_new_sde/snapraid.content'));
    assert.ok(!rewritten.configText.includes('/mnt/disk_b'));
});

test('parseSnapraidDiffOutput extracts counts cleanly', () => {
    const sample = `
      12 added
       3 removed
       1 updated
       2 moved
       0 copied
       0 restored
       4 relocated
`;
    assert.deepEqual(parseSnapraidDiffOutput(sample), {
        added: 12,
        removed: 3,
        updated: 1,
        moved: 2,
        copied: 0,
        restored: 0,
        relocated: 4
    });
});

test('buildSambaConfig includes veto files for snapraid lock and disk meta', () => {
    const smb = buildSambaConfig({ hostname: 'nas-box', shareName: 'Media', isPublic: false });
    assert.ok(smb.includes('[Media]'));
    assert.ok(smb.includes('snapraid.content.lock'));
    assert.ok(smb.includes(DISK_META_FILENAME));
    assert.ok(smb.includes('valid users = simplenas'));
});

test('buildSnapraidConfig preserves dual-parity slot levels and applies transplant slot hints', () => {
    const existingDual = [
        'parity /mnt/parity_p1/snapraid.parity',
        '2-parity /mnt/parity_p2/snapraid.parity',
        'disk d1 /mnt/disk_a',
        'disk d2 /mnt/disk_b'
    ].join('\n');

    // Removing primary parity must keep 2-parity at 2-parity (never shift to parity!)
    const afterRemoveP1 = buildSnapraidConfig({
        existingConfig: existingDual,
        activeDataMounts: ['/mnt/disk_a', '/mnt/disk_b'],
        activeParityMounts: ['/mnt/parity_p2']
    });
    assert.ok(!/^parity\s+\/mnt\/parity_p2\/snapraid\.parity$/m.test(afterRemoveP1));
    assert.ok(/^2-parity\s+\/mnt\/parity_p2\/snapraid\.parity$/m.test(afterRemoveP1));

    // Fresh transplant with slotHints + missing placeholder preserves exact d1/d2 mapping
    const transplanted = buildSnapraidConfig({
        existingConfig: '',
        activeDataMounts: ['/mnt/disk_reordered_sdb'],
        activeParityMounts: ['/mnt/parity_reordered_sdd'],
        slotHints: { d2: '/mnt/disk_reordered_sdb' },
        missingPlaceholders: [{ name: 'd1', mountPoint: '/mnt/disk_missing_d1' }]
    });
    assert.ok(transplanted.includes('disk d1 /mnt/disk_missing_d1'));
    assert.ok(transplanted.includes('disk d2 /mnt/disk_reordered_sdb'));
    assert.ok(transplanted.includes(`exclude ${DISK_META_FILENAME}`));
});

test('removeDisksFromSnapraidConfig drops retired data disk and its content line', () => {
    const conf = [
        'parity /mnt/parity_p1/snapraid.parity',
        'content /var/snapraid.content',
        'content /mnt/disk_a/snapraid.content',
        'content /mnt/disk_b/snapraid.content',
        'disk d1 /mnt/disk_a',
        'disk d2 /mnt/disk_b'
    ].join('\n');
    const res = removeDisksFromSnapraidConfig(conf, ['d2']);
    assert.deepEqual(res.removedMounts, ['/mnt/disk_b']);
    assert.ok(res.configText.includes('disk d1 /mnt/disk_a'));
    assert.ok(!res.configText.includes('disk d2'));
    assert.ok(!res.configText.includes('/mnt/disk_b/snapraid.content'));
});

test('parseSnapraidJobOutput detects unrecoverable files and integrity errors', () => {
    const partial = [
        'unrecoverable folder/lost.bin',
        'unrecoverable folder/other.bin',
        '2 unrecoverable errors',
        'DANGER! Some files cannot be recovered!'
    ].join('\n');
    const parsed = parseSnapraidJobOutput(partial, 'fix');
    assert.equal(parsed.unrecoverableCount, 2);
    assert.equal(parsed.hasIntegrityErrors, true);

    const recoveredFix = [
        '119 errors',
        '119 recovered errors',
        '0 unrecoverable errors',
        'Everything OK'
    ].join('\n');
    const cleanFix = parseSnapraidJobOutput(recoveredFix, 'fix');
    assert.equal(cleanFix.unrecoverableCount, 0);
    assert.equal(cleanFix.hasIntegrityErrors, false);

    const clean = '100% completed, 0 errors\nEverything OK\n';
    const ok = parseSnapraidJobOutput(clean, 'check');
    assert.equal(ok.unrecoverableCount, 0);
    assert.equal(ok.errorCount, 0);
    assert.equal(ok.hasIntegrityErrors, false);
});

test('parseSnapraidContentHeader extracts SNAPCNT2 disk and parity UUIDs', () => {
    const buf = Buffer.from(
        'SNAPCNT2\n\x03\x00\x00' +
            'M\x82d1\x81\x66\x1a\xa4' + '11111111-2222-3333-4444-555555555555' +
            'M\x82d2\x81\x66\x1a\xa4' + 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' +
            'P\x80\x66\x1a\xa4' + '99999999-8888-7777-6666-555555555555',
        'latin1'
    );
    const parsed = parseSnapraidContentHeader(buf);
    assert.equal(parsed.valid, true);
    assert.deepEqual(parsed.dataDisks, [
        { name: 'd1', uuid: '11111111-2222-3333-4444-555555555555' },
        { name: 'd2', uuid: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' }
    ]);
    assert.deepEqual(parsed.parityUuids, [
        { level: 1, uuid: '99999999-8888-7777-6666-555555555555' }
    ]);
});

test('collectFstypes, collectUuids, and buildMergerFsOptions systemd dependencies', () => {
    const dev = {
        name: 'sdb',
        fstype: null,
        uuid: null,
        children: [{ name: 'sdb1', fstype: 'ext4', uuid: 'abc-123' }]
    };
    assert.deepEqual(collectFstypes(dev), ['ext4']);
    assert.deepEqual(collectUuids(dev), ['abc-123']);

    const opts = buildMergerFsOptions({ branchMounts: ['/mnt/disk_a', '/mnt/disk_b'] });
    assert.ok(opts.includes('x-systemd.requires-mounts-for=/mnt/disk_a'));
    assert.ok(opts.includes('x-systemd.requires-mounts-for=/mnt/disk_b'));
});

test('isMutatingSnapraidCmdLine ignores read-only telemetry commands', () => {
    assert.equal(isMutatingSnapraidCmdLine('1234 snapraid status'), false);
    assert.equal(isMutatingSnapraidCmdLine('1234 snapraid smart'), false);
    assert.equal(isMutatingSnapraidCmdLine('1234 snapraid diff'), false);
    assert.equal(isMutatingSnapraidCmdLine('1234 snapraid probe'), false);
    assert.equal(isMutatingSnapraidCmdLine('1234 snapraid sync'), true);
    assert.equal(isMutatingSnapraidCmdLine('1234 snapraid fix -d d2 --force-uuid'), true);
    assert.equal(isMutatingSnapraidCmdLine('1234 snapraid scrub -p 8 -o 10'), true);
});

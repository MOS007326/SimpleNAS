import { useState } from 'react';
import { formatBytes } from '../utils/format';

const POLICY_LABELS = {
  mfs: 'Most Free Space (mfs) — Balanced',
  epmfs: 'Keep Folders Together (epmfs)',
  pfrd: 'Proportional Random (pfrd)',
  lup: 'Least Used % (lup — MergerFS 2.42+)'
};

export default function StorageTab({
  disks,
  loading,
  missingDisks,
  isRecoverable,
  mountedParityCount,
  hasParity,
  parityInitialized,
  integrityError,
  snapraidStatus,
  snapraidSummary,
  probeMap,
  cronEnabled,
  cronTime,
  setCronTime,
  mergerfsCaps,
  snapraidCaps,
  snapraidSettings,
  adoptScan,
  onCloseAdoptModal,
  onScanImport,
  onImportDisks,
  onRetireMissing,
  onRescan,
  onFormatData,
  onFormatParity,
  onRemoveDisk,
  onSync,
  onScrub,
  onCheck,
  onCheckDiff,
  onUndelete,
  onToggleCron,
  onRecover,
  onUpdateMergerfsSettings,
  onUpdateSnapraidSettings
}) {
  const [recoveryModalOpen, setRecoveryModalOpen] = useState(false);
  const [selectedMissingDisk, setSelectedMissingDisk] = useState('');
  const [selectedReplacementDisk, setSelectedReplacementDisk] = useState('');

  const [policyDraft, setPolicyDraft] = useState(mergerfsCaps?.settings?.createPolicy || 'mfs');
  const [passthroughDraft, setPassthroughDraft] = useState(Boolean(mergerfsCaps?.settings?.passthroughIo));
  const [tempLimitDraft, setTempLimitDraft] = useState(snapraidSettings?.tempLimitC ?? 50);
  const [autosaveDraft, setAutosaveDraft] = useState(snapraidSettings?.autosaveGb ?? 250);

  const smartProbByDev = new Map((snapraidSummary?.smart || []).map((s) => [s.device, s.failProb]));
  const diff = snapraidStatus?.diff?.summary;
  const adoptableAvailable = disks.filter((d) => !d.isOS && !d.isMounted && d.hasExistingFilesystem);
  const lastJob = !snapraidStatus.running ? snapraidStatus.lastJob : null;
  const hasJobError = Boolean(lastJob && (lastJob.exitCode !== 0 || lastJob.unrecoverableCount > 0));
  const canRebuild = Boolean(isRecoverable && parityInitialized && hasParity);

  return (
    <div className="space-y-6 animate-in fade-in slide-in-from-bottom-4 duration-500">
      <div className="flex justify-between items-end">
        <div>
          <h2 className="text-2xl font-bold tracking-tight">Storage Manager</h2>
          <p className="text-slate-400 mt-1">Format drives, add them to the pool, and configure parity.</p>
        </div>
        <button
          onClick={onRescan}
          className="px-4 py-2 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded-lg text-sm font-medium transition-colors flex items-center gap-2"
        >
          {loading ? 'Scanning...' : 'Rescan Drives'}
        </button>
      </div>

      {snapraidStatus.running && (
        <div className="bg-indigo-500/10 border border-indigo-500/20 rounded-xl p-4 flex items-center justify-between shadow-lg shadow-indigo-500/5">
          <div className="flex items-center gap-4">
            <div className="w-2 h-2 bg-indigo-400 rounded-full animate-pulse" />
            <div>
              <div className="text-indigo-400 font-bold text-sm">
                System Task in Progress ({snapraidStatus.jobType || 'snapraid'})
              </div>
              <div className="text-slate-400 text-xs">SnapRAID is currently running...</div>
            </div>
          </div>
          <div className="flex flex-col items-end gap-1">
            <div className="text-indigo-400 font-mono text-sm">{snapraidStatus.progress}%</div>
            <div className="w-48 h-1.5 bg-slate-700 rounded-full overflow-hidden">
              <div
                className="h-full bg-indigo-500 transition-all duration-500"
                style={{ width: `${snapraidStatus.progress}%` }}
              />
            </div>
          </div>
        </div>
      )}

      {!hasParity && (
        <div className="bg-orange-500/10 border border-orange-500/50 rounded-xl p-6 flex items-center justify-between">
          <div>
            <h3 className="text-lg font-bold text-orange-400 flex items-center gap-2">
              <span className="text-xl">🛡️</span>
              No Parity Protection!
            </h3>
            <p className="text-sm text-orange-300/80 mt-1">
              Your data pool has NO parity drive. If any drive fails, your data cannot be recovered. Please select an available drive below and click &quot;Set as Parity&quot;.
            </p>
          </div>
        </div>
      )}

      {adoptableAvailable.length > 0 && (
        <div className="bg-indigo-500/10 border border-indigo-500/40 rounded-xl p-6 flex flex-wrap items-center justify-between gap-4">
          <div>
            <h3 className="text-lg font-bold text-indigo-300 flex items-center gap-2">
              <span className="text-xl">💾</span>
              Existing Formatted Drive(s) Detected ({adoptableAvailable.length})
            </h3>
            <p className="text-sm text-indigo-200/80 mt-1">
              Unmounted drive(s) with existing filesystems were detected ({adoptableAvailable.map((d) => d.name).join(', ')}). Import them without formatting to preserve existing data and SnapRAID array slots.
            </p>
          </div>
          <button
            onClick={onScanImport}
            className="px-5 py-2.5 bg-indigo-500 hover:bg-indigo-600 text-white rounded-lg text-sm font-bold shadow-lg shadow-indigo-500/20 transition-colors shrink-0"
          >
            Scan &amp; Import Drives
          </button>
        </div>
      )}

      {missingDisks.length > 0 && (
        <div className="bg-rose-500/10 border border-rose-500/50 rounded-xl p-6 flex flex-wrap items-center justify-between gap-4">
          <div>
            <h3 className="text-lg font-bold text-rose-400 flex items-center gap-2">
              <span className="relative flex h-3 w-3">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-rose-400 opacity-75" />
                <span className="relative inline-flex rounded-full h-3 w-3 bg-rose-500" />
              </span>
              {canRebuild ? 'Critical Array Degradation Detected!' : 'CRITICAL: Unrecoverable Array Degradation!'}
            </h3>
            <p className="text-sm text-rose-300/80 mt-1">
              {missingDisks.length} drive(s) missing: {missingDisks.map((d) => `${d.name} (${d.mountPoint})`).join(', ')}.{' '}
              {!parityInitialized
                ? 'Parity has never been synced — missing drive(s) cannot be reconstructed.'
                : !isRecoverable
                  ? `Only ${mountedParityCount} active parity drive(s) available.`
                  : 'Use Recover Data to rebuild onto a replacement drive.'}
            </p>
          </div>
          <div className="flex flex-wrap gap-2 shrink-0">
            <button
              onClick={() => onRetireMissing(missingDisks.map((d) => d.name))}
              className="px-4 py-2.5 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-600 rounded-lg text-sm font-medium transition-colors"
            >
              Retire Missing
            </button>
            <button
              onClick={() => setRecoveryModalOpen(true)}
              className="px-6 py-2.5 bg-rose-500 hover:bg-rose-600 text-white rounded-lg text-sm font-bold shadow-lg shadow-rose-500/20 transition-colors"
            >
              {canRebuild ? 'Recover Data' : 'Inspect Recovery'}
            </button>
          </div>
        </div>
      )}

      {(hasJobError || integrityError) && (
        <div className="bg-rose-500/10 border border-rose-500/40 rounded-xl p-5 flex items-center justify-between gap-4">
          <div>
            <h3 className="text-base font-bold text-rose-400">
              🚨 {lastJob?.type ? `SnapRAID ${lastJob.type} Finished with Errors (Exit Code ${lastJob.exitCode})` : 'Integrity Errors Detected'}
            </h3>
            <p className="text-sm text-rose-300/80 mt-1">
              {lastJob?.unrecoverableCount > 0
                ? `${lastJob.unrecoverableCount} unrecoverable file(s)/block(s) could not be reconstructed. Review the Activity Log below.`
                : 'SnapRAID reported errors during the last operation. Review the Activity Log below before continuing.'}
            </p>
          </div>
        </div>
      )}

      {/* Disk List */}
      <div className="bg-slate-800/50 border border-slate-700/50 rounded-xl overflow-hidden">
        {loading ? (
          <div className="p-12 text-center text-slate-400">Scanning hardware...</div>
        ) : disks.length === 0 ? (
          <div className="p-12 text-center text-slate-400">No disks found.</div>
        ) : (
          <div className="divide-y divide-slate-700/50">
            {disks.map((disk) => {
              const isOS = Boolean(disk.isOS);
              const isInPool = Boolean(disk.isInPool);
              const isParity = Boolean(disk.isParity);
              const spinState = probeMap?.[disk.name];
              const failProb = smartProbByDev.get(`/dev/${disk.name}`);

              return (
                <div key={disk.name} className="p-6 flex flex-wrap items-center justify-between gap-4 hover:bg-slate-800/80 transition-colors">
                  <div className="flex items-center gap-4">
                    <div
                      className={`w-12 h-12 rounded-lg flex items-center justify-center text-xl shadow-inner ${
                        isOS
                          ? 'bg-slate-800 text-slate-500 border border-slate-700'
                          : isParity
                            ? 'bg-amber-500/10 text-amber-400 border border-amber-500/20'
                            : isInPool
                              ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20'
                              : 'bg-indigo-500/10 text-indigo-400 border border-indigo-500/20'
                      }`}
                    >
                      🖴
                    </div>
                    <div>
                      <h3 className="font-semibold text-lg flex flex-wrap items-center gap-2">
                        {disk.name}
                        {isOS && (
                          <span className="text-[10px] uppercase tracking-wider bg-slate-700 text-slate-300 px-2 py-0.5 rounded-full">
                            OS Drive
                          </span>
                        )}
                        {isInPool && (
                          <span className="text-[10px] uppercase tracking-wider bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 px-2 py-0.5 rounded-full">
                            In Pool
                          </span>
                        )}
                        {isParity && (
                          <span className="text-[10px] uppercase tracking-wider bg-amber-500/20 text-amber-400 border border-amber-500/30 px-2 py-0.5 rounded-full">
                            Parity
                          </span>
                        )}
                        {spinState && (
                          <span className="text-[10px] uppercase tracking-wider bg-slate-700/70 text-slate-300 px-2 py-0.5 rounded-full">
                            {spinState}
                          </span>
                        )}
                        {!isOS && !disk.isMounted && disk.hasExistingFilesystem && (
                          <span className="text-[10px] uppercase tracking-wider bg-indigo-500/20 text-indigo-300 border border-indigo-500/30 px-2 py-0.5 rounded-full">
                            Existing {disk.detectedRole === 'parity' ? 'Parity' : disk.detectedRole === 'data' ? 'Data' : 'ext4'}
                          </span>
                        )}
                      </h3>
                      <p className="text-sm text-slate-400 flex flex-wrap gap-2">
                        <span>{formatBytes(disk.size)}</span>
                        <span>•</span>
                        <span>{disk.model || 'Unknown Model'}</span>
                        {disk.temperature && disk.temperature !== 'Unknown' && (
                          <>
                            <span>•</span>
                            <span className={Number(disk.temperature) >= 50 ? 'text-rose-400 font-bold' : 'text-slate-300'}>
                              {disk.temperature}°C
                            </span>
                          </>
                        )}
                        {disk.health && disk.health !== 'Unknown' && (
                          <>
                            <span>•</span>
                            <span className={disk.health === 'passed' ? 'text-emerald-400' : 'text-rose-400'}>
                              SMART: {disk.health.toUpperCase()}
                            </span>
                          </>
                        )}
                        {failProb && failProb !== 'N/A' && failProb !== '-' && (
                          <>
                            <span>•</span>
                            <span className="text-slate-400">Fail Prob: {failProb}</span>
                          </>
                        )}
                      </p>
                    </div>
                  </div>

                  <div className="flex gap-2">
                    {isOS ? (
                      <button
                        disabled
                        className="px-4 py-2 bg-slate-800/50 text-slate-500 rounded-lg text-sm font-medium cursor-not-allowed"
                      >
                        System Drive (Locked)
                      </button>
                    ) : isInPool ? (
                      <div className="flex gap-2">
                        <button
                          disabled
                          className="px-4 py-2 bg-emerald-500/5 text-emerald-500/50 border border-emerald-500/10 rounded-lg text-sm font-medium cursor-not-allowed"
                        >
                          In Pool
                        </button>
                        <button
                          onClick={() => onRemoveDisk(disk.name, false)}
                          className="px-4 py-2 bg-rose-500/10 hover:bg-rose-500/20 text-rose-400 border border-rose-500/30 rounded-lg text-sm font-medium transition-colors"
                        >
                          Remove
                        </button>
                      </div>
                    ) : isParity ? (
                      <div className="flex gap-2">
                        <button
                          disabled
                          className="px-4 py-2 bg-amber-500/5 text-amber-500/50 border border-amber-500/10 rounded-lg text-sm font-medium cursor-not-allowed"
                        >
                          Parity Drive
                        </button>
                        <button
                          onClick={() => onRemoveDisk(disk.name, true)}
                          className="px-4 py-2 bg-rose-500/10 hover:bg-rose-500/20 text-rose-400 border border-rose-500/30 rounded-lg text-sm font-medium transition-colors"
                        >
                          Remove
                        </button>
                      </div>
                    ) : (
                      <>
                        {disk.hasExistingFilesystem && (
                          <button
                            onClick={onScanImport}
                            className="px-4 py-2 bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 border border-emerald-500/30 rounded-lg text-sm font-medium transition-colors"
                          >
                            Import (Keep Data)
                          </button>
                        )}
                        <button
                          onClick={() => onFormatData(disk.name)}
                          className="px-4 py-2 bg-indigo-500/10 hover:bg-indigo-500/20 text-indigo-400 border border-indigo-500/30 rounded-lg text-sm font-medium transition-colors"
                        >
                          Add to Data Pool
                        </button>
                        <button
                          onClick={() => onFormatParity(disk.name)}
                          className="px-4 py-2 bg-amber-500/10 hover:bg-amber-500/20 text-amber-400 border border-amber-500/30 rounded-lg text-sm font-medium transition-colors"
                        >
                          Set as Parity
                        </button>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* SnapRAID Management Panel */}
      <div className="bg-slate-800/50 border border-slate-700/50 rounded-xl overflow-hidden">
        <div className="p-6 border-b border-slate-700/50 flex flex-wrap justify-between items-center gap-4">
          <div>
            <h3 className="text-lg font-bold">SnapRAID Protection</h3>
            <p className="text-sm text-slate-400">
              Manage parity sync, bitrot scrubbing, integrity checks, and automation.
            </p>
            {diff && (
              <p className="text-xs text-slate-400 mt-1">
                Last Diff: <span className="text-emerald-400">+{diff.added} added</span>,{' '}
                <span className="text-amber-400">{diff.updated} updated</span>,{' '}
                <span className="text-rose-400">{diff.removed} removed</span>,{' '}
                <span className="text-indigo-300">{diff.moved + diff.relocated} moved</span>
              </p>
            )}
          </div>

          <div className="flex flex-wrap gap-2 items-center">
            <div className="flex items-center gap-2 bg-slate-900/50 px-3 py-1.5 rounded-lg border border-slate-700/50">
              <span className="text-xs text-slate-400">Daily at:</span>
              <input
                type="time"
                value={cronTime}
                onChange={(e) => setCronTime(e.target.value)}
                disabled={cronEnabled}
                className="bg-transparent text-sm text-slate-200 focus:outline-none disabled:opacity-50"
              />
            </div>
            <button
              onClick={() => onToggleCron(!cronEnabled)}
              className={`px-3 py-2 rounded-lg text-sm font-medium transition-colors border ${
                cronEnabled
                  ? 'bg-emerald-500/20 text-emerald-400 border-emerald-500/30'
                  : 'bg-slate-800 hover:bg-slate-700 text-slate-300 border-slate-700'
              }`}
            >
              {cronEnabled ? '✓ Daily Sync On' : 'Enable Daily Sync'}
            </button>
            <button
              onClick={onCheckDiff}
              disabled={snapraidStatus.running}
              className="px-3 py-2 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-300 border border-slate-700 rounded-lg text-sm font-medium"
            >
              Check Changes
            </button>
            <button
              onClick={() => onSync()}
              disabled={snapraidStatus.running}
              className="px-4 py-2 bg-indigo-500 hover:bg-indigo-600 disabled:bg-indigo-500/50 text-white rounded-lg text-sm font-medium shadow-lg shadow-indigo-500/20"
            >
              {snapraidStatus.running ? 'Task Running...' : 'Sync Now'}
            </button>
            {!snapraidStatus.running && (
              <>
                <button
                  onClick={onScrub}
                  className="px-3 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 rounded-lg text-sm font-medium"
                >
                  Scrub (8%)
                </button>
                <button
                  onClick={onCheck}
                  className="px-3 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 rounded-lg text-sm font-medium"
                >
                  Verify Check
                </button>
                <button
                  onClick={onUndelete}
                  className="px-3 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 rounded-lg text-sm font-medium"
                >
                  🩹 Undelete
                </button>
              </>
            )}
            {!snapraidStatus.running && snapraidStatus.log?.includes('--force-empty') && (
              <button
                onClick={() => onSync(true)}
                className="px-3 py-2 bg-rose-500 hover:bg-rose-600 text-white rounded-lg text-sm font-medium"
              >
                ⚠️ Force Sync
              </button>
            )}
            {!snapraidStatus.running && snapraidStatus.log?.includes('--force-full') && (
              <button
                onClick={() => onSync(true, true)}
                className="px-3 py-2 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-sm font-medium"
              >
                🔥 Force Full Rebuild
              </button>
            )}
            {!snapraidStatus.running && snapraidStatus.log?.includes('--force-uuid') && (
              <button
                onClick={() => onSync(false, false, true)}
                className="px-3 py-2 bg-amber-500 hover:bg-amber-600 text-white rounded-lg text-sm font-medium"
              >
                🆔 Fix UUID Mismatch
              </button>
            )}
          </div>
        </div>

        <div className="p-6 bg-slate-900/50">
          <div className="flex items-center justify-between mb-2">
            <h4 className="text-sm font-medium text-slate-400 uppercase tracking-wider">
              SnapRAID Activity Log
            </h4>
            {snapraidStatus.running && (
              <span className="flex h-3 w-3 relative">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
                <span className="relative inline-flex rounded-full h-3 w-3 bg-emerald-500" />
              </span>
            )}
          </div>
          <pre className="text-xs text-slate-400 bg-black/50 p-4 rounded-lg overflow-x-auto h-48 border border-slate-800 font-mono">
            {snapraidStatus.log || 'No log available.'}
          </pre>
        </div>
      </div>

      {/* Pool & Thermal Protection Settings */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="bg-slate-800/50 border border-slate-700/50 rounded-xl p-6 space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-base font-bold">MergerFS Pool Policy</h3>
            <span className="text-xs text-slate-400">v{mergerfsCaps?.version || '2.40+'}</span>
          </div>
          <div>
            <label className="block text-xs text-slate-400 mb-1">File Placement Policy</label>
            <select
              value={policyDraft}
              onChange={(e) => setPolicyDraft(e.target.value)}
              className="w-full bg-slate-900 border border-slate-700 rounded-lg p-2 text-sm text-slate-200"
            >
              {(mergerfsCaps?.availablePolicies || ['mfs', 'epmfs', 'pfrd']).map((p) => (
                <option key={p} value={p}>
                  {POLICY_LABELS[p] || p}
                </option>
              ))}
            </select>
          </div>
          {mergerfsCaps?.supportsPassthrough && (
            <label className="flex items-center gap-2 text-sm text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={passthroughDraft}
                onChange={(e) => setPassthroughDraft(e.target.checked)}
                className="rounded border-slate-600"
              />
              Enable FUSE I/O Passthrough (near-native speed, disables moveonenospc)
            </label>
          )}
          <button
            onClick={() =>
              onUpdateMergerfsSettings({
                createPolicy: policyDraft,
                passthroughIo: passthroughDraft
              })
            }
            className="px-4 py-2 bg-slate-700 hover:bg-slate-600 text-white rounded-lg text-sm font-medium"
          >
            Save Pool Policy
          </button>
        </div>

        <div className="bg-slate-800/50 border border-slate-700/50 rounded-xl p-6 space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-base font-bold">SnapRAID Thermal &amp; Crash Guard</h3>
            <span className="text-xs text-slate-400">v{snapraidCaps?.version || '12.x'}</span>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs text-slate-400 mb-1">
                Temp Limit (°C, 0 = off)
              </label>
              <input
                type="number"
                min={0}
                max={80}
                disabled={snapraidCaps ? !snapraidCaps.supportsTempLimit : false}
                value={tempLimitDraft}
                onChange={(e) => setTempLimitDraft(Number(e.target.value))}
                className="w-full bg-slate-900 border border-slate-700 rounded-lg p-2 text-sm text-slate-200 disabled:opacity-50 disabled:cursor-not-allowed"
              />
              {snapraidCaps && !snapraidCaps.supportsTempLimit && (
                <p className="text-[11px] text-slate-500 mt-1">
                  Requires SnapRAID 13+ (v{snapraidCaps.version} installed).
                </p>
              )}
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">Autosave (GB, 0 = off)</label>
              <input
                type="number"
                min={0}
                max={5000}
                value={autosaveDraft}
                onChange={(e) => setAutosaveDraft(Number(e.target.value))}
                className="w-full bg-slate-900 border border-slate-700 rounded-lg p-2 text-sm text-slate-200"
              />
            </div>
          </div>
          <button
            onClick={() =>
              onUpdateSnapraidSettings({
                tempLimitC: tempLimitDraft,
                autosaveGb: autosaveDraft
              })
            }
            className="px-4 py-2 bg-slate-700 hover:bg-slate-600 text-white rounded-lg text-sm font-medium"
          >
            Save Protection Settings
          </button>
        </div>
      </div>

      {/* Disaster Recovery Modal */}
      {recoveryModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
          <div className="bg-slate-900 border border-slate-700 rounded-2xl w-full max-w-lg shadow-2xl p-6">
            <h3 className="text-xl font-bold text-rose-400 mb-2">Disaster Recovery Wizard</h3>
            <p className="text-sm text-slate-400 mb-6">
              Select the missing drive you want to rebuild, and choose an unused replacement drive.
            </p>

            {!canRebuild && (
              <div className="mb-6 p-4 bg-rose-500/10 border border-rose-500/30 rounded-xl text-rose-400 text-sm">
                <p className="font-bold mb-1">🚨 Warning: Unrecoverable Scenario — Rebuild Blocked</p>
                <p>
                  {!hasParity || !parityInitialized
                    ? `Parity has never been synced or no active parity drive is mounted (${mountedParityCount} active). Data on ${missingDisks.length} missing drive(s) cannot be reconstructed.`
                    : `You have ${missingDisks.length} failed drives but only ${mountedParityCount} active parity drive(s).`}
                </p>
              </div>
            )}

            <div className="space-y-4">
              <div>
                <label className="block text-sm font-medium text-slate-300 mb-1">Missing Drive</label>
                <select
                  value={selectedMissingDisk}
                  onChange={(e) => setSelectedMissingDisk(e.target.value)}
                  disabled={!canRebuild}
                  className="w-full bg-slate-800 border border-slate-700 rounded-lg p-2.5 text-slate-200 focus:outline-none disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <option value="">-- Select Failed Drive --</option>
                  {missingDisks.map((d) => (
                    <option key={d.name} value={d.name}>
                      {d.name} (was {d.mountPoint})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-300 mb-1">
                  Replacement Target Drive
                </label>
                <select
                  value={selectedReplacementDisk}
                  onChange={(e) => setSelectedReplacementDisk(e.target.value)}
                  disabled={!canRebuild}
                  className="w-full bg-slate-800 border border-slate-700 rounded-lg p-2.5 text-slate-200 focus:outline-none disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <option value="">-- Select New Unused Drive --</option>
                  {disks
                    .filter((d) => !d.isOS && !d.isMounted)
                    .map((d) => (
                      <option key={d.name} value={d.name}>
                        {d.name} ({formatBytes(d.size)})
                      </option>
                    ))}
                </select>
              </div>
            </div>

            <div className="mt-8 flex flex-wrap justify-between items-center gap-3">
              <button
                onClick={() => {
                  setRecoveryModalOpen(false);
                  onRetireMissing(missingDisks.map((d) => d.name));
                }}
                className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 rounded-lg text-sm font-medium"
              >
                Retire Missing Drive(s)
              </button>
              <div className="flex gap-3">
                <button
                  onClick={() => setRecoveryModalOpen(false)}
                  className="px-4 py-2 text-slate-400 hover:text-white font-medium"
                >
                  Cancel
                </button>
                <button
                  onClick={() => {
                    const missing = selectedMissingDisk;
                    const target = selectedReplacementDisk;
                    setRecoveryModalOpen(false);
                    onRecover(missing, target);
                  }}
                  disabled={!canRebuild || !selectedMissingDisk || !selectedReplacementDisk}
                  className="px-6 py-2 bg-rose-500 hover:bg-rose-600 disabled:bg-rose-500/50 disabled:cursor-not-allowed text-white rounded-lg font-bold transition-colors"
                >
                  Start Rebuild
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {adoptScan && (
        <AdoptExistingModal
          key={adoptScan.loading ? 'loading' : adoptScan.disks.map((d) => d.disk).join(',')}
          adoptScan={adoptScan}
          onClose={onCloseAdoptModal}
          onImport={onImportDisks}
        />
      )}
    </div>
  );
}

function AdoptExistingModal({ adoptScan, onClose, onImport }) {
  const [selected, setSelected] = useState(() =>
    (adoptScan.disks || []).map((d) => ({
      disk: d.disk,
      role: d.detectedRole === 'parity' ? 'parity' : 'data',
      snapraidId: d.snapraidId || '',
      parityLevel: d.parityLevel || 1,
      include: true
    }))
  );

  const toggleInclude = (idx) => {
    setSelected((prev) => prev.map((item, i) => (i === idx ? { ...item, include: !item.include } : item)));
  };

  const changeRole = (idx, role) => {
    setSelected((prev) => prev.map((item, i) => (i === idx ? { ...item, role } : item)));
  };

  const chosen = selected.filter((s) => s.include).map(({ disk, role, snapraidId, parityLevel }) => ({
    disk,
    role,
    ...(role === 'data' && snapraidId ? { snapraidId } : {}),
    ...(role === 'parity' && parityLevel ? { parityLevel } : {})
  }));

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
      <div className="bg-slate-900 border border-slate-700 rounded-2xl w-full max-w-2xl shadow-2xl p-6">
        <h3 className="text-xl font-bold text-indigo-300 mb-2">Import Existing NAS Drives</h3>
        <p className="text-sm text-slate-400 mb-4">
          Mount existing data and parity drives without formatting. SnapRAID slot assignments are automatically restored from existing metadata.
        </p>

        {adoptScan.loading ? (
          <div className="p-8 text-center text-slate-400">Scanning unmounted drives (read-only)...</div>
        ) : adoptScan.disks.length === 0 ? (
          <div className="p-8 text-center text-slate-400">No adoptable ext4 drives found.</div>
        ) : (
          <div className="space-y-3 max-h-80 overflow-y-auto pr-1">
            {adoptScan.disks.map((d, idx) => {
              const draft = selected[idx] || { include: true, role: d.detectedRole };
              return (
                <div
                  key={d.disk}
                  className="p-4 bg-slate-800/70 border border-slate-700 rounded-xl flex flex-wrap items-center justify-between gap-3"
                >
                  <label className="flex items-center gap-3 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={Boolean(draft.include)}
                      onChange={() => toggleInclude(idx)}
                      className="rounded border-slate-600"
                    />
                    <div>
                      <div className="font-semibold text-slate-200 flex items-center gap-2">
                        /dev/{d.disk} ({formatBytes(d.size)})
                        {d.snapraidId && (
                          <span className="text-[10px] bg-indigo-500/20 text-indigo-300 border border-indigo-500/30 px-2 py-0.5 rounded-full">
                            Slot {d.snapraidId}
                          </span>
                        )}
                        {d.hasParityFile && (
                          <span className="text-[10px] bg-amber-500/20 text-amber-300 border border-amber-500/30 px-2 py-0.5 rounded-full">
                            snapraid.parity
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-slate-400">
                        {d.model} • {d.entryCount} item(s) • UUID {d.uuid ? `${d.uuid.slice(0, 8)}...` : 'unknown'}
                      </div>
                    </div>
                  </label>

                  <select
                    value={draft.role}
                    onChange={(e) => changeRole(idx, e.target.value)}
                    className="bg-slate-900 border border-slate-700 rounded-lg px-3 py-1.5 text-sm text-slate-200"
                  >
                    <option value="data">Data Pool</option>
                    <option value="parity">Parity Drive</option>
                  </select>
                </div>
              );
            })}
          </div>
        )}

        {!adoptScan.loading && adoptScan.missingFromContent?.length > 0 && (
          <div className="mt-4 p-3 bg-amber-500/10 border border-amber-500/30 rounded-xl text-amber-300 text-xs">
            ⚠️ SnapRAID content index also references missing drive(s):{' '}
            {adoptScan.missingFromContent.map((m) => m.name).join(', ')}. After importing the surviving drives, you can rebuild missing drive(s) via Disaster Recovery.
          </div>
        )}

        <div className="mt-6 flex justify-end gap-3">
          <button onClick={onClose} className="px-4 py-2 text-slate-400 hover:text-white font-medium">
            Cancel
          </button>
          <button
            onClick={() => onImport(chosen)}
            disabled={adoptScan.loading || chosen.length === 0}
            className="px-5 py-2 bg-indigo-500 hover:bg-indigo-600 disabled:opacity-50 text-white rounded-lg font-bold transition-colors"
          >
            Import Selected ({chosen.length})
          </button>
        </div>
      </div>
    </div>
  );
}

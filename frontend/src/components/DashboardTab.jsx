import { formatBytes } from '../utils/format';

export default function DashboardTab({
  sysStats,
  storageStats,
  disks,
  missingDisks,
  isRecoverable,
  mountedParityCount,
  hasParity,
  parityInitialized,
  integrityError,
  snapraidStatus,
  snapraidSummary,
  onGoToStorage
}) {
  const smartLoaded = disks.length > 0;
  const allSmartHealthy = smartLoaded && disks.every((d) => d.health === 'passed' || d.health === 'Unknown');
  const lastJobFailed =
    !snapraidStatus?.running &&
    snapraidStatus?.lastJob &&
    (snapraidStatus.lastJob.exitCode !== 0 || snapraidStatus.lastJob.unrecoverableCount > 0);

  return (
    <div className="space-y-6 animate-in fade-in slide-in-from-bottom-4 duration-500">
      <div>
        <h2 className="text-2xl font-bold tracking-tight">System Overview</h2>
        <p className="text-slate-400 mt-1">Real-time health and storage metrics.</p>
      </div>

      {!hasParity && (
        <div className="p-4 rounded-xl border bg-orange-500/15 border-orange-500/40 text-orange-400">
          <div className="flex items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <span className="text-2xl">🛡️</span>
              <div>
                <h4 className="font-bold text-orange-300">No Parity Protection!</h4>
                <p className="text-sm opacity-90">
                  Your data pool has NO parity drive. If any drive fails, your data cannot be recovered.
                </p>
              </div>
            </div>
            <button
              onClick={onGoToStorage}
              className="px-4 py-2 bg-orange-500/20 hover:bg-orange-500/30 text-orange-200 border border-orange-500/40 rounded-lg text-xs font-bold shrink-0"
            >
              Open Storage
            </button>
          </div>
        </div>
      )}

      {missingDisks.length > 0 && (
        <div
          className={`p-4 rounded-xl border ${
            isRecoverable && parityInitialized
              ? 'bg-amber-500/10 border-amber-500/30 text-amber-400'
              : 'bg-rose-500/10 border-rose-500/30 text-rose-400'
          }`}
        >
          <div className="flex items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <span className="text-2xl">{isRecoverable && parityInitialized ? '⚠️' : '🚨'}</span>
              <div>
                <h4 className="font-bold">
                  {isRecoverable && parityInitialized ? 'Drive Failure Detected' : 'CRITICAL: Unrecoverable Failure'}
                </h4>
                <p className="text-sm opacity-90">
                  {!hasParity || !parityInitialized
                    ? `Parity has never been synced or no active parity drive is mounted (${mountedParityCount} active). Data on ${missingDisks.length} missing drive(s) cannot be reconstructed.`
                    : isRecoverable
                      ? `${missingDisks.length} drive(s) are missing, but your data can be recovered. Go to the Storage tab to rebuild.`
                      : `Critical Error: ${missingDisks.length} drive(s) are missing with only ${mountedParityCount} active parity drive(s).`}
                </p>
              </div>
            </div>
            <button
              onClick={onGoToStorage}
              className="px-4 py-2 bg-rose-500 hover:bg-rose-600 text-white rounded-lg text-xs font-bold shrink-0"
            >
              {isRecoverable && parityInitialized ? 'Recover' : 'Manage Failure'}
            </button>
          </div>
        </div>
      )}

      {(integrityError || lastJobFailed) && (
        <div className="p-4 rounded-xl border bg-rose-500/10 border-rose-500/30 text-rose-400">
          <div className="flex items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <span className="text-2xl">🚨</span>
              <div>
                <h4 className="font-bold">
                  {integrityError ? 'Integrity Errors Detected' : `Last SnapRAID ${snapraidStatus.lastJob.type} Reported Errors`}
                </h4>
                <p className="text-sm opacity-90">
                  {snapraidStatus.lastJob?.unrecoverableCount > 0
                    ? `${snapraidStatus.lastJob.unrecoverableCount} unrecoverable file(s)/block(s) reported. Inspect the Storage Activity Log.`
                    : 'SnapRAID exited with errors. Open Storage to inspect the Activity Log.'}
                </p>
              </div>
            </div>
            <button
              onClick={onGoToStorage}
              className="px-4 py-2 bg-rose-500/20 hover:bg-rose-500/30 text-rose-200 border border-rose-500/40 rounded-lg text-xs font-bold shrink-0"
            >
              Inspect Log
            </button>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="bg-slate-800/50 border border-slate-700/50 rounded-xl p-6 backdrop-blur-sm">
          <h3 className="text-sm font-medium text-slate-400 uppercase tracking-wider">CPU Usage</h3>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-3xl font-bold text-emerald-400">
              {sysStats ? sysStats.cpu.toFixed(1) : '0'}%
            </span>
          </div>
          <div className="w-full bg-slate-700/50 rounded-full h-2 mt-4 overflow-hidden">
            <div
              className="bg-emerald-500 h-2 rounded-full transition-all duration-500"
              style={{ width: `${sysStats?.cpu || 0}%` }}
            />
          </div>
        </div>

        <div className="bg-slate-800/50 border border-slate-700/50 rounded-xl p-6 backdrop-blur-sm">
          <h3 className="text-sm font-medium text-slate-400 uppercase tracking-wider">Memory (RAM)</h3>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-3xl font-bold text-amber-400">
              {sysStats ? sysStats.memory.percent.toFixed(1) : '0'}%
            </span>
            <span className="text-sm text-slate-500">
              {sysStats ? formatBytes(sysStats.memory.used) : '0 GB'}
            </span>
          </div>
          <div className="w-full bg-slate-700/50 rounded-full h-2 mt-4 overflow-hidden">
            <div
              className="bg-amber-500 h-2 rounded-full transition-all duration-500"
              style={{ width: `${sysStats?.memory.percent || 0}%` }}
            />
          </div>
        </div>

        <div className="bg-slate-800/50 border border-slate-700/50 rounded-xl p-6 backdrop-blur-sm">
          <h3 className="text-sm font-medium text-slate-400 uppercase tracking-wider">Storage Capacity</h3>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-3xl font-bold text-slate-200">
              {storageStats ? formatBytes(storageStats.used) : '0 GB'}
            </span>
            <span className="text-sm font-medium text-slate-500">
              / {storageStats ? formatBytes(storageStats.total) : '0 GB'}
            </span>
          </div>
          <div className="w-full bg-slate-700/50 rounded-full h-2 mt-4 overflow-hidden">
            <div
              className="bg-gradient-to-r from-indigo-500 to-purple-500 h-2 rounded-full transition-all duration-500"
              style={{ width: `${storageStats?.use || 0}%` }}
            />
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="bg-slate-800/50 border border-slate-700/50 rounded-xl p-6">
          <h3 className="text-sm font-medium text-slate-400 uppercase tracking-wider mb-4">
            Array Health Status
          </h3>
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <span className="text-sm text-slate-300">Disk Connectivity</span>
              <span
                className={`text-sm font-bold ${
                  missingDisks.length === 0 ? 'text-emerald-400' : 'text-rose-400'
                }`}
              >
                {missingDisks.length === 0
                  ? '✓ ALL DRIVES ONLINE'
                  : `⚠️ ${missingDisks.length} DRIVE(S) MISSING`}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-sm text-slate-300">Parity Status</span>
              <span
                className={`text-sm font-bold ${
                  !hasParity
                    ? 'text-rose-400'
                    : integrityError
                      ? 'text-rose-400'
                      : snapraidStatus.inSync
                        ? 'text-emerald-400'
                        : 'text-amber-400'
                }`}
              >
                {!hasParity
                  ? '🚫 UNPROTECTED'
                  : integrityError
                    ? '🚨 INTEGRITY ERRORS'
                    : snapraidStatus.inSync
                      ? '✓ PROTECTED'
                      : '⚠️ SYNC RECOMMENDED'}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-sm text-slate-300">Hardware SMART</span>
              <span
                className={`text-sm font-bold ${
                  !smartLoaded
                    ? 'text-slate-400'
                    : allSmartHealthy
                      ? 'text-emerald-400'
                      : 'text-rose-400'
                }`}
              >
                {!smartLoaded ? 'CHECKING...' : allSmartHealthy ? '✓ HEALTHY' : '⚠️ HARDWARE ALERT'}
              </span>
            </div>
            {snapraidSummary?.scrubbedPercent !== null && snapraidSummary?.scrubbedPercent !== undefined && (
              <div className="flex items-center justify-between">
                <span className="text-sm text-slate-300">Bitrot Scrub Coverage</span>
                <span className="text-sm font-medium text-indigo-300">
                  {snapraidSummary.scrubbedPercent}% scrubbed
                  {snapraidSummary.oldestScrubDays !== null ? ` (oldest ${snapraidSummary.oldestScrubDays}d)` : ''}
                </span>
              </div>
            )}
          </div>
        </div>

        <div className="bg-slate-800/50 border border-slate-700/50 rounded-xl p-6">
          <h3 className="text-sm font-medium text-slate-400 uppercase tracking-wider mb-4">
            Network Activity
          </h3>
          <div className="flex justify-around py-4">
            <div className="text-center">
              <div className="text-2xl font-bold text-blue-400">
                {sysStats ? formatBytes(sysStats.network.rx_sec) : '0 B'}/s
              </div>
              <div className="text-xs text-slate-500 uppercase mt-1">Download</div>
            </div>
            <div className="text-center">
              <div className="text-2xl font-bold text-purple-400">
                {sysStats ? formatBytes(sysStats.network.tx_sec) : '0 B'}/s
              </div>
              <div className="text-xs text-slate-500 uppercase mt-1">Upload</div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

import { useCallback, useEffect, useState } from 'react';
import ConfirmModal from './components/ConfirmModal';
import DashboardTab from './components/DashboardTab';
import SharesTab from './components/SharesTab';
import StorageTab from './components/StorageTab';
import Toast from './components/Toast';

function App() {
  const [activeTab, setActiveTab] = useState('dashboard');
  const [disks, setDisks] = useState([]);
  const [loading, setLoading] = useState(false);

  const [sysStats, setSysStats] = useState(null);
  const [storageStats, setStorageStats] = useState(null);

  const [snapraidStatus, setSnapraidStatus] = useState({
    running: false,
    log: '',
    progress: 0,
    exitCode: null,
    lastJob: null,
    inSync: true,
    diff: null
  });
  const [snapraidSummary, setSnapraidSummary] = useState(null);
  const [probeMap, setProbeMap] = useState({});
  const [cronEnabled, setCronEnabled] = useState(false);
  const [cronTime, setCronTime] = useState('02:00');
  const [mergerfsCaps, setMergerfsCaps] = useState(null);
  const [snapraidCaps, setSnapraidCaps] = useState(null);
  const [snapraidSettings, setSnapraidSettings] = useState(null);

  const [missingDisks, setMissingDisks] = useState([]);
  const [isRecoverable, setIsRecoverable] = useState(true);
  const [parityCount, setParityCount] = useState(0);
  const [mountedParityCount, setMountedParityCount] = useState(0);
  const [hasParity, setHasParity] = useState(true);
  const [parityInitialized, setParityInitialized] = useState(true);
  const [integrityError, setIntegrityError] = useState(false);
  const [adoptScan, setAdoptScan] = useState(null);

  const [shareName, setShareName] = useState('SimpleNAS_Pool');
  const [shareStatus, setShareStatus] = useState(null);
  const [wsddActive, setWsddActive] = useState(false);

  const [toasts, setToasts] = useState([]);
  const [confirmModal, setConfirmModal] = useState(null);

  const notify = useCallback((message, type = 'success') => {
    const id = Date.now() + Math.random();
    setToasts((prev) => [...prev, { id, message, type }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 5000);
  }, []);

  const dismissToast = useCallback((id) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const applyHealth = useCallback((healthData) => {
    if (!healthData?.success) return;
    setMissingDisks(healthData.missingDisks || []);
    setParityCount(healthData.parityCount || 0);
    setMountedParityCount(healthData.mountedParityCount ?? 0);
    setHasParity(Boolean(healthData.hasParity));
    setParityInitialized(Boolean(healthData.parityInitialized));
    setIsRecoverable(Boolean(healthData.isRecoverable));
    setIntegrityError(Boolean(healthData.integrityError));
  }, []);

  const fetchSnapraidStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/snapraid/status');
      const data = await res.json();
      if (data.success) {
        setSnapraidStatus({
          running: data.running,
          jobType: data.jobType,
          log: data.log,
          progress: data.progress,
          exitCode: data.exitCode,
          lastJob: data.lastJob,
          inSync: data.inSync,
          diff: data.diff
        });
      }
    } catch (err) {
      console.error('Failed to fetch SnapRAID status', err);
    }
  }, []);

  const fetchDisks = useCallback(async () => {
    setLoading(true);
    try {
      const [disksRes, healthRes, probeRes, summaryRes, cronRes, mfsRes, snapSetRes] = await Promise.all([
        fetch('/api/disks'),
        fetch('/api/snapraid/health'),
        fetch('/api/snapraid/probe'),
        fetch('/api/snapraid/summary'),
        fetch('/api/snapraid/cron'),
        fetch('/api/mergerfs/settings'),
        fetch('/api/snapraid/settings')
      ]);

      const [disksData, healthData, probeData, summaryData, cronData, mfsData, snapSetData] = await Promise.all([
        disksRes.json(),
        healthRes.json(),
        probeRes.json(),
        summaryRes.json(),
        cronRes.json(),
        mfsRes.json(),
        snapSetRes.json()
      ]);

      if (disksData.success) setDisks(disksData.disks);
      applyHealth(healthData);

      if (probeData.success && Array.isArray(probeData.disks)) {
        const map = {};
        for (const p of probeData.disks) {
          const base = p.name.replace('/dev/', '');
          map[base] = p.state;
        }
        setProbeMap(map);
      }
      if (summaryData.success) setSnapraidSummary(summaryData);
      if (cronData.success) {
        setCronEnabled(Boolean(cronData.enabled));
        if (cronData.time) setCronTime(cronData.time);
      }
      if (mfsData.success) setMergerfsCaps(mfsData);
      if (snapSetData.success) {
        setSnapraidSettings(snapSetData.settings);
        setSnapraidCaps(snapSetData);
      }
    } catch (err) {
      console.error('Failed to fetch disks', err);
      notify('Failed to scan storage hardware.', 'error');
    }
    setLoading(false);
  }, [applyHealth, notify]);

  const fetchDashboardStats = useCallback(async () => {
    try {
      const [statsRes, storageRes, healthRes, disksRes, summaryRes] = await Promise.all([
        fetch('/api/system/stats'),
        fetch('/api/system/storage'),
        fetch('/api/snapraid/health'),
        fetch('/api/disks'),
        fetch('/api/snapraid/summary')
      ]);
      const [statsData, storageData, healthData, disksData, summaryData] = await Promise.all([
        statsRes.json(),
        storageRes.json(),
        healthRes.json(),
        disksRes.json(),
        summaryRes.json()
      ]);

      if (statsData.success) setSysStats(statsData);
      if (storageData.success) setStorageStats(storageData);
      if (disksData.success) setDisks(disksData.disks);
      if (summaryData.success) setSnapraidSummary(summaryData);
      applyHealth(healthData);
      await fetchSnapraidStatus();
    } catch (err) {
      console.error('Failed to fetch dashboard stats', err);
    }
  }, [applyHealth, fetchSnapraidStatus]);

  const fetchShares = useCallback(async () => {
    try {
      const res = await fetch('/api/shares');
      const data = await res.json();
      if (data.success && data.managedShare) {
        setShareName(data.managedShare.name);
        setShareStatus(data.managedShare);
        setWsddActive(Boolean(data.wsddActive));
      }
    } catch (err) {
      console.error('Error fetching shares', err);
    }
  }, []);

  useEffect(() => {
    if (activeTab === 'storage') {
      const initTimer = setTimeout(() => {
        fetchDisks();
        fetchSnapraidStatus();
      }, 0);
      const interval = setInterval(fetchSnapraidStatus, 4000);
      return () => {
        clearTimeout(initTimer);
        clearInterval(interval);
      };
    }
    if (activeTab === 'dashboard') {
      const initTimer = setTimeout(() => {
        fetchDashboardStats();
      }, 0);
      const interval = setInterval(fetchDashboardStats, 3000);
      return () => {
        clearTimeout(initTimer);
        clearInterval(interval);
      };
    }
    if (activeTab === 'shares') {
      const initTimer = setTimeout(() => {
        fetchShares();
      }, 0);
      return () => clearTimeout(initTimer);
    }
  }, [activeTab, fetchDashboardStats, fetchDisks, fetchShares, fetchSnapraidStatus]);

  const handleFormat = (diskName, force = false) => {
    const run = async (forceWipe) => {
      try {
        const res = await fetch('/api/disks/format', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ disk: diskName, force: forceWipe })
        });
        const data = await res.json();
        if (data.success) {
          notify(data.message);
          fetchDisks();
        } else if (data.code === 'ROLE_CONFLICT' || data.code === 'EXISTING_DATA') {
          setConfirmModal({
            title: data.code === 'EXISTING_DATA' ? 'Existing Data Detected — Force Wipe?' : 'Force Wipe Parity Drive?',
            message: `${data.error}\n\nDo you want to FORCE WIPE /dev/${diskName} and re-purpose it for the Data Pool?`,
            confirmLabel: 'Force Wipe & Add',
            variant: 'danger',
            onConfirm: () => run(true)
          });
        } else {
          notify(`Format failed: ${data.error}`, 'error');
        }
      } catch {
        notify('An error occurred while formatting.', 'error');
      }
    };

    if (force) {
      run(true);
      return;
    }

    setConfirmModal({
      title: `Format /dev/${diskName} for Data Pool?`,
      message: `ALL DATA ON /dev/${diskName} WILL BE PERMANENTLY ERASED!`,
      confirmLabel: 'Erase & Add to Pool',
      variant: 'danger',
      onConfirm: () => run(false)
    });
  };

  const handleParity = (diskName, force = false) => {
    const run = async (forceWipe) => {
      try {
        const res = await fetch('/api/disks/parity', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ disk: diskName, force: forceWipe })
        });
        const data = await res.json();
        if (data.success) {
          notify(data.message);
          fetchDisks();
        } else if (data.code === 'ROLE_CONFLICT' || data.code === 'EXISTING_DATA') {
          setConfirmModal({
            title: data.code === 'EXISTING_DATA' ? 'Existing Filesystem Detected — Force Wipe?' : 'Force Wipe Data Drive?',
            message: `${data.error}\n\nDo you want to FORCE WIPE /dev/${diskName} and re-purpose it for Parity?`,
            confirmLabel: 'Force Wipe & Set Parity',
            variant: 'danger',
            onConfirm: () => run(true)
          });
        } else {
          notify(`Parity setup failed: ${data.error}`, 'error');
        }
      } catch {
        notify('An error occurred while setting up parity.', 'error');
      }
    };

    if (force) {
      run(true);
      return;
    }

    setConfirmModal({
      title: `Format /dev/${diskName} as Parity?`,
      message: `ALL DATA ON /dev/${diskName} WILL BE PERMANENTLY ERASED!`,
      confirmLabel: 'Erase & Set Parity',
      variant: 'danger',
      onConfirm: () => run(false)
    });
  };

  const handleRemoveFromPool = (diskName, isParity = false) => {
    setConfirmModal({
      title: `Remove ${isParity ? 'Parity' : 'Data'} Drive ${diskName}?`,
      message: isParity
        ? 'Your data remains intact, but the array will be unprotected until a new parity drive is added and synced.'
        : 'The drive will be cleanly unmounted so you can swap it and rebuild its data from parity.',
      confirmLabel: 'Remove Drive',
      variant: 'danger',
      onConfirm: async () => {
        setLoading(true);
        try {
          const res = await fetch('/api/disks/remove', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ disk: diskName })
          });
          const data = await res.json();
          if (data.success) {
            notify(
              data.message +
                (data.snapraidDiskName ? `\nSnapRAID disk ID: ${data.snapraidDiskName}` : '')
            );
            fetchDisks();
          } else {
            notify(`Remove failed: ${data.error}`, 'error');
          }
        } catch {
          notify('Error removing drive from pool.', 'error');
        }
        setLoading(false);
      }
    });
  };

  const handleSnapraidSync = async (force = false, full = false, forceUuid = false) => {
    try {
      const res = await fetch('/api/snapraid/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force, full, forceUuid })
      });
      const data = await res.json();
      if (data.success) {
        notify(data.message);
        fetchSnapraidStatus();
      } else {
        notify(`Failed to start sync: ${data.error}`, 'error');
      }
    } catch {
      notify('Error starting sync.', 'error');
    }
  };

  const handleScrub = async () => {
    try {
      const res = await fetch('/api/snapraid/scrub', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plan: 8, olderThan: 10 })
      });
      const data = await res.json();
      if (data.success) {
        notify(data.message);
        fetchSnapraidStatus();
      } else {
        notify(data.error, 'error');
      }
    } catch {
      notify('Error starting scrub.', 'error');
    }
  };

  const handleCheck = async () => {
    try {
      const res = await fetch('/api/snapraid/check', { method: 'POST' });
      const data = await res.json();
      if (data.success) {
        notify(data.message);
        fetchSnapraidStatus();
      } else {
        notify(data.error, 'error');
      }
    } catch {
      notify('Error starting integrity check.', 'error');
    }
  };

  const handleCheckDiff = async () => {
    try {
      const res = await fetch('/api/snapraid/diff?force=1');
      const data = await res.json();
      if (data.success) {
        notify(data.inSync ? 'Array is 100% in sync!' : 'Changes detected — sync recommended.', data.inSync ? 'success' : 'warning');
        fetchSnapraidStatus();
      } else {
        notify(data.error, 'error');
      }
    } catch {
      notify('Error checking changes.', 'error');
    }
  };

  const handleUndelete = () => {
    setConfirmModal({
      title: 'Restore Deleted Files?',
      message: 'SnapRAID will scan parity data and restore any missing files back onto their original disks.',
      confirmLabel: 'Start Undelete',
      onConfirm: async () => {
        try {
          const res = await fetch('/api/snapraid/undelete', { method: 'POST' });
          const data = await res.json();
          if (data.success) {
            notify(data.message);
            fetchSnapraidStatus();
          } else {
            notify(`Undelete failed: ${data.error}`, 'error');
          }
        } catch {
          notify('Error starting undelete.', 'error');
        }
      }
    });
  };

  const handleSnapraidCron = async (enable) => {
    try {
      const res = await fetch('/api/snapraid/cron', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enable, time: cronTime })
      });
      const data = await res.json();
      if (data.success) {
        setCronEnabled(enable);
        notify(data.message);
      } else {
        notify(`Failed to configure cron: ${data.error}`, 'error');
      }
    } catch {
      notify('Error configuring cron.', 'error');
    }
  };

  const handleRecover = (missingDiskName, newDiskDevice) => {
    if (!missingDiskName || !newDiskDevice) return;
    setConfirmModal({
      title: `Rebuild ${missingDiskName} onto /dev/${newDiskDevice}?`,
      message: `ALL DATA ON /dev/${newDiskDevice} WILL BE ERASED and replaced with recovered data from parity.`,
      confirmLabel: 'Erase & Start Rebuild',
      variant: 'danger',
      onConfirm: async () => {
        setLoading(true);
        try {
          const res = await fetch('/api/snapraid/fix', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ missingDiskName, newDiskDevice })
          });
          const data = await res.json();
          if (data.success) {
            notify(data.message);
            fetchSnapraidStatus();
            fetchDisks();
          } else {
            notify(`Recovery failed: ${data.error}`, 'error');
          }
        } catch {
          notify('Error starting recovery.', 'error');
        }
        setLoading(false);
      }
    });
  };

  const handleScanImport = async () => {
    setAdoptScan({ loading: true, disks: [], missingFromContent: [] });
    try {
      const res = await fetch('/api/disks/import-scan', { method: 'POST' });
      const data = await res.json();
      if (data.success) {
        setAdoptScan({
          loading: false,
          disks: data.disks || [],
          missingFromContent: data.missingFromContent || []
        });
      } else {
        setAdoptScan(null);
        notify(`Scan failed: ${data.error}`, 'error');
      }
    } catch {
      setAdoptScan(null);
      notify('Error scanning existing drives.', 'error');
    }
  };

  const handleImportDisks = async (selectedItems) => {
    if (!selectedItems?.length) return;
    setLoading(true);
    try {
      const res = await fetch('/api/disks/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ disks: selectedItems })
      });
      const data = await res.json();
      if (data.success) {
        setAdoptScan(null);
        notify(data.message);
        await fetchDisks();
        await fetchSnapraidStatus();
      } else {
        notify(`Import failed: ${data.error}`, 'error');
      }
    } catch {
      notify('Error importing existing drives.', 'error');
    }
    setLoading(false);
  };

  const handleRetireMissing = (diskIds) => {
    const label = diskIds?.length ? diskIds.join(', ') : missingDisks.map((d) => d.name).join(', ');
    setConfirmModal({
      title: `Permanently Retire Missing Drive(s): ${label}?`,
      message:
        'This removes the missing drive(s) from SnapRAID configuration and clears their recovery alerts so you can re-sync parity for your remaining drives.\n\nOnly do this if you are shrinking the array or have accepted the data on the missing drive(s) cannot be recovered.',
      confirmLabel: 'Retire & Re-baseline Array',
      variant: 'danger',
      onConfirm: async () => {
        setLoading(true);
        try {
          const res = await fetch('/api/snapraid/retire', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ diskIds })
          });
          const data = await res.json();
          if (data.success) {
            notify(data.message);
            await fetchDisks();
            await fetchSnapraidStatus();
          } else {
            notify(`Retire failed: ${data.error}`, 'error');
          }
        } catch {
          notify('Error retiring missing drives.', 'error');
        }
        setLoading(false);
      }
    });
  };

  const handleUpdateMergerfsSettings = async (payload) => {
    try {
      const res = await fetch('/api/mergerfs/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (data.success) {
        notify(data.message);
        fetchDisks();
      } else {
        notify(data.error, 'error');
      }
    } catch {
      notify('Failed to update MergerFS settings.', 'error');
    }
  };

  const handleUpdateSnapraidSettings = async (payload) => {
    try {
      const res = await fetch('/api/snapraid/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (data.success) {
        notify(data.message);
        fetchDisks();
      } else {
        notify(data.error, 'error');
      }
    } catch {
      notify('Failed to update SnapRAID settings.', 'error');
    }
  };

  const handleEnablePublicShare = async (name) => {
    try {
      const res = await fetch('/api/shares/enable', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shareName: name })
      });
      const data = await res.json();
      if (data.success) {
        notify(`Public share \\\\${window.location.hostname}\\${name} enabled!`);
        fetchShares();
      } else {
        notify(`Failed: ${data.error}`, 'error');
      }
    } catch {
      notify('Error enabling share.', 'error');
    }
  };

  const handleEnablePrivateShare = async (name, password) => {
    if (!password || password.length < 4) {
      notify('Please enter a password of at least 4 characters.', 'warning');
      return false;
    }
    try {
      const res = await fetch('/api/shares/credentials', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password, shareName: name })
      });
      const data = await res.json();
      if (data.success) {
        notify(`${data.message} Access at \\\\${window.location.hostname}\\${name}`);
        fetchShares();
        return true;
      }
      notify(`Failed: ${data.error}`, 'error');
      return false;
    } catch {
      notify('Error setting share credentials.', 'error');
      return false;
    }
  };

  return (
    <div className="min-h-screen bg-slate-900 text-slate-100 font-sans selection:bg-indigo-500 selection:text-white">
      <header className="border-b border-slate-800 bg-slate-900/50 backdrop-blur-md sticky top-0 z-40">
        <div className="max-w-6xl mx-auto px-4 h-16 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-indigo-500 to-purple-600 flex items-center justify-center font-bold shadow-lg shadow-indigo-500/20">
              S
            </div>
            <h1 className="font-bold text-xl tracking-tight text-transparent bg-clip-text bg-gradient-to-r from-indigo-400 to-purple-400">
              SimpleNAS
            </h1>
          </div>
          <nav className="flex gap-1 bg-slate-800/50 p-1 rounded-lg border border-slate-700/50">
            {['dashboard', 'storage', 'shares'].map((tab) => (
              <button
                key={tab}
                onClick={() => setActiveTab(tab)}
                className={`px-4 py-1.5 rounded-md text-sm font-medium transition-all duration-200 ${
                  activeTab === tab
                    ? 'bg-slate-700 text-white shadow-sm'
                    : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50'
                }`}
              >
                {tab.charAt(0).toUpperCase() + tab.slice(1)}
              </button>
            ))}
          </nav>
        </div>
      </header>

      <main className="max-w-6xl mx-auto px-4 py-8">
        {activeTab === 'dashboard' && (
          <DashboardTab
            sysStats={sysStats}
            storageStats={storageStats}
            disks={disks}
            missingDisks={missingDisks}
            isRecoverable={isRecoverable}
            parityCount={parityCount}
            mountedParityCount={mountedParityCount}
            hasParity={hasParity}
            parityInitialized={parityInitialized}
            integrityError={integrityError}
            snapraidStatus={snapraidStatus}
            snapraidSummary={snapraidSummary}
            onGoToStorage={() => setActiveTab('storage')}
          />
        )}

        {activeTab === 'storage' && (
          <StorageTab
            disks={disks}
            loading={loading}
            missingDisks={missingDisks}
            isRecoverable={isRecoverable}
            parityCount={parityCount}
            mountedParityCount={mountedParityCount}
            hasParity={hasParity}
            parityInitialized={parityInitialized}
            integrityError={integrityError}
            snapraidStatus={snapraidStatus}
            snapraidSummary={snapraidSummary}
            probeMap={probeMap}
            cronEnabled={cronEnabled}
            cronTime={cronTime}
            setCronTime={setCronTime}
            mergerfsCaps={mergerfsCaps}
            snapraidCaps={snapraidCaps}
            snapraidSettings={snapraidSettings}
            adoptScan={adoptScan}
            onCloseAdoptModal={() => setAdoptScan(null)}
            onScanImport={handleScanImport}
            onImportDisks={handleImportDisks}
            onRetireMissing={handleRetireMissing}
            onRescan={fetchDisks}
            onFormatData={handleFormat}
            onFormatParity={handleParity}
            onRemoveDisk={handleRemoveFromPool}
            onSync={handleSnapraidSync}
            onScrub={handleScrub}
            onCheck={handleCheck}
            onCheckDiff={handleCheckDiff}
            onUndelete={handleUndelete}
            onToggleCron={handleSnapraidCron}
            onRecover={handleRecover}
            onUpdateMergerfsSettings={handleUpdateMergerfsSettings}
            onUpdateSnapraidSettings={handleUpdateSnapraidSettings}
          />
        )}

        {activeTab === 'shares' && (
          <SharesTab
            shareName={shareName}
            setShareName={setShareName}
            shareStatus={shareStatus}
            wsddActive={wsddActive}
            onEnablePublic={handleEnablePublicShare}
            onEnablePrivate={handleEnablePrivateShare}
          />
        )}
      </main>

      <ConfirmModal modal={confirmModal} onClose={() => setConfirmModal(null)} />
      <Toast toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}

export default App;

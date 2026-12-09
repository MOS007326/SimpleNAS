import { useState } from 'react';

export default function SharesTab({
  shareName,
  setShareName,
  shareStatus,
  wsddActive,
  onEnablePublic,
  onEnablePrivate
}) {
  const [password, setPassword] = useState('');
  const [saving, setSaving] = useState(false);

  const handlePublic = async () => {
    setSaving(true);
    await onEnablePublic(shareName);
    setSaving(false);
  };

  const handlePrivate = async () => {
    setSaving(true);
    const ok = await onEnablePrivate(shareName, password);
    if (ok) setPassword('');
    setSaving(false);
  };

  const modeBadge =
    shareStatus?.mode === 'public'
      ? { label: 'Enabled (Public)', cls: 'bg-emerald-500/20 text-emerald-400 border-emerald-500/30' }
      : shareStatus?.mode === 'private'
        ? { label: 'Enabled (Password Protected)', cls: 'bg-indigo-500/20 text-indigo-300 border-indigo-500/30' }
        : { label: 'Not Configured', cls: 'bg-slate-700/50 text-slate-400 border-slate-600' };

  return (
    <div className="space-y-6 animate-in fade-in slide-in-from-bottom-4 duration-500">
      <div className="flex flex-wrap justify-between items-end gap-4">
        <div>
          <h2 className="text-2xl font-bold tracking-tight">Network Shares (Samba)</h2>
          <p className="text-slate-400 mt-1">Manage folders shared over the network to your Windows PC.</p>
        </div>
        <div className="flex items-center gap-2">
          <span className={`text-xs font-semibold px-3 py-1 rounded-full border ${modeBadge.cls}`}>
            {modeBadge.label}
          </span>
          <span
            className={`text-xs font-semibold px-3 py-1 rounded-full border ${
              wsddActive
                ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30'
                : 'bg-amber-500/10 text-amber-400 border-amber-500/30'
            }`}
          >
            {wsddActive ? 'Windows Discovery (wsdd) Active' : 'wsdd Inactive'}
          </span>
        </div>
      </div>

      <div className="bg-slate-800/50 border border-slate-700/50 rounded-xl overflow-hidden p-8 text-center">
        <div className="w-16 h-16 bg-indigo-500/10 text-indigo-400 rounded-2xl flex items-center justify-center text-3xl mx-auto mb-4 border border-indigo-500/20">
          📁
        </div>
        <h3 className="text-xl font-bold mb-2">SimpleNAS Main Pool</h3>
        <p className="text-slate-400 mb-6 max-w-md mx-auto">
          This exposes your entire MergerFS storage pool to your local network.
        </p>

        <div className="max-w-xs mx-auto space-y-4 mb-6 text-left">
          <div>
            <label className="block text-sm font-medium text-slate-400 mb-1">Network Share Name</label>
            <input
              type="text"
              value={shareName}
              onChange={(e) => setShareName(e.target.value.replace(/[^a-zA-Z0-9_-]/g, ''))}
              placeholder="e.g. SimpleNAS_Pool"
              className="w-full bg-slate-900 border border-slate-700 rounded-lg px-4 py-2 text-slate-200 focus:outline-none focus:border-indigo-500"
            />
            <p className="text-[10px] text-slate-500 mt-1 italic">
              This is the folder name you will see on the network.
            </p>
          </div>
          <div>
            <label className="block text-sm font-medium text-slate-400 mb-1">Network Username</label>
            <input
              type="text"
              disabled
              value="simplenas"
              className="w-full bg-slate-900 border border-slate-700 rounded-lg px-4 py-2 text-slate-500 cursor-not-allowed"
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-slate-400 mb-1">Network Password</label>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Enter a secure password..."
              className="w-full bg-slate-900 border border-slate-700 rounded-lg px-4 py-2 text-slate-200 focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 transition-colors"
            />
          </div>
        </div>

        <div className="max-w-md mx-auto mb-6 p-3 rounded-lg bg-indigo-500/10 border border-indigo-500/20 text-xs text-indigo-200 text-left">
          <strong>Windows 11 Tip:</strong> Modern Windows (24H2+) blocks unauthenticated Guest SMB shares by default. Use <strong>Set Password &amp; Enable (Recommended)</strong> with username <code className="bg-slate-800 px-1.5 py-0.5 rounded">simplenas</code> for hassle-free drive mapping.
        </div>

        <div className="flex flex-wrap gap-4 justify-center">
          <button
            onClick={handlePublic}
            disabled={saving}
            className="px-6 py-3 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-300 rounded-lg font-medium transition-all active:scale-95"
          >
            Enable (Public)
          </button>
          <button
            onClick={handlePrivate}
            disabled={saving}
            className="px-6 py-3 bg-indigo-500 hover:bg-indigo-600 disabled:opacity-50 text-white rounded-lg font-medium shadow-lg shadow-indigo-500/20 transition-all active:scale-95 flex items-center gap-2"
          >
            🔒 Set Password &amp; Enable (Recommended)
          </button>
        </div>

        <div className="mt-8 pt-8 border-t border-slate-700/50 text-left bg-slate-900/50 -mx-8 -mb-8 p-8">
          <h4 className="font-semibold text-slate-300 mb-2">How to connect from Windows:</h4>
          <ol className="list-decimal pl-5 text-slate-400 space-y-2 text-sm">
            <li>Open <strong>File Explorer</strong> (Win + E).</li>
            <li>Click on the address bar at the very top.</li>
            <li>
              Type{' '}
              <code className="bg-slate-800 px-2 py-0.5 rounded text-indigo-300">
                \\{window.location.hostname}\{shareName}
              </code>{' '}
              and press Enter.
            </li>
            <li>Right-click the folder and select &quot;Map network drive&quot; for easy access.</li>
          </ol>
        </div>
      </div>
    </div>
  );
}

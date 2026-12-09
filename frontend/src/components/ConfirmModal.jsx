export default function ConfirmModal({ modal, onClose }) {
  if (!modal) return null;

  const isDanger = modal.variant === 'danger';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
      <div className="bg-slate-900 border border-slate-700 rounded-2xl w-full max-w-md shadow-2xl p-6">
        <h3 className={`text-lg font-bold mb-2 ${isDanger ? 'text-rose-400' : 'text-amber-400'}`}>
          {modal.title}
        </h3>
        <p className="text-sm text-slate-300 whitespace-pre-line mb-6">{modal.message}</p>
        <div className="flex justify-end gap-3">
          <button
            onClick={onClose}
            className="px-4 py-2 text-slate-400 hover:text-white text-sm font-medium"
          >
            Cancel
          </button>
          <button
            onClick={() => {
              const fn = modal.onConfirm;
              onClose();
              fn();
            }}
            className={`px-5 py-2 rounded-lg text-sm font-bold text-white transition-colors ${
              isDanger ? 'bg-rose-500 hover:bg-rose-600' : 'bg-indigo-500 hover:bg-indigo-600'
            }`}
          >
            {modal.confirmLabel || 'Confirm'}
          </button>
        </div>
      </div>
    </div>
  );
}

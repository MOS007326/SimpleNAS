export default function Toast({ toasts, onDismiss }) {
  if (!toasts || toasts.length === 0) return null;

  return (
    <div className="fixed bottom-4 right-4 z-50 flex flex-col gap-2 max-w-md w-full pointer-events-none px-4">
      {toasts.map((toast) => {
        const tone =
          toast.type === 'error'
            ? 'bg-rose-950/95 border-rose-500/50 text-rose-200'
            : toast.type === 'warning'
              ? 'bg-amber-950/95 border-amber-500/50 text-amber-200'
              : 'bg-slate-900/95 border-emerald-500/50 text-emerald-200';

        return (
          <div
            key={toast.id}
            className={`pointer-events-auto border rounded-xl px-4 py-3 shadow-2xl backdrop-blur-md flex items-start justify-between gap-3 text-sm ${tone}`}
          >
            <span className="whitespace-pre-line">{toast.message}</span>
            <button
              onClick={() => onDismiss(toast.id)}
              className="text-slate-400 hover:text-white text-xs font-bold shrink-0"
              aria-label="Dismiss notification"
            >
              ✕
            </button>
          </div>
        );
      })}
    </div>
  );
}

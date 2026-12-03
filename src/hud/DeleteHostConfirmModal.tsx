import { AlertTriangle, Trash2 } from 'lucide-react';

interface DeleteHostConfirmModalProps {
  hostLabel: string;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export function DeleteHostConfirmModal({
  hostLabel,
  busy = false,
  onCancel,
  onConfirm,
}: DeleteHostConfirmModalProps): JSX.Element {
  return (
    <div
      className="fixed inset-0 z-[90] flex items-center justify-center bg-slate-950/75 backdrop-blur-sm p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="delete-host-confirm-title"
    >
      <div className="w-full max-w-sm rounded-2xl border border-rose-500/40 bg-slate-950/95 p-4 shadow-[0_0_32px_rgba(244,63,94,0.22)] space-y-3">
        <div className="flex items-center gap-2.5">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-rose-400/45 bg-rose-500/15 text-rose-300">
            <AlertTriangle className="h-4 w-4" />
          </span>
          <div className="min-w-0">
            <h3
              id="delete-host-confirm-title"
              className="text-sm font-bold text-rose-100"
            >
              호스트 삭제 확인
            </h3>
            <p className="text-[11px] text-slate-400 truncate">{hostLabel}</p>
          </div>
        </div>

        <p className="text-xs leading-relaxed text-slate-200">
          등록된 호스트{' '}
          <span className="font-semibold text-rose-200">{hostLabel}</span>을(를)
          삭제하시겠습니까? 활성 연결이 해제되며 등록된 호스트 목록에서
          제거됩니다.
        </p>

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-slate-800 disabled:opacity-50 transition"
          >
            취소
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onConfirm}
            className="inline-flex items-center gap-1.5 rounded-lg border border-rose-400/55 bg-rose-500/25 px-3 py-1.5 text-xs font-semibold text-rose-100 hover:bg-rose-500/40 disabled:opacity-50 transition"
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span>{busy ? '삭제 중...' : '삭제 확인'}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

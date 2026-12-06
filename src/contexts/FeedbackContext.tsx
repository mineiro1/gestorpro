import React, { createContext, useContext, useEffect, useState, useCallback, useRef } from 'react';
import { CheckCircle2, AlertCircle, AlertTriangle, Info, X, HelpCircle } from 'lucide-react';
import {
  subscribeToToasts,
  registerConfirmListener,
  showToast,
  confirmDialog,
  type ToastType,
  type ToastPayload,
  type ConfirmOptions,
} from '../lib/feedbackBus';

interface ToastItem {
  id: string;
  title?: string;
  message: string;
  type: ToastType;
  duration: number;
}

interface PendingConfirm {
  options: ConfirmOptions;
  resolve: (accepted: boolean) => void;
}

interface FeedbackContextValue {
  notify: (input: string | ToastPayload) => void;
  confirm: (input: string | ConfirmOptions) => Promise<boolean>;
}

const FeedbackContext = createContext<FeedbackContextValue>({
  notify: showToast,
  confirm: confirmDialog,
});

export function useFeedback() {
  return useContext(FeedbackContext);
}

const TOAST_META: Record<
  ToastType,
  {
    defaultTitle: string;
    icon: typeof CheckCircle2;
    iconWrapClass: string;
    barClass: string;
    titleClass: string;
  }
> = {
  success: {
    defaultTitle: 'Concluído',
    icon: CheckCircle2,
    iconWrapClass: 'bg-emerald-50 text-emerald-600 dark:bg-emerald-950/70 dark:text-emerald-400',
    barClass: 'bg-emerald-500',
    titleClass: 'text-emerald-800 dark:text-emerald-300',
  },
  error: {
    defaultTitle: 'Não foi possível concluir',
    icon: AlertCircle,
    iconWrapClass: 'bg-red-50 text-red-600 dark:bg-red-950/70 dark:text-red-400',
    barClass: 'bg-red-500',
    titleClass: 'text-red-800 dark:text-red-300',
  },
  warning: {
    defaultTitle: 'Atenção',
    icon: AlertTriangle,
    iconWrapClass: 'bg-amber-50 text-amber-600 dark:bg-amber-950/70 dark:text-amber-400',
    barClass: 'bg-amber-500',
    titleClass: 'text-amber-800 dark:text-amber-300',
  },
  info: {
    defaultTitle: 'RS Piscinas',
    icon: Info,
    iconWrapClass: 'bg-[#F3E8FF] text-[#6B21A8] dark:bg-[#2A1D47] dark:text-[#D8B4FE]',
    barClass: 'bg-[#7C3AED]',
    titleClass: 'text-[#581C87] dark:text-[#E9D5FF]',
  },
};

export const FeedbackProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [confirmQueue, setConfirmQueue] = useState<PendingConfirm[]>([]);
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const confirmBtnRef = useRef<HTMLButtonElement>(null);

  const dismissToast = useCallback((id: string) => {
    const existingTimer = timersRef.current.get(id);
    if (existingTimer) {
      clearTimeout(existingTimer);
      timersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  // Subscribe to toast bus & override window.alert globally so all legacy alerts become clean Royal Purple Toasts
  useEffect(() => {
    const unsubscribeToast = subscribeToToasts((incoming) => {
      setToasts((prev) => {
        const deduped = prev.filter((t) => t.message !== incoming.message);
        return [...deduped.slice(-3), incoming];
      });

      const timer = setTimeout(() => {
        dismissToast(incoming.id);
      }, incoming.duration);
      timersRef.current.set(incoming.id, timer);
    });

    const unsubscribeConfirm = registerConfirmListener((options, resolve) => {
      setConfirmQueue((prev) => [...prev, { options, resolve }]);
    });

    const originalAlert = window.alert;
    window.alert = (message?: any) => {
      const text = typeof message === 'string' ? message : String(message ?? '');
      showToast(text);
    };

    return () => {
      unsubscribeToast();
      unsubscribeConfirm();
      window.alert = originalAlert;
      timersRef.current.forEach((timer) => clearTimeout(timer));
      timersRef.current.clear();
    };
  }, [dismissToast]);

  const activeConfirm = confirmQueue[0] || null;

  const resolveCurrentConfirm = useCallback((accepted: boolean) => {
    setConfirmQueue((prev) => {
      if (prev.length === 0) return prev;
      const [current, ...rest] = prev;
      current.resolve(accepted);
      return rest;
    });
  }, []);

  useEffect(() => {
    if (!activeConfirm) return;
    const focusTimer = setTimeout(() => confirmBtnRef.current?.focus(), 30);

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        resolveCurrentConfirm(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      clearTimeout(focusTimer);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [activeConfirm, resolveCurrentConfirm]);

  const isDanger = activeConfirm?.options.tone === 'danger';

  return (
    <FeedbackContext.Provider value={{ notify: showToast, confirm: confirmDialog }}>
      {children}

      {/* Royal Purple Toast Stack */}
      <div
        aria-live="polite"
        aria-atomic="false"
        className="fixed z-[130] top-4 right-4 left-4 sm:left-auto sm:w-[390px] flex flex-col gap-2.5 pointer-events-none"
      >
        {toasts.map((item) => {
          const meta = TOAST_META[item.type];
          const Icon = meta.icon;
          return (
            <div
              key={item.id}
              role={item.type === 'error' ? 'alert' : 'status'}
              className="pointer-events-auto rs-card overflow-hidden shadow-lg shadow-[#2E0B5C]/12 dark:shadow-black/50 transition-all duration-200"
            >
              <div className="p-3.5 sm:p-4 flex items-start gap-3">
                <div className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${meta.iconWrapClass}`}>
                  <Icon size={18} />
                </div>
                <div className="min-w-0 flex-1 pt-0.5">
                  <p className={`text-xs font-bold leading-snug ${meta.titleClass}`}>
                    {item.title || meta.defaultTitle}
                  </p>
                  <p className="text-xs sm:text-[13px] text-[#1E1B2E] dark:text-[#EDE8F7] mt-0.5 leading-relaxed whitespace-pre-line break-words">
                    {item.message}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => dismissToast(item.id)}
                  className="p-1.5 -mt-0.5 -mr-1 rounded-lg text-[#6B6782] dark:text-[#A89EC0] hover:bg-[#F3E8FF] dark:hover:bg-[#261B40] transition-colors cursor-pointer shrink-0"
                  aria-label="Fechar notificação"
                >
                  <X size={15} />
                </button>
              </div>
              <div className={`h-0.5 w-full opacity-80 ${meta.barClass}`} />
            </div>
          );
        })}
      </div>

      {/* Royal Purple Confirm Dialog */}
      {activeConfirm && (
        <div
          className="fixed inset-0 z-[140] bg-[#140729]/65 backdrop-blur-xs flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="rs-confirm-title"
          aria-describedby="rs-confirm-message"
          onClick={() => resolveCurrentConfirm(false)}
        >
          <div
            className="w-full max-w-md rs-card overflow-hidden shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className={`h-1.5 ${isDanger ? 'bg-gradient-to-r from-red-600 to-rose-500' : 'bg-gradient-to-r from-[#581C87] via-[#6B21A8] to-[#7C3AED]'}`} />
            <div className="p-5 sm:p-6">
              <div className="flex items-start gap-3.5">
                <div
                  className={`w-11 h-11 rounded-xl flex items-center justify-center shrink-0 ${
                    isDanger
                      ? 'bg-red-50 text-red-600 dark:bg-red-950/70 dark:text-red-400'
                      : 'bg-[#F3E8FF] text-[#6B21A8] dark:bg-[#2A1D47] dark:text-[#D8B4FE]'
                  }`}
                >
                  {isDanger ? <AlertTriangle size={22} /> : <HelpCircle size={22} />}
                </div>
                <div className="min-w-0 flex-1">
                  <h3
                    id="rs-confirm-title"
                    className="text-base sm:text-lg font-extrabold text-[#1E1B2E] dark:text-[#F4F1FA] leading-snug"
                  >
                    {activeConfirm.options.title || (isDanger ? 'Confirmar exclusão' : 'Confirmar ação')}
                  </h3>
                  <p
                    id="rs-confirm-message"
                    className="text-sm text-[#6B6782] dark:text-[#A89EC0] mt-1.5 leading-relaxed whitespace-pre-line"
                  >
                    {activeConfirm.options.message}
                  </p>
                </div>
              </div>

              <div className="mt-6 flex items-center justify-end gap-2.5">
                <button
                  type="button"
                  onClick={() => resolveCurrentConfirm(false)}
                  className="px-4 py-2.5 rounded-xl text-sm font-semibold border border-[#DDD6EB] dark:border-[#362A54] bg-white dark:bg-[#1E1631] text-[#1E1B2E] dark:text-[#EDE8F7] hover:bg-[#F5F4F9] dark:hover:bg-[#2A1F45] transition-colors cursor-pointer whitespace-nowrap"
                >
                  {activeConfirm.options.cancelLabel || 'Cancelar'}
                </button>
                <button
                  ref={confirmBtnRef}
                  type="button"
                  onClick={() => resolveCurrentConfirm(true)}
                  className={`px-4 py-2.5 rounded-xl text-sm font-bold text-white shadow-sm transition-colors cursor-pointer whitespace-nowrap ${
                    isDanger
                      ? 'bg-red-600 hover:bg-red-700'
                      : 'bg-[#6B21A8] hover:bg-[#581C87]'
                  }`}
                >
                  {activeConfirm.options.confirmLabel || (isDanger ? 'Confirmar exclusão' : 'Confirmar')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </FeedbackContext.Provider>
  );
};

export type ToastType = 'success' | 'error' | 'warning' | 'info';

export interface ToastPayload {
  id?: string;
  title?: string;
  message: string;
  type?: ToastType;
  duration?: number;
}

export interface ConfirmOptions {
  title?: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: 'primary' | 'danger';
}

type ToastListener = (payload: Required<Pick<ToastPayload, 'id' | 'message' | 'type' | 'duration'>> & Pick<ToastPayload, 'title'>) => void;
type ConfirmListener = (options: ConfirmOptions, resolve: (accepted: boolean) => void) => void;

const toastListeners = new Set<ToastListener>();
let activeConfirmListener: ConfirmListener | null = null;

function generateId(): string {
  return `toast_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export function inferToastType(message: string): ToastType {
  const lower = (message || '').toLowerCase();
  if (
    lower.includes('erro') ||
    lower.includes('falha') ||
    lower.includes('não foi possível') ||
    lower.includes('nao foi possivel') ||
    lower.includes('inválid') ||
    lower.includes('invalid') ||
    lower.includes('negado') ||
    lower.includes('bloquead') ||
    lower.includes('expirad')
  ) {
    return 'error';
  }
  if (
    lower.includes('sucesso') ||
    lower.includes('salvo') ||
    lower.includes('salva') ||
    lower.includes('enviad') ||
    lower.includes('atualizad') ||
    lower.includes('concluíd') ||
    lower.includes('concluid') ||
    lower.includes('cadastrad') ||
    lower.includes('copiad') ||
    lower.includes('confirmad') ||
    lower.includes('removido') ||
    lower.includes('removida') ||
    lower.includes('excluíd') ||
    lower.includes('excluid') ||
    lower.includes('pronto')
  ) {
    return 'success';
  }
  if (
    lower.includes('atenção') ||
    lower.includes('atencao') ||
    lower.includes('aviso') ||
    lower.includes('selecione') ||
    lower.includes('preencha') ||
    lower.includes('informe') ||
    lower.includes('nenhum') ||
    lower.includes('aguarde') ||
    lower.includes('obrigatóri') ||
    lower.includes('obrigatori')
  ) {
    return 'warning';
  }
  return 'info';
}

export function subscribeToToasts(listener: ToastListener): () => void {
  toastListeners.add(listener);
  return () => {
    toastListeners.delete(listener);
  };
}

export function registerConfirmListener(listener: ConfirmListener): () => void {
  activeConfirmListener = listener;
  return () => {
    if (activeConfirmListener === listener) {
      activeConfirmListener = null;
    }
  };
}

export function showToast(input: string | ToastPayload): void {
  const payload: ToastPayload = typeof input === 'string' ? { message: input } : input;
  const cleanMessage = String(payload.message ?? '').trim();
  if (!cleanMessage) return;

  const type = payload.type || inferToastType(cleanMessage);
  const duration = payload.duration ?? (type === 'error' ? 6000 : 4200);

  const normalized = {
    id: payload.id || generateId(),
    title: payload.title,
    message: cleanMessage,
    type,
    duration,
  };

  if (toastListeners.size === 0) {
    console.info(`[Toast:${type}]`, cleanMessage);
    return;
  }

  toastListeners.forEach((listener) => listener(normalized));
}

export const toast = {
  show: showToast,
  success: (message: string, title?: string) => showToast({ message, title, type: 'success' }),
  error: (message: string, title?: string) => showToast({ message, title, type: 'error' }),
  warning: (message: string, title?: string) => showToast({ message, title, type: 'warning' }),
  info: (message: string, title?: string) => showToast({ message, title, type: 'info' }),
};

export function confirmDialog(input: string | ConfirmOptions): Promise<boolean> {
  const options: ConfirmOptions =
    typeof input === 'string'
      ? {
          message: input,
          tone: /excluir|remover|deletar|apagar/i.test(input) ? 'danger' : 'primary',
        }
      : input;

  if (!activeConfirmListener) {
    return Promise.resolve(false);
  }

  return new Promise<boolean>((resolve) => {
    activeConfirmListener?.(options, resolve);
  });
}

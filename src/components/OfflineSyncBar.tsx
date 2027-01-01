import React, { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  WifiOff,
  CloudUpload,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  Camera,
  Droplets,
  Trash2,
  X,
  Clock,
  MessageSquare,
  ListChecks,
} from 'lucide-react';
import {
  OfflineSyncSnapshotState,
  OfflineVisitRecord,
  getOfflineSyncState,
  pruneExpiredDrafts,
  refreshOfflineQueueState,
  removePendingVisit,
  setOnlineStatus,
  subscribeOfflineSync,
  syncPendingVisitsNow,
} from '../lib/offlineSyncEngine';
import { confirmDialog, toast } from '../lib/feedbackBus';

interface OfflineSyncBarProps {
  /** Oculta a barra para clientes finais, mas ainda exibe se estiverem sem sinal */
  isClientRole?: boolean;
}

export default function OfflineSyncBar({ isClientRole = false }: OfflineSyncBarProps) {
  const queryClient = useQueryClient();
  const [syncState, setSyncState] = useState<OfflineSyncSnapshotState>(() =>
    getOfflineSyncState()
  );
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [retryingItemId, setRetryingItemId] = useState<string | null>(null);
  const previousOnlineRef = useRef<boolean>(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );

  const runAutoSync = async (silentIfEmpty = true, includeErrors = false) => {
    if (typeof navigator !== 'undefined' && !navigator.onLine) return;
    const result = await syncPendingVisitsNow({ includeErrors });
    if (result.syncedCount > 0) {
      queryClient.invalidateQueries({ queryKey: ['routeData'] });
      queryClient.invalidateQueries({ queryKey: ['visits'] });
      queryClient.invalidateQueries({ queryKey: ['clients'] });
      queryClient.invalidateQueries({ queryKey: ['oneoffjobs'] });
      toast.success(
        `${result.syncedCount} visita${result.syncedCount > 1 ? 's' : ''} offline sincronizada${
          result.syncedCount > 1 ? 's' : ''
        } com sucesso!`,
        'Sincronização concluída'
      );
    } else if (!silentIfEmpty && result.failedCount > 0) {
      toast.warning(
        `${result.failedCount} visita(s) não puderam ser enviadas agora. Verifique a fila offline.`,
        'Sincronização pendente'
      );
    }
  };

  useEffect(() => {
    const unsubscribe = subscribeOfflineSync(setSyncState);

    // Carrega fila existente (migrando legado se houver) e limpa rascunhos expirados
    refreshOfflineQueueState().then((items) => {
      if (items.length > 0 && navigator.onLine) {
        runAutoSync(true, false);
      }
    });
    pruneExpiredDrafts();

    const handleOnline = () => {
      setOnlineStatus(true);
      if (!previousOnlineRef.current) {
        toast.info('Conexão restabelecida. Verificando visitas salvas offline...');
      }
      previousOnlineRef.current = true;
      runAutoSync(true, false);
    };

    const handleOffline = () => {
      setOnlineStatus(false);
      if (previousOnlineRef.current) {
        toast.warning(
          'Sem sinal de internet. Você pode continuar registrando visitas e parâmetros normalmente — tudo será salvo no aparelho.',
          'Modo Offline Ativo'
        );
      }
      previousOnlineRef.current = false;
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible' && navigator.onLine) {
        refreshOfflineQueueState().then((items) => {
          if (items.some((i) => i.status === 'pending')) {
            runAutoSync(true, false);
          }
        });
      }
    };

    const handleSwMessage = (event: MessageEvent) => {
      if (event.data && event.data.type === 'TRIGGER_OFFLINE_SYNC') {
        if (navigator.onLine) {
          runAutoSync(true, false);
        }
      }
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    document.addEventListener('visibilitychange', handleVisibility);
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', handleSwMessage);
    }

    // Re-tentativa periódica a cada 45s quando online e com itens pendentes
    const intervalId = window.setInterval(() => {
      const current = getOfflineSyncState();
      if (navigator.onLine && !current.isSyncing && current.pendingVisits.some((v) => v.status === 'pending')) {
        runAutoSync(true, false);
      }
    }, 45000);

    return () => {
      unsubscribe();
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      document.removeEventListener('visibilitychange', handleVisibility);
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.removeEventListener('message', handleSwMessage);
      }
      window.clearInterval(intervalId);
    };
  }, [queryClient]);

  const handleManualSyncAll = async () => {
    if (!navigator.onLine) {
      toast.warning('Sem conexão no momento. Assim que o sinal voltar, o envio será feito automaticamente.');
      return;
    }
    const result = await syncPendingVisitsNow({ includeErrors: true });
    if (result.syncedCount > 0) {
      queryClient.invalidateQueries({ queryKey: ['routeData'] });
      queryClient.invalidateQueries({ queryKey: ['visits'] });
      queryClient.invalidateQueries({ queryKey: ['clients'] });
      queryClient.invalidateQueries({ queryKey: ['oneoffjobs'] });
      toast.success(
        `${result.syncedCount} visita${result.syncedCount > 1 ? 's' : ''} enviada${
          result.syncedCount > 1 ? 's' : ''
        } com sucesso!`
      );
    } else if (result.failedCount > 0) {
      toast.error(
        `Não foi possível sincronizar ${result.failedCount} visita(s). Verifique o detalhe na fila.`
      );
    } else {
      toast.info('Nenhuma visita pendente para enviar.');
    }
  };

  const handleRetrySingle = async (item: OfflineVisitRecord) => {
    if (!navigator.onLine) {
      toast.warning('Você ainda está sem sinal de internet.');
      return;
    }
    setRetryingItemId(item.id);
    try {
      const result = await syncPendingVisitsNow({ onlyId: item.id, includeErrors: true });
      if (result.syncedCount > 0) {
        queryClient.invalidateQueries({ queryKey: ['routeData'] });
        queryClient.invalidateQueries({ queryKey: ['visits'] });
        toast.success(`Visita de ${item.clientName} sincronizada com sucesso!`);
      } else if (result.errors.length > 0) {
        toast.error(result.errors[0].error || 'Erro ao tentar sincronizar a visita.');
      }
    } finally {
      setRetryingItemId(null);
    }
  };

  const handleRemoveSingle = async (item: OfflineVisitRecord) => {
    const confirmed = await confirmDialog({
      title: 'Descartar visita salva offline',
      message: `Tem certeza que deseja descartar o registro offline de ${item.clientName}? Os dados e fotos desta visita ainda não foram enviados ao servidor.`,
      confirmLabel: 'Descartar registro',
      tone: 'danger',
    });
    if (!confirmed) return;
    await removePendingVisit(item.id);
    queryClient.invalidateQueries({ queryKey: ['routeData'] });
    toast.info(`Registro offline de ${item.clientName} removido da fila.`);
  };

  const { isOnline, isSyncing, pendingCount, errorCount, pendingVisits } = syncState;

  // Para clientes finais, exibe apenas se estiver realmente offline
  if (isClientRole && isOnline) return null;

  // Quando tudo está online e sem fila pendente, não polui a interface
  if (isOnline && pendingCount === 0 && !isSyncing) {
    return null;
  }

  const formatTimeShort = (iso?: string) => {
    if (!iso) return '';
    try {
      return new Date(iso).toLocaleTimeString('pt-BR', {
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return '';
    }
  };

  const formatRouteDate = (yyyyMmDd?: string) => {
    if (!yyyyMmDd) return '';
    const parts = yyyyMmDd.split('-');
    if (parts.length === 3) return `${parts[2]}/${parts[1]}/${parts[0]}`;
    return yyyyMmDd;
  };

  return (
    <>
      <div
        className={`border-b px-4 py-2.5 flex flex-wrap items-center justify-between gap-2.5 text-xs sm:text-sm transition-colors shrink-0 z-40 ${
          !isOnline
            ? 'bg-amber-50 dark:bg-amber-950/60 border-amber-200 dark:border-amber-800/70 text-amber-950 dark:text-amber-100'
            : errorCount > 0
            ? 'bg-red-50 dark:bg-red-950/60 border-red-200 dark:border-red-800/70 text-red-900 dark:text-red-100'
            : 'bg-[#F5F0FF] dark:bg-[#24163F] border-[#DDD6EB] dark:border-[#3D2866] text-[#2E0B5C] dark:text-purple-100'
        }`}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <div
            className={`w-7 h-7 rounded-lg flex items-center justify-center shrink-0 ${
              !isOnline
                ? 'bg-amber-200/80 dark:bg-amber-800/60 text-amber-900 dark:text-amber-100'
                : errorCount > 0
                ? 'bg-red-200/80 dark:bg-red-800/60 text-red-800 dark:text-red-100'
                : 'bg-[#6B21A8]/15 dark:bg-purple-500/25 text-[#6B21A8] dark:text-purple-200'
            }`}
          >
            {!isOnline ? (
              <WifiOff size={15} />
            ) : isSyncing ? (
              <RefreshCw size={15} className="animate-spin" />
            ) : errorCount > 0 ? (
              <AlertTriangle size={15} />
            ) : (
              <CloudUpload size={15} />
            )}
          </div>
          <div className="min-w-0">
            {!isOnline ? (
              <p className="font-bold leading-snug">
                Modo Offline Ativo
                {pendingCount > 0
                  ? ` · ${pendingCount} visita${pendingCount > 1 ? 's' : ''} salva${
                      pendingCount > 1 ? 's' : ''
                    } no aparelho`
                  : ' · Registre visitas e parâmetros normalmente'}
              </p>
            ) : isSyncing ? (
              <p className="font-bold leading-snug">
                Sincronizando {pendingCount} visita{pendingCount > 1 ? 's' : ''} offline...
              </p>
            ) : errorCount > 0 ? (
              <p className="font-bold leading-snug">
                {pendingCount} visita{pendingCount > 1 ? 's' : ''} na fila offline ({errorCount}{' '}
                com falha de envio)
              </p>
            ) : (
              <p className="font-bold leading-snug">
                {pendingCount} visita{pendingCount > 1 ? 's' : ''} aguardando sincronização
              </p>
            )}
          </div>
        </div>

        {!isClientRole && (
          <div className="flex items-center gap-2 shrink-0">
            {pendingCount > 0 && (
              <button
                type="button"
                onClick={() => setDrawerOpen(true)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/90 dark:bg-white/10 border border-current/20 font-bold text-xs hover:bg-white dark:hover:bg-white/20 transition-colors cursor-pointer"
              >
                <ListChecks size={14} />
                <span>Ver fila ({pendingCount})</span>
              </button>
            )}
            {isOnline && pendingCount > 0 && (
              <button
                type="button"
                onClick={handleManualSyncAll}
                disabled={isSyncing}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#6B21A8] hover:bg-[#581C87] text-white font-bold text-xs shadow-xs transition-colors disabled:opacity-60 cursor-pointer"
              >
                <RefreshCw size={13} className={isSyncing ? 'animate-spin' : ''} />
                <span>{isSyncing ? 'Enviando...' : 'Sincronizar agora'}</span>
              </button>
            )}
          </div>
        )}
      </div>

      {/* Modal / Central da Fila Offline */}
      {drawerOpen && (
        <div className="fixed inset-0 bg-black/55 backdrop-blur-[2px] flex items-center justify-center p-4 z-50">
          <div className="bg-white dark:bg-[#171126] rounded-2xl max-w-2xl w-full max-h-[88vh] flex flex-col border border-[#E6E2F0] dark:border-[#2E2348] shadow-2xl overflow-hidden">
            <div className="px-5 py-4 border-b border-[#E6E2F0] dark:border-[#2E2348] flex items-center justify-between gap-3 bg-[#FAF8FF] dark:bg-[#1E1631]">
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-10 h-10 rounded-xl bg-[#6B21A8] text-white flex items-center justify-center shrink-0 shadow-xs">
                  <CloudUpload size={20} />
                </div>
                <div className="min-w-0">
                  <h2 className="text-base sm:text-lg font-extrabold text-[#1E1B2E] dark:text-white truncate">
                    Fila de Sincronização Offline
                  </h2>
                  <p className="text-xs text-[#6B6782] dark:text-[#A89EC0]">
                    {isOnline
                      ? 'Sinal disponível — seus registros serão enviados com segurança.'
                      : 'Sem internet — registros protegidos no armazenamento interno do aparelho.'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setDrawerOpen(false)}
                className="p-2 rounded-lg text-[#6B6782] hover:bg-[#EFEBF7] dark:hover:bg-white/10 transition-colors cursor-pointer"
                aria-label="Fechar fila offline"
              >
                <X size={18} />
              </button>
            </div>

            <div className="p-4 sm:p-5 overflow-y-auto flex-1 space-y-3">
              {pendingVisits.length === 0 ? (
                <div className="text-center py-10 space-y-2">
                  <CheckCircle2 size={36} className="text-emerald-500 mx-auto" />
                  <p className="font-bold text-[#1E1B2E] dark:text-white">
                    Tudo sincronizado!
                  </p>
                  <p className="text-xs text-[#6B6782] dark:text-[#A89EC0]">
                    Nenhuma visita pendente no dispositivo.
                  </p>
                </div>
              ) : (
                pendingVisits.map((item) => {
                  const isItemSyncing =
                    item.status === 'syncing' || retryingItemId === item.id;
                  const paramsList = (item.poolParametersSummary || []).filter(
                    (p) => p.cloro || p.ph || p.alcalinidade || p.acidoCianurico
                  );

                  return (
                    <div
                      key={item.id}
                      className={`rounded-xl border p-4 space-y-2.5 transition-colors ${
                        item.status === 'error'
                          ? 'border-red-200 dark:border-red-800/60 bg-red-50/60 dark:bg-red-950/30'
                          : 'border-[#E6E2F0] dark:border-[#2E2348] bg-[#FAF9FC] dark:bg-[#1E1631]'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <h3 className="font-bold text-sm sm:text-base text-[#1E1B2E] dark:text-white truncate">
                              {item.clientName}
                            </h3>
                            {item.poolCount > 1 && (
                              <span className="inline-flex items-center gap-1 text-[11px] font-bold px-2 py-0.5 rounded-md bg-[#F3E8FF] text-[#6B21A8] border border-[#E9D5FF]">
                                <Droplets size={11} />
                                {item.poolCount} piscinas
                              </span>
                            )}
                            {item.isOneOffJob && (
                              <span className="text-[11px] font-bold px-2 py-0.5 rounded-md bg-blue-50 text-blue-700 border border-blue-200">
                                Serviço Avulso
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-3 flex-wrap text-xs text-[#6B6782] dark:text-[#A89EC0] mt-1">
                            <span className="inline-flex items-center gap-1">
                              <Clock size={12} />
                              Rota {formatRouteDate(item.time)} · salvo às{' '}
                              {formatTimeShort(item.createdAt)}
                            </span>
                            {item.photoUrls.length > 0 && (
                              <span className="inline-flex items-center gap-1 font-semibold text-[#5B21B6] dark:text-purple-300">
                                <Camera size={12} />
                                {item.photoUrls.length} foto
                                {item.photoUrls.length > 1 ? 's' : ''}
                              </span>
                            )}
                            {item.sendWhatsApp && (
                              <span className="inline-flex items-center gap-1 font-semibold text-emerald-700 dark:text-emerald-300">
                                <MessageSquare size={12} />
                                WhatsApp agendado
                              </span>
                            )}
                          </div>
                        </div>

                        <span
                          className={`text-[11px] font-bold px-2.5 py-1 rounded-md shrink-0 ${
                            isItemSyncing
                              ? 'bg-purple-100 text-[#6B21A8]'
                              : item.status === 'error'
                              ? 'bg-red-100 text-red-700'
                              : 'bg-amber-100 text-amber-800'
                          }`}
                        >
                          {isItemSyncing
                            ? 'Enviando...'
                            : item.status === 'error'
                            ? 'Falha no envio'
                            : 'Aguardando envio'}
                        </span>
                      </div>

                      {paramsList.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 pt-0.5">
                          {paramsList.map((p, idx) => (
                            <div
                              key={idx}
                              className="inline-flex items-center gap-1.5 text-[11px] bg-white dark:bg-[#171126] border border-[#E6E2F0] dark:border-[#342754] rounded-lg px-2.5 py-1 text-[#1E1B2E] dark:text-purple-100 font-mono"
                            >
                              {item.poolCount > 1 && (
                                <span className="font-sans font-bold text-[#6B21A8] dark:text-purple-300">
                                  {p.poolName}:
                                </span>
                              )}
                              {p.cloro && <span>Cl {p.cloro}</span>}
                              {p.ph && <span>pH {p.ph}</span>}
                              {p.alcalinidade && <span>Alc {p.alcalinidade}</span>}
                              {p.acidoCianurico && <span>Cia {p.acidoCianurico}</span>}
                            </div>
                          ))}
                        </div>
                      )}

                      {item.lastError && (
                        <div className="text-xs text-red-700 dark:text-red-300 bg-red-100/70 dark:bg-red-900/30 border border-red-200 dark:border-red-800/60 rounded-lg px-3 py-2 flex items-start gap-2">
                          <AlertTriangle size={14} className="shrink-0 mt-0.5" />
                          <span>{item.lastError}</span>
                        </div>
                      )}

                      <div className="flex items-center justify-end gap-2 pt-1">
                        <button
                          type="button"
                          onClick={() => handleRemoveSingle(item)}
                          disabled={isItemSyncing}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold text-red-600 hover:bg-red-50 dark:hover:bg-red-900/30 border border-transparent hover:border-red-200 transition-colors disabled:opacity-50 cursor-pointer"
                        >
                          <Trash2 size={13} />
                          <span>Descartar</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleRetrySingle(item)}
                          disabled={!isOnline || isItemSyncing || isSyncing}
                          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-bold bg-[#6B21A8] hover:bg-[#581C87] text-white transition-colors disabled:opacity-50 cursor-pointer"
                        >
                          <RefreshCw
                            size={13}
                            className={isItemSyncing ? 'animate-spin' : ''}
                          />
                          <span>{isItemSyncing ? 'Enviando...' : 'Enviar agora'}</span>
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            <div className="px-5 py-3.5 border-t border-[#E6E2F0] dark:border-[#2E2348] bg-[#FAF9FC] dark:bg-[#1E1631] flex items-center justify-between gap-3">
              <span className="text-xs text-[#6B6782] dark:text-[#A89EC0]">
                {pendingVisits.length} registro{pendingVisits.length !== 1 ? 's' : ''} salvo
                {pendingVisits.length !== 1 ? 's' : ''} no aparelho
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setDrawerOpen(false)}
                  className="px-4 py-2 rounded-lg text-xs font-semibold text-[#5B21B6] dark:text-purple-200 bg-white dark:bg-white/10 border border-[#D8D0E8] dark:border-white/15 hover:bg-[#F5F0FF] cursor-pointer"
                >
                  Fechar
                </button>
                {pendingVisits.length > 0 && (
                  <button
                    type="button"
                    onClick={handleManualSyncAll}
                    disabled={!isOnline || isSyncing}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-bold bg-[#6B21A8] hover:bg-[#581C87] text-white shadow-xs transition-colors disabled:opacity-50 cursor-pointer"
                  >
                    <RefreshCw size={13} className={isSyncing ? 'animate-spin' : ''} />
                    <span>{isSyncing ? 'Sincronizando...' : 'Sincronizar Tudo'}</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

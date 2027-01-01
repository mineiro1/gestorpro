import React, { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import {
  CheckCircle2,
  XCircle,
  Clock,
  MapPin,
  FileText,
  Calendar,
  Building2,
  AlertCircle,
  Loader2,
  ShieldCheck,
} from 'lucide-react';
import {
  fetchPublicQuoteByToken,
  respondPublicQuoteByToken,
  type PublicQuotePayload,
} from '../lib/quotesApi';

function formatCurrency(val: number): string {
  return Number(val || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

function formatDateBr(dateStr?: string | null): string {
  if (!dateStr) return '';
  const clean = dateStr.slice(0, 10);
  const parts = clean.split('-');
  if (parts.length === 3) return `${parts[2]}/${parts[1]}/${parts[0]}`;
  try {
    return new Date(dateStr).toLocaleDateString('pt-BR');
  } catch {
    return dateStr;
  }
}

function formatDateTimeBr(iso?: string | null): string {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleString('pt-BR', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

export default function PublicQuotePage() {
  const { token } = useParams<{ token: string }>();
  const [quote, setQuote] = useState<PublicQuotePayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState('');

  const [approverName, setApproverName] = useState('');
  const [showRejectBox, setShowRejectBox] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  const [submitting, setSubmitting] = useState<'approve' | 'reject' | null>(null);
  const [actionError, setActionError] = useState('');

  useEffect(() => {
    let active = true;
    async function load() {
      if (!token) {
        setErrorMsg('Link de orçamento inválido.');
        setLoading(false);
        return;
      }
      setLoading(true);
      setErrorMsg('');
      try {
        const data = await fetchPublicQuoteByToken(token);
        if (!active) return;
        setQuote(data);
        setApproverName(data.clientName || '');
      } catch (err: any) {
        if (!active) return;
        setErrorMsg(err?.message || 'Não foi possível localizar este orçamento.');
      } finally {
        if (active) setLoading(false);
      }
    }
    load();
    return () => {
      active = false;
    };
  }, [token]);

  const handleDecision = async (decision: 'approve' | 'reject') => {
    if (!token || !quote) return;
    setSubmitting(decision);
    setActionError('');
    try {
      const updated = await respondPublicQuoteByToken(token, {
        decision,
        approverName: approverName.trim() || quote.clientName,
        reason: decision === 'reject' ? rejectReason.trim() : undefined,
      });
      setQuote(updated);
      setShowRejectBox(false);
    } catch (err: any) {
      setActionError(err?.message || 'Não foi possível registrar sua resposta. Tente novamente.');
    } finally {
      setSubmitting(null);
    }
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-[#F5F3FA] flex flex-col items-center justify-center p-6 text-center">
        <div className="w-12 h-12 rounded-2xl bg-[#6B21A8] text-white flex items-center justify-center shadow-lg mb-4">
          <Loader2 size={24} className="animate-spin" />
        </div>
        <p className="text-sm font-semibold text-[#1E1B2E]">Carregando orçamento...</p>
      </div>
    );
  }

  if (errorMsg || !quote) {
    return (
      <div className="min-h-screen bg-[#F5F3FA] flex items-center justify-center p-5">
        <div className="max-w-md w-full bg-white rounded-2xl border border-[#E6E2F0] shadow-sm p-8 text-center space-y-4">
          <div className="w-14 h-14 rounded-2xl bg-red-50 text-red-600 flex items-center justify-center mx-auto">
            <AlertCircle size={28} />
          </div>
          <h1 className="text-lg font-bold text-[#1E1B2E]">Orçamento indisponível</h1>
          <p className="text-sm text-[#6B6782] leading-relaxed">
            {errorMsg || 'Este link de orçamento não foi encontrado ou já foi removido pela empresa.'}
          </p>
        </div>
      </div>
    );
  }

  const isPending = quote.status === 'pendente' && !quote.expired;
  const isApproved = quote.status === 'aprovado' || quote.status === 'agendado';
  const isRejected = quote.status === 'recusado';

  return (
    <div className="min-h-screen bg-[#F5F3FA] py-6 px-4 sm:py-10">
      <div className="max-w-xl mx-auto space-y-4">
        {/* Card principal */}
        <div className="bg-white rounded-2xl border border-[#E6E2F0] shadow-sm overflow-hidden">
          <div className="h-2 bg-gradient-to-r from-[#581C87] via-[#6B21A8] to-[#7C3AED]" />

          {/* Cabeçalho da empresa */}
          <div className="p-5 sm:p-6 border-b border-[#EFEBF7] flex items-center justify-between gap-4">
            <div className="flex items-center gap-3 min-w-0">
              {quote.logoUrl ? (
                <img
                  src={quote.logoUrl}
                  alt={quote.companyName}
                  className="w-12 h-12 rounded-xl object-contain border border-[#EFEBF7] bg-[#FAF9FC] p-1 shrink-0"
                />
              ) : (
                <div className="w-12 h-12 rounded-xl bg-[#6B21A8] text-white flex items-center justify-center shrink-0 shadow-xs">
                  <Building2 size={22} />
                </div>
              )}
              <div className="min-w-0">
                <p className="text-[11px] font-bold uppercase tracking-wider text-[#6B21A8]">
                  Orçamento de Serviço Avulso
                </p>
                <h1 className="text-lg font-extrabold text-[#1E1B2E] truncate">
                  {quote.companyName}
                </h1>
              </div>
            </div>

            <div>
              {isApproved && (
                <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-700 text-xs font-bold">
                  <CheckCircle2 size={14} />
                  {quote.status === 'agendado' ? 'Agendado' : 'Aprovado'}
                </span>
              )}
              {isRejected && (
                <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs font-bold">
                  <XCircle size={14} />
                  Recusado
                </span>
              )}
              {quote.status === 'pendente' && quote.expired && (
                <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-gray-100 border border-gray-200 text-gray-700 text-xs font-bold">
                  <Clock size={14} />
                  Expirado
                </span>
              )}
              {isPending && (
                <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-800 text-xs font-bold">
                  <Clock size={14} />
                  Aguardando
                </span>
              )}
            </div>
          </div>

          {/* Conteúdo do orçamento */}
          <div className="p-5 sm:p-6 space-y-5">
            <div className="space-y-1">
              <p className="text-xs font-semibold text-[#6B6782]">
                Para: <span className="text-[#1E1B2E] font-bold">{quote.clientName}</span>
                {quote.clientPhoneMasked ? ` (${quote.clientPhoneMasked})` : ''}
              </p>
              <h2 className="text-xl font-extrabold text-[#1E1B2E] leading-snug">
                {quote.title}
              </h2>
              {quote.address && (
                <p className="text-xs text-[#6B6782] flex items-center gap-1.5 pt-1">
                  <MapPin size={14} className="text-[#6B21A8] shrink-0" />
                  <span>{quote.address}</span>
                </p>
              )}
            </div>

            {quote.description && (
              <div className="rounded-xl bg-[#FAF9FC] border border-[#EFEBF7] p-4">
                <p className="text-[11px] font-bold uppercase tracking-wider text-[#6B6782] mb-1.5 flex items-center gap-1.5">
                  <FileText size={13} className="text-[#6B21A8]" />
                  Descrição do Serviço
                </p>
                <p className="text-sm text-[#1E1B2E] whitespace-pre-line leading-relaxed">
                  {quote.description}
                </p>
              </div>
            )}

            {Array.isArray(quote.items) && quote.items.length > 0 && (
              <div className="rounded-xl border border-[#EFEBF7] overflow-hidden">
                <div className="bg-[#FAF9FC] px-4 py-2.5 border-b border-[#EFEBF7] text-[11px] font-bold uppercase tracking-wider text-[#6B6782]">
                  Itens Inclusos
                </div>
                <div className="divide-y divide-[#EFEBF7]">
                  {quote.items.map((item, idx) => (
                    <div key={idx} className="px-4 py-3 flex items-center justify-between gap-3 text-sm">
                      <span className="text-[#1E1B2E] font-medium">{item.description}</span>
                      <span className="font-bold text-[#1E1B2E] tabular-nums shrink-0">
                        {formatCurrency(item.amount)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Total + Validade */}
            <div className="rounded-2xl bg-[#F5F0FF] border border-[#E6DCF8] p-4 sm:p-5 flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="text-xs font-bold uppercase tracking-wider text-[#5B21B6]">
                  Valor Total do Orçamento
                </p>
                {quote.validUntil && (
                  <p className="text-xs text-[#6B6782] mt-1 flex items-center gap-1">
                    <Calendar size={13} className="text-[#6B21A8]" />
                    Válido até {formatDateBr(quote.validUntil)}
                  </p>
                )}
              </div>
              <p className="text-3xl font-black text-[#2E0B5C] tabular-nums">
                {formatCurrency(quote.price)}
              </p>
            </div>

            {/* Estados finais ou ações */}
            {isApproved && (
              <div className="rounded-2xl bg-emerald-50 border border-emerald-200 p-4 sm:p-5 space-y-2">
                <div className="flex items-center gap-2 text-emerald-800 font-bold text-sm">
                  <CheckCircle2 size={18} className="text-emerald-600 shrink-0" />
                  <span>
                    {quote.status === 'agendado'
                      ? `Serviço agendado para ${formatDateBr(quote.scheduledDate)}`
                      : 'Orçamento aprovado com sucesso!'}
                  </span>
                </div>
                <p className="text-xs text-emerald-900/85 leading-relaxed">
                  {quote.status === 'agendado'
                    ? 'A empresa já confirmou o agendamento deste atendimento.'
                    : 'A empresa já recebeu a sua aprovação e entrará em contato para agendar a melhor data para o serviço.'}
                </p>
                {quote.approvedAt && (
                  <p className="text-[11px] text-emerald-800/80 pt-1">
                    Aprovado por <strong>{quote.approvedByName || quote.clientName}</strong> em{' '}
                    {formatDateTimeBr(quote.approvedAt)}.
                  </p>
                )}
              </div>
            )}

            {isRejected && (
              <div className="rounded-2xl bg-red-50 border border-red-200 p-4 space-y-1.5">
                <div className="flex items-center gap-2 text-red-800 font-bold text-sm">
                  <XCircle size={18} className="text-red-600 shrink-0" />
                  <span>Orçamento recusado</span>
                </div>
                {quote.rejectionReason && (
                  <p className="text-xs text-red-900/85">Motivo informado: {quote.rejectionReason}</p>
                )}
                {quote.rejectedAt && (
                  <p className="text-[11px] text-red-800/75">
                    Registrado em {formatDateTimeBr(quote.rejectedAt)}.
                  </p>
                )}
              </div>
            )}

            {quote.status === 'pendente' && quote.expired && (
              <div className="rounded-2xl bg-amber-50 border border-amber-200 p-4 text-xs text-amber-900 leading-relaxed">
                Este orçamento ultrapassou a data de validade ({formatDateBr(quote.validUntil)}). Entre em contato com{' '}
                <strong>{quote.companyName}</strong> para atualizar a proposta.
              </div>
            )}

            {isPending && (
              <div className="space-y-3 pt-1">
                <div>
                  <label className="block text-xs font-semibold text-[#6B6782] mb-1">
                    Seu nome para confirmar a aprovação
                  </label>
                  <input
                    type="text"
                    value={approverName}
                    onChange={(e) => setApproverName(e.target.value)}
                    placeholder="Digite seu nome completo"
                    className="w-full px-3.5 py-2.5 text-sm border border-[#DDD6EB] rounded-xl focus:ring-2 focus:ring-[#6B21A8]/20 focus:border-[#6B21A8] outline-none text-[#1E1B2E]"
                  />
                </div>

                {actionError && (
                  <div className="rounded-xl bg-red-50 border border-red-200 px-3.5 py-2.5 text-xs text-red-700 font-medium">
                    {actionError}
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    disabled={submitting !== null}
                    onClick={() => handleDecision('approve')}
                    className="w-full py-3.5 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-sm shadow-sm flex items-center justify-center gap-2 transition-colors disabled:opacity-60 cursor-pointer"
                  >
                    {submitting === 'approve' ? (
                      <Loader2 size={17} className="animate-spin" />
                    ) : (
                      <CheckCircle2 size={17} />
                    )}
                    Aprovar Orçamento
                  </button>

                  <button
                    type="button"
                    disabled={submitting !== null}
                    onClick={() => setShowRejectBox((v) => !v)}
                    className="w-full py-3.5 px-4 rounded-xl bg-white hover:bg-red-50 text-red-600 border border-red-200 font-bold text-sm flex items-center justify-center gap-2 transition-colors disabled:opacity-60 cursor-pointer"
                  >
                    <XCircle size={17} />
                    Recusar
                  </button>
                </div>

                {showRejectBox && (
                  <div className="rounded-xl bg-[#FAF9FC] border border-red-200 p-4 space-y-2.5">
                    <label className="block text-xs font-semibold text-[#1E1B2E]">
                      Motivo da recusa (opcional)
                    </label>
                    <textarea
                      rows={2}
                      value={rejectReason}
                      onChange={(e) => setRejectReason(e.target.value)}
                      placeholder="Ex: Vou aguardar para o próximo mês..."
                      className="w-full px-3 py-2 text-sm border border-[#DDD6EB] rounded-lg focus:ring-2 focus:ring-red-200 focus:border-red-400 outline-none bg-white"
                    />
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setShowRejectBox(false)}
                        className="px-3 py-1.5 text-xs font-semibold text-[#6B6782] hover:bg-gray-100 rounded-lg cursor-pointer"
                      >
                        Cancelar
                      </button>
                      <button
                        type="button"
                        disabled={submitting !== null}
                        onClick={() => handleDecision('reject')}
                        className="px-4 py-1.5 text-xs font-bold bg-red-600 hover:bg-red-700 text-white rounded-lg flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
                      >
                        {submitting === 'reject' && <Loader2 size={13} className="animate-spin" />}
                        Confirmar Recusa
                      </button>
                    </div>
                  </div>
                )}

                <p className="text-[11px] text-[#6B6782] flex items-center justify-center gap-1.5 pt-1">
                  <ShieldCheck size={14} className="text-[#6B21A8]" />
                  Ao aprovar, a empresa será notificada para combinar a data do atendimento.
                </p>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

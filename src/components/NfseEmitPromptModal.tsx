import React, { useEffect, useState } from 'react';
import {
  FileText,
  X,
  CheckCircle2,
  AlertTriangle,
  Download,
  ExternalLink,
  Loader2,
  ShieldCheck,
  Sparkles,
  MapPin,
  ChevronDown,
  ChevronUp,
  Search,
} from 'lucide-react';
import {
  buildFormattedAddressLine,
  ClientFiscalAddress,
  emitNfse,
  formatCepInput,
  formatCpfCnpjInput,
  getClientFiscalProfile,
  getNfseConfig,
  isStructuredAddressComplete,
  lookupCep,
  NfseEnvironment,
  NfseInvoiceRecord,
  openNfsePdfPreview,
  triggerNfsePdfDownload,
  validateTomadorFiscalData,
} from '../lib/nfseApi';
import { toast } from '../lib/feedbackBus';

const EMPTY_FISCAL_ADDRESS: ClientFiscalAddress = {
  cep: '',
  codigoMunicipioIbge: '',
  logradouro: '',
  numero: '',
  complemento: '',
  bairro: '',
  cidade: '',
  uf: '',
};

export interface NfsePromptTarget {
  clientId: string;
  clientName: string;
  clientDocument?: string;
  paymentId?: string | null;
  amount: number;
  refMonth: number;
  refYear: number;
}

interface NfseEmitPromptModalProps {
  target: NfsePromptTarget | null;
  onClose: () => void;
  onIssued?: (invoice: NfseInvoiceRecord) => void;
}

export default function NfseEmitPromptModal({
  target,
  onClose,
  onIssued,
}: NfseEmitPromptModalProps) {
  const [environment, setEnvironment] = useState<NfseEnvironment>('homologacao');
  const [certConfigured, setCertConfigured] = useState<boolean | null>(null);
  const [clientDoc, setClientDoc] = useState('');
  const [clientEmail, setClientEmail] = useState('');
  const [fiscalAddress, setFiscalAddress] = useState<ClientFiscalAddress>(EMPTY_FISCAL_ADDRESS);
  const [showAddressDrawer, setShowAddressDrawer] = useState(false);
  const [lookingUpCep, setLookingUpCep] = useState(false);
  const [description, setDescription] = useState('');
  const [loadingProfile, setLoadingProfile] = useState(false);
  const [emitting, setEmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [issuedInvoice, setIssuedInvoice] = useState<NfseInvoiceRecord | null>(null);
  const [downloadingPdf, setDownloadingPdf] = useState(false);

  useEffect(() => {
    if (!target) return;

    setIssuedInvoice(null);
    setErrorMsg(null);
    setEmitting(false);
    setShowAddressDrawer(false);
    setClientDoc(target.clientDocument ? formatCpfCnpjInput(target.clientDocument) : '');
    setClientEmail('');
    setFiscalAddress(EMPTY_FISCAL_ADDRESS);
    const comp = `${String(target.refMonth).padStart(2, '0')}/${target.refYear}`;
    setDescription(`Limpeza e manutenção de piscinas - Competência ${comp}`);

    let cancelled = false;
    setLoadingProfile(true);
    Promise.all([
      getNfseConfig().catch(() => null),
      target.clientId ? getClientFiscalProfile(target.clientId).catch(() => null) : Promise.resolve(null),
    ])
      .then(([cfg, profile]) => {
        if (cancelled) return;
        if (cfg) {
          setEnvironment(cfg.environment);
          setCertConfigured(Boolean(cfg.certMeta?.configured));
          if (cfg.descricaoPadrao) {
            setDescription(`${cfg.descricaoPadrao} - Competência ${comp}`);
          }
        } else {
          setCertConfigured(null);
        }

        if (profile) {
          if (!target.clientDocument && profile.cpfCnpj) {
            setClientDoc(formatCpfCnpjInput(profile.cpfCnpj));
          }
          if (profile.email) {
            setClientEmail(profile.email);
          }
          if (profile.address) {
            setFiscalAddress({
              cep: profile.address.cep ? formatCepInput(profile.address.cep) : '',
              codigoMunicipioIbge: profile.address.codigoMunicipioIbge || '',
              logradouro: profile.address.logradouro || '',
              numero: profile.address.numero || '',
              complemento: profile.address.complemento || '',
              bairro: profile.address.bairro || '',
              cidade: profile.address.cidade || '',
              uf: profile.address.uf || '',
            });
          }
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingProfile(false);
      });

    return () => {
      cancelled = true;
    };
  }, [target]);

  if (!target) return null;

  const formattedAmount = target.amount.toLocaleString('pt-BR', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const competenciaLabel = `${String(target.refMonth).padStart(2, '0')}/${target.refYear}`;

  const updateAddressField = (field: keyof ClientFiscalAddress, value: string) => {
    setFiscalAddress((prev) => ({
      ...prev,
      [field]:
        field === 'cep'
          ? formatCepInput(value)
          : field === 'uf'
          ? value.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 2)
          : field === 'codigoMunicipioIbge'
          ? value.replace(/\D/g, '').slice(0, 7)
          : value,
    }));
  };

  const handleModalCepLookup = async (rawCep?: string) => {
    const cepDigits = (rawCep ?? fiscalAddress.cep).replace(/\D/g, '');
    if (cepDigits.length !== 8) {
      toast.warning('Informe um CEP com 8 dígitos para buscar o endereço.');
      return;
    }
    setLookingUpCep(true);
    try {
      const result = await lookupCep(cepDigits);
      setFiscalAddress((prev) => ({
        ...prev,
        cep: formatCepInput(result.cep),
        codigoMunicipioIbge: result.codigoMunicipioIbge || prev.codigoMunicipioIbge,
        logradouro: result.logradouro || prev.logradouro,
        complemento: result.complemento || prev.complemento,
        bairro: result.bairro || prev.bairro,
        cidade: result.cidade || prev.cidade,
        uf: result.uf || prev.uf,
      }));
    } catch (err: any) {
      toast.error(err?.message || 'CEP não encontrado.');
    } finally {
      setLookingUpCep(false);
    }
  };

  const addressIsComplete = isStructuredAddressComplete(fiscalAddress);
  const addressPreviewLine = buildFormattedAddressLine(fiscalAddress);
  const tomadorValidation = validateTomadorFiscalData({
    name: target.clientName,
    cpfCnpj: clientDoc,
    address: fiscalAddress,
  });
  const hasAnyAddressInput = Boolean(
    fiscalAddress.cep.replace(/\D/g, '') ||
      fiscalAddress.codigoMunicipioIbge.replace(/\D/g, '') ||
      fiscalAddress.logradouro.trim() ||
      fiscalAddress.numero.trim() ||
      fiscalAddress.bairro.trim() ||
      fiscalAddress.cidade.trim()
  );

  const handleEmit = async () => {
    const validation = validateTomadorFiscalData({
      name: target.clientName,
      cpfCnpj: clientDoc,
      address: fiscalAddress,
    });
    if (!validation.isValid) {
      setErrorMsg(validation.summaryMessage);
      if (
        validation.missingRequired.some(
          (i) => i.field === 'logradouro' || i.field === 'codigoMunicipioIbge'
        )
      ) {
        setShowAddressDrawer(true);
      }
      toast.warning(validation.summaryMessage, 'Dados obrigatórios do tomador incompletos');
      return;
    }

    setEmitting(true);
    setErrorMsg(null);
    try {
      const invoice = await emitNfse({
        clientId: target.clientId,
        paymentId: target.paymentId || null,
        amount: target.amount,
        refMonth: target.refMonth,
        refYear: target.refYear,
        description: description.trim(),
        clientDocumentOverride: clientDoc.trim() || undefined,
        clientEmailOverride: clientEmail.trim() || undefined,
        clientAddressOverride: hasAnyAddressInput
          ? {
              ...fiscalAddress,
              cep: fiscalAddress.cep.replace(/\D/g, '').slice(0, 8),
              codigoMunicipioIbge: fiscalAddress.codigoMunicipioIbge.replace(/\D/g, '').slice(0, 7),
            }
          : undefined,
      });

      setIssuedInvoice(invoice);
      toast.success(
        `NFS-e nº ${invoice.numeroNfse} gerada e salva no Portal do Cliente (${invoice.environment === 'homologacao' ? 'Homologação' : 'Produção'}).`,
        'Nota Fiscal Autorizada'
      );
      onIssued?.(invoice);
    } catch (err: any) {
      const msg = err?.message || 'Não foi possível emitir a NFS-e agora.';
      setErrorMsg(msg);
      toast.error(msg, 'Falha na emissão da NFS-e');
    } finally {
      setEmitting(false);
    }
  };

  const handleDownloadPdf = async (preview = false) => {
    if (!issuedInvoice) return;
    setDownloadingPdf(true);
    try {
      if (preview) {
        await openNfsePdfPreview(issuedInvoice);
      } else {
        await triggerNfsePdfDownload(issuedInvoice);
      }
    } catch (err: any) {
      toast.error(err?.message || 'Erro ao abrir o PDF da nota fiscal.');
    } finally {
      setDownloadingPdf(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-slate-950/65 backdrop-blur-xs p-4 animate-in fade-in duration-150"
      role="dialog"
      aria-modal="true"
      aria-labelledby="nfse-prompt-title"
    >
      <div className="w-full max-w-lg max-h-[92vh] flex flex-col rounded-2xl bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 shadow-2xl overflow-hidden animate-in zoom-in-95 duration-150">
        {/* Header */}
        <div className="bg-gradient-to-r from-[#2D1463] via-[#4C1D95] to-[#5B21B6] px-6 py-4 flex items-center justify-between text-white shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-white/15 border border-white/20 flex items-center justify-center shrink-0">
              <FileText className="w-5 h-5 text-white" />
            </div>
            <div className="min-w-0">
              <h3 id="nfse-prompt-title" className="text-base font-bold leading-tight truncate">
                {issuedInvoice ? 'NFS-e Gerada e Salva' : 'Gerar Nota Fiscal (NFS-e)?'}
              </h3>
              <p className="text-xs text-purple-100/90 mt-0.5 flex items-center gap-1.5">
                <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                <span>
                  Portal Nacional · {environment === 'producao' ? 'Produção (Validade Fiscal)' : 'Homologação (Teste)'}
                </span>
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={emitting}
            className="p-1.5 rounded-lg text-white/80 hover:text-white hover:bg-white/10 transition-colors disabled:opacity-40"
            aria-label="Fechar"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <div className="p-6 space-y-5 overflow-y-auto">
          {issuedInvoice ? (
            <div className="space-y-4">
              <div className="rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800/60 p-4 flex items-start gap-3">
                <CheckCircle2 className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                <div className="text-sm text-emerald-900 dark:text-emerald-200 space-y-1">
                  <p className="font-semibold">
                    NFS-e nº <span className="tabular-nums">{issuedInvoice.numeroNfse}</span> autorizada com sucesso!
                  </p>
                  <p className="text-xs text-emerald-700 dark:text-emerald-300 leading-relaxed">
                    Uma cópia em PDF foi salva automaticamente no Portal do Cliente{' '}
                    <strong>{issuedInvoice.clientName}</strong>. Quando quiser enviar pelo WhatsApp, basta clicar em{' '}
                    <strong>Enviar Nota</strong> na página de Clientes.
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3 text-xs bg-slate-50 dark:bg-slate-800/60 rounded-xl p-3.5 border border-slate-200/70 dark:border-slate-700/70">
                <div>
                  <span className="text-slate-500 dark:text-slate-400 block">Cliente</span>
                  <span className="font-semibold text-slate-900 dark:text-slate-100">{issuedInvoice.clientName}</span>
                </div>
                <div>
                  <span className="text-slate-500 dark:text-slate-400 block">Valor / Competência</span>
                  <span className="font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                    R$ {issuedInvoice.valor.toLocaleString('pt-BR', { minimumFractionDigits: 2 })} · {issuedInvoice.competencia}
                  </span>
                </div>
                <div className="col-span-2">
                  <span className="text-slate-500 dark:text-slate-400 block">Chave de Acesso Nacional</span>
                  <span className="font-mono text-[11px] text-slate-700 dark:text-slate-300 break-all">
                    {issuedInvoice.chaveAcesso || 'Disponível no XML autorizado'}
                  </span>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-end gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={() => handleDownloadPdf(false)}
                  disabled={downloadingPdf}
                  className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl text-sm font-semibold border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors whitespace-nowrap"
                >
                  {downloadingPdf ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
                  Baixar PDF
                </button>
                <button
                  type="button"
                  onClick={() => handleDownloadPdf(true)}
                  disabled={downloadingPdf}
                  className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl text-sm font-semibold bg-[#4C1D95] hover:bg-[#3B1578] text-white transition-colors whitespace-nowrap"
                >
                  <ExternalLink className="w-4 h-4" />
                  Visualizar PDF
                </button>
                <button
                  type="button"
                  onClick={onClose}
                  className="inline-flex items-center px-4 py-2.5 rounded-xl text-sm font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors whitespace-nowrap"
                >
                  Concluir
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="rounded-xl bg-purple-50/70 dark:bg-purple-950/30 border border-purple-200/80 dark:border-purple-800/60 p-4">
                <p className="text-sm text-slate-700 dark:text-slate-200 leading-relaxed">
                  Pagamento registrado com sucesso! Deseja gerar automaticamente a{' '}
                  <strong className="text-purple-900 dark:text-purple-200">Nota Fiscal de Serviço (NFS-e)</strong> para{' '}
                  <strong className="text-slate-900 dark:text-white">{target.clientName}</strong>?
                </p>
                <div className="mt-3 pt-3 border-t border-purple-200/60 dark:border-purple-800/50 flex items-center justify-between text-xs">
                  <span className="text-slate-600 dark:text-slate-400">
                    Competência <strong className="text-slate-800 dark:text-slate-200 tabular-nums">{competenciaLabel}</strong>
                  </span>
                  <span className="text-base font-bold text-[#4C1D95] dark:text-purple-300 tabular-nums">
                    R$ {formattedAmount}
                  </span>
                </div>
              </div>

              {certConfigured === false && (
                <div className="rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 p-3.5 flex items-start gap-2.5 text-xs text-amber-800 dark:text-amber-200">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
                  <span>
                    O Certificado Digital A1 (.pfx) ainda não foi enviado. Acesse{' '}
                    <strong>Configurações &gt; Emissão de NFS-e Nacional</strong> para anexá-lo antes de emitir.
                  </span>
                </div>
              )}

              {!loadingProfile && !tomadorValidation.isValid && (
                <div className="rounded-xl bg-amber-50 dark:bg-amber-950/35 border border-amber-200 dark:border-amber-800/70 p-3.5 space-y-2 text-xs text-amber-900 dark:text-amber-100">
                  <div className="flex items-start gap-2.5">
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
                    <div className="space-y-1 flex-1 min-w-0">
                      <p className="font-semibold">
                        Complete os dados obrigatórios do tomador antes de emitir:
                      </p>
                      <ul className="list-disc pl-4 space-y-0.5 text-[11px] text-amber-800 dark:text-amber-200">
                        {tomadorValidation.missingRequired.map((issue) => (
                          <li key={issue.field}>
                            <span className="font-semibold">{issue.label}:</span> {issue.detail}
                          </li>
                        ))}
                      </ul>
                    </div>
                  </div>
                  {!showAddressDrawer &&
                    tomadorValidation.missingRequired.some(
                      (i) => i.field === 'logradouro' || i.field === 'codigoMunicipioIbge'
                    ) && (
                      <button
                        type="button"
                        onClick={() => setShowAddressDrawer(true)}
                        className="ml-6 text-[11px] font-semibold text-amber-900 dark:text-amber-200 underline hover:opacity-80 cursor-pointer"
                      >
                        Preencher endereço fiscal e código IBGE agora
                      </button>
                    )}
                </div>
              )}

              <div className="space-y-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">
                    CPF / CNPJ do Tomador * (salvo no cadastro automaticamente)
                  </label>
                  <input
                    type="text"
                    value={clientDoc}
                    onChange={(e) => {
                      setClientDoc(formatCpfCnpjInput(e.target.value));
                      setErrorMsg(null);
                    }}
                    placeholder="Informe o CPF (11 dígitos) ou CNPJ (14 dígitos)"
                    disabled={emitting}
                    className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800/70 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-purple-500/40 focus:border-purple-600 tabular-nums"
                  />
                </div>

                {/* Compact Fiscal Address Summary + Expandable Drawer */}
                <div className="rounded-xl border border-slate-200 dark:border-slate-700/80 bg-slate-50/70 dark:bg-slate-800/40 overflow-hidden">
                  <button
                    type="button"
                    disabled={emitting}
                    onClick={() => setShowAddressDrawer((prev) => !prev)}
                    className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-left hover:bg-slate-100/70 dark:hover:bg-slate-800/70 transition-colors cursor-pointer"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <MapPin
                        className={`w-4 h-4 shrink-0 ${
                          addressIsComplete
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : 'text-amber-600 dark:text-amber-400'
                        }`}
                      />
                      <div className="min-w-0">
                        <span className="block text-xs font-semibold text-slate-700 dark:text-slate-200">
                          {addressIsComplete
                            ? 'Endereço fiscal estruturado pronto'
                            : 'Endereço fiscal do tomador (obrigatório: logradouro e IBGE)'}
                        </span>
                        <span className="block text-[11px] text-slate-500 dark:text-slate-400 truncate">
                          {addressPreviewLine || 'Clique para buscar por CEP e preencher o código IBGE'}
                        </span>
                      </div>
                    </div>
                    <span className="inline-flex items-center gap-1 text-xs font-semibold text-[#4C1D95] dark:text-purple-300 shrink-0 whitespace-nowrap">
                      {showAddressDrawer ? 'Recolher' : addressIsComplete ? 'Editar' : 'Completar'}
                      {showAddressDrawer ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                    </span>
                  </button>

                  {showAddressDrawer && (
                    <div className="px-3.5 pb-3.5 pt-2 border-t border-slate-200/80 dark:border-slate-700/70 space-y-2.5 bg-white/70 dark:bg-slate-900/40">
                      <div className="grid grid-cols-12 gap-2">
                        <div className="col-span-6">
                          <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                            CEP
                          </label>
                          <div className="flex gap-1.5">
                            <input
                              type="text"
                              value={fiscalAddress.cep}
                              disabled={emitting}
                              onChange={(e) => {
                                const formatted = formatCepInput(e.target.value);
                                updateAddressField('cep', formatted);
                                const digits = formatted.replace(/\D/g, '');
                                if (digits.length === 8) {
                                  handleModalCepLookup(digits);
                                }
                              }}
                              placeholder="00000-000"
                              className="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-mono text-slate-900 dark:text-slate-100 tabular-nums focus:outline-none focus:ring-2 focus:ring-purple-500/30 focus:border-purple-600"
                            />
                            <button
                              type="button"
                              disabled={emitting || lookingUpCep || fiscalAddress.cep.replace(/\D/g, '').length !== 8}
                              onClick={() => handleModalCepLookup()}
                              className="px-2.5 py-1.5 rounded-lg bg-[#4C1D95] hover:bg-[#3B1578] text-white text-xs font-semibold inline-flex items-center justify-center disabled:opacity-50 shrink-0 cursor-pointer"
                              title="Buscar CEP"
                            >
                              {lookingUpCep ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Search className="w-3.5 h-3.5" />}
                            </button>
                          </div>
                        </div>
                        <div className="col-span-6">
                          <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                            E-mail do Tomador (opcional)
                          </label>
                          <input
                            type="email"
                            value={clientEmail}
                            disabled={emitting}
                            onChange={(e) => setClientEmail(e.target.value)}
                            placeholder="cliente@email.com"
                            className="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-purple-500/30 focus:border-purple-600"
                          />
                        </div>
                      </div>

                      <div className="grid grid-cols-12 gap-2">
                        <div className="col-span-8">
                          <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                            Logradouro
                          </label>
                          <input
                            type="text"
                            value={fiscalAddress.logradouro}
                            disabled={emitting}
                            onChange={(e) => updateAddressField('logradouro', e.target.value)}
                            placeholder="Rua / Avenida"
                            className="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-purple-500/30 focus:border-purple-600"
                          />
                        </div>
                        <div className="col-span-4">
                          <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                            Número
                          </label>
                          <input
                            type="text"
                            value={fiscalAddress.numero}
                            disabled={emitting}
                            onChange={(e) => updateAddressField('numero', e.target.value)}
                            placeholder="Ex: 120"
                            className="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs text-slate-900 dark:text-slate-100 tabular-nums focus:outline-none focus:ring-2 focus:ring-purple-500/30 focus:border-purple-600"
                          />
                        </div>
                      </div>

                      <div className="grid grid-cols-12 gap-2">
                        <div className="col-span-5">
                          <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                            Bairro
                          </label>
                          <input
                            type="text"
                            value={fiscalAddress.bairro}
                            disabled={emitting}
                            onChange={(e) => updateAddressField('bairro', e.target.value)}
                            placeholder="Bairro"
                            className="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-purple-500/30 focus:border-purple-600"
                          />
                        </div>
                        <div className="col-span-4">
                          <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                            Cidade
                          </label>
                          <input
                            type="text"
                            value={fiscalAddress.cidade}
                            disabled={emitting}
                            onChange={(e) => updateAddressField('cidade', e.target.value)}
                            placeholder="Campo Grande"
                            className="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-purple-500/30 focus:border-purple-600"
                          />
                        </div>
                        <div className="col-span-3">
                          <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                            UF
                          </label>
                          <input
                            type="text"
                            maxLength={2}
                            value={fiscalAddress.uf}
                            disabled={emitting}
                            onChange={(e) => updateAddressField('uf', e.target.value)}
                            placeholder="MS"
                            className="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-mono uppercase text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-purple-500/30 focus:border-purple-600"
                          />
                        </div>
                      </div>

                      <div className="grid grid-cols-12 gap-2 items-end">
                        <div className="col-span-5">
                          <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                            Código IBGE (7 dígitos) *
                          </label>
                          <input
                            type="text"
                            maxLength={7}
                            value={fiscalAddress.codigoMunicipioIbge}
                            disabled={emitting}
                            onChange={(e) => {
                              updateAddressField('codigoMunicipioIbge', e.target.value);
                              setErrorMsg(null);
                            }}
                            placeholder="Ex: 5002704"
                            className="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-mono text-slate-900 dark:text-slate-100 tabular-nums focus:outline-none focus:ring-2 focus:ring-purple-500/30 focus:border-purple-600"
                          />
                        </div>
                        <div className="col-span-7 text-[11px] text-slate-500 dark:text-slate-400 leading-snug pb-1">
                          Preenchido automaticamente ao informar o CEP. Os dados são salvos no cadastro do cliente ao emitir.
                        </div>
                      </div>
                    </div>
                  )}
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">
                    Discriminação do Serviço
                  </label>
                  <textarea
                    rows={2}
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    disabled={emitting}
                    className="w-full px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800/70 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-purple-500/40 focus:border-purple-600 resize-none"
                  />
                </div>
              </div>

              {errorMsg && (
                <div className="rounded-xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800/60 p-3.5 flex items-start gap-2.5 text-xs text-rose-700 dark:text-rose-300">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span className="leading-relaxed">{errorMsg}</span>
                </div>
              )}

              <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-slate-100 dark:border-slate-800">
                <button
                  type="button"
                  onClick={onClose}
                  disabled={emitting}
                  className="px-4 py-2.5 rounded-xl text-sm font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors disabled:opacity-50 whitespace-nowrap"
                >
                  Agora não
                </button>
                <button
                  type="button"
                  onClick={handleEmit}
                  disabled={emitting}
                  className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl text-sm font-semibold bg-[#4C1D95] hover:bg-[#3B1578] text-white shadow-sm transition-colors disabled:opacity-60 whitespace-nowrap"
                >
                  {emitting ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      Transmitindo ao Governo...
                    </>
                  ) : (
                    <>
                      <Sparkles className="w-4 h-4" />
                      Sim, gerar NFS-e
                    </>
                  )}
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

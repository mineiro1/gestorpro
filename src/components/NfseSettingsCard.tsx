import React, { useEffect, useRef, useState } from 'react';
import {
  FileText,
  ShieldCheck,
  Upload,
  KeyRound,
  Save,
  FlaskConical,
  CheckCircle2,
  AlertTriangle,
  Loader2,
  Download,
  ExternalLink,
  MessageSquare,
  Building2,
  Lock,
  Scale,
} from 'lucide-react';
import {
  emitNfse,
  formatCnpjDisplay,
  getNfseConfig,
  listNfseInvoices,
  NfseEnvironment,
  NfseFiscalConfig,
  NfseInvoiceRecord,
  openNfsePdfPreview,
  saveNfseConfig,
  triggerNfsePdfDownload,
  uploadNfseCertificate,
} from '../lib/nfseApi';
import { confirmDialog, toast } from '../lib/feedbackBus';
import { useAuth } from '../contexts/AuthContext';

const INITIAL_CONFIG: NfseFiscalConfig = {
  environment: 'homologacao',
  cnpj: '',
  razaoSocial: '',
  inscricaoMunicipal: '',
  codigoMunicipioIbge: '',
  municipioNome: '',
  cnae: '',
  codigoTributacaoNacional: '',
  nbs: '',
  regimeTributario: 'simples_nacional',
  anexoSimples: '',
  retencaoIss: false,
  aliquotaSimplesAprox: 0,
  descricaoPadrao: '',
  serieDpsHomologacao: '00001',
  proximoNumeroDpsHomologacao: 1,
  serieDpsProducao: '00001',
  proximoNumeroDpsProducao: 1,
  whatsappMessageTemplate:
    'Olá {nome}! Segue em anexo a sua Nota Fiscal de Serviço (NFS-e nº {numero}) referente à competência {competencia}, no valor de R$ {valor}. Obrigado pela confiança na {empresa}!',
  ibsCbs: {
    enabled: false,
    indFinal: '1',
    cIndOp: '050101',
    cst: '000',
    cClassTrib: '000001',
  },
  certMeta: { configured: false },
};

export default function NfseSettingsCard() {
  const { userProfile } = useAuth();
  const activeAdminId = userProfile?.role === 'admin' ? userProfile.uid : (userProfile?.adminId || '');

  const [config, setConfig] = useState<NfseFiscalConfig>(INITIAL_CONFIG);
  const [loadingConfig, setLoadingConfig] = useState(true);
  const [savingConfig, setSavingConfig] = useState(false);

  // Certificate A1 upload form
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [selectedFileName, setSelectedFileName] = useState('');
  const [pfxBase64, setPfxBase64] = useState('');
  const [pfxPassword, setPfxPassword] = useState('');
  const [uploadingCert, setUploadingCert] = useState(false);

  // Test emission state (Homologação)
  const [testAmount, setTestAmount] = useState('1.00');
  const [testClientDoc, setTestClientDoc] = useState('');
  const [emittingTest, setEmittingTest] = useState(false);
  const [lastTestInvoice, setLastTestInvoice] = useState<NfseInvoiceRecord | null>(null);
  const [loadingPdfAction, setLoadingPdfAction] = useState<'download' | 'preview' | null>(null);

  useEffect(() => {
    let cancelled = false;
    // Zera qualquer estado sensível anterior ao trocar de administrador
    setConfig(INITIAL_CONFIG);
    setLastTestInvoice(null);
    setPfxBase64('');
    setPfxPassword('');
    setSelectedFileName('');
    if (fileInputRef.current) fileInputRef.current.value = '';

    if (!activeAdminId) {
      setLoadingConfig(false);
      return;
    }

    setLoadingConfig(true);
    Promise.all([
      getNfseConfig(),
      listNfseInvoices('teste_homologacao').catch(() => [] as NfseInvoiceRecord[]),
    ])
      .then(([loaded, testInvoices]) => {
        if (!cancelled) {
          setConfig({
            ...INITIAL_CONFIG,
            ...loaded,
            ibsCbs: {
              ...INITIAL_CONFIG.ibsCbs!,
              ...(loaded.ibsCbs || {}),
            },
          });
          if (testInvoices.length > 0) {
            setLastTestInvoice(testInvoices[0]);
          }
        }
      })
      .catch((err) => {
        if (!cancelled) {
          console.warn('[NfseSettingsCard] Falha ao carregar config fiscal:', err?.message);
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingConfig(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeAdminId]);

  const handleEnvironmentSwitch = async (nextEnv: NfseEnvironment) => {
    if (nextEnv === config.environment) return;
    if (nextEnv === 'producao') {
      const ok = await confirmDialog({
        title: 'Ativar Ambiente de Produção?',
        message:
          'No ambiente de Produção (sefin.nfse.gov.br), todas as notas fiscais emitidas têm validade jurídica e fiscal junto à Receita Federal e à Prefeitura do seu município. Deseja realmente alternar para Produção?',
        confirmLabel: 'Sim, ativar Produção',
        cancelLabel: 'Manter em Homologação',
        tone: 'danger',
      });
      if (!ok) return;
    }
    setConfig((prev) => ({ ...prev, environment: nextEnv }));
  };

  const handleToggleIbsCbs = async () => {
    const current = config.ibsCbs || INITIAL_CONFIG.ibsCbs!;
    if (!current.enabled) {
      const ok = await confirmDialog({
        title: 'Ativar grupo IBS / CBS (Reforma Tributária)?',
        message:
          'Para empresas do Simples Nacional (ME/EPP), o destaque de IBS e CBS na NFS-e Nacional só passa a ser exigido em 01/01/2027 (NT 009 / LC 214/2025). Deseja ativar o envio da tag <IBSCBS> no XML agora (recomendado apenas para testes em Homologação ou a partir de 2027)?',
        confirmLabel: 'Sim, ativar IBS / CBS',
        cancelLabel: 'Manter desligado',
        tone: 'primary',
      });
      if (!ok) return;
    }
    setConfig((prev) => ({
      ...prev,
      ibsCbs: {
        ...(prev.ibsCbs || INITIAL_CONFIG.ibsCbs!),
        enabled: !current.enabled,
      },
    }));
  };

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingConfig(true);
    try {
      const saved = await saveNfseConfig(config);
      setConfig(saved);
      toast.success(
        `Configurações fiscais salvas (${saved.environment === 'producao' ? 'Produção' : 'Homologação'}).`,
        'NFS-e Nacional Atualizada'
      );
    } catch (err: any) {
      toast.error(err?.message || 'Não foi possível salvar as configurações fiscais.');
    } finally {
      setSavingConfig(false);
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!/\.(pfx|p12)$/i.test(file.name)) {
      toast.warning('Selecione um arquivo de Certificado Digital A1 válido (.pfx ou .p12).');
      return;
    }
    if (file.size > 1024 * 1024) {
      toast.warning('O arquivo de certificado excede o tamanho máximo esperado (1 MB).');
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const base64Part = result.includes(',') ? result.split(',')[1] : result;
      setPfxBase64(base64Part);
      setSelectedFileName(file.name);
    };
    reader.onerror = () => {
      toast.error('Erro ao ler o arquivo do certificado no navegador.');
    };
    reader.readAsDataURL(file);
  };

  const handleUploadCertificate = async () => {
    if (!pfxBase64) {
      toast.warning('Selecione primeiro o arquivo .pfx ou .p12 do seu Certificado A1.');
      return;
    }
    if (!pfxPassword.trim()) {
      toast.warning('Digite a senha do Certificado Digital A1.');
      return;
    }

    setUploadingCert(true);
    try {
      const result = await uploadNfseCertificate(pfxBase64, pfxPassword);
      setConfig(result.config);
      setPfxBase64('');
      setPfxPassword('');
      setSelectedFileName('');
      if (fileInputRef.current) fileInputRef.current.value = '';
      toast.success(
        `Certificado A1 validado e armazenado com criptografia AES-256-GCM (${result.certMeta.subjectCN || 'ICP-Brasil'}).`,
        'Certificado Digital Ativo'
      );
    } catch (err: any) {
      toast.error(err?.message || 'Falha ao validar o Certificado Digital A1.');
    } finally {
      setUploadingCert(false);
    }
  };

  const handleEmitTestInvoice = async () => {
    const numericAmount = parseFloat(testAmount.replace(',', '.'));
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      toast.warning('Informe um valor válido para a nota de teste (ex: 1.00).');
      return;
    }

    setEmittingTest(true);
    try {
      // Save latest config first so government request uses current values
      const saved = await saveNfseConfig(config);
      setConfig(saved);

      const invoice = await emitNfse({
        isTestEmission: true,
        amount: numericAmount,
        clientDocumentOverride: testClientDoc.trim() || undefined,
        description: `${saved.descricaoPadrao} - Emissão de Teste (Homologação)`,
      });

      setLastTestInvoice(invoice);
      // Reload config to reflect incremented DPS counter
      const refreshed = await getNfseConfig().catch(() => saved);
      setConfig(refreshed);

      toast.success(
        `Nota de Teste nº ${invoice.numeroNfse} autorizada no Portal Nacional de Homologação!`,
        'Conexão Aprovada'
      );
    } catch (err: any) {
      toast.error(err?.message || 'Falha na emissão de teste em Homologação.', 'Retorno SEFIN Nacional');
    } finally {
      setEmittingTest(false);
    }
  };

  const certValidUntilLabel = config.certMeta?.validTo
    ? new Date(config.certMeta.validTo).toLocaleDateString('pt-BR')
    : null;

  const isCertExpired = config.certMeta?.validTo
    ? new Date(config.certMeta.validTo).getTime() < Date.now()
    : false;

  return (
    <div className="mt-8 rs-card overflow-hidden border border-purple-200/80 dark:border-purple-900/50">
      {/* Section Header */}
      <div className="p-6 border-b border-[#EFEBF7] dark:border-[#2C2540] bg-gradient-to-r from-[#2D1463] via-[#4C1D95] to-[#5B21B6] text-white flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="flex items-start gap-3.5">
          <div className="w-11 h-11 rounded-xl bg-white/15 border border-white/20 flex items-center justify-center shrink-0">
            <FileText className="w-6 h-6 text-white" />
          </div>
          <div>
            <h2 className="text-xl font-bold tracking-tight flex flex-wrap items-center gap-2.5">
              Emissão de NFS-e Nacional (API Direta do Governo)
            </h2>
            <p className="text-sm text-purple-100/90 mt-0.5">
              Integração direta gratuita com a SEFIN Nacional (Padrão Nacional NFS-e) usando o Certificado e-CNPJ A1 da sua empresa.
            </p>
          </div>
        </div>

        {/* Environment Segmented Switch */}
        <div className="inline-flex items-center rounded-xl bg-black/25 p-1 border border-white/15 self-start md:self-center shrink-0">
          <button
            type="button"
            onClick={() => handleEnvironmentSwitch('homologacao')}
            className={`px-3.5 py-2 rounded-lg text-xs font-semibold transition-all whitespace-nowrap ${
              config.environment === 'homologacao'
                ? 'bg-amber-400 text-slate-950 shadow-sm'
                : 'text-purple-100 hover:text-white'
            }`}
          >
            Homologação (Teste)
          </button>
          <button
            type="button"
            onClick={() => handleEnvironmentSwitch('producao')}
            className={`px-3.5 py-2 rounded-lg text-xs font-semibold transition-all whitespace-nowrap ${
              config.environment === 'producao'
                ? 'bg-emerald-400 text-slate-950 shadow-sm'
                : 'text-purple-100 hover:text-white'
            }`}
          >
            Produção (Oficial)
          </button>
        </div>
      </div>

      {loadingConfig ? (
        <div className="p-8 flex items-center justify-center gap-3 text-sm text-slate-500 dark:text-slate-400">
          <Loader2 className="w-5 h-5 animate-spin text-[#4C1D95] dark:text-purple-400" />
          Carregando configurações fiscais da NFS-e Nacional...
        </div>
      ) : (
        <div className="p-6 space-y-6 bg-white dark:bg-slate-900/90">
          {/* 1. Cofre do Certificado Digital A1 (.pfx) */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200/80 dark:border-slate-800 pb-3.5">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-lg bg-purple-100 dark:bg-purple-950/70 text-[#4C1D95] dark:text-purple-300 flex items-center justify-center shrink-0">
                  <Lock className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                    Certificado Digital e-CNPJ A1 (.pfx / .p12)
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Armazenado exclusivamente no servidor com criptografia AES-256-GCM. Nunca é exposto ao navegador.
                  </p>
                </div>
              </div>

              {config.certMeta?.configured ? (
                <div
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold shrink-0 ${
                    isCertExpired
                      ? 'bg-rose-100 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300'
                      : 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300'
                  }`}
                >
                  {isCertExpired ? <AlertTriangle className="w-3.5 h-3.5" /> : <ShieldCheck className="w-3.5 h-3.5" />}
                  {isCertExpired ? 'Certificado Vencido' : 'Certificado A1 Ativo'}
                </div>
              ) : (
                <div className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-amber-100 dark:bg-amber-950/50 text-amber-800 dark:text-amber-300 shrink-0">
                  <AlertTriangle className="w-3.5 h-3.5" />
                  Aguardando envio do .pfx
                </div>
              )}
            </div>

            {config.certMeta?.configured && (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs bg-white dark:bg-slate-900 rounded-xl p-3.5 border border-slate-200/80 dark:border-slate-800">
                <div>
                  <span className="text-slate-500 dark:text-slate-400 block">Titular (CN)</span>
                  <span className="font-semibold text-slate-900 dark:text-slate-100 break-words">
                    {config.certMeta.subjectCN || 'Certificado ICP-Brasil'}
                  </span>
                </div>
                <div>
                  <span className="text-slate-500 dark:text-slate-400 block">CNPJ no Certificado</span>
                  <span className="font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                    {formatCnpjDisplay(config.certMeta.cnpj || config.cnpj)}
                  </span>
                </div>
                <div>
                  <span className="text-slate-500 dark:text-slate-400 block">Validade</span>
                  <span
                    className={`font-semibold tabular-nums ${
                      isCertExpired ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-700 dark:text-emerald-400'
                    }`}
                  >
                    {certValidUntilLabel ? `Até ${certValidUntilLabel}` : 'Válido'}
                  </span>
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 items-end">
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Arquivo do Certificado (.pfx / .p12)
                </label>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".pfx,.p12"
                  onChange={handleFileChange}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="w-full px-3.5 py-2.5 rounded-xl border border-dashed border-purple-300 dark:border-purple-700 bg-white dark:bg-slate-900 hover:bg-purple-50/50 dark:hover:bg-purple-950/30 text-xs font-medium text-slate-700 dark:text-slate-200 flex items-center justify-center gap-2 transition-colors truncate"
                >
                  <Upload className="w-4 h-4 text-[#4C1D95] dark:text-purple-400 shrink-0" />
                  <span className="truncate">{selectedFileName || 'Selecionar arquivo .pfx'}</span>
                </button>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Senha do Certificado A1
                </label>
                <div className="relative">
                  <KeyRound className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="password"
                    value={pfxPassword}
                    onChange={(e) => setPfxPassword(e.target.value)}
                    placeholder="Digite a senha do .pfx"
                    autoComplete="new-password"
                    className="w-full pl-9 pr-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-purple-500/30 focus:border-purple-600"
                  />
                </div>
              </div>

              <div>
                <button
                  type="button"
                  onClick={handleUploadCertificate}
                  disabled={uploadingCert || !pfxBase64 || !pfxPassword}
                  className="w-full px-4 py-2.5 rounded-xl bg-[#4C1D95] hover:bg-[#3B1578] text-white text-xs font-semibold inline-flex items-center justify-center gap-2 shadow-sm transition-colors disabled:opacity-50 whitespace-nowrap"
                >
                  {uploadingCert ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      Validando Certificado...
                    </>
                  ) : (
                    <>
                      <ShieldCheck className="w-4 h-4" />
                      {config.certMeta?.configured ? 'Atualizar Certificado A1' : 'Validar e Salvar A1'}
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>

          {/* 2. Parâmetros Fiscais & Numeração DPS */}
          <form onSubmit={handleSaveConfig} className="space-y-5">
            <div className="flex items-center gap-2 text-sm font-bold text-slate-900 dark:text-slate-100">
              <Building2 className="w-4 h-4 text-[#4C1D95] dark:text-purple-400" />
              Parâmetros Fiscais do Prestador (Simples Nacional · Anexo IV · Sem Retenção ISS)
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  CNPJ Prestador
                </label>
                <input
                  type="text"
                  value={formatCnpjDisplay(config.cnpj) || config.cnpj}
                  onChange={(e) =>
                    setConfig((prev) => ({ ...prev, cnpj: e.target.value.replace(/\D/g, '').slice(0, 14) }))
                  }
                  className="w-full px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800/70 text-xs font-mono text-slate-900 dark:text-slate-100 tabular-nums focus:outline-none focus:ring-2 focus:ring-purple-500/30 focus:border-purple-600"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Razão Social / Nome Fantasia
                </label>
                <input
                  type="text"
                  value={config.razaoSocial}
                  onChange={(e) => setConfig((prev) => ({ ...prev, razaoSocial: e.target.value }))}
                  className="w-full px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800/70 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-purple-500/30 focus:border-purple-600"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Inscrição Municipal (opcional se dispensada)
                </label>
                <input
                  type="text"
                  value={config.inscricaoMunicipal}
                  onChange={(e) =>
                    setConfig((prev) => ({ ...prev, inscricaoMunicipal: e.target.value.replace(/\D/g, '').slice(0, 20) }))
                  }
                  placeholder="Somente números"
                  className="w-full px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800/70 text-xs font-mono text-slate-900 dark:text-slate-100 tabular-nums focus:outline-none focus:ring-2 focus:ring-purple-500/30 focus:border-purple-600"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Município / IBGE
                </label>
                <div className="grid grid-cols-5 gap-2">
                  <input
                    type="text"
                    value={config.municipioNome}
                    onChange={(e) => setConfig((prev) => ({ ...prev, municipioNome: e.target.value }))}
                    className="col-span-3 px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800/70 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-purple-500/30 focus:border-purple-600"
                  />
                  <input
                    type="text"
                    value={config.codigoMunicipioIbge}
                    onChange={(e) =>
                      setConfig((prev) => ({
                        ...prev,
                        codigoMunicipioIbge: e.target.value.replace(/\D/g, '').slice(0, 7),
                      }))
                    }
                    title="Código IBGE do Município"
                    className="col-span-2 px-2.5 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800/70 text-xs font-mono text-slate-900 dark:text-slate-100 tabular-nums focus:outline-none focus:ring-2 focus:ring-purple-500/30 focus:border-purple-600"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  CNAE · Cód. Trib. Nacional · NBS
                </label>
                <div className="grid grid-cols-3 gap-1.5">
                  <input
                    type="text"
                    value={config.cnae}
                    onChange={(e) => setConfig((prev) => ({ ...prev, cnae: e.target.value }))}
                    title="CNAE"
                    className="px-2 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800/70 text-[11px] font-mono text-slate-900 dark:text-slate-100 tabular-nums focus:outline-none focus:ring-2 focus:ring-purple-500/30 focus:border-purple-600"
                  />
                  <input
                    type="text"
                    value={config.codigoTributacaoNacional}
                    onChange={(e) =>
                      setConfig((prev) => ({
                        ...prev,
                        codigoTributacaoNacional: e.target.value.replace(/\D/g, '').slice(0, 6),
                      }))
                    }
                    title="Código de Tributação Nacional (6 dígitos)"
                    className="px-2 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800/70 text-[11px] font-mono text-slate-900 dark:text-slate-100 tabular-nums focus:outline-none focus:ring-2 focus:ring-purple-500/30 focus:border-purple-600"
                  />
                  <input
                    type="text"
                    value={config.nbs}
                    onChange={(e) => setConfig((prev) => ({ ...prev, nbs: e.target.value }))}
                    title="NBS"
                    className="px-2 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800/70 text-[11px] font-mono text-slate-900 dark:text-slate-100 tabular-nums focus:outline-none focus:ring-2 focus:ring-purple-500/30 focus:border-purple-600"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Série e Próximo nº DPS ({config.environment === 'producao' ? 'Produção' : 'Homologação'})
                </label>
                <div className="grid grid-cols-5 gap-2">
                  <input
                    type="text"
                    value={config.environment === 'producao' ? config.serieDpsProducao : config.serieDpsHomologacao}
                    onChange={(e) => {
                      const val = e.target.value.replace(/\D/g, '').slice(0, 5);
                      setConfig((prev) =>
                        prev.environment === 'producao'
                          ? { ...prev, serieDpsProducao: val }
                          : { ...prev, serieDpsHomologacao: val }
                      );
                    }}
                    placeholder="00001"
                    className="col-span-2 px-2.5 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800/70 text-xs font-mono text-slate-900 dark:text-slate-100 tabular-nums focus:outline-none focus:ring-2 focus:ring-purple-500/30 focus:border-purple-600"
                  />
                  <input
                    type="number"
                    min={1}
                    value={
                      config.environment === 'producao'
                        ? config.proximoNumeroDpsProducao
                        : config.proximoNumeroDpsHomologacao
                    }
                    onChange={(e) => {
                      const num = Math.max(1, parseInt(e.target.value, 10) || 1);
                      setConfig((prev) =>
                        prev.environment === 'producao'
                          ? { ...prev, proximoNumeroDpsProducao: num }
                          : { ...prev, proximoNumeroDpsHomologacao: num }
                      );
                    }}
                    className="col-span-3 px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800/70 text-xs font-mono text-slate-900 dark:text-slate-100 tabular-nums focus:outline-none focus:ring-2 focus:ring-purple-500/30 focus:border-purple-600"
                  />
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Descrição Padrão do Serviço na Nota Fiscal
                </label>
                <input
                  type="text"
                  value={config.descricaoPadrao}
                  onChange={(e) => setConfig((prev) => ({ ...prev, descricaoPadrao: e.target.value }))}
                  className="w-full px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800/70 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-purple-500/30 focus:border-purple-600"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Alíquota Aprox. Tributos Simples Nacional (%) — Anexo IV
                </label>
                <input
                  type="number"
                  step="0.01"
                  min={0.01}
                  max={35}
                  value={config.aliquotaSimplesAprox || 4.5}
                  onChange={(e) =>
                    setConfig((prev) => ({ ...prev, aliquotaSimplesAprox: parseFloat(e.target.value) || 4.5 }))
                  }
                  placeholder="4.50 (1ª faixa Anexo IV)"
                  className="w-full px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800/70 text-xs font-mono text-slate-900 dark:text-slate-100 tabular-nums focus:outline-none focus:ring-2 focus:ring-purple-500/30 focus:border-purple-600"
                />
              </div>
            </div>

            {/* Template de Mensagem WhatsApp ao clicar em "Enviar Nota" */}
            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1 flex items-center gap-1.5">
                <MessageSquare className="w-3.5 h-3.5 text-[#4C1D95] dark:text-purple-400" />
                Mensagem do Botão "Enviar Nota" no WhatsApp
              </label>
              <textarea
                rows={2}
                value={config.whatsappMessageTemplate}
                onChange={(e) => setConfig((prev) => ({ ...prev, whatsappMessageTemplate: e.target.value }))}
                className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800/70 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-purple-500/30 focus:border-purple-600"
              />
              <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                Variáveis disponíveis: <code className="font-mono text-purple-700 dark:text-purple-300">{'{nome}'}</code>,{' '}
                <code className="font-mono text-purple-700 dark:text-purple-300">{'{numero}'}</code>,{' '}
                <code className="font-mono text-purple-700 dark:text-purple-300">{'{competencia}'}</code>,{' '}
                <code className="font-mono text-purple-700 dark:text-purple-300">{'{valor}'}</code>,{' '}
                <code className="font-mono text-purple-700 dark:text-purple-300">{'{empresa}'}</code>.
              </p>
            </div>

            {/* Reforma Tributária — IBS e CBS (Desligado por padrão até 2027) */}
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 p-4 space-y-3.5">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex items-start gap-2.5">
                  <div className="w-8 h-8 rounded-lg bg-slate-200/80 dark:bg-slate-800 text-slate-700 dark:text-slate-300 flex items-center justify-center shrink-0 mt-0.5">
                    <Scale className="w-4 h-4" />
                  </div>
                  <div>
                    <h4 className="text-xs font-bold text-slate-900 dark:text-slate-100">
                      Reforma Tributária — IBS e CBS (NT 009 / 2027)
                    </h4>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 leading-relaxed">
                      {config.ibsCbs?.enabled
                        ? 'Ativado: o grupo <IBSCBS> será enviado no XML conforme NT 009. Lembre-se de clicar em "Salvar Configurações Fiscais".'
                        : 'Desligado (padrão 2026): nenhuma tag <IBSCBS> é enviada à SEFIN Nacional. Simples Nacional ME/EPP fica dispensado até 01/01/2027.'}
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  role="switch"
                  aria-checked={Boolean(config.ibsCbs?.enabled)}
                  onClick={handleToggleIbsCbs}
                  className="inline-flex items-center gap-2.5 self-start sm:self-center shrink-0 cursor-pointer"
                >
                  <span className="text-xs font-semibold text-slate-600 dark:text-slate-300 whitespace-nowrap">
                    {config.ibsCbs?.enabled ? 'Ativo' : 'Desligado'}
                  </span>
                  <span
                    className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${
                      config.ibsCbs?.enabled ? 'bg-[#4C1D95]' : 'bg-slate-300 dark:bg-slate-700'
                    }`}
                  >
                    <span
                      className={`inline-block h-4 w-4 transform rounded-full bg-white shadow-xs transition-transform ${
                        config.ibsCbs?.enabled ? 'translate-x-6' : 'translate-x-1'
                      }`}
                    />
                  </span>
                </button>
              </div>

              {config.ibsCbs?.enabled && (
                <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 pt-3 border-t border-slate-200/80 dark:border-slate-800">
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Operação Consumidor Final (indFinal)
                    </label>
                    <select
                      value={config.ibsCbs.indFinal}
                      onChange={(e) =>
                        setConfig((prev) => ({
                          ...prev,
                          ibsCbs: {
                            ...(prev.ibsCbs || INITIAL_CONFIG.ibsCbs!),
                            indFinal: e.target.value === '0' ? '0' : '1',
                          },
                        }))
                      }
                      className="w-full px-2.5 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-purple-500/30 focus:border-purple-600"
                    >
                      <option value="1">1 - Sim (Consumidor Final)</option>
                      <option value="0">0 - Não</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Indicador Operação (cIndOp)
                    </label>
                    <input
                      type="text"
                      value={config.ibsCbs.cIndOp}
                      onChange={(e) =>
                        setConfig((prev) => ({
                          ...prev,
                          ibsCbs: {
                            ...(prev.ibsCbs || INITIAL_CONFIG.ibsCbs!),
                            cIndOp: e.target.value.replace(/\D/g, '').slice(0, 6),
                          },
                        }))
                      }
                      placeholder="050101"
                      className="w-full px-2.5 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-mono text-slate-900 dark:text-slate-100 tabular-nums focus:outline-none focus:ring-2 focus:ring-purple-500/30 focus:border-purple-600"
                    />
                  </div>

                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      CST IBS/CBS (3 dígitos)
                    </label>
                    <input
                      type="text"
                      value={config.ibsCbs.cst}
                      onChange={(e) =>
                        setConfig((prev) => ({
                          ...prev,
                          ibsCbs: {
                            ...(prev.ibsCbs || INITIAL_CONFIG.ibsCbs!),
                            cst: e.target.value.replace(/\D/g, '').slice(0, 3),
                          },
                        }))
                      }
                      placeholder="000"
                      className="w-full px-2.5 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-mono text-slate-900 dark:text-slate-100 tabular-nums focus:outline-none focus:ring-2 focus:ring-purple-500/30 focus:border-purple-600"
                    />
                  </div>

                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Classificação Trib. (cClassTrib)
                    </label>
                    <input
                      type="text"
                      value={config.ibsCbs.cClassTrib}
                      onChange={(e) =>
                        setConfig((prev) => ({
                          ...prev,
                          ibsCbs: {
                            ...(prev.ibsCbs || INITIAL_CONFIG.ibsCbs!),
                            cClassTrib: e.target.value.replace(/\D/g, '').slice(0, 6),
                          },
                        }))
                      }
                      placeholder="000001"
                      className="w-full px-2.5 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-mono text-slate-900 dark:text-slate-100 tabular-nums focus:outline-none focus:ring-2 focus:ring-purple-500/30 focus:border-purple-600"
                    />
                  </div>
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-100 dark:border-slate-800">
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Endpoint ativo:{' '}
                <code className="font-mono text-[11px] text-slate-700 dark:text-slate-300">
                  {config.environment === 'producao'
                    ? 'https://sefin.nfse.gov.br/SefinNacional/nfse'
                    : 'https://sefin.producaorestrita.nfse.gov.br/SefinNacional/nfse'}
                </code>
              </p>

              <button
                type="submit"
                disabled={savingConfig}
                className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-[#4C1D95] hover:bg-[#3B1578] text-white text-sm font-semibold shadow-sm transition-colors disabled:opacity-50 whitespace-nowrap"
              >
                {savingConfig ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
                {savingConfig ? 'Salvando...' : 'Salvar Configurações Fiscais'}
              </button>
            </div>
          </form>

          {/* 3. Emissão de Nota de Teste (apenas em Homologação) */}
          {config.environment === 'homologacao' && (
            <div className="rounded-xl border border-amber-200/80 dark:border-amber-800/60 bg-amber-50/50 dark:bg-amber-950/20 p-5 space-y-3.5">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
                    <FlaskConical className="w-4 h-4 text-amber-600 dark:text-amber-400" />
                    Testar Conexão no Portal Nacional (Homologação)
                  </h3>
                  <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
                    Emite uma NFS-e de teste real em Produção Restrita (sem validade fiscal) para validar o Certificado A1, a assinatura XML e o download automático do PDF (DANFSe).
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Valor do Teste (R$)
                  </label>
                  <input
                    type="text"
                    value={testAmount}
                    onChange={(e) => setTestAmount(e.target.value)}
                    placeholder="1.00"
                    className="w-full px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-mono text-slate-900 dark:text-slate-100 tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    CPF/CNPJ Tomador (opcional)
                  </label>
                  <input
                    type="text"
                    value={testClientDoc}
                    onChange={(e) => setTestClientDoc(e.target.value)}
                    placeholder="Deixe vazio ou informe CPF/CNPJ"
                    className="w-full px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-mono text-slate-900 dark:text-slate-100 tabular-nums"
                  />
                </div>
                <button
                  type="button"
                  onClick={handleEmitTestInvoice}
                  disabled={emittingTest || !config.certMeta?.configured}
                  className="w-full px-4 py-2.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold inline-flex items-center justify-center gap-2 shadow-sm transition-colors disabled:opacity-50 whitespace-nowrap"
                >
                  {emittingTest ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      Emitindo Nota de Teste...
                    </>
                  ) : (
                    <>
                      <FlaskConical className="w-4 h-4" />
                      Emitir Nota de Teste
                    </>
                  )}
                </button>
              </div>

              {lastTestInvoice && (
                <div className="rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800/60 p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="flex items-start gap-2.5 text-xs text-emerald-900 dark:text-emerald-200">
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                    <div>
                      <p className="font-semibold">
                        Nota de Teste nº <span className="tabular-nums">{lastTestInvoice.numeroNfse}</span> autorizada!
                      </p>
                      <p className="text-[11px] font-mono text-emerald-700 dark:text-emerald-300 break-all">
                        Chave: {lastTestInvoice.chaveAcesso}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      disabled={loadingPdfAction !== null}
                      onClick={async () => {
                        setLoadingPdfAction('download');
                        try {
                          await triggerNfsePdfDownload(lastTestInvoice);
                        } catch (e: any) {
                          toast.error(e?.message || 'Erro ao baixar PDF');
                        } finally {
                          setLoadingPdfAction(null);
                        }
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-white dark:bg-slate-900 border border-emerald-300 dark:border-emerald-700 text-emerald-800 dark:text-emerald-200 hover:bg-emerald-50 dark:hover:bg-emerald-950/50 disabled:opacity-60 whitespace-nowrap"
                    >
                      {loadingPdfAction === 'download' ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Download className="w-3.5 h-3.5" />
                      )}
                      Baixar PDF
                    </button>
                    <button
                      type="button"
                      disabled={loadingPdfAction !== null}
                      onClick={async () => {
                        setLoadingPdfAction('preview');
                        try {
                          await openNfsePdfPreview(lastTestInvoice);
                        } catch (e: any) {
                          toast.error(e?.message || 'Erro ao visualizar PDF');
                        } finally {
                          setLoadingPdfAction(null);
                        }
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600 hover:bg-emerald-700 text-white disabled:opacity-60 whitespace-nowrap"
                    >
                      {loadingPdfAction === 'preview' ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <ExternalLink className="w-3.5 h-3.5" />
                      )}
                      Abrir DANFSe
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

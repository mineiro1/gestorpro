import { Capacitor } from '@capacitor/core';
import { supabase } from './supabase';
import { getApiUrl, PROD_API_BASE_URL } from './apiConfig';

export type NfseEnvironment = 'homologacao' | 'producao';

export const NFSE_PDF_PREVIEW_EVENT = 'rs-open-nfse-pdf-preview';

export interface NfsePdfPreviewEventDetail {
  invoice: Pick<NfseInvoiceRecord, 'id' | 'pdfFileName' | 'numeroNfse'>;
  pdfBytes: Uint8Array;
}

export interface NfseCertMetadata {
  configured: boolean;
  subjectCN?: string;
  cnpj?: string;
  issuerCN?: string;
  validFrom?: string;
  validTo?: string;
  serialNumber?: string;
  uploadedAt?: string;
}

export interface NfseIbsCbsConfig {
  enabled: boolean;
  indFinal: '0' | '1';
  cIndOp: string;
  cst: string;
  cClassTrib: string;
}

export interface ClientFiscalAddress {
  cep: string;
  codigoMunicipioIbge: string;
  logradouro: string;
  numero: string;
  complemento?: string;
  bairro: string;
  cidade: string;
  uf: string;
}

export interface ClientFiscalProfile {
  clientId: string;
  cpfCnpj?: string;
  email?: string;
  address?: ClientFiscalAddress | null;
  updatedAt?: string;
}

export interface ClientPoolPreference {
  chlorineFree: boolean;
  updatedAt?: string;
}

export interface CepLookupResult {
  cep: string;
  logradouro: string;
  complemento: string;
  bairro: string;
  cidade: string;
  uf: string;
  codigoMunicipioIbge: string;
}

export interface NfseFiscalConfig {
  environment: NfseEnvironment;
  cnpj: string;
  razaoSocial: string;
  inscricaoMunicipal: string;
  codigoMunicipioIbge: string;
  municipioNome: string;
  cnae: string;
  codigoTributacaoNacional: string;
  nbs: string;
  regimeTributario: 'simples_nacional';
  anexoSimples: string;
  retencaoIss: boolean;
  aliquotaSimplesAprox: number;
  descricaoPadrao: string;
  serieDpsHomologacao: string;
  proximoNumeroDpsHomologacao: number;
  serieDpsProducao: string;
  proximoNumeroDpsProducao: number;
  whatsappMessageTemplate: string;
  ibsCbs?: NfseIbsCbsConfig;
  certMeta: NfseCertMetadata;
  lastAdnNsuHomologacao?: number;
  lastAdnNsuProducao?: number;
  lastAdnSyncAt?: string;
}

export interface NfseInvoiceRecord {
  id: string;
  adminId: string;
  clientId: string;
  clientName: string;
  clientDocument?: string;
  clientAddressSummary?: string | null;
  paymentId?: string | null;
  environment: NfseEnvironment;
  numeroNfse: string;
  serieDps: string;
  numeroDps: number;
  chaveAcesso: string;
  competencia: string;
  dataCompetencia: string;
  valor: number;
  descricaoServico: string;
  status: 'autorizada' | 'erro';
  errorMessage?: string | null;
  hasPdf: boolean;
  pdfFileName: string;
  pdfStoragePath?: string | null;
  xmlStoragePath?: string | null;
  issuedAt: string;
  lastSentWhatsappAt?: string | null;
  origin?: 'system' | 'adn';
}

export interface EmitNfseParams {
  clientId?: string;
  paymentId?: string | null;
  amount: number;
  refMonth?: number;
  refYear?: number;
  description?: string;
  clientDocumentOverride?: string;
  clientEmailOverride?: string;
  clientAddressOverride?: Partial<ClientFiscalAddress> | null;
  isTestEmission?: boolean;
}

export interface SendNfseWhatsappResult {
  success: boolean;
  mode: 'astracalls' | 'evolution' | 'meta' | 'manual';
  phone?: string;
  message: string;
  invoice: NfseInvoiceRecord;
}

export interface BatchWhatsappItemResult {
  invoiceId: string;
  numeroNfse: string;
  clientName: string;
  success: boolean;
  error?: string;
}

export interface BatchWhatsappManualItem {
  invoiceId: string;
  numeroNfse: string;
  clientName: string;
  phone: string;
  message: string;
}

export interface BatchWhatsappResult {
  success: boolean;
  mode: 'astracalls' | 'evolution' | 'meta' | 'manual';
  sentCount: number;
  failedCount: number;
  results: BatchWhatsappItemResult[];
  manualItems: BatchWhatsappManualItem[];
}

export interface SyncAdnResult {
  success: boolean;
  environment: NfseEnvironment;
  importedCount: number;
  updatedCount: number;
  canceledCount: number;
  fetchedDocsCount: number;
  skippedReceivedCount?: number;
  lastNsu: number;
  hasMore: boolean;
  invoices: NfseInvoiceRecord[];
}

export interface ImportNfseByKeyResult {
  success: boolean;
  environment?: NfseEnvironment;
  outcome: 'imported' | 'updated' | 'skipped';
  invoice: NfseInvoiceRecord;
}

async function getAuthHeaders(includeJson = true): Promise<Record<string, string>> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) {
    throw new Error('Sessão expirada. Faça login novamente para continuar.');
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
  };
  if (includeJson) {
    headers['Content-Type'] = 'application/json';
  }
  return headers;
}

async function parseApiResponse<T>(res: Response): Promise<T> {
  const contentType = res.headers.get('content-type') || '';
  const data = contentType.includes('application/json')
    ? await res.json().catch(() => ({}))
    : { error: await res.text().catch(() => '') };

  if (!res.ok) {
    throw new Error(data?.error || `Erro na comunicação com o servidor (HTTP ${res.status}).`);
  }
  return data as T;
}

export async function getNfseConfig(): Promise<NfseFiscalConfig> {
  const headers = await getAuthHeaders(false);
  const res = await fetch(getApiUrl('/api/nfse/config'), {
    method: 'GET',
    headers,
  });
  const data = await parseApiResponse<{ success: boolean; config: NfseFiscalConfig }>(res);
  return data.config;
}

export async function saveNfseConfig(payload: Partial<NfseFiscalConfig>): Promise<NfseFiscalConfig> {
  const headers = await getAuthHeaders(true);
  const res = await fetch(getApiUrl('/api/nfse/config'), {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  const data = await parseApiResponse<{ success: boolean; config: NfseFiscalConfig }>(res);
  return data.config;
}

export async function uploadNfseCertificate(
  pfxBase64: string,
  password: string
): Promise<{ certMeta: NfseCertMetadata; config: NfseFiscalConfig }> {
  const headers = await getAuthHeaders(true);
  const res = await fetch(getApiUrl('/api/nfse/certificate'), {
    method: 'POST',
    headers,
    body: JSON.stringify({ pfxBase64, password }),
  });
  return parseApiResponse<{ success: boolean; certMeta: NfseCertMetadata; config: NfseFiscalConfig }>(res);
}

export async function emitNfse(params: EmitNfseParams): Promise<NfseInvoiceRecord> {
  const headers = await getAuthHeaders(true);
  const res = await fetch(getApiUrl('/api/nfse/emit'), {
    method: 'POST',
    headers,
    body: JSON.stringify(params),
  });
  const data = await parseApiResponse<{ success: boolean; invoice: NfseInvoiceRecord }>(res);
  return data.invoice;
}

export async function listNfseInvoices(clientId?: string): Promise<NfseInvoiceRecord[]> {
  const headers = await getAuthHeaders(false);
  const query = clientId ? `?clientId=${encodeURIComponent(clientId)}` : '';
  const res = await fetch(getApiUrl(`/api/nfse/invoices${query}`), {
    method: 'GET',
    headers,
  });
  const data = await parseApiResponse<{ success: boolean; invoices: NfseInvoiceRecord[] }>(res);
  return data.invoices || [];
}

export async function dismissRejectedNfse(invoiceId: string): Promise<void> {
  const headers = await getAuthHeaders(false);
  const res = await fetch(getApiUrl(`/api/nfse/invoices/${encodeURIComponent(invoiceId)}`), {
    method: 'DELETE',
    headers,
  });
  await parseApiResponse<{ success: boolean }>(res);
}

export async function fetchNfsePdfBlob(invoiceId: string, asDownload = false): Promise<Blob> {
  const headers = await getAuthHeaders(false);
  headers['Accept'] = 'application/pdf';
  const query = asDownload ? '?download=1' : '';
  const res = await fetch(
    getApiUrl(`/api/nfse/invoices/${encodeURIComponent(invoiceId)}/pdf${query}`),
    {
      method: 'GET',
      headers,
      cache: 'no-store',
    }
  );

  if (!res.ok) {
    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData?.error || `Erro ao baixar PDF da NFS-e (HTTP ${res.status}).`);
    }
    throw new Error(`Erro ao baixar PDF da NFS-e (HTTP ${res.status}).`);
  }

  const arrayBuffer = await res.arrayBuffer();
  const bytes = new Uint8Array(arrayBuffer);
  const isPdfHeader =
    bytes.length >= 256 &&
    bytes[0] === 0x25 && // %
    bytes[1] === 0x50 && // P
    bytes[2] === 0x44 && // D
    bytes[3] === 0x46 && // F
    bytes[4] === 0x2d;   // -

  if (!isPdfHeader) {
    try {
      const snippet = new TextDecoder('utf-8').decode(bytes.subarray(0, 512));
      const maybeJson = JSON.parse(snippet);
      if (maybeJson?.error) {
        throw new Error(String(maybeJson.error));
      }
    } catch (innerErr: any) {
      if (innerErr instanceof Error && innerErr.message && !innerErr.message.includes('JSON')) {
        throw innerErr;
      }
    }
    throw new Error('O arquivo retornado pelo servidor não é um PDF válido. Atualize a página e tente novamente.');
  }

  return new Blob([arrayBuffer], { type: 'application/pdf' });
}

function isNativeOrWebViewApp(): boolean {
  if (typeof window === 'undefined') return false;
  if (Capacitor.isNativePlatform()) return true;
  if (window.location.protocol === 'capacitor:') return true;
  // Detecta Android WebView embarcado (ex.: APK carregando URL remota via server.url)
  const ua = navigator.userAgent || '';
  if (/;\s*wv\)/i.test(ua)) return true;
  return false;
}

function isMobileBrowser(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '');
}

/**
 * Solicita ao servidor um link temporário assinado via HMAC-SHA256 (válido por 5 min)
 * para que o navegador externo / Gerenciador de Downloads do Android baixe o PDF sem precisar de cabeçalho Bearer.
 */
async function requestNfsePdfTicket(
  invoiceId: string,
  download: boolean
): Promise<{ relativePath: string; fileName: string }> {
  const headers = await getAuthHeaders(true);
  const res = await fetch(
    getApiUrl(`/api/nfse/invoices/${encodeURIComponent(invoiceId)}/pdf-ticket`),
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ download }),
    }
  );
  const data = await parseApiResponse<{
    success: boolean;
    relativePath: string;
    fileName: string;
  }>(res);
  return {
    relativePath: data.relativePath,
    fileName: data.fileName,
  };
}

/**
 * Constrói a URL externa que dispara `Bridge.launchIntent` (Intent.ACTION_VIEW) no Capacitor Android.
 * Como o `capacitor.config.json` usa `server.url: "https://rspiscinas.app.br"`, apontar para
 * o host alternado `https://www.rspiscinas.app.br/...` faz o Capacitor abrir o Chrome / DownloadManager
 * do sistema sem sair do app, e o redirect 301 preserva o ticket completo.
 */
function buildExternalTriggerUrl(relativePath: string, forceAlternateHost: boolean): string {
  const cleanPath = relativePath.startsWith('/') ? relativePath : `/${relativePath}`;
  const apiBase = (import.meta.env.VITE_API_BASE_URL || PROD_API_BASE_URL).replace(/\/$/, '');

  if (typeof window === 'undefined') {
    return `${apiBase}${cleanPath}`;
  }

  const currentHost = window.location.hostname.toLowerCase();
  const currentPort = window.location.port;
  const isCapacitorBundledHost =
    (currentHost === 'localhost' || currentHost === '127.0.0.1') &&
    (Capacitor.isNativePlatform() ||
      window.location.protocol === 'capacitor:' ||
      currentPort !== '3000');

  // No APK Android com assets empacotados (https://localhost), não existe servidor Express em localhost.
  // Apontar para o domínio real (https://rspiscinas.app.br) resolve o download no backend oficial e,
  // por ser um host externo a localhost, faz o Capacitor abrir o Chrome / Gerenciador de Downloads via Intent.
  if (isCapacitorBundledHost) {
    return `${apiBase}${cleanPath}`;
  }

  if (forceAlternateHost) {
    if (currentHost === 'rspiscinas.app.br') {
      return `https://www.rspiscinas.app.br${cleanPath}`;
    }
    if (currentHost === 'www.rspiscinas.app.br') {
      return `https://rspiscinas.app.br${cleanPath}`;
    }
  }

  return `${window.location.origin}${cleanPath}`;
}

function navigateToExternalUrl(url: string, openInNewTab: boolean): void {
  const link = document.createElement('a');
  link.href = url;
  if (openInNewTab) {
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
  }
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

export async function openNfsePdfExternally(
  invoice: Pick<NfseInvoiceRecord, 'id' | 'pdfFileName' | 'numeroNfse'>,
  asDownload = false
): Promise<void> {
  const { relativePath } = await requestNfsePdfTicket(invoice.id, asDownload);
  const isNative = isNativeOrWebViewApp();
  const url = buildExternalTriggerUrl(relativePath, isNative);
  // No app Android (Capacitor), clicar sem target="_blank" garante que BridgeWebViewClient.shouldOverrideUrlLoading
  // intercepte o host alternado e lance o Intent.ACTION_VIEW do sistema (Chrome / Download Manager) sem perder a tela do app.
  navigateToExternalUrl(url, !isNative);
}

export async function triggerNfsePdfDownload(
  invoice: Pick<NfseInvoiceRecord, 'id' | 'pdfFileName' | 'numeroNfse'>
): Promise<void> {
  // No aplicativo Android/iOS (Capacitor/WebView) e navegadores móveis, <a href="blob:..." download> falha ou é ignorado.
  // Usamos o link HTTPS assinado de curta duração para disparar o gerenciador de downloads nativo do aparelho.
  if (isNativeOrWebViewApp() || isMobileBrowser()) {
    try {
      await openNfsePdfExternally(invoice, true);
      return;
    } catch (ticketErr) {
      console.warn('[NFS-e] Fallback de download após falha no ticket assinado:', ticketErr);
    }
  }

  const blob = await fetchNfsePdfBlob(invoice.id, true);
  const fileName = invoice.pdfFileName || `NFSe_${invoice.numeroNfse}.pdf`;

  // Fallback móvel com Web Share API caso o ticket falhe
  if (isMobileBrowser() && typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
    try {
      const pdfFile = new File([blob], fileName, { type: 'application/pdf' });
      if (!navigator.canShare || navigator.canShare({ files: [pdfFile] })) {
        await navigator.share({
          title: `NFS-e nº ${invoice.numeroNfse}`,
          files: [pdfFile],
        });
        return;
      }
    } catch (shareErr: any) {
      if (shareErr?.name === 'AbortError') return;
    }
  }

  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

export async function openNfsePdfPreview(
  invoice: Pick<NfseInvoiceRecord, 'id' | 'pdfFileName' | 'numeroNfse'>
): Promise<void> {
  // Abre o visualizador de PDF integrado (canvas via pdfjs-dist), garantindo leitura instantânea e nítida
  // tanto dentro do WebView do aplicativo Android/iOS quanto em navegadores desktop sem bloqueio de pop-up.
  const blob = await fetchNfsePdfBlob(invoice.id, false);
  const buffer = await blob.arrayBuffer();
  const pdfBytes = new Uint8Array(buffer);

  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent<NfsePdfPreviewEventDetail>(NFSE_PDF_PREVIEW_EVENT, {
        detail: { invoice, pdfBytes },
      })
    );
    return;
  }

  await openNfsePdfExternally(invoice, false);
}

export async function sendLatestNfseViaWhatsapp(
  clientId: string,
  invoiceId?: string,
  phoneOverride?: string
): Promise<SendNfseWhatsappResult> {
  const headers = await getAuthHeaders(true);
  const res = await fetch(getApiUrl('/api/nfse/send-whatsapp'), {
    method: 'POST',
    headers,
    body: JSON.stringify({ clientId, invoiceId, phoneOverride }),
  });
  return parseApiResponse<SendNfseWhatsappResult>(res);
}

export async function sendBatchNfseViaWhatsapp(
  invoiceIds: string[]
): Promise<BatchWhatsappResult> {
  const headers = await getAuthHeaders(true);
  const res = await fetch(getApiUrl('/api/nfse/send-whatsapp-batch'), {
    method: 'POST',
    headers,
    body: JSON.stringify({ invoiceIds }),
  });
  return parseApiResponse<BatchWhatsappResult>(res);
}

export async function syncNfseFromAdn(
  options: boolean | { fullSync?: boolean; environment?: NfseEnvironment } = false
): Promise<SyncAdnResult> {
  const payload =
    typeof options === 'boolean'
      ? { fullSync: options }
      : {
          fullSync: Boolean(options?.fullSync),
          ...(options?.environment ? { environment: options.environment } : {}),
        };
  const headers = await getAuthHeaders(true);
  const res = await fetch(getApiUrl('/api/nfse/sync-adn'), {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  return parseApiResponse<SyncAdnResult>(res);
}

export async function importNfseByKey(
  chaveAcesso: string,
  environment?: NfseEnvironment
): Promise<ImportNfseByKeyResult> {
  const headers = await getAuthHeaders(true);
  const res = await fetch(getApiUrl('/api/nfse/import-key'), {
    method: 'POST',
    headers,
    body: JSON.stringify({
      chaveAcesso,
      ...(environment ? { environment } : {}),
    }),
  });
  return parseApiResponse<ImportNfseByKeyResult>(res);
}

export async function lookupCep(cep: string): Promise<CepLookupResult> {
  const digits = String(cep || '').replace(/\D/g, '').slice(0, 8);
  if (digits.length !== 8) {
    throw new Error('Informe um CEP válido com 8 dígitos.');
  }
  const headers = await getAuthHeaders(false);
  const res = await fetch(getApiUrl(`/api/nfse/cep/${encodeURIComponent(digits)}`), {
    method: 'GET',
    headers,
  });
  const parsed = await parseApiResponse<{ success: boolean; data: CepLookupResult }>(res);
  return parsed.data;
}

export async function searchCepByStreet(
  logradouro: string,
  cidade = 'Campo Grande',
  uf = 'MS'
): Promise<CepLookupResult[]> {
  const cleanStreet = String(logradouro || '').trim();
  if (cleanStreet.length < 3) {
    throw new Error('Digite pelo menos 3 letras do nome da rua para buscar o CEP.');
  }
  const headers = await getAuthHeaders(false);
  const params = new URLSearchParams({
    uf: String(uf || 'MS').trim().toUpperCase(),
    cidade: String(cidade || 'Campo Grande').trim(),
    logradouro: cleanStreet,
  });
  const res = await fetch(getApiUrl(`/api/nfse/cep-search?${params.toString()}`), {
    method: 'GET',
    headers,
  });
  const parsed = await parseApiResponse<{ success: boolean; results: CepLookupResult[] }>(res);
  return parsed.results || [];
}

export async function listClientFiscalProfiles(): Promise<Record<string, ClientFiscalProfile>> {
  const headers = await getAuthHeaders(false);
  const res = await fetch(getApiUrl('/api/nfse/client-profiles'), {
    method: 'GET',
    headers,
  });
  const parsed = await parseApiResponse<{
    success: boolean;
    profiles: Record<string, ClientFiscalProfile>;
  }>(res);
  return parsed.profiles || {};
}

export async function getClientFiscalProfile(clientId: string): Promise<ClientFiscalProfile> {
  const headers = await getAuthHeaders(false);
  const res = await fetch(getApiUrl(`/api/nfse/client-profile/${encodeURIComponent(clientId)}`), {
    method: 'GET',
    headers,
  });
  const parsed = await parseApiResponse<{ success: boolean; profile: ClientFiscalProfile }>(res);
  return parsed.profile;
}

export async function saveClientFiscalProfile(
  clientId: string,
  payload: {
    cpfCnpj?: string;
    email?: string;
    address?: Partial<ClientFiscalAddress> | null;
    syncFormattedAddress?: boolean;
  }
): Promise<ClientFiscalProfile> {
  const headers = await getAuthHeaders(true);
  const res = await fetch(getApiUrl(`/api/nfse/client-profile/${encodeURIComponent(clientId)}`), {
    method: 'PUT',
    headers,
    body: JSON.stringify(payload),
  });
  const parsed = await parseApiResponse<{ success: boolean; profile: ClientFiscalProfile }>(res);
  return parsed.profile;
}

export async function listClientPoolPreferences(
  clientId?: string
): Promise<Record<string, ClientPoolPreference>> {
  const headers = await getAuthHeaders(false);
  const query = clientId ? `?clientId=${encodeURIComponent(clientId)}` : '';
  const res = await fetch(getApiUrl(`/api/clients/pool-preferences${query}`), {
    method: 'GET',
    headers,
  });
  const parsed = await parseApiResponse<{
    success: boolean;
    preferences: Record<string, ClientPoolPreference>;
  }>(res);
  return parsed.preferences || {};
}

export async function saveClientPoolPreference(
  clientId: string,
  chlorineFree: boolean
): Promise<ClientPoolPreference> {
  const headers = await getAuthHeaders(true);
  const res = await fetch(getApiUrl(`/api/clients/pool-preferences/${encodeURIComponent(clientId)}`), {
    method: 'PUT',
    headers,
    body: JSON.stringify({ chlorineFree }),
  });
  const parsed = await parseApiResponse<{ success: boolean; preference: ClientPoolPreference }>(res);
  return parsed.preference;
}

export function formatCepInput(raw?: string): string {
  const digits = String(raw || '').replace(/\D/g, '').slice(0, 8);
  if (digits.length <= 5) return digits;
  return `${digits.slice(0, 5)}-${digits.slice(5)}`;
}

export function buildFormattedAddressLine(addr?: Partial<ClientFiscalAddress> | null): string {
  if (!addr) return '';
  const cepDigits = String(addr.cep || '').replace(/\D/g, '').slice(0, 8);
  const cepFormatted =
    cepDigits.length === 8 ? `${cepDigits.slice(0, 5)}-${cepDigits.slice(5)}` : cepDigits;
  const streetPart = addr.logradouro
    ? `${addr.logradouro.trim()}${addr.numero ? `, ${addr.numero.trim()}` : ''}${
        addr.complemento?.trim() ? ` (${addr.complemento.trim()})` : ''
      }`
    : '';
  const cityUf = addr.cidade?.trim()
    ? `${addr.cidade.trim()}${addr.uf?.trim() ? ` - ${addr.uf.trim().toUpperCase()}` : ''}`
    : addr.uf?.trim().toUpperCase() || '';
  return [streetPart, addr.bairro?.trim() || '', cityUf, cepFormatted ? `CEP ${cepFormatted}` : '']
    .filter(Boolean)
    .join(', ');
}

export function isStructuredAddressComplete(addr?: Partial<ClientFiscalAddress> | null): boolean {
  if (!addr) return false;
  const cep = String(addr.cep || '').replace(/\D/g, '');
  const ibge = String(addr.codigoMunicipioIbge || '').replace(/\D/g, '');
  return (
    cep.length === 8 &&
    ibge.length === 7 &&
    String(addr.logradouro || '').trim().length >= 2 &&
    String(addr.numero || '').trim().length >= 1 &&
    String(addr.bairro || '').trim().length >= 2
  );
}

export interface TomadorValidationIssue {
  field: 'cpfCnpj' | 'logradouro' | 'codigoMunicipioIbge' | 'cep' | 'numero' | 'bairro';
  label: string;
  detail: string;
  severity: 'required' | 'recommended';
}

export interface TomadorValidationResult {
  isValid: boolean;
  isFullyComplete: boolean;
  missingRequired: TomadorValidationIssue[];
  missingRecommended: TomadorValidationIssue[];
  allIssues: TomadorValidationIssue[];
  summaryMessage: string;
}

export function isValidCpfDigits(raw: string): boolean {
  const cpf = String(raw || '').replace(/\D/g, '');
  if (cpf.length !== 11 || /^(\d)\1{10}$/.test(cpf)) return false;

  let sum = 0;
  for (let i = 0; i < 9; i++) {
    sum += Number(cpf[i]) * (10 - i);
  }
  let rem = (sum * 10) % 11;
  if (rem === 10 || rem === 11) rem = 0;
  if (rem !== Number(cpf[9])) return false;

  sum = 0;
  for (let i = 0; i < 10; i++) {
    sum += Number(cpf[i]) * (11 - i);
  }
  rem = (sum * 10) % 11;
  if (rem === 10 || rem === 11) rem = 0;
  return rem === Number(cpf[10]);
}

export function isValidCnpjDigits(raw: string): boolean {
  const cnpj = String(raw || '').replace(/\D/g, '');
  if (cnpj.length !== 14 || /^(\d)\1{13}$/.test(cnpj)) return false;

  const calcDigit = (base: string, weights: number[]) => {
    const sum = base.split('').reduce((acc, d, idx) => acc + Number(d) * weights[idx], 0);
    const rem = sum % 11;
    return rem < 2 ? 0 : 11 - rem;
  };

  const d1 = calcDigit(cnpj.slice(0, 12), [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  const d2 = calcDigit(cnpj.slice(0, 13), [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  return d1 === Number(cnpj[12]) && d2 === Number(cnpj[13]);
}

/**
 * Pré-validação fiscal do tomador antes de transmitir a DPS ao Portal Nacional da NFS-e.
 * Verifica os campos obrigatórios (CPF/CNPJ válido, logradouro e código IBGE de 7 dígitos)
 * e sinaliza complementos de endereço recomendados (CEP, número e bairro).
 */
export function validateTomadorFiscalData(input: {
  name?: string | null;
  cpfCnpj?: string | null;
  address?: Partial<ClientFiscalAddress> | null;
}): TomadorValidationResult {
  const missingRequired: TomadorValidationIssue[] = [];
  const missingRecommended: TomadorValidationIssue[] = [];

  const docDigits = String(input.cpfCnpj || '').replace(/\D/g, '');
  if (!docDigits) {
    missingRequired.push({
      field: 'cpfCnpj',
      label: 'CPF ou CNPJ do tomador',
      detail: 'Informe o CPF (11 dígitos) ou CNPJ (14 dígitos) do cliente.',
      severity: 'required',
    });
  } else if (docDigits.length === 11) {
    if (!isValidCpfDigits(docDigits)) {
      missingRequired.push({
        field: 'cpfCnpj',
        label: 'CPF válido',
        detail: 'O CPF informado possui dígitos inválidos. Revise o número antes de emitir.',
        severity: 'required',
      });
    }
  } else if (docDigits.length === 14) {
    if (!isValidCnpjDigits(docDigits)) {
      missingRequired.push({
        field: 'cpfCnpj',
        label: 'CNPJ válido',
        detail: 'O CNPJ informado possui dígitos inválidos. Revise o número antes de emitir.',
        severity: 'required',
      });
    }
  } else {
    missingRequired.push({
      field: 'cpfCnpj',
      label: 'CPF (11 dígitos) ou CNPJ (14 dígitos)',
      detail: `O documento informado possui ${docDigits.length} dígito(s). Informe um CPF ou CNPJ completo.`,
      severity: 'required',
    });
  }

  const addr = input.address || {};
  const logradouro = String(addr.logradouro || '').trim();
  if (logradouro.length < 2) {
    missingRequired.push({
      field: 'logradouro',
      label: 'Logradouro (Rua / Avenida)',
      detail: 'Informe o nome da rua ou avenida no endereço fiscal do tomador.',
      severity: 'required',
    });
  }

  const ibgeDigits = String(addr.codigoMunicipioIbge || '').replace(/\D/g, '');
  if (ibgeDigits.length !== 7) {
    missingRequired.push({
      field: 'codigoMunicipioIbge',
      label: 'Código IBGE do município (7 dígitos)',
      detail: 'Busque pelo CEP ou informe os 7 dígitos do código IBGE da cidade do tomador.',
      severity: 'required',
    });
  }

  const cepDigits = String(addr.cep || '').replace(/\D/g, '');
  if (cepDigits.length !== 8) {
    missingRecommended.push({
      field: 'cep',
      label: 'CEP (8 dígitos)',
      detail: 'Necessário para compor o endereço estruturado no XML da NFS-e.',
      severity: 'recommended',
    });
  }

  if (String(addr.numero || '').trim().length < 1) {
    missingRecommended.push({
      field: 'numero',
      label: 'Número do endereço',
      detail: 'Informe o número do imóvel (ou "S/N").',
      severity: 'recommended',
    });
  }

  if (String(addr.bairro || '').trim().length < 2) {
    missingRecommended.push({
      field: 'bairro',
      label: 'Bairro',
      detail: 'Informe o bairro do tomador.',
      severity: 'recommended',
    });
  }

  const allIssues = [...missingRequired, ...missingRecommended];
  const isValid = missingRequired.length === 0;
  const isFullyComplete = allIssues.length === 0;

  const clientLabel = input.name?.trim() ? ` de ${input.name.trim()}` : '';
  const summaryMessage = isValid
    ? ''
    : `Antes de emitir a NFS-e${clientLabel}, complete os dados obrigatórios do tomador para o Portal Nacional: ${missingRequired
        .map((i) => i.label)
        .join(', ')}.`;

  return {
    isValid,
    isFullyComplete,
    missingRequired,
    missingRecommended,
    allIssues,
    summaryMessage,
  };
}

export function formatCnpjDisplay(raw?: string): string {
  const digits = String(raw || '').replace(/\D/g, '').slice(0, 14);
  if (digits.length !== 14) return raw || '';
  return digits.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5');
}

export function formatCpfCnpjInput(raw: string): string {
  const digits = raw.replace(/\D/g, '').slice(0, 14);
  if (digits.length <= 11) {
    return digits
      .replace(/(\d{3})(\d)/, '$1.$2')
      .replace(/(\d{3})(\d)/, '$1.$2')
      .replace(/(\d{3})(\d{1,2})$/, '$1-$2');
  }
  return digits
    .replace(/^(\d{2})(\d)/, '$1.$2')
    .replace(/^(\d{2})\.(\d{3})(\d)/, '$1.$2.$3')
    .replace(/\.(\d{3})(\d)/, '.$1/$2')
    .replace(/(\d{4})(\d)/, '$1-$2');
}

export type NfseXmlExportFormat = 'xml' | 'zip';
export type NfseXmlExportEnvFilter = 'producao' | 'homologacao' | 'all';

export interface NfseXmlExportPreviewItem {
  id: string;
  numeroNfse: string;
  dataCompetencia: string;
  issuedAt: string;
  clientName: string;
  clientDocument: string;
  valor: number;
  environment: NfseEnvironment;
  origin: 'system' | 'adn';
  chaveAcesso: string;
  hasXmlCached: boolean;
}

export interface NfseXmlExportPreviewResult {
  success: boolean;
  startDate: string;
  endDate: string;
  environment: NfseXmlExportEnvFilter;
  count: number;
  totalAmount: number;
  syncedNewCount: number;
  syncWarning?: string | null;
  invoices: NfseXmlExportPreviewItem[];
}

export async function previewNfseXmlExport(params: {
  startDate: string;
  endDate: string;
  environment: NfseXmlExportEnvFilter;
  syncBeforeExport?: boolean;
}): Promise<NfseXmlExportPreviewResult> {
  const headers = await getAuthHeaders(true);
  const res = await fetch(getApiUrl('/api/nfse/export-xml/preview'), {
    method: 'POST',
    headers,
    body: JSON.stringify(params),
  });
  return parseApiResponse<NfseXmlExportPreviewResult>(res);
}

export async function downloadNfseXmlBatch(params: {
  startDate: string;
  endDate: string;
  environment: NfseXmlExportEnvFilter;
  format: NfseXmlExportFormat;
}): Promise<{ fileName: string; count?: number; missing?: number }> {
  const defaultFileName = `NFSe_Contabilidade_${params.startDate}_a_${params.endDate}.${params.format}`;

  // No aplicativo Android/iOS (Capacitor/WebView) e navegadores móveis, usa ticket assinado HMAC
  // para acionar o gerenciador de downloads nativo do sistema sem depender de blob: URL.
  if (isNativeOrWebViewApp() || isMobileBrowser()) {
    const headers = await getAuthHeaders(true);
    const ticketRes = await fetch(getApiUrl('/api/nfse/export-xml/ticket'), {
      method: 'POST',
      headers,
      body: JSON.stringify(params),
    });
    const ticketData = await parseApiResponse<{
      success: boolean;
      relativePath: string;
      fileName: string;
    }>(ticketRes);
    const isNative = isNativeOrWebViewApp();
    const externalUrl = buildExternalTriggerUrl(ticketData.relativePath, isNative);
    navigateToExternalUrl(externalUrl, !isNative);
    return { fileName: ticketData.fileName || defaultFileName };
  }

  const headers = await getAuthHeaders(true);
  const res = await fetch(getApiUrl('/api/nfse/export-xml/download'), {
    method: 'POST',
    headers,
    body: JSON.stringify(params),
  });

  if (!res.ok) {
    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData?.error || `Erro ao gerar arquivo XML (HTTP ${res.status}).`);
    }
    throw new Error(`Erro ao gerar arquivo XML (HTTP ${res.status}).`);
  }

  const countHeader = Number(res.headers.get('x-nfse-export-count') || '0') || undefined;
  const missingHeader = Number(res.headers.get('x-nfse-export-missing') || '0') || 0;
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = defaultFileName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 30000);

  return {
    fileName: defaultFileName,
    count: countHeader,
    missing: missingHeader,
  };
}


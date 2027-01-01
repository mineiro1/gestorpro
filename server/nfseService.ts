import crypto from 'crypto';
import fs from 'fs';
import https from 'https';
import path from 'path';
import zlib from 'zlib';
import forge from 'node-forge';
import { SignedXml } from 'xml-crypto';
import type { Express, Request, Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getBrazilianPhoneVariations } from '../src/lib/phoneUtils';
import {
  extractCleanPdfBuffer,
  generateDanfsePdfBuffer,
  isLegacyLocalDanfsePdf,
} from './danfsePdfGenerator';

export type NfseEnvironment = 'homologacao' | 'producao';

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
  enabled: boolean; // Desligado por padrão até obrigatoriedade para Simples Nacional (01/01/2027)
  indFinal: '0' | '1'; // 1 = Consumidor final, 0 = Não consumidor final
  cIndOp: string; // Código Indicador da Operação (6 dígitos - Anexo VII NT 009)
  cst: string; // CST IBS/CBS (3 dígitos)
  cClassTrib: string; // Classificação Tributária IBS/CBS (6 dígitos)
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
  ibsCbs: NfseIbsCbsConfig;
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
  competencia: string; // MM/AAAA
  dataCompetencia: string; // YYYY-MM-DD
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

interface EncryptedVaultEnvelope {
  iv: string;
  authTag: string;
  ciphertext: string;
  updatedAt: string;
}

interface DecryptedCertVault {
  pfxBase64: string;
  password: string;
}

interface ExtractedCertificateBundle {
  privateKeyPem: string;
  certPem: string;
  chainPems: string[];
  meta: NfseCertMetadata;
}

export interface AuthenticatedActor {
  uid: string;
  role: 'admin' | 'manager' | 'employee' | 'client';
  adminId: string;
  clientId?: string | null;
  phone?: string | null;
  email?: string | null;
  name?: string | null;
}

const PRIVATE_BUCKET = 'nfse-private';
const LOCAL_BASE_DIR = path.resolve(process.cwd(), 'data', 'nfse');

const ALLOWED_NFSE_HOSTS: Record<NfseEnvironment, { sefin: string; adn: string }> = {
  homologacao: {
    sefin: 'sefin.producaorestrita.nfse.gov.br',
    adn: 'adn.producaorestrita.nfse.gov.br',
  },
  producao: {
    sefin: 'sefin.nfse.gov.br',
    adn: 'adn.nfse.gov.br',
  },
};

const ALL_ALLOWED_NFSE_HOST_SET = new Set<string>([
  'sefin.producaorestrita.nfse.gov.br',
  'adn.producaorestrita.nfse.gov.br',
  'sefin.nfse.gov.br',
  'adn.nfse.gov.br',
]);

let bucketReadyPromise: Promise<boolean> | null = null;

export function getDefaultFiscalConfig(): NfseFiscalConfig {
  return {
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
    certMeta: {
      configured: false,
    },
  };
}

function deriveVaultKeyFromSecret(secret: string): Buffer {
  return crypto.createHash('sha256').update(`nfse_vault_v1::${secret}`).digest();
}

function getVaultEncryptionKey(): Buffer {
  const configuredSecret =
    process.env.NFSE_ENCRYPTION_KEY?.trim() ||
    process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() ||
    'rs_piscinas_ephemeral_dev_key';
  return deriveVaultKeyFromSecret(configuredSecret);
}

function getCandidateVaultEncryptionKeys(): Buffer[] {
  const secrets: string[] = [];
  const candidates = [
    process.env.NFSE_ENCRYPTION_KEY?.trim(),
    process.env.SUPABASE_SERVICE_ROLE_KEY?.trim(),
    'rs_piscinas_ephemeral_dev_key',
  ];
  for (const c of candidates) {
    if (c && !secrets.includes(c)) {
      secrets.push(c);
    }
  }
  return secrets.map(deriveVaultKeyFromSecret);
}

interface SignedPdfTicketPayload {
  adminId: string;
  invoiceId: string;
  download: boolean;
  exp: number;
}

function getPdfTicketSecret(): Buffer {
  return crypto
    .createHash('sha256')
    .update(Buffer.concat([getVaultEncryptionKey(), Buffer.from('::pdf_ticket_hmac_v1')]))
    .digest();
}

function createSignedPdfTicket(payload: SignedPdfTicketPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getPdfTicketSecret())
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

function verifySignedPdfTicket(ticket: string): SignedPdfTicketPayload | null {
  try {
    const parts = String(ticket || '').split('.');
    if (parts.length !== 2) return null;
    const [encoded, sig] = parts;
    if (!encoded || !sig) return null;

    const expectedSig = crypto
      .createHmac('sha256', getPdfTicketSecret())
      .update(encoded)
      .digest();
    const receivedSig = Buffer.from(sig, 'base64url');
    if (receivedSig.length !== expectedSig.length) return null;
    if (!crypto.timingSafeEqual(receivedSig, expectedSig)) return null;

    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf-8')) as Partial<SignedPdfTicketPayload>;
    if (
      typeof parsed.adminId !== 'string' ||
      !parsed.adminId ||
      typeof parsed.invoiceId !== 'string' ||
      !parsed.invoiceId ||
      typeof parsed.exp !== 'number' ||
      parsed.exp < Date.now()
    ) {
      return null;
    }

    return {
      adminId: parsed.adminId,
      invoiceId: parsed.invoiceId,
      download: Boolean(parsed.download),
      exp: parsed.exp,
    };
  } catch {
    return null;
  }
}

type XmlExportFormat = 'xml' | 'zip';
type XmlExportEnvFilter = 'producao' | 'homologacao' | 'all';

interface SignedXmlExportTicketPayload {
  adminId: string;
  startDate: string;
  endDate: string;
  environment: XmlExportEnvFilter;
  format: XmlExportFormat;
  exp: number;
}

function createSignedXmlExportTicket(payload: SignedXmlExportTicketPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getPdfTicketSecret())
    .update(`xml_export::${encoded}`)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

function verifySignedXmlExportTicket(ticket: string): SignedXmlExportTicketPayload | null {
  try {
    const parts = String(ticket || '').split('.');
    if (parts.length !== 2) return null;
    const [encoded, sig] = parts;
    if (!encoded || !sig) return null;

    const expectedSig = crypto
      .createHmac('sha256', getPdfTicketSecret())
      .update(`xml_export::${encoded}`)
      .digest();
    const receivedSig = Buffer.from(sig, 'base64url');
    if (receivedSig.length !== expectedSig.length) return null;
    if (!crypto.timingSafeEqual(receivedSig, expectedSig)) return null;

    const parsed = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf-8')
    ) as Partial<SignedXmlExportTicketPayload>;

    if (
      typeof parsed.adminId !== 'string' ||
      !parsed.adminId ||
      typeof parsed.startDate !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(parsed.startDate) ||
      typeof parsed.endDate !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(parsed.endDate) ||
      typeof parsed.exp !== 'number' ||
      parsed.exp < Date.now()
    ) {
      return null;
    }

    const environment: XmlExportEnvFilter =
      parsed.environment === 'homologacao' || parsed.environment === 'all'
        ? parsed.environment
        : 'producao';
    const format: XmlExportFormat = parsed.format === 'zip' ? 'zip' : 'xml';

    return {
      adminId: parsed.adminId,
      startDate: parsed.startDate,
      endDate: parsed.endDate,
      environment,
      format,
      exp: parsed.exp,
    };
  } catch {
    return null;
  }
}

function resolveInvoiceDateYmd(inv: NfseInvoiceRecord): string {
  if (typeof inv.dataCompetencia === 'string' && /^\d{4}-\d{2}-\d{2}/.test(inv.dataCompetencia)) {
    return inv.dataCompetencia.slice(0, 10);
  }
  if (inv.issuedAt) {
    const d = new Date(inv.issuedAt);
    if (!Number.isNaN(d.getTime())) {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Campo_Grande',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(d);
    }
  }
  return '';
}

function stripXmlDeclarationAndBom(xml: string): string {
  return String(xml || '')
    .replace(/^\uFEFF/, '')
    .replace(/^\s*<\?xml[\s\S]*?\?>\s*/i, '')
    .trim();
}

function buildConsolidatedNfseXml(params: {
  xmlDocuments: Array<{ numeroNfse?: string; xml: string }>;
  startDate: string;
  endDate: string;
  environment: XmlExportEnvFilter;
  cnpjEmitente: string;
}): Buffer {
  const { xmlDocuments, startDate, endDate, environment, cnpjEmitente } = params;
  const cleanedDocs = xmlDocuments
    .map((entry) => ({
      numeroNfse: entry.numeroNfse || '',
      xml: stripXmlDeclarationAndBom(entry.xml),
    }))
    .filter((entry) => entry.xml.length > 0);
  const generatedAt = new Date().toISOString();
  const safeCnpj = onlyDigits(cnpjEmitente);

  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<ListaNFSe xmlns="http://www.sped.fazenda.gov.br/nfse" quantidade="${cleanedDocs.length}" dataInicial="${startDate}" dataFinal="${endDate}" ambiente="${environment}" cnpjEmitente="${safeCnpj}" geradoEm="${generatedAt}">`,
  ];

  cleanedDocs.forEach((entry, index) => {
    const safeLabel = String(entry.numeroNfse || index + 1).replace(/--+/g, '-');
    lines.push(`<!-- Nota ${index + 1}/${cleanedDocs.length}: NFS-e ${safeLabel} -->`);
    lines.push(entry.xml);
  });

  lines.push('</ListaNFSe>');
  return Buffer.from(lines.join('\r\n'), 'utf-8');
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function computeCrc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildSimpleZipBuffer(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  const now = new Date();
  const dosTime =
    ((now.getHours() & 0x1f) << 11) |
    ((now.getMinutes() & 0x3f) << 5) |
    ((now.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) |
    (((now.getMonth() + 1) & 0x0f) << 5) |
    (now.getDate() & 0x1f);

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf-8');
    const uncompressed = entry.data;
    const compressed = zlib.deflateRawSync(uncompressed, { level: 6 });
    const crc = computeCrc32(uncompressed);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
    localHeader.writeUInt16LE(20, 4); // Version needed (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8); // Compression method: Deflate
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // Central directory signature
    centralHeader.writeUInt16LE(20, 4); // Version made by
    centralHeader.writeUInt16LE(20, 6); // Version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHeader.writeUInt16LE(8, 10); // Deflate
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // End of central directory signature
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

async function fetchOfficialNfseXmlByKey(
  env: NfseEnvironment,
  chaveAcesso: string,
  certBundle: ExtractedCertificateBundle
): Promise<string> {
  const cleanKey = String(chaveAcesso || '').replace(/\D/g, '');
  if (cleanKey.length !== 50) return '';

  const hosts = ALLOWED_NFSE_HOSTS[env];
  const encodedKey = encodeURIComponent(cleanKey);
  const attempts = [
    { hostname: hosts.sefin, path: `/SefinNacional/nfse/${encodedKey}` },
    { hostname: hosts.adn, path: `/contribuintes/DFe/${encodedKey}` },
    { hostname: hosts.adn, path: `/DFe/${encodedKey}` },
  ];

  for (const attempt of attempts) {
    try {
      const govRes = await mtlsGovernmentRequest({
        hostname: attempt.hostname,
        path: attempt.path,
        method: 'GET',
        certPem: certBundle.certPem,
        privateKeyPem: certBundle.privateKeyPem,
        chainPems: certBundle.chainPems,
        accept: 'application/json, application/xml, text/xml',
      });
      if (govRes.statusCode >= 200 && govRes.statusCode < 300) {
        const text = govRes.body.toString('utf-8');
        if (text.trim().startsWith('<')) {
          return text;
        }
        try {
          const parsedJson = JSON.parse(text);
          const b64 =
            parsedJson?.nfseXmlGZipB64 ||
            parsedJson?.NfseXmlGZipB64 ||
            parsedJson?.ArquivoXml ||
            parsedJson?.arquivoXml ||
            parsedJson?.LoteDFe?.[0]?.ArquivoXml ||
            '';
          const decoded = decodeAdnArquivoXml(b64);
          if (decoded) return decoded;
        } catch {}
      }
    } catch {}
  }

  return '';
}

async function runQuickAdnSyncForExport(params: {
  supabaseAdmin: SupabaseClient;
  adminId: string;
  env: NfseEnvironment;
  config: NfseFiscalConfig;
  certBundle: ExtractedCertificateBundle;
}): Promise<{ importedCount: number; updatedCount: number; canceledCount: number }> {
  const { supabaseAdmin, adminId, env, config, certBundle } = params;
  const ownCnpj = onlyDigits(config.cnpj);
  const ledger = await loadInvoiceLedger(supabaseAdmin, adminId);
  const { data: companyClients } = await supabaseAdmin
    .from('clients')
    .select('id, name, cpf_cnpj, phone')
    .eq('admin_id', adminId);
  const clientsList = companyClients || [];

  const adnHost = ALLOWED_NFSE_HOSTS[env].adn;
  let currentNsu =
    env === 'producao'
      ? Math.max(0, Number(config.lastAdnNsuProducao || 0))
      : Math.max(0, Number(config.lastAdnNsuHomologacao || 0));
  let highestNsu = currentNsu;
  let importedCount = 0;
  let updatedCount = 0;
  let canceledCount = 0;

  const MAX_PAGES = 10;
  for (let page = 0; page < MAX_PAGES; page++) {
    const govRes = await mtlsGovernmentRequest({
      hostname: adnHost,
      path: `/contribuintes/DFe/${currentNsu}`,
      method: 'GET',
      certPem: certBundle.certPem,
      privateKeyPem: certBundle.privateKeyPem,
      chainPems: certBundle.chainPems,
      accept: 'application/json',
    });

    if (govRes.statusCode === 404 || govRes.statusCode === 204) break;
    if (govRes.statusCode < 200 || govRes.statusCode >= 300) break;

    let jsonBody: any = null;
    try {
      jsonBody = JSON.parse(govRes.body.toString('utf-8'));
    } catch {
      break;
    }

    const lote: any[] = Array.isArray(jsonBody?.LoteDFe)
      ? jsonBody.LoteDFe
      : Array.isArray(jsonBody?.loteDFe)
        ? jsonBody.loteDFe
        : [];
    if (lote.length === 0) break;

    const previousNsu = currentNsu;
    let batchMaxNsu = currentNsu;

    for (const item of lote) {
      const itemNsu = Number(item?.NSU ?? item?.nsu ?? 0);
      if (Number.isFinite(itemNsu) && itemNsu > batchMaxNsu) {
        batchMaxNsu = itemNsu;
      }

      const tipoDoc = String(item?.TipoDocumento || item?.tipoDocumento || '').toUpperCase();
      const tipoEvento = String(item?.TipoEvento || item?.tipoEvento || '').toLowerCase();
      const itemChave = String(item?.ChaveAcesso || item?.chaveAcesso || '').trim();
      const itemXml = decodeAdnArquivoXml(item?.ArquivoXml || item?.arquivoXml || '');
      if (!itemXml) continue;

      if (tipoDoc === 'EVENTO' || /<evento\b/i.test(itemXml)) {
        const isCancelEvent =
          tipoEvento.includes('101101') || /<e101101\b/i.test(itemXml) || /cancelamento/i.test(itemXml);
        if (isCancelEvent && itemChave) {
          const target = ledger.find((inv) => inv.chaveAcesso === itemChave && inv.environment === env);
          if (target && target.status !== 'erro') {
            target.status = 'erro';
            target.errorMessage = 'Nota cancelada no Portal Nacional (NFS-e)';
            canceledCount++;
          }
        }
        continue;
      }

      const parsed = parseAuthorizedNfseXml(
        itemXml,
        itemChave,
        String(item?.DataHoraGeracao || item?.dataHoraGeracao || '')
      );
      if (!parsed) continue;
      if (ownCnpj && parsed.prestCnpj && parsed.prestCnpj !== ownCnpj) continue;

      const outcome = await upsertParsedNfseIntoLedger({
        supabaseAdmin,
        adminId,
        env,
        xml: itemXml,
        parsed,
        ledger,
        clients: clientsList,
      });
      if (outcome === 'imported') importedCount++;
      else if (outcome === 'updated') updatedCount++;
    }

    if (batchMaxNsu > highestNsu) highestNsu = batchMaxNsu;
    if (batchMaxNsu <= previousNsu || lote.length < 50) break;
    currentNsu = batchMaxNsu;
  }

  if (highestNsu !== (env === 'producao' ? Number(config.lastAdnNsuProducao || 0) : Number(config.lastAdnNsuHomologacao || 0))) {
    if (env === 'producao') config.lastAdnNsuProducao = highestNsu;
    else config.lastAdnNsuHomologacao = highestNsu;
    config.lastAdnSyncAt = new Date().toISOString();
    await saveFiscalConfig(supabaseAdmin, adminId, config);
  }

  if (importedCount > 0 || updatedCount > 0 || canceledCount > 0) {
    await saveInvoiceLedger(supabaseAdmin, adminId, ledger);
  }

  return { importedCount, updatedCount, canceledCount };
}

async function buildAccountingXmlPackage(params: {
  supabaseAdmin: SupabaseClient;
  adminId: string;
  startDate: string;
  endDate: string;
  environment: XmlExportEnvFilter;
  format: XmlExportFormat;
}): Promise<{
  buffer: Buffer;
  fileName: string;
  contentType: string;
  includedCount: number;
  missingXmlCount: number;
}> {
  const { supabaseAdmin, adminId, startDate, endDate, environment, format } = params;
  const config = await loadFiscalConfig(supabaseAdmin, adminId);
  const ledger = await loadInvoiceLedger(supabaseAdmin, adminId);

  const matched = ledger
    .filter((inv) => {
      if (inv.status !== 'autorizada') return false;
      if (environment !== 'all' && inv.environment !== environment) return false;
      const ymd = resolveInvoiceDateYmd(inv);
      if (!ymd) return false;
      return ymd >= startDate && ymd <= endDate;
    })
    .sort((a, b) => {
      const da = resolveInvoiceDateYmd(a);
      const db = resolveInvoiceDateYmd(b);
      if (da !== db) return da.localeCompare(db);
      return Number(a.numeroNfse || 0) - Number(b.numeroNfse || 0);
    });

  if (matched.length === 0) {
    throw new Error(
      `Nenhuma nota fiscal autorizada encontrada entre ${startDate.split('-').reverse().join('/')} e ${endDate.split('-').reverse().join('/')}.`
    );
  }

  let certBundle: ExtractedCertificateBundle | null = null;
  let ledgerMutated = false;

  const xmlEntries: Array<{ fileName: string; numeroNfse: string; xml: string }> = [];
  const seenKeys = new Set<string>();
  const usedFileNames = new Set<string>();
  let missingXmlCount = 0;

  for (const inv of matched) {
    const dedupeKey = inv.chaveAcesso ? `${inv.environment}:${inv.chaveAcesso}` : inv.id;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);

    let xmlText = '';
    if (inv.xmlStoragePath) {
      const buf = await readPrivateBuffer(supabaseAdmin, inv.xmlStoragePath);
      if (buf && buf.length > 30) {
        xmlText = buf.toString('utf-8').trim();
      }
    }

    // Se o XML oficial ainda não estiver salvo no storage, busca diretamente no Portal Nacional da NFS-e
    if (!xmlText && inv.chaveAcesso) {
      try {
        if (!certBundle) {
          const vault = await loadDecryptedCertVault(supabaseAdmin, adminId);
          if (vault) {
            certBundle = extractCertificateBundle(vault.pfxBase64, vault.password);
          }
        }
        if (certBundle) {
          const fetched = await fetchOfficialNfseXmlByKey(inv.environment, inv.chaveAcesso, certBundle);
          if (fetched) {
            xmlText = fetched.trim();
            const safeAdmin = sanitizeIdSegment(adminId);
            const safeClient = sanitizeIdSegment(inv.clientId || 'avulso');
            const xmlPath = `xmls/${safeAdmin}/${safeClient}/${inv.id}.xml`;
            await savePrivateBuffer(supabaseAdmin, xmlPath, Buffer.from(xmlText, 'utf-8'), 'application/xml');
            inv.xmlStoragePath = xmlPath;
            ledgerMutated = true;
          }
        }
      } catch (fetchErr) {
        console.warn(`[NFS-e Export XML] Falha ao buscar XML da nota ${inv.numeroNfse}:`, fetchErr);
      }
    }

    if (!xmlText) {
      missingXmlCount++;
      continue;
    }

    const safeNum = String(inv.numeroNfse || inv.numeroDps || inv.id).replace(/[^a-zA-Z0-9_-]/g, '');
    const safeKey = String(inv.chaveAcesso || '').replace(/\D/g, '').slice(-12);
    const baseIndividualName = safeKey ? `NFSe_${safeNum}_${safeKey}` : `NFSe_${safeNum}`;
    let individualName = `${baseIndividualName}.xml`;
    let suffix = 2;
    while (usedFileNames.has(individualName)) {
      individualName = `${baseIndividualName}_${suffix++}.xml`;
    }
    usedFileNames.add(individualName);

    xmlEntries.push({
      fileName: individualName,
      numeroNfse: String(inv.numeroNfse || inv.numeroDps || ''),
      xml: xmlText,
    });
  }

  if (ledgerMutated) {
    await saveInvoiceLedger(supabaseAdmin, adminId, ledger);
  }

  if (xmlEntries.length === 0) {
    throw new Error(
      'As notas encontradas neste período não possuem arquivo XML disponível. Execute "Sincronizar Portal Nacional" e tente novamente.'
    );
  }

  const baseName = `NFSe_Contabilidade_${startDate}_a_${endDate}`;

  if (format === 'zip') {
    const zipEntries = xmlEntries.map((entry) => ({
      name: entry.fileName,
      data: Buffer.from(entry.xml, 'utf-8'),
    }));
    return {
      buffer: buildSimpleZipBuffer(zipEntries),
      fileName: `${baseName}.zip`,
      contentType: 'application/zip',
      includedCount: xmlEntries.length,
      missingXmlCount,
    };
  }

  const consolidatedXml = buildConsolidatedNfseXml({
    xmlDocuments: xmlEntries.map((e) => ({ numeroNfse: e.numeroNfse, xml: e.xml })),
    startDate,
    endDate,
    environment,
    cnpjEmitente: config.cnpj,
  });

  return {
    buffer: consolidatedXml,
    fileName: `${baseName}.xml`,
    contentType: 'application/xml; charset=utf-8',
    includedCount: xmlEntries.length,
    missingXmlCount,
  };
}

function encryptVault(payload: DecryptedCertVault): EncryptedVaultEnvelope {
  const key = getVaultEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf-8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
    ciphertext: encrypted.toString('base64'),
    updatedAt: new Date().toISOString(),
  };
}

function decryptVault(envelope: EncryptedVaultEnvelope): DecryptedCertVault {
  const iv = Buffer.from(envelope.iv, 'base64');
  const authTag = Buffer.from(envelope.authTag, 'base64');
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64');

  let lastErr: unknown = null;
  for (const key of getCandidateVaultEncryptionKeys()) {
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(authTag);
      const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      return JSON.parse(decrypted.toString('utf-8')) as DecryptedCertVault;
    } catch (err) {
      lastErr = err;
    }
  }

  throw lastErr || new Error('Falha ao descriptografar cofre do certificado.');
}

export function sanitizeIdSegment(raw: string): string {
  return String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '');
}

export function isMissingDbRelationOrColumnError(err: any): boolean {
  if (!err) return false;
  const code = String(err.code || '');
  const msg = String(err.message || err.details || '');
  return (
    code === 'PGRST205' ||
    code === 'PGRST204' ||
    code === '42P01' ||
    code === '42703' ||
    msg.includes('Could not find the table') ||
    msg.includes('Could not find the') ||
    msg.includes('does not exist')
  );
}

function safeLocalPath(...segments: string[]): string {
  const cleaned = segments.map((s) => s.replace(/[^a-zA-Z0-9._-]/g, '_'));
  const target = path.resolve(LOCAL_BASE_DIR, ...cleaned);
  if (!target.startsWith(LOCAL_BASE_DIR + path.sep)) {
    throw new Error('Caminho de arquivo inválido.');
  }
  const dir = path.dirname(target);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return target;
}

function escapeXml(value: string): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function onlyDigits(value?: string | null): string {
  return String(value || '').replace(/\D/g, '');
}

const VALID_BR_FISCAL_DDDS = new Set([
  '11', '12', '13', '14', '15', '16', '17', '18', '19',
  '21', '22', '24', '27', '28',
  '31', '32', '33', '34', '35', '37', '38',
  '41', '42', '43', '44', '45', '46', '47', '48', '49',
  '51', '53', '54', '55',
  '61', '62', '63', '64', '65', '66', '67', '68', '69',
  '71', '73', '74', '75', '77', '79',
  '81', '82', '83', '84', '85', '86', '87', '88', '89',
  '91', '92', '93', '94', '95', '96', '97', '98', '99',
]);

/**
 * Normaliza telefone brasileiro para envio na tag <fone> da DPS/NFS-e Nacional:
 * - Remove DDI 55 (ex.: formato AstraCalls 556781119392 -> 6781119392 -> 67981119392).
 * - Preserva 11 dígitos quando já está com DDD + 9º dígito (ex.: 5567981119392 -> 67981119392).
 * - Preserva 10 dígitos para telefones fixos iniciados em 2, 3, 4 ou 5 (ex.: 556733211234 -> 6733211234).
 */
function normalizeBrazilianFiscalPhone(raw?: string | null): string {
  let digits = onlyDigits(raw);
  if (!digits) return '';

  // Remove zeros à esquerda de discagem (ex.: 067981119392)
  if ((digits.length === 11 || digits.length === 12) && digits.startsWith('0')) {
    digits = digits.slice(1);
  }

  // Remove DDI 55 quando presente (12 dígitos AstraCalls ou 13 dígitos com 9º dígito)
  if ((digits.length === 12 || digits.length === 13) && digits.startsWith('55')) {
    const withoutDdi = digits.slice(2);
    if (VALID_BR_FISCAL_DDDS.has(withoutDdi.slice(0, 2))) {
      digits = withoutDdi;
    }
  }

  // Se ficou com 10 dígitos (DDD + 8 dígitos) e for celular (iniciado em 6-9), restaura o 9º dígito
  if (digits.length === 10 && VALID_BR_FISCAL_DDDS.has(digits.slice(0, 2))) {
    const ddd = digits.slice(0, 2);
    const subscriber = digits.slice(2);
    if (/^[6-9]/.test(subscriber)) {
      return `${ddd}9${subscriber}`;
    }
    return digits;
  }

  if (digits.length === 11 && VALID_BR_FISCAL_DDDS.has(digits.slice(0, 2))) {
    return digits;
  }

  return digits.slice(-11);
}

function formatCampoGrandeIsoNow(): string {
  // Campo Grande - MS operates on UTC-04:00 (America/Campo_Grande, no DST)
  const now = new Date();
  const msOffset = -4 * 60;
  const shifted = new Date(now.getTime() + msOffset * 60 * 1000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  const hh = String(shifted.getUTCHours()).padStart(2, '0');
  const mm = String(shifted.getUTCMinutes()).padStart(2, '0');
  const ss = String(shifted.getUTCSeconds()).padStart(2, '0');
  return `${y}-${m}-${d}T${hh}:${mm}:${ss}-04:00`;
}

function formatCampoGrandeDateToday(): string {
  return formatCampoGrandeIsoNow().slice(0, 10);
}

async function ensurePrivateBucket(supabaseAdmin: SupabaseClient): Promise<boolean> {
  if (bucketReadyPromise) return bucketReadyPromise;
  bucketReadyPromise = (async () => {
    try {
      const { data: buckets } = await supabaseAdmin.storage.listBuckets();
      const exists = buckets?.some((b) => b.name === PRIVATE_BUCKET);
      if (!exists) {
        const { error } = await supabaseAdmin.storage.createBucket(PRIVATE_BUCKET, {
          public: false,
          fileSizeLimit: 10 * 1024 * 1024,
        });
        if (error && !String(error.message || '').toLowerCase().includes('already exists')) {
          console.warn('[NFS-e] Não foi possível criar bucket privado:', error.message);
          return false;
        }
      }
      return true;
    } catch (err: any) {
      console.warn('[NFS-e] Bucket check fallback para disco local:', err?.message || err);
      return false;
    }
  })();
  return bucketReadyPromise;
}

export async function savePrivateBuffer(
  supabaseAdmin: SupabaseClient,
  storageKey: string,
  content: Buffer,
  contentType: string
): Promise<void> {
  // Always persist encrypted/private copy locally for resilience
  try {
    const localFile = safeLocalPath(...storageKey.split('/'));
    fs.writeFileSync(localFile, content);
  } catch (localErr: any) {
    console.warn('[NFS-e] Falha ao gravar cache local:', localErr?.message || localErr);
  }

  const bucketOk = await ensurePrivateBucket(supabaseAdmin);
  if (!bucketOk) return;

  try {
    const { error } = await supabaseAdmin.storage
      .from(PRIVATE_BUCKET)
      .upload(storageKey, content, { contentType, upsert: true });
    if (error) {
      console.warn('[NFS-e] Erro ao salvar no bucket privado:', error.message);
    }
  } catch (err: any) {
    console.warn('[NFS-e] Exceção ao salvar no bucket privado:', err?.message || err);
  }
}

export async function readPrivateBuffer(
  supabaseAdmin: SupabaseClient,
  storageKey: string
): Promise<Buffer | null> {
  const bucketOk = await ensurePrivateBucket(supabaseAdmin);
  if (bucketOk) {
    try {
      const { data, error } = await supabaseAdmin.storage
        .from(PRIVATE_BUCKET)
        .download(storageKey);
      if (!error && data) {
        const arrBuf = await data.arrayBuffer();
        const buf = Buffer.from(arrBuf);
        try {
          const localFile = safeLocalPath(...storageKey.split('/'));
          fs.writeFileSync(localFile, buf);
        } catch {}
        return buf;
      }
    } catch {}
  }

  try {
    const localFile = safeLocalPath(...storageKey.split('/'));
    if (fs.existsSync(localFile)) {
      return fs.readFileSync(localFile);
    }
  } catch {}

  return null;
}

function mergeFiscalConfigWithDefaults(parsed: any): NfseFiscalConfig {
  const defaults = getDefaultFiscalConfig();
  if (!parsed || typeof parsed !== 'object') return defaults;
  return {
    ...defaults,
    ...parsed,
    ibsCbs: {
      ...defaults.ibsCbs,
      ...(parsed.ibsCbs || {}),
      enabled: Boolean(parsed.ibsCbs?.enabled ?? false),
    },
    certMeta: {
      ...defaults.certMeta,
      ...(parsed.certMeta || {}),
    },
  };
}

async function loadFiscalConfig(
  supabaseAdmin: SupabaseClient,
  adminId: string
): Promise<NfseFiscalConfig> {
  const cleanAdminId = String(adminId || '').trim();
  if (!cleanAdminId) {
    throw new Error('Administrador não identificado para carregar configuração fiscal.');
  }
  const safeAdmin = sanitizeIdSegment(cleanAdminId);
  const defaults = getDefaultFiscalConfig();

  const ensureOwnCertVault = async (cfg: NfseFiscalConfig): Promise<NfseFiscalConfig> => {
    if (!cfg.certMeta?.configured) return cfg;
    const vaultBuf = await readPrivateBuffer(supabaseAdmin, `vault/${safeAdmin}.enc.json`);
    if (!vaultBuf) {
      return {
        ...cfg,
        certMeta: { configured: false },
      };
    }
    return cfg;
  };

  // 1. Prioriza tabela dedicada public.nfse_configs no PostgreSQL/Supabase (estritamente por admin_id)
  try {
    const { data, error } = await supabaseAdmin
      .from('nfse_configs')
      .select('config')
      .eq('admin_id', cleanAdminId)
      .maybeSingle();

    if (!error && data?.config && Object.keys(data.config).length > 0) {
      return ensureOwnCertVault(mergeFiscalConfigWithDefaults(data.config));
    }

    // Se a tabela existe mas ainda está vazia, migra automaticamente do storage privado do próprio admin
    if (!error) {
      const buf = await readPrivateBuffer(supabaseAdmin, `config/${safeAdmin}.json`);
      if (buf) {
        const migrated = await ensureOwnCertVault(mergeFiscalConfigWithDefaults(JSON.parse(buf.toString('utf-8'))));
        await supabaseAdmin
          .from('nfse_configs')
          .upsert(
            { admin_id: cleanAdminId, config: migrated, updated_at: new Date().toISOString() },
            { onConflict: 'admin_id' }
          );
        return migrated;
      }
      return defaults;
    }
  } catch (err: any) {
    if (!isMissingDbRelationOrColumnError(err)) {
      console.warn('[NFS-e] Aviso ao consultar public.nfse_configs:', err?.message || err);
    }
  }

  // 2. Fallback transparente para storage privado do próprio admin enquanto o SQL não foi executado
  const buf = await readPrivateBuffer(supabaseAdmin, `config/${safeAdmin}.json`);
  if (!buf) return defaults;
  try {
    return ensureOwnCertVault(mergeFiscalConfigWithDefaults(JSON.parse(buf.toString('utf-8'))));
  } catch {
    return defaults;
  }
}

async function saveFiscalConfig(
  supabaseAdmin: SupabaseClient,
  adminId: string,
  config: NfseFiscalConfig
): Promise<void> {
  const cleanAdminId = String(adminId || '').trim();
  if (!cleanAdminId) {
    throw new Error('Administrador não identificado para salvar configuração fiscal.');
  }
  const safeAdmin = sanitizeIdSegment(cleanAdminId);

  // Grava na tabela dedicada public.nfse_configs (estritamente por admin_id)
  try {
    const { error } = await supabaseAdmin
      .from('nfse_configs')
      .upsert(
        {
          admin_id: cleanAdminId,
          config,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'admin_id' }
      );
    if (error && !isMissingDbRelationOrColumnError(error)) {
      console.warn('[NFS-e] Aviso ao gravar em public.nfse_configs:', error.message);
    }
  } catch {}

  // Mantém espelho no storage privado do próprio admin como redundância
  const payload = Buffer.from(JSON.stringify(config, null, 2), 'utf-8');
  await savePrivateBuffer(supabaseAdmin, `config/${safeAdmin}.json`, payload, 'application/json');
}

async function saveEncryptedCertVault(
  supabaseAdmin: SupabaseClient,
  adminId: string,
  pfxBase64: string,
  password: string
): Promise<void> {
  const cleanAdminId = String(adminId || '').trim();
  if (!cleanAdminId) {
    throw new Error('Administrador não identificado para salvar certificado digital.');
  }
  const safeAdmin = sanitizeIdSegment(cleanAdminId);
  const envelope = encryptVault({ pfxBase64, password });
  await savePrivateBuffer(
    supabaseAdmin,
    `vault/${safeAdmin}.enc.json`,
    Buffer.from(JSON.stringify(envelope), 'utf-8'),
    'application/json'
  );
}

async function loadDecryptedCertVault(
  supabaseAdmin: SupabaseClient,
  adminId: string
): Promise<DecryptedCertVault | null> {
  const cleanAdminId = String(adminId || '').trim();
  if (!cleanAdminId) {
    throw new Error('Administrador não identificado para carregar certificado digital.');
  }
  const safeAdmin = sanitizeIdSegment(cleanAdminId);
  const buf = await readPrivateBuffer(supabaseAdmin, `vault/${safeAdmin}.enc.json`);
  if (!buf) return null;
  try {
    const envelope = JSON.parse(buf.toString('utf-8')) as EncryptedVaultEnvelope;
    return decryptVault(envelope);
  } catch (err: any) {
    throw new Error('Não foi possível descriptografar o Certificado A1 salvo. Reenvie o arquivo .pfx nas Configurações.');
  }
}

function mapInvoiceRowToRecord(row: any): NfseInvoiceRecord {
  return {
    id: String(row.id),
    adminId: String(row.admin_id),
    clientId: String(row.client_id),
    clientName: String(row.client_name || 'Cliente'),
    clientDocument: row.client_document || undefined,
    clientAddressSummary: row.client_address_summary ?? null,
    paymentId: row.payment_id ?? null,
    environment: row.environment === 'producao' ? 'producao' : 'homologacao',
    numeroNfse: String(row.numero_nfse || ''),
    serieDps: String(row.serie_dps || '00001'),
    numeroDps: Number(row.numero_dps || 1),
    chaveAcesso: String(row.chave_acesso || ''),
    competencia: String(row.competencia || ''),
    dataCompetencia: String(row.data_competencia || ''),
    valor: Number(row.valor || 0),
    descricaoServico: String(row.descricao_servico || ''),
    status: row.status === 'erro' ? 'erro' : 'autorizada',
    errorMessage: row.error_message ?? null,
    hasPdf: Boolean(row.has_pdf),
    pdfFileName: String(row.pdf_file_name || ''),
    pdfStoragePath: row.pdf_storage_path ?? null,
    xmlStoragePath: row.xml_storage_path ?? null,
    issuedAt: row.issued_at || row.created_at || new Date().toISOString(),
    lastSentWhatsappAt: row.last_sent_whatsapp_at ?? null,
    origin: String(row.id || '').startsWith('adn_') ? 'adn' : 'system',
  };
}

function mapInvoiceRecordToRow(record: NfseInvoiceRecord, adminId: string) {
  return {
    id: record.id,
    admin_id: record.adminId || adminId,
    client_id: record.clientId,
    client_name: record.clientName || 'Cliente',
    client_document: record.clientDocument || null,
    client_address_summary: record.clientAddressSummary ?? null,
    payment_id: record.paymentId ?? null,
    environment: record.environment || 'homologacao',
    numero_nfse: record.numeroNfse || '',
    serie_dps: record.serieDps || '00001',
    numero_dps: Number(record.numeroDps || 1),
    chave_acesso: record.chaveAcesso || '',
    competencia: record.competencia || '',
    data_competencia: record.dataCompetencia || '',
    valor: Number(record.valor || 0),
    descricao_servico: record.descricaoServico || '',
    status: record.status || 'autorizada',
    error_message: record.errorMessage ?? null,
    has_pdf: Boolean(record.hasPdf),
    pdf_file_name: record.pdfFileName || '',
    pdf_storage_path: record.pdfStoragePath ?? null,
    xml_storage_path: record.xmlStoragePath ?? null,
    issued_at: record.issuedAt || new Date().toISOString(),
    last_sent_whatsapp_at: record.lastSentWhatsappAt ?? null,
  };
}

async function loadInvoiceLedger(
  supabaseAdmin: SupabaseClient,
  adminId: string
): Promise<NfseInvoiceRecord[]> {
  const safeAdmin = sanitizeIdSegment(adminId);

  // 1. Prioriza tabela dedicada public.nfse_invoices com paginação (evita limite padrão de 1000 linhas do PostgREST)
  try {
    const PAGE_SIZE = 1000;
    const allRows: any[] = [];
    let offset = 0;
    let queryError: any = null;

    while (true) {
      const { data, error } = await supabaseAdmin
        .from('nfse_invoices')
        .select('*')
        .eq('admin_id', adminId)
        .order('issued_at', { ascending: false })
        .range(offset, offset + PAGE_SIZE - 1);

      if (error) {
        queryError = error;
        break;
      }
      if (!Array.isArray(data) || data.length === 0) {
        break;
      }
      allRows.push(...data);
      if (data.length < PAGE_SIZE) {
        break;
      }
      offset += PAGE_SIZE;
    }

    if (!queryError) {
      if (allRows.length > 0) {
        return allRows.map(mapInvoiceRowToRecord);
      }
      // Tabela existe mas ainda sem notas: migra notas anteriores do storage privado se houver
      const buf = await readPrivateBuffer(supabaseAdmin, `records/${safeAdmin}/index.json`);
      if (buf) {
        const parsed = JSON.parse(buf.toString('utf-8'));
        if (Array.isArray(parsed) && parsed.length > 0) {
          const rows = parsed.map((rec) => mapInvoiceRecordToRow(rec, adminId));
          for (let i = 0; i < rows.length; i += 250) {
            await supabaseAdmin.from('nfse_invoices').upsert(rows.slice(i, i + 250), { onConflict: 'id' });
          }
          return parsed;
        }
      }
      return [];
    }
  } catch (err: any) {
    if (!isMissingDbRelationOrColumnError(err)) {
      console.warn('[NFS-e] Aviso ao consultar public.nfse_invoices:', err?.message || err);
    }
  }

  // 2. Fallback para storage privado
  const buf = await readPrivateBuffer(supabaseAdmin, `records/${safeAdmin}/index.json`);
  if (!buf) return [];
  try {
    const parsed = JSON.parse(buf.toString('utf-8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function saveInvoiceLedger(
  supabaseAdmin: SupabaseClient,
  adminId: string,
  records: NfseInvoiceRecord[]
): Promise<void> {
  const safeAdmin = sanitizeIdSegment(adminId);
  const sorted = [...records].sort(
    (a, b) => new Date(b.issuedAt).getTime() - new Date(a.issuedAt).getTime()
  );

  // Grava na tabela dedicada public.nfse_invoices em lotes seguros (evita limite de payload)
  if (sorted.length > 0) {
    try {
      const rows = sorted.map((rec) => mapInvoiceRecordToRow(rec, adminId));
      const CHUNK_SIZE = 250;
      for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
        const { error } = await supabaseAdmin
          .from('nfse_invoices')
          .upsert(rows.slice(i, i + CHUNK_SIZE), { onConflict: 'id' });
        if (error && !isMissingDbRelationOrColumnError(error)) {
          console.warn('[NFS-e] Aviso ao gravar em public.nfse_invoices:', error.message);
          break;
        }
      }
    } catch {}
  }

  await savePrivateBuffer(
    supabaseAdmin,
    `records/${safeAdmin}/index.json`,
    Buffer.from(JSON.stringify(sorted, null, 2), 'utf-8'),
    'application/json'
  );
}

async function deleteInvoiceRowsFromDb(
  supabaseAdmin: SupabaseClient,
  adminId: string,
  idsToDelete: string[]
): Promise<void> {
  if (!idsToDelete.length) return;
  try {
    const { error } = await supabaseAdmin
      .from('nfse_invoices')
      .delete()
      .eq('admin_id', adminId)
      .in('id', idsToDelete);
    if (error && !isMissingDbRelationOrColumnError(error)) {
      console.warn('[NFS-e] Aviso ao remover registros rejeitados resolvidos em public.nfse_invoices:', error.message);
    }
  } catch {}
}

async function pruneResolvedRejectedInvoices(
  supabaseAdmin: SupabaseClient,
  adminId: string,
  ledger: NfseInvoiceRecord[]
): Promise<NfseInvoiceRecord[]> {
  const authorizedKeys = new Set<string>();
  for (const inv of ledger) {
    if (inv.status === 'autorizada') {
      authorizedKeys.add(`${inv.clientId}::${inv.competencia}::${inv.environment}`);
    }
  }

  const resolvedErrorIds: string[] = [];
  const cleaned = ledger.filter((inv) => {
    const isRejectedAttempt = inv.status === 'erro' && inv.id.startsWith('nfse_err_');
    if (isRejectedAttempt && authorizedKeys.has(`${inv.clientId}::${inv.competencia}::${inv.environment}`)) {
      resolvedErrorIds.push(inv.id);
      return false;
    }
    return true;
  });

  if (resolvedErrorIds.length > 0) {
    await deleteInvoiceRowsFromDb(supabaseAdmin, adminId, resolvedErrorIds);
    await saveInvoiceLedger(supabaseAdmin, adminId, cleaned);
  }

  return cleaned;
}

function sanitizeClientFiscalAddress(raw?: Partial<ClientFiscalAddress> | null): ClientFiscalAddress | null {
  if (!raw || typeof raw !== 'object') return null;
  const cep = onlyDigits(raw.cep).slice(0, 8);
  const codigoMunicipioIbge = onlyDigits(raw.codigoMunicipioIbge).slice(0, 7);
  const logradouro = String(raw.logradouro || '').trim().slice(0, 255);
  const numero = String(raw.numero || '').trim().slice(0, 60);
  const complemento = String(raw.complemento || '').trim().slice(0, 156);
  const bairro = String(raw.bairro || '').trim().slice(0, 60);
  const cidade = String(raw.cidade || '').trim().slice(0, 80);
  const uf = String(raw.uf || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z]/g, '')
    .slice(0, 2);

  if (!cep && !logradouro && !numero && !bairro && !cidade) {
    return null;
  }

  return {
    cep,
    codigoMunicipioIbge,
    logradouro,
    numero,
    complemento: complemento || undefined,
    bairro,
    cidade,
    uf,
  };
}

function formatStructuredAddressSummary(addr?: Partial<ClientFiscalAddress> | null): string {
  if (!addr) return '';
  const cepDigits = onlyDigits(addr.cep).slice(0, 8);
  const cepFormatted =
    cepDigits.length === 8 ? `${cepDigits.slice(0, 5)}-${cepDigits.slice(5)}` : cepDigits;
  const streetPart = addr.logradouro
    ? `${addr.logradouro}${addr.numero ? `, ${addr.numero}` : ''}${addr.complemento ? ` (${addr.complemento})` : ''}`
    : '';
  const cityUf = addr.cidade ? `${addr.cidade}${addr.uf ? ` - ${addr.uf}` : ''}` : addr.uf || '';
  return [streetPart, addr.bairro || '', cityUf, cepFormatted ? `CEP ${cepFormatted}` : '']
    .filter(Boolean)
    .join(', ');
}

async function loadClientFiscalProfilesMap(
  supabaseAdmin: SupabaseClient,
  adminId: string
): Promise<Record<string, ClientFiscalProfile>> {
  const safeAdmin = sanitizeIdSegment(adminId);

  // 1. Prioriza tabela dedicada public.client_fiscal_profiles
  try {
    const { data, error } = await supabaseAdmin
      .from('client_fiscal_profiles')
      .select('*')
      .eq('admin_id', adminId);

    if (!error && Array.isArray(data)) {
      if (data.length > 0) {
        const result: Record<string, ClientFiscalProfile> = {};
        for (const row of data) {
          const addr = sanitizeClientFiscalAddress({
            cep: row.cep || '',
            codigoMunicipioIbge: row.codigo_municipio_ibge || '',
            logradouro: row.logradouro || '',
            numero: row.numero || '',
            complemento: row.complemento || '',
            bairro: row.bairro || '',
            cidade: row.cidade || '',
            uf: row.uf || '',
          });
          result[String(row.client_id)] = {
            clientId: String(row.client_id),
            cpfCnpj: row.cpf_cnpj || '',
            email: row.email || '',
            address: addr,
            updatedAt: row.updated_at || undefined,
          };
        }
        return result;
      }

      // Tabela existe mas ainda sem registros: migra do storage privado se houver
      const buf = await readPrivateBuffer(supabaseAdmin, `clients/${safeAdmin}.json`);
      if (buf) {
        const parsed = JSON.parse(buf.toString('utf-8'));
        if (parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0) {
          await upsertClientFiscalProfilesToDb(supabaseAdmin, adminId, parsed);
          return parsed;
        }
      }
      return {};
    }
  } catch (err: any) {
    if (!isMissingDbRelationOrColumnError(err)) {
      console.warn('[NFS-e] Aviso ao consultar public.client_fiscal_profiles:', err?.message || err);
    }
  }

  // 2. Fallback para storage privado
  const buf = await readPrivateBuffer(supabaseAdmin, `clients/${safeAdmin}.json`);
  if (!buf) return {};
  try {
    const parsed = JSON.parse(buf.toString('utf-8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function upsertClientFiscalProfilesToDb(
  supabaseAdmin: SupabaseClient,
  adminId: string,
  profiles: Record<string, ClientFiscalProfile>
): Promise<void> {
  const entries = Object.values(profiles);
  if (entries.length === 0) return;

  const rows = entries.map((p) => ({
    client_id: p.clientId,
    admin_id: adminId,
    cpf_cnpj: p.cpfCnpj || null,
    email: p.email || null,
    cep: p.address?.cep || null,
    codigo_municipio_ibge: p.address?.codigoMunicipioIbge || null,
    logradouro: p.address?.logradouro || null,
    numero: p.address?.numero || null,
    complemento: p.address?.complemento || null,
    bairro: p.address?.bairro || null,
    cidade: p.address?.cidade || null,
    uf: p.address?.uf || null,
    updated_at: p.updatedAt || new Date().toISOString(),
  }));

  try {
    const { error } = await supabaseAdmin
      .from('client_fiscal_profiles')
      .upsert(rows, { onConflict: 'client_id' });
    if (error && !isMissingDbRelationOrColumnError(error)) {
      console.warn('[NFS-e] Aviso ao gravar em public.client_fiscal_profiles:', error.message);
    }
  } catch {}
}

async function saveClientFiscalProfilesMap(
  supabaseAdmin: SupabaseClient,
  adminId: string,
  profiles: Record<string, ClientFiscalProfile>
): Promise<void> {
  const safeAdmin = sanitizeIdSegment(adminId);
  await upsertClientFiscalProfilesToDb(supabaseAdmin, adminId, profiles);
  await savePrivateBuffer(
    supabaseAdmin,
    `clients/${safeAdmin}.json`,
    Buffer.from(JSON.stringify(profiles, null, 2), 'utf-8'),
    'application/json'
  );
}

async function loadPoolPreferencesMap(
  supabaseAdmin: SupabaseClient,
  adminId: string
): Promise<Record<string, ClientPoolPreference>> {
  const safeAdmin = sanitizeIdSegment(adminId);

  // 1. Prioriza tabela dedicada public.client_pool_preferences
  try {
    const { data, error } = await supabaseAdmin
      .from('client_pool_preferences')
      .select('client_id, chlorine_free, updated_at')
      .eq('admin_id', adminId);

    if (!error && Array.isArray(data)) {
      if (data.length > 0) {
        const result: Record<string, ClientPoolPreference> = {};
        for (const row of data) {
          result[String(row.client_id)] = {
            chlorineFree: Boolean(row.chlorine_free),
            updatedAt: row.updated_at || undefined,
          };
        }
        return result;
      }

      // Tabela existe mas ainda sem registros: migra do storage privado se houver
      const raw = await readPrivateBuffer(supabaseAdmin, `pool_prefs/${safeAdmin}.json`);
      if (raw) {
        const parsed = JSON.parse(raw.toString('utf-8'));
        if (parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0) {
          await upsertPoolPreferencesToDb(supabaseAdmin, adminId, parsed);
          return parsed;
        }
      }
      return {};
    }
  } catch (err: any) {
    if (!isMissingDbRelationOrColumnError(err)) {
      console.warn('[PoolPrefs] Aviso ao consultar public.client_pool_preferences:', err?.message || err);
    }
  }

  // 2. Fallback para storage privado
  const raw = await readPrivateBuffer(supabaseAdmin, `pool_prefs/${safeAdmin}.json`);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw.toString('utf-8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function upsertPoolPreferencesToDb(
  supabaseAdmin: SupabaseClient,
  adminId: string,
  prefs: Record<string, ClientPoolPreference>
): Promise<void> {
  const entries = Object.entries(prefs);
  if (entries.length === 0) return;

  const rows = entries.map(([clientId, pref]) => ({
    client_id: clientId,
    admin_id: adminId,
    chlorine_free: Boolean(pref.chlorineFree),
    updated_at: pref.updatedAt || new Date().toISOString(),
  }));

  try {
    const { error } = await supabaseAdmin
      .from('client_pool_preferences')
      .upsert(rows, { onConflict: 'client_id' });
    if (error && !isMissingDbRelationOrColumnError(error)) {
      console.warn('[PoolPrefs] Aviso ao gravar em public.client_pool_preferences:', error.message);
    }
  } catch {}
}

async function savePoolPreferencesMap(
  supabaseAdmin: SupabaseClient,
  adminId: string,
  prefs: Record<string, ClientPoolPreference>
): Promise<void> {
  const safeAdmin = sanitizeIdSegment(adminId);
  await upsertPoolPreferencesToDb(supabaseAdmin, adminId, prefs);
  await savePrivateBuffer(
    supabaseAdmin,
    `pool_prefs/${safeAdmin}.json`,
    Buffer.from(JSON.stringify(prefs, null, 2), 'utf-8'),
    'application/json'
  );
}

const ALLOWED_CEP_HOSTS = new Set<string>(['viacep.com.br', 'brasilapi.com.br']);

function fetchAllowedJson(hostname: string, reqPath: string, timeoutMs = 8000): Promise<any> {
  if (!ALLOWED_CEP_HOSTS.has(hostname)) {
    return Promise.reject(new Error(`Host de consulta de CEP não autorizado: ${hostname}`));
  }
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname,
        port: 443,
        path: reqPath,
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': 'RS-Piscinas-NFSe/1.0',
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf-8');
          if ((res.statusCode || 0) < 200 || (res.statusCode || 0) >= 300) {
            reject(new Error(`HTTP ${res.statusCode}`));
            return;
          }
          try {
            resolve(JSON.parse(text));
          } catch {
            reject(new Error('Resposta JSON inválida'));
          }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('Tempo limite excedido na consulta do CEP.')));
    req.on('error', reject);
    req.end();
  });
}

async function lookupBrazilianCep(cepDigits: string): Promise<{
  cep: string;
  logradouro: string;
  complemento: string;
  bairro: string;
  cidade: string;
  uf: string;
  codigoMunicipioIbge: string;
}> {
  if (!/^\d{8}$/.test(cepDigits)) {
    throw new Error('Informe um CEP válido com 8 dígitos.');
  }

  // 1. Primary: ViaCEP (always includes official 7-digit IBGE municipality code)
  try {
    const via = await fetchAllowedJson('viacep.com.br', `/ws/${cepDigits}/json/`);
    if (via && !via.erro) {
      return {
        cep: cepDigits,
        logradouro: String(via.logradouro || '').trim(),
        complemento: String(via.complemento || '').trim(),
        bairro: String(via.bairro || '').trim(),
        cidade: String(via.localidade || '').trim(),
        uf: String(via.uf || '').trim().toUpperCase(),
        codigoMunicipioIbge: onlyDigits(via.ibge).slice(0, 7),
      };
    }
    if (via?.erro) {
      throw new Error('CEP não encontrado na base dos Correios.');
    }
  } catch (viaErr: any) {
    if (String(viaErr?.message || '').includes('não encontrado')) {
      throw viaErr;
    }
    console.warn('[NFS-e CEP] ViaCEP indisponível, tentando BrasilAPI:', viaErr?.message || viaErr);
  }

  // 2. Fallback: BrasilAPI
  try {
    const br = await fetchAllowedJson('brasilapi.com.br', `/api/cep/v2/${cepDigits}`);
    if (br && (br.city || br.street || br.state)) {
      return {
        cep: cepDigits,
        logradouro: String(br.street || '').trim(),
        complemento: '',
        bairro: String(br.neighborhood || '').trim(),
        cidade: String(br.city || '').trim(),
        uf: String(br.state || '').trim().toUpperCase(),
        codigoMunicipioIbge: onlyDigits(br.ibge || (br.city === 'Campo Grande' && br.state === 'MS' ? '5002704' : '')).slice(0, 7),
      };
    }
  } catch (brErr: any) {
    console.warn('[NFS-e CEP] BrasilAPI também falhou:', brErr?.message || brErr);
  }

  throw new Error('Não foi possível localizar o CEP informado. Preencha o endereço manualmente.');
}

async function searchBrazilianCepByStreet(
  ufRaw: string,
  cidadeRaw: string,
  logradouroRaw: string
): Promise<
  Array<{
    cep: string;
    logradouro: string;
    complemento: string;
    bairro: string;
    cidade: string;
    uf: string;
    codigoMunicipioIbge: string;
  }>
> {
  const uf = String(ufRaw || 'MS')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z]/g, '')
    .slice(0, 2);
  const cidade = String(cidadeRaw || 'Campo Grande').trim().slice(0, 60);
  const logradouro = String(logradouroRaw || '').trim().slice(0, 80);

  if (uf.length !== 2) {
    throw new Error('Informe a sigla do estado (UF) com 2 letras.');
  }
  if (cidade.length < 3 || logradouro.length < 3) {
    throw new Error('Digite pelo menos 3 caracteres do nome da rua para buscar o CEP.');
  }

  const encodedPath = `/ws/${encodeURIComponent(uf)}/${encodeURIComponent(cidade)}/${encodeURIComponent(logradouro)}/json/`;
  const data = await fetchAllowedJson('viacep.com.br', encodedPath);
  if (!Array.isArray(data) || data.length === 0) {
    return [];
  }

  return data
    .filter((item: any) => item && !item.erro && item.cep)
    .slice(0, 15)
    .map((item: any) => ({
      cep: onlyDigits(item.cep).slice(0, 8),
      logradouro: String(item.logradouro || '').trim(),
      complemento: String(item.complemento || '').trim(),
      bairro: String(item.bairro || '').trim(),
      cidade: String(item.localidade || cidade).trim(),
      uf: String(item.uf || uf).trim().toUpperCase(),
      codigoMunicipioIbge: onlyDigits(item.ibge).slice(0, 7),
    }));
}

export function extractCertificateBundle(pfxBase64: string, password: string): ExtractedCertificateBundle {
  const cleanB64 = pfxBase64.includes(',') ? pfxBase64.split(',').pop() || '' : pfxBase64;
  const derBuffer = Buffer.from(cleanB64.trim(), 'base64');
  if (derBuffer.length < 100) {
    throw new Error('Arquivo de certificado .pfx inválido ou corrompido.');
  }

  let p12: forge.pkcs12.Pkcs12Pfx;
  try {
    const derStr = derBuffer.toString('binary');
    const asn1 = forge.asn1.fromDer(derStr, false);
    p12 = forge.pkcs12.pkcs12FromAsn1(asn1, false, password);
  } catch {
    throw new Error('Senha incorreta ou formato de certificado A1 (.pfx/.p12) inválido.');
  }

  const keyBags = [
    ...(p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag] || []),
    ...(p12.getBags({ bagType: forge.pki.oids.keyBag })[forge.pki.oids.keyBag] || []),
  ];
  const certBags = p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] || [];

  const privateKeyObj = keyBags.find((b) => b.key)?.key;
  if (!privateKeyObj) {
    throw new Error('O arquivo .pfx não contém uma chave privada válida (Certificado A1).');
  }

  const certs = certBags.map((b) => b.cert).filter((c): c is forge.pki.Certificate => Boolean(c));
  if (certs.length === 0) {
    throw new Error('O arquivo .pfx não contém certificado X.509.');
  }

  // Pick leaf certificate matching the private key modulus (or first non-CA cert)
  const rsaKey = privateKeyObj as forge.pki.rsa.PrivateKey;
  let leafCert = certs.find((c) => {
    const pub = c.publicKey as forge.pki.rsa.PublicKey;
    return pub?.n && rsaKey?.n && pub.n.equals(rsaKey.n);
  });
  if (!leafCert) {
    leafCert = certs[0];
  }

  const chainCerts = certs.filter((c) => c !== leafCert);
  const privateKeyPem = forge.pki.privateKeyToPem(privateKeyObj);
  const certPem = forge.pki.certificateToPem(leafCert);
  const chainPems = chainCerts.map((c) => forge.pki.certificateToPem(c));

  const cnAttr = leafCert.subject.getField('CN');
  const issuerCnAttr = leafCert.issuer.getField('CN');
  const subjectCN = cnAttr?.value ? String(cnAttr.value) : 'Certificado Digital A1';
  const issuerCN = issuerCnAttr?.value ? String(issuerCnAttr.value) : '';

  // ICP-Brasil e-CNPJ commonly embeds ":14DIGITS" in CN
  let certCnpj = '';
  const cnCnpjMatch = subjectCN.match(/:(\d{14})\b/);
  if (cnCnpjMatch) {
    certCnpj = cnCnpjMatch[1];
  } else {
    const altNamesExt: any = leafCert.getExtension('subjectAltName');
    if (altNamesExt?.value) {
      const rawAlt = String(altNamesExt.value);
      const any14 = rawAlt.match(/\d{14}/);
      if (any14) certCnpj = any14[0];
    }
  }

  const validFrom = leafCert.validity.notBefore.toISOString();
  const validTo = leafCert.validity.notAfter.toISOString();

  if (leafCert.validity.notAfter.getTime() < Date.now()) {
    throw new Error(
      `Certificado Digital A1 expirado em ${leafCert.validity.notAfter.toLocaleDateString('pt-BR')}. Utilize um certificado válido.`
    );
  }

  return {
    privateKeyPem,
    certPem,
    chainPems,
    meta: {
      configured: true,
      subjectCN,
      cnpj: certCnpj || undefined,
      issuerCN: issuerCN || undefined,
      validFrom,
      validTo,
      serialNumber: leafCert.serialNumber,
      uploadedAt: new Date().toISOString(),
    },
  };
}

interface BuildDpsParams {
  config: NfseFiscalConfig;
  numeroDps: number;
  serieDps: string;
  valor: number;
  dataCompetencia: string; // YYYY-MM-DD
  descricaoServico: string;
  useNt009Layout?: boolean;
  tomador?: {
    nome?: string;
    documento?: string; // CPF ou CNPJ
    telefone?: string;
    email?: string;
    endereco?: Partial<ClientFiscalAddress> | null;
  };
}

export function buildSignedDpsXml(
  params: BuildDpsParams,
  certBundle: ExtractedCertificateBundle
): { signedXml: string; dpsId: string } {
  const { config, numeroDps, serieDps, valor, dataCompetencia, descricaoServico, useNt009Layout = true, tomador } = params;

  const tpAmb = config.environment === 'producao' ? '1' : '2';
  const rawIbge = onlyDigits(config.codigoMunicipioIbge);
  if (rawIbge.length !== 7) {
    throw new Error('Código IBGE do município (7 dígitos) não configurado nas configurações fiscais desta conta.');
  }
  const cLocEmi = rawIbge;
  const cnpjPrest = onlyDigits(config.cnpj).padStart(14, '0').slice(0, 14);
  if (cnpjPrest.length !== 14) {
    throw new Error('CNPJ do prestador inválido nas configurações fiscais.');
  }

  const serieDigits = onlyDigits(serieDps || '1') || '1';
  const seriePadded5 = serieDigits.padStart(5, '0').slice(-5);
  const serieXml = String(parseInt(serieDigits, 10) || 1);
  const nDpsPadded15 = String(numeroDps).padStart(15, '0').slice(-15);
  const dpsId = `DPS${cLocEmi}2${cnpjPrest}${seriePadded5}${nDpsPadded15}`;

  const dhEmi = formatCampoGrandeIsoNow();
  const dCompet = /^\d{4}-\d{2}-\d{2}$/.test(dataCompetencia)
    ? dataCompetencia
    : formatCampoGrandeDateToday();

  const rawTribNac = onlyDigits(config.codigoTributacaoNacional);
  if (rawTribNac.length !== 6) {
    throw new Error('Código de Tributação Nacional (cTribNac, 6 dígitos) não configurado nas configurações fiscais desta conta.');
  }
  const cTribNac = rawTribNac;
  const cNbs = onlyDigits(config.nbs).slice(0, 9);
  const imClean = onlyDigits(config.inscricaoMunicipal);
  const descClean = (descricaoServico || config.descricaoPadrao || 'Prestação de serviços')
    .trim()
    .slice(0, 1800);
  const valorStr = Number(valor).toFixed(2);

  // Build Tomador (optional CPF/CNPJ block + optional structured <end><endNac> in strict SEFIN XSD tag order)
  let tomaXml = '';
  const tomaDoc = onlyDigits(tomador?.documento);
  const tomaName = (tomador?.nome || '').trim().slice(0, 150);
  if (tomaDoc.length === 11 || tomaDoc.length === 14) {
    const docTag = tomaDoc.length === 11 ? `<CPF>${tomaDoc}</CPF>` : `<CNPJ>${tomaDoc}</CNPJ>`;

    let endTag = '';
    const addr = sanitizeClientFiscalAddress(tomador?.endereco);
    if (
      addr &&
      addr.codigoMunicipioIbge.length === 7 &&
      addr.cep.length === 8 &&
      addr.logradouro.length >= 2 &&
      addr.numero.length >= 1 &&
      addr.bairro.length >= 2
    ) {
      const cplTag = addr.complemento ? `<xCpl>${escapeXml(addr.complemento)}</xCpl>` : '';
      endTag =
        `<end>` +
        `<endNac>` +
        `<cMun>${addr.codigoMunicipioIbge}</cMun>` +
        `<CEP>${addr.cep}</CEP>` +
        `</endNac>` +
        `<xLgr>${escapeXml(addr.logradouro)}</xLgr>` +
        `<nro>${escapeXml(addr.numero)}</nro>` +
        cplTag +
        `<xBairro>${escapeXml(addr.bairro)}</xBairro>` +
        `</end>`;
    }

    const tomaPhone = normalizeBrazilianFiscalPhone(tomador?.telefone);
    const foneTag = tomaPhone.length >= 10 ? `<fone>${tomaPhone}</fone>` : '';
    const emailClean = (tomador?.email || '').trim();
    const emailTag =
      emailClean && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailClean)
        ? `<email>${escapeXml(emailClean.slice(0, 80))}</email>`
        : '';

    tomaXml = `<toma>${docTag}<xNome>${escapeXml(tomaName || 'Consumidor Final')}</xNome>${endTag}${foneTag}${emailTag}</toma>`;
  }

  // Simples Nacional ME/EPP (opSimpNac=3), apuração tributos federais e municipal pelo SN (regApTribSN=1), sem retenção ISS (tpRetISSQN=1)
  // Regra E0712 SEFIN Nacional: para ME/EPP o campo <indTotTrib> nunca pode ser informado; deve-se informar <pTotTribSN>.
  const tpRetISSQN = config.retencaoIss ? '2' : '1';
  const aliquotaSn =
    config.aliquotaSimplesAprox && Number(config.aliquotaSimplesAprox) > 0
      ? Number(config.aliquotaSimplesAprox)
      : 4.5;
  const totTribXml = `<totTrib><pTotTribSN>${aliquotaSn.toFixed(2)}</pTotTribSN></totTrib>`;

  // Grupo IBS/CBS (NT 009 / Reforma Tributária): somente emitido se explicitamente ativado pelo administrador (desligado por padrão em 2026)
  let ibsCbsXml = '';
  if (useNt009Layout && config.ibsCbs?.enabled === true) {
    const indFinal = config.ibsCbs.indFinal === '0' ? '0' : '1';
    const cIndOp = onlyDigits(config.ibsCbs.cIndOp).padStart(6, '0').slice(0, 6);
    const cst = onlyDigits(config.ibsCbs.cst).padStart(3, '0').slice(0, 3);
    const cClassTrib = onlyDigits(config.ibsCbs.cClassTrib).padStart(6, '0').slice(0, 6);
    if (cIndOp.length === 6 && cst.length === 3 && cClassTrib.length === 6) {
      ibsCbsXml =
        `<IBSCBS>` +
        `<finNFSe>0</finNFSe>` +
        `<indFinal>${indFinal}</indFinal>` +
        `<cIndOp>${cIndOp}</cIndOp>` +
        `<valores><trib><gIBSCBS><CST>${cst}</CST><cClassTrib>${cClassTrib}</cClassTrib></gIBSCBS></trib></valores>` +
        `</IBSCBS>`;
    }
  }

  const unsignedXml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<DPS xmlns="http://www.sped.fazenda.gov.br/nfse" versao="1.00">` +
    `<infDPS Id="${dpsId}">` +
    `<tpAmb>${tpAmb}</tpAmb>` +
    `<dhEmi>${dhEmi}</dhEmi>` +
    `<verAplic>RSPiscinas_1.0</verAplic>` +
    `<serie>${serieXml}</serie>` +
    `<nDPS>${numeroDps}</nDPS>` +
    `<dCompet>${dCompet}</dCompet>` +
    `<tpEmit>1</tpEmit>` +
    (useNt009Layout ? `<finNFSe>0</finNFSe>` : '') +
    `<cLocEmi>${cLocEmi}</cLocEmi>` +
    `<prest>` +
    `<CNPJ>${cnpjPrest}</CNPJ>` +
    (imClean ? `<IM>${escapeXml(imClean)}</IM>` : '') +
    `<regTrib>` +
    `<opSimpNac>3</opSimpNac>` +
    `<regApTribSN>1</regApTribSN>` +
    `<regEspTrib>0</regEspTrib>` +
    `</regTrib>` +
    `</prest>` +
    tomaXml +
    (useNt009Layout ? `<indDest>0</indDest>` : '') +
    `<serv>` +
    `<locPrest><cLocPrestacao>${cLocEmi}</cLocPrestacao></locPrest>` +
    `<cServ>` +
    `<cTribNac>${cTribNac}</cTribNac>` +
    (useNt009Layout
      ? (cNbs.length === 9 ? `<cNBS>${cNbs}</cNBS>` : '') + `<xDescServ>${escapeXml(descClean)}</xDescServ>`
      : `<xDescServ>${escapeXml(descClean)}</xDescServ>` + (cNbs.length === 9 ? `<cNBS>${cNbs}</cNBS>` : '')) +
    `</cServ>` +
    `</serv>` +
    `<valores>` +
    `<vServPrest><vServ>${valorStr}</vServ></vServPrest>` +
    `<trib>` +
    `<tribMun>` +
    `<tribISSQN>1</tribISSQN>` +
    `<tpRetISSQN>${tpRetISSQN}</tpRetISSQN>` +
    `</tribMun>` +
    totTribXml +
    `</trib>` +
    `</valores>` +
    ibsCbsXml +
    `</infDPS>` +
    `</DPS>`;

  const sig = new SignedXml({
    privateKey: certBundle.privateKeyPem,
    publicCert: certBundle.certPem,
    signatureAlgorithm: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',
    canonicalizationAlgorithm: 'http://www.w3.org/TR/2001/REC-xml-c14n-20010315',
  });

  sig.addReference({
    xpath: "//*[local-name(.)='infDPS']",
    transforms: [
      'http://www.w3.org/2000/09/xmldsig#enveloped-signature',
      'http://www.w3.org/TR/2001/REC-xml-c14n-20010315',
    ],
    digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha256',
  });

  sig.computeSignature(unsignedXml, {
    location: {
      reference: "//*[local-name(.)='infDPS']",
      action: 'after',
    },
  });

  return {
    signedXml: sig.getSignedXml(),
    dpsId,
  };
}

function decodeHttpBodyEncoding(body: Buffer, contentEncodingHeader?: string | string[]): Buffer {
  const enc = String(Array.isArray(contentEncodingHeader) ? contentEncodingHeader[0] : contentEncodingHeader || '')
    .toLowerCase()
    .trim();
  if (!enc || enc === 'identity') return body;
  try {
    if (enc.includes('gzip') || enc.includes('x-gzip')) {
      return zlib.gunzipSync(body);
    }
    if (enc.includes('deflate')) {
      return zlib.inflateSync(body);
    }
    if (enc.includes('br')) {
      return zlib.brotliDecompressSync(body);
    }
  } catch (err: any) {
    console.warn(`[NFS-e HTTP] Falha ao descompactar (${enc}):`, err?.message || err);
  }
  return body;
}

function mtlsGovernmentRequest(options: {
  hostname: string;
  path: string;
  method: 'GET' | 'POST';
  certPem: string;
  privateKeyPem: string;
  chainPems?: string[];
  body?: string;
  accept?: string;
  redirectsRemaining?: number;
}): Promise<{ statusCode: number; headers: Record<string, any>; body: Buffer }> {
  if (!ALL_ALLOWED_NFSE_HOST_SET.has(options.hostname)) {
    return Promise.reject(new Error(`Host não autorizado pela política de segurança: ${options.hostname}`));
  }

  const redirectsRemaining = options.redirectsRemaining ?? 3;

  return new Promise((resolve, reject) => {
    const fullCertChain = [options.certPem, ...(options.chainPems || [])].join('\n');
    const reqHeaders: Record<string, string | number> = {
      Accept: options.accept || 'application/json',
      'Accept-Encoding': 'gzip, deflate, identity',
      'User-Agent': 'RS-Piscinas-NFSe/1.0',
    };
    const bodyBuf = options.body ? Buffer.from(options.body, 'utf-8') : undefined;
    if (bodyBuf) {
      reqHeaders['Content-Type'] = 'application/json; charset=utf-8';
      reqHeaders['Content-Length'] = bodyBuf.length;
    }

    const req = https.request(
      {
        hostname: options.hostname,
        port: 443,
        path: options.path,
        method: options.method,
        headers: reqHeaders,
        cert: fullCertChain,
        key: options.privateKeyPem,
        minVersion: 'TLSv1.2',
        timeout: 30000,
      },
      (res) => {
        const statusCode = res.statusCode || 0;
        const location = res.headers?.location;

        // Follow redirects strictly within the official *.nfse.gov.br allowlist
        if (
          [301, 302, 303, 307, 308].includes(statusCode) &&
          typeof location === 'string' &&
          location.trim() &&
          redirectsRemaining > 0
        ) {
          res.resume();
          try {
            const nextUrl = new URL(location, `https://${options.hostname}${options.path}`);
            if (nextUrl.protocol !== 'https:' || !ALL_ALLOWED_NFSE_HOST_SET.has(nextUrl.hostname)) {
              reject(new Error(`Redirecionamento bloqueado para host fora da lista oficial: ${nextUrl.hostname}`));
              return;
            }
            const nextMethod = statusCode === 303 ? 'GET' : options.method;
            mtlsGovernmentRequest({
              ...options,
              hostname: nextUrl.hostname,
              path: `${nextUrl.pathname}${nextUrl.search}`,
              method: nextMethod,
              body: nextMethod === 'GET' ? undefined : options.body,
              redirectsRemaining: redirectsRemaining - 1,
            })
              .then(resolve)
              .catch(reject);
            return;
          } catch (urlErr: any) {
            reject(new Error(`URL de redirecionamento inválida: ${urlErr?.message || urlErr}`));
            return;
          }
        }

        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          const rawBody = Buffer.concat(chunks);
          const decodedBody = decodeHttpBodyEncoding(rawBody, res.headers?.['content-encoding']);
          resolve({
            statusCode,
            headers: res.headers || {},
            body: decodedBody,
          });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('Tempo limite excedido ao conectar com o Portal Nacional da NFS-e.'));
    });

    req.on('error', (err) => {
      reject(new Error(`Falha de conexão mTLS com ${options.hostname}: ${err.message}`));
    });

    if (bodyBuf) {
      req.write(bodyBuf);
    }
    req.end();
  });
}

function parseSefinError(rawText: string, statusCode: number): string {
  try {
    const json = JSON.parse(rawText);
    const erros = json?.erros || json?.Erros || json?.errors;
    if (Array.isArray(erros) && erros.length > 0) {
      return erros
        .map((e: any) => {
          const code = e.Codigo || e.codigo || e.code || '';
          const desc = e.Descricao || e.descricao || e.Mensagem || e.mensagem || e.message || JSON.stringify(e);
          const comp = e.Complemento || e.complemento || '';
          return `${code ? `[${code}] ` : ''}${desc}${comp ? ` (${comp})` : ''}`;
        })
        .join(' | ');
    }
    if (json?.mensagem || json?.message || json?.error || json?.title) {
      return String(json.mensagem || json.message || json?.error || json.title);
    }
  } catch {}
  return `SEFIN Nacional retornou HTTP ${statusCode}: ${rawText.slice(0, 300) || 'Sem detalhes'}`;
}

function extractTagFromXml(xml: string, tagName: string): string {
  const regex = new RegExp(`<${tagName}[^>]*>([^<]+)</${tagName}>`, 'i');
  const match = xml.match(regex);
  return match ? match[1].trim() : '';
}

function unescapeXmlEntities(value: string): string {
  return String(value || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function extractXmlSection(xml: string, tagName: string): string {
  const regex = new RegExp(`<${tagName}\\b[^>]*>[\\s\\S]*?</${tagName}>`, 'i');
  const match = xml.match(regex);
  return match ? match[0] : '';
}

function normalizeNameForMatching(raw?: string | null): string {
  return String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function decodeAdnArquivoXml(rawB64?: string | null): string {
  if (!rawB64 || typeof rawB64 !== 'string') return '';
  const trimmed = rawB64.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('<')) return trimmed;
  try {
    const rawBuf = Buffer.from(trimmed, 'base64');
    if (rawBuf.length > 2 && rawBuf[0] === 0x1f && rawBuf[1] === 0x8b) {
      return zlib.gunzipSync(rawBuf).toString('utf-8');
    }
    return rawBuf.toString('utf-8');
  } catch {
    return '';
  }
}

interface ParsedAdnNfseXml {
  chaveAcesso: string;
  numeroNfse: string;
  serieDps: string;
  numeroDps: number;
  prestCnpj: string;
  tomaDoc: string;
  tomaName: string;
  tomaAddressSummary: string;
  valor: number;
  dataCompetencia: string;
  competencia: string;
  descricaoServico: string;
  issuedAt: string;
}

function parseAuthorizedNfseXml(xml: string, fallbackChave = '', fallbackIssuedAt = ''): ParsedAdnNfseXml | null {
  if (!xml || !/<NFSe\b|<infNFSe\b/i.test(xml)) return null;

  const infNfseIdMatch = xml.match(/<infNFSe[^>]*\bId=["']([^"']+)["']/i);
  const rawIdKey = infNfseIdMatch?.[1]?.replace(/^NFS/i, '') || '';
  const chaveAcesso = (fallbackChave || rawIdKey || '').replace(/[^0-9a-zA-Z]/g, '').trim();

  const emitSection = extractXmlSection(xml, 'emit');
  const prestSection = extractXmlSection(xml, 'prest');
  const tomaSection = extractXmlSection(xml, 'toma');
  const dpsSection = extractXmlSection(xml, 'infDPS') || xml;
  const valoresSection = extractXmlSection(xml, 'valores');

  const prestCnpj = onlyDigits(
    extractTagFromXml(emitSection, 'CNPJ') ||
      extractTagFromXml(prestSection, 'CNPJ') ||
      extractTagFromXml(emitSection, 'CPF') ||
      extractTagFromXml(prestSection, 'CPF')
  );

  const numeroNfse =
    extractTagFromXml(xml, 'nNFSe') ||
    extractTagFromXml(xml, 'nDFSe') ||
    extractTagFromXml(dpsSection, 'nDPS') ||
    '';

  const serieDps = (extractTagFromXml(dpsSection, 'serie') || '00001').padStart(5, '0').slice(-5);
  const numeroDps = parseInt(onlyDigits(extractTagFromXml(dpsSection, 'nDPS')), 10) || parseInt(onlyDigits(numeroNfse), 10) || 1;

  const tomaDoc = onlyDigits(
    extractTagFromXml(tomaSection, 'CPF') || extractTagFromXml(tomaSection, 'CNPJ')
  );
  const tomaName = unescapeXmlEntities(extractTagFromXml(tomaSection, 'xNome') || '').trim();

  const tomaLgr = unescapeXmlEntities(extractTagFromXml(tomaSection, 'xLgr'));
  const tomaNro = unescapeXmlEntities(extractTagFromXml(tomaSection, 'nro'));
  const tomaBairro = unescapeXmlEntities(extractTagFromXml(tomaSection, 'xBairro'));
  const tomaCep = onlyDigits(extractTagFromXml(tomaSection, 'CEP'));
  const tomaAddressSummary = formatStructuredAddressSummary({
    logradouro: tomaLgr,
    numero: tomaNro,
    bairro: tomaBairro,
    cep: tomaCep,
  });

  const rawValor =
    extractTagFromXml(valoresSection, 'vLiq') ||
    extractTagFromXml(xml, 'vServ') ||
    extractTagFromXml(valoresSection, 'vServ') ||
    extractTagFromXml(xml, 'vLiq') ||
    '0';
  const valor = Number.parseFloat(rawValor.replace(',', '.')) || 0;

  const dhProc = extractTagFromXml(xml, 'dhProc');
  const dhEmi = extractTagFromXml(dpsSection, 'dhEmi');
  const dCompetRaw = extractTagFromXml(dpsSection, 'dCompet') || extractTagFromXml(xml, 'dCompet');
  const issuedAtCandidate = dhProc || dhEmi || fallbackIssuedAt || new Date().toISOString();
  const parsedIssuedDate = new Date(issuedAtCandidate);
  const issuedAt = Number.isNaN(parsedIssuedDate.getTime())
    ? new Date().toISOString()
    : parsedIssuedDate.toISOString();

  const dataCompetencia = /^\d{4}-\d{2}-\d{2}/.test(dCompetRaw)
    ? dCompetRaw.slice(0, 10)
    : /^\d{4}-\d{2}-\d{2}/.test(issuedAtCandidate)
      ? issuedAtCandidate.slice(0, 10)
      : issuedAt.slice(0, 10);

  const compYear = dataCompetencia.slice(0, 4);
  const compMonth = dataCompetencia.slice(5, 7);
  const competencia = compMonth && compYear ? `${compMonth}/${compYear}` : '';

  const descricaoServico = unescapeXmlEntities(
    extractTagFromXml(xml, 'xDescServ') || 'Serviço prestado (Portal Nacional NFS-e)'
  )
    .trim()
    .slice(0, 1800);

  if (!numeroNfse && !chaveAcesso) return null;

  return {
    chaveAcesso,
    numeroNfse: numeroNfse || chaveAcesso.slice(-8),
    serieDps,
    numeroDps,
    prestCnpj,
    tomaDoc,
    tomaName,
    tomaAddressSummary,
    valor,
    dataCompetencia,
    competencia,
    descricaoServico,
    issuedAt,
  };
}

function buildClientSlug(name: string): string {
  return String(name || 'cliente')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 32);
}

function matchClientRowForInvoice(
  clients: Array<{ id: string; name: string; cpf_cnpj?: string | null; phone?: string | null }>,
  tomaDoc: string,
  tomaName: string
) {
  const cleanDoc = onlyDigits(tomaDoc);
  if (cleanDoc.length === 11 || cleanDoc.length === 14) {
    const byDoc = clients.find((c) => onlyDigits(c.cpf_cnpj) === cleanDoc);
    if (byDoc) return byDoc;
  }
  const cleanName = normalizeNameForMatching(tomaName);
  if (cleanName.length >= 4) {
    const exact = clients.find((c) => normalizeNameForMatching(c.name) === cleanName);
    if (exact) return exact;
  }
  return null;
}

async function upsertParsedNfseIntoLedger(params: {
  supabaseAdmin: SupabaseClient;
  adminId: string;
  env: NfseEnvironment;
  xml: string;
  parsed: ParsedAdnNfseXml;
  ledger: NfseInvoiceRecord[];
  clients: Array<{ id: string; name: string; cpf_cnpj?: string | null; phone?: string | null }>;
}): Promise<'imported' | 'updated' | 'skipped'> {
  const { supabaseAdmin, adminId, env, xml, parsed, ledger, clients } = params;
  const matchedClient = matchClientRowForInvoice(clients, parsed.tomaDoc, parsed.tomaName);

  const resolvedClientId =
    matchedClient?.id ||
    `external_${sanitizeIdSegment(parsed.tomaDoc || parsed.chaveAcesso.slice(-12) || parsed.numeroNfse)}`;
  const resolvedClientName = matchedClient?.name || parsed.tomaName || 'Tomador não identificado';

  const existing = ledger.find(
    (inv) =>
      (parsed.chaveAcesso && inv.chaveAcesso && inv.chaveAcesso === parsed.chaveAcesso) ||
      (inv.environment === env &&
        inv.numeroNfse === parsed.numeroNfse &&
        inv.status === 'autorizada')
  );

  const safeAdmin = sanitizeIdSegment(adminId);

  if (existing) {
    let changed = false;
    if (existing.clientId.startsWith('external_') && matchedClient) {
      existing.clientId = matchedClient.id;
      existing.clientName = matchedClient.name;
      changed = true;
    }
    if (!existing.xmlStoragePath && xml) {
      const xmlPath = `records/${safeAdmin}/${existing.id}.xml`;
      await savePrivateBuffer(supabaseAdmin, xmlPath, Buffer.from(xml, 'utf-8'), 'application/xml');
      existing.xmlStoragePath = xmlPath;
      changed = true;
    }
    if (!existing.clientDocument && parsed.tomaDoc) {
      existing.clientDocument = parsed.tomaDoc;
      changed = true;
    }
    if (!existing.clientAddressSummary && parsed.tomaAddressSummary) {
      existing.clientAddressSummary = parsed.tomaAddressSummary;
      changed = true;
    }
    return changed ? 'updated' : 'skipped';
  }

  const keySuffix = sanitizeIdSegment(
    parsed.chaveAcesso ? parsed.chaveAcesso.slice(-16) : `${parsed.numeroNfse}_${Date.now()}`
  );
  const invoiceId = `adn_${env}_${keySuffix}`;
  const xmlPath = `records/${safeAdmin}/${invoiceId}.xml`;
  await savePrivateBuffer(supabaseAdmin, xmlPath, Buffer.from(xml, 'utf-8'), 'application/xml');

  const pdfFileName = `NFSe_${parsed.numeroNfse}_${buildClientSlug(resolvedClientName) || 'cliente'}.pdf`;

  const record: NfseInvoiceRecord = {
    id: invoiceId,
    adminId,
    clientId: resolvedClientId,
    clientName: resolvedClientName,
    clientDocument: parsed.tomaDoc || matchedClient?.cpf_cnpj || undefined,
    clientAddressSummary: parsed.tomaAddressSummary || null,
    paymentId: null,
    environment: env,
    numeroNfse: parsed.numeroNfse,
    serieDps: parsed.serieDps,
    numeroDps: parsed.numeroDps,
    chaveAcesso: parsed.chaveAcesso,
    competencia: parsed.competencia,
    dataCompetencia: parsed.dataCompetencia,
    valor: parsed.valor,
    descricaoServico: parsed.descricaoServico,
    status: 'autorizada',
    errorMessage: null,
    hasPdf: true, // On-demand official ADN/local DANFSe PDF ready from saved XML
    pdfFileName,
    pdfStoragePath: null,
    xmlStoragePath: xmlPath,
    issuedAt: parsed.issuedAt,
    lastSentWhatsappAt: null,
    origin: 'adn',
  };

  ledger.unshift(record);
  return 'imported';
}

function extractPdfFromGovernmentBody(body: Buffer, contentType?: string): Buffer | null {
  if (!body || body.length < 100) return null;

  // 1. Direct PDF bytes (strips optional BOM / leading whitespace and verifies %%EOF)
  const direct = extractCleanPdfBuffer(body);
  if (direct) return direct;

  // 2. Raw gzipped PDF payload without Content-Encoding header
  if (body.length > 2 && body[0] === 0x1f && body[1] === 0x8b) {
    try {
      const gunzipped = zlib.gunzipSync(body);
      const clean = extractCleanPdfBuffer(gunzipped);
      if (clean) return clean;
    } catch {}
  }

  // 3. JSON-wrapped base64 PDF (defensive handling for ADN wrapper variations)
  const ct = String(contentType || '').toLowerCase();
  const trimmedHead = body.subarray(0, 16).toString('utf-8').trim();
  if (ct.includes('json') || trimmedHead.startsWith('{')) {
    try {
      const parsed = JSON.parse(body.toString('utf-8'));
      const b64Candidate =
        parsed?.danfsePdfB64 ||
        parsed?.DanfsePdfB64 ||
        parsed?.pdfBase64 ||
        parsed?.pdf ||
        parsed?.arquivo;
      if (typeof b64Candidate === 'string' && b64Candidate.length > 100) {
        let decoded = Buffer.from(b64Candidate.trim(), 'base64');
        if (decoded.length > 2 && decoded[0] === 0x1f && decoded[1] === 0x8b) {
          decoded = zlib.gunzipSync(decoded);
        }
        const clean = extractCleanPdfBuffer(decoded);
        if (clean) return clean;
      }
    } catch {}
  }

  return null;
}

async function fetchDanfsePdfFromGovernment(
  env: NfseEnvironment,
  chaveAcesso: string,
  certBundle: ExtractedCertificateBundle
): Promise<Buffer | null> {
  const hosts = ALLOWED_NFSE_HOSTS[env];
  const encodedKey = encodeURIComponent(chaveAcesso.trim());
  const attempts: { hostname: string; path: string }[] = [
    { hostname: hosts.adn, path: `/danfse/${encodedKey}` },
    { hostname: hosts.sefin, path: `/SefinNacional/danfse/${encodedKey}` },
  ];

  for (const attempt of attempts) {
    try {
      const res = await mtlsGovernmentRequest({
        hostname: attempt.hostname,
        path: attempt.path,
        method: 'GET',
        certPem: certBundle.certPem,
        privateKeyPem: certBundle.privateKeyPem,
        chainPems: certBundle.chainPems,
        accept: 'application/pdf, application/octet-stream, */*;q=0.8',
      });
      if (res.statusCode >= 200 && res.statusCode < 300) {
        const validPdf = extractPdfFromGovernmentBody(res.body, String(res.headers?.['content-type'] || ''));
        if (validPdf) {
          return validPdf;
        }
      }
      console.info(
        `[NFS-e DANFSe] ${attempt.hostname}${attempt.path} -> HTTP ${res.statusCode} (ct=${res.headers?.['content-type'] || 'n/a'}, bytes=${res.body.length})`
      );
    } catch (err: any) {
      console.warn(`[NFS-e DANFSe] Tentativa ${attempt.hostname}${attempt.path} falhou:`, err?.message);
    }
  }

  return null;
}

async function resolveOrBuildInvoicePdf(params: {
  supabaseAdmin: SupabaseClient;
  adminId: string;
  record: NfseInvoiceRecord;
  ledger?: NfseInvoiceRecord[];
  certBundle?: ExtractedCertificateBundle | null;
  authorizedXml?: string | null;
  config?: NfseFiscalConfig | null;
}): Promise<Buffer | null> {
  const { supabaseAdmin, adminId, record, ledger } = params;

  // 1. Check already cached PDF and strictly verify binary integrity (%PDF-...%%EOF)
  // Automatically refreshes legacy local-layout PDFs so existing invoices upgrade to the official Portal Nacional layout
  if (record.pdfStoragePath) {
    const cachedRaw = await readPrivateBuffer(supabaseAdmin, record.pdfStoragePath);
    const validCached = extractCleanPdfBuffer(cachedRaw);
    if (validCached && !isLegacyLocalDanfsePdf(validCached)) {
      return validCached;
    }
  }

  let finalPdf: Buffer | null = null;

  // 2. Prefer official government DANFSe PDF if ADN returns a valid document
  if (record.chaveAcesso) {
    try {
      let certBundle = params.certBundle || null;
      if (!certBundle) {
        const vault = await loadDecryptedCertVault(supabaseAdmin, adminId);
        if (vault) {
          certBundle = extractCertificateBundle(vault.pfxBase64, vault.password);
        }
      }
      if (certBundle) {
        finalPdf = await fetchDanfsePdfFromGovernment(record.environment, record.chaveAcesso, certBundle);
      }
    } catch (govErr: any) {
      console.warn('[NFS-e DANFSe] Fallback para geração local após falha na consulta ADN:', govErr?.message || govErr);
    }
  }

  // 3. Guaranteed local DANFSe PDF generation from the authorized government <NFSe> XML
  if (!finalPdf) {
    let xmlText = params.authorizedXml || '';
    if (!xmlText && record.xmlStoragePath) {
      const xmlBuf = await readPrivateBuffer(supabaseAdmin, record.xmlStoragePath);
      if (xmlBuf) xmlText = xmlBuf.toString('utf-8');
    }
    const fiscalConfig = params.config || (await loadFiscalConfig(supabaseAdmin, adminId).catch(() => null));
    finalPdf = generateDanfsePdfBuffer({
      record,
      authorizedXml: xmlText,
      config: fiscalConfig,
    });
  }

  if (finalPdf) {
    const safeAdmin = sanitizeIdSegment(adminId);
    const safeClient = sanitizeIdSegment(record.clientId);
    const storagePath = `pdfs/${safeAdmin}/${safeClient}/${record.id}.pdf`;
    await savePrivateBuffer(supabaseAdmin, storagePath, finalPdf, 'application/pdf');
    record.pdfStoragePath = storagePath;
    record.hasPdf = true;
    if (ledger) {
      await saveInvoiceLedger(supabaseAdmin, adminId, ledger);
    }
  }

  return finalPdf;
}

export async function authenticateRequest(
  req: Request,
  supabaseAdmin: SupabaseClient
): Promise<AuthenticatedActor | null> {
  const authHeader = String(req.headers.authorization || '');
  if (!authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  if (!token) return null;

  const { data: authData, error } = await supabaseAdmin.auth.getUser(token);
  if (error || !authData?.user) return null;

  const authUser = authData.user;
  const { data: profile } = await supabaseAdmin
    .from('users')
    .select('id, role, admin_id, client_id, phone, email, name')
    .eq('id', authUser.id)
    .maybeSingle();

  if (!profile && authUser.email) {
    const phoneCandidate = onlyDigits(authUser.email.split('@')[0]);
    if (phoneCandidate.length >= 8) {
      const variations = getBrazilianPhoneVariations(phoneCandidate).all;
      const { data: clientsData } = await supabaseAdmin
        .from('clients')
        .select('id, admin_id, name, phone');
      const matched = clientsData?.find((c) => variations.includes(onlyDigits(c.phone)));
      if (matched && matched.admin_id) {
        return {
          uid: authUser.id,
          role: 'client',
          adminId: matched.admin_id,
          clientId: matched.id,
          phone: matched.phone,
          email: authUser.email,
          name: matched.name,
        };
      }
    }
  }

  if (!profile) return null;
  const role = (profile.role || 'client') as AuthenticatedActor['role'];
  let adminId = role === 'admin' ? profile.id : profile.admin_id;
  let resolvedClientId = profile.client_id;

  // Clientes antigos ou editados anteriormente podem ter users.admin_id nulo; resolve via tabela clients
  if (!adminId && role === 'client') {
    if (resolvedClientId) {
      const { data: directClient } = await supabaseAdmin
        .from('clients')
        .select('id, admin_id')
        .eq('id', resolvedClientId)
        .maybeSingle();
      if (directClient?.admin_id) {
        adminId = directClient.admin_id;
      }
    }
    if (!adminId) {
      const phoneCandidate = onlyDigits(profile.phone || profile.email?.split('@')[0] || authUser.email?.split('@')[0]);
      if (phoneCandidate.length >= 8) {
        const variations = getBrazilianPhoneVariations(phoneCandidate).all;
        const { data: clientsData } = await supabaseAdmin
          .from('clients')
          .select('id, admin_id, phone');
        const matched = clientsData?.find((c) => {
          const clean = onlyDigits(c.phone);
          return clean && (variations.includes(clean) || clean.endsWith(phoneCandidate) || phoneCandidate.endsWith(clean));
        });
        if (matched?.admin_id) {
          adminId = matched.admin_id;
          resolvedClientId = resolvedClientId || matched.id;
        }
      }
    }
  }

  if (!adminId) return null;

  return {
    uid: profile.id,
    role,
    adminId,
    clientId: resolvedClientId,
    phone: profile.phone,
    email: profile.email || authUser.email,
    name: profile.name,
  };
}

async function verifyClientOwnership(
  actor: AuthenticatedActor,
  targetClientId: string,
  supabaseAdmin: SupabaseClient
): Promise<boolean> {
  if (actor.role === 'admin' || actor.role === 'manager') {
    const { data: clientRow } = await supabaseAdmin
      .from('clients')
      .select('id, admin_id')
      .eq('id', targetClientId)
      .maybeSingle();
    return Boolean(clientRow && clientRow.admin_id === actor.adminId);
  }

  if (actor.role === 'client') {
    if (actor.clientId && actor.clientId === targetClientId) return true;
    const { data: clientRow } = await supabaseAdmin
      .from('clients')
      .select('id, admin_id, phone, cpf_cnpj')
      .eq('id', targetClientId)
      .maybeSingle();
    if (!clientRow || clientRow.admin_id !== actor.adminId) return false;

    const actorPhone = onlyDigits(actor.phone || actor.email?.split('@')[0]);
    const clientPhone = onlyDigits(clientRow.phone);
    if (!actorPhone || !clientPhone) return false;

    const actorVars = getBrazilianPhoneVariations(actorPhone).all;
    const clientVars = getBrazilianPhoneVariations(clientPhone).all;
    return (
      actorVars.some((v) => clientVars.includes(v)) ||
      clientPhone.endsWith(actorPhone) ||
      actorPhone.endsWith(clientPhone)
    );
  }

  return false;
}

function formatAstraNumber(phone: string): string {
  const clean = onlyDigits(phone);
  if (!clean) return '';
  let with55 = clean;
  if (!with55.startsWith('55')) {
    with55 = with55.length <= 9 ? `5567${with55}` : `55${with55}`;
  }
  if (with55.length === 13 && with55.slice(4, 5) === '9') {
    return `55${with55.slice(2, 4)}${with55.slice(5)}`;
  }
  return with55;
}

function resolveWhatsAppProvider(settings: any): 'astracalls' | 'evolution' | 'meta' | 'manual' {
  if (!settings) return 'manual';
  const p = settings.provider;
  if (p === 'manual' || p === 'web') return 'manual';
  if (p === 'evolution') {
    return settings.evolutionApiKey && settings.evolutionInstanceName ? 'evolution' : 'manual';
  }
  if (p === 'meta') {
    return settings.metaToken ? 'meta' : 'manual';
  }
  if (p === 'astracalls') return 'astracalls';

  if (settings.useEvolutionApi === true && settings.evolutionApiKey && settings.evolutionInstanceName) {
    return 'evolution';
  }
  if (settings.useMetaApi === true && settings.metaToken) {
    return 'meta';
  }
  if (settings.useAstraCalls === true || settings.useAstracalls === true || settings.astracallsUrl) {
    return 'astracalls';
  }
  return 'manual';
}

function formatInvoiceWhatsappMessage(
  template: string,
  invoice: NfseInvoiceRecord,
  companyName: string
): string {
  const baseTemplate =
    template?.trim() ||
    getDefaultFiscalConfig().whatsappMessageTemplate;

  const firstName = (invoice.clientName || 'Cliente').trim().split(/\s+/)[0];
  const formattedValor = Number(invoice.valor || 0).toLocaleString('pt-BR', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

  return baseTemplate
    .replace(/\{nome\}/gi, firstName)
    .replace(/\{nome_completo\}/gi, invoice.clientName || 'Cliente')
    .replace(/\{numero\}/gi, invoice.numeroNfse || String(invoice.numeroDps))
    .replace(/\{competencia\}/gi, invoice.competencia || '')
    .replace(/\{valor\}/gi, formattedValor)
    .replace(/\{chave\}/gi, invoice.chaveAcesso || '')
    .replace(/\{empresa\}/gi, companyName || 'RS Piscinas');
}

async function dispatchPdfViaWhatsApp(params: {
  provider: 'astracalls' | 'evolution' | 'meta';
  waSettings: any;
  phone: string;
  message: string;
  pdfBuffer: Buffer;
  fileName: string;
}): Promise<void> {
  const { provider, waSettings, phone, message, pdfBuffer, fileName } = params;
  const pdfBase64 = pdfBuffer.toString('base64');
  const cleanDigits = onlyDigits(phone);
  const fullNumber = cleanDigits.startsWith('55') ? cleanDigits : `55${cleanDigits}`;

  if (provider === 'astracalls') {
    const astracallsUrl = String(waSettings.astracallsUrl || '')
      .trim()
      .replace(/\/$/, '');
    const apiKey = String(waSettings.astracallsApiKey || '').trim();
    const sessionId = String(waSettings.astracallsSessionId || '').trim();
    if (!astracallsUrl || !apiKey || !sessionId) {
      throw new Error('Configure a URL, chave API e sessão do AstraCalls nas Configurações antes de enviar PDFs pelo WhatsApp.');
    }
    const targetNumber = formatAstraNumber(phone);

    const endpoint = `${astracallsUrl}/api/sessions/${sessionId}/messages/document`;
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Api-Key': apiKey,
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        phone: targetNumber,
        number: targetNumber,
        to: targetNumber,
        document: `data:application/pdf;base64,${pdfBase64}`,
        base64: pdfBase64,
        mimetype: 'application/pdf',
        filename: fileName,
        fileName,
        caption: message,
      }),
    });

    if (!response.ok) {
      const txt = await response.text().catch(() => '');
      throw new Error(`AstraCalls rejeitou o envio do PDF (HTTP ${response.status}): ${txt.slice(0, 180)}`);
    }
    return;
  }

  if (provider === 'evolution') {
    const baseUrl = String(waSettings.evolutionApiUrl || '').trim().replace(/\/$/, '');
    const apiKey = String(waSettings.evolutionApiKey || '').trim();
    const instance = String(waSettings.evolutionInstanceName || '').trim();
    if (!baseUrl || !apiKey || !instance) {
      throw new Error('Configurações da Evolution API incompletas.');
    }

    const evoUrl = `${baseUrl}/message/sendMedia/${encodeURIComponent(instance)}`;
    const response = await fetch(evoUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: apiKey,
      },
      body: JSON.stringify({
        number: fullNumber,
        mediatype: 'document',
        mimetype: 'application/pdf',
        caption: message,
        media: pdfBase64,
        fileName,
      }),
    });

    if (!response.ok) {
      const txt = await response.text().catch(() => '');
      throw new Error(`Evolution API rejeitou o envio do PDF (HTTP ${response.status}): ${txt.slice(0, 180)}`);
    }
    return;
  }

  if (provider === 'meta') {
    const metaToken = String(waSettings.metaToken || '').trim();
    const phoneNumberId = String(waSettings.metaPhoneNumberId || '').trim();
    if (!metaToken || !phoneNumberId) {
      throw new Error('Configurações da API Oficial da Meta incompletas.');
    }

    // 1. Upload PDF to Meta Media API
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', 'application/pdf');
    form.append('file', new Blob([new Uint8Array(pdfBuffer)], { type: 'application/pdf' }), fileName);

    const uploadRes = await fetch(`https://graph.facebook.com/v20.0/${encodeURIComponent(phoneNumberId)}/media`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${metaToken}`,
      },
      body: form,
    });

    const uploadJson: any = await uploadRes.json().catch(() => ({}));
    if (!uploadRes.ok || !uploadJson?.id) {
      throw new Error(
        `Meta API falhou ao subir o PDF (HTTP ${uploadRes.status}): ${uploadJson?.error?.message || 'Erro desconhecido'}`
      );
    }

    // 2. Send document message
    const sendRes = await fetch(`https://graph.facebook.com/v20.0/${encodeURIComponent(phoneNumberId)}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${metaToken}`,
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: fullNumber,
        type: 'document',
        document: {
          id: uploadJson.id,
          caption: message,
          filename: fileName,
        },
      }),
    });

    if (!sendRes.ok) {
      const sendErr: any = await sendRes.json().catch(() => ({}));
      throw new Error(
        `Meta API falhou ao enviar o documento (HTTP ${sendRes.status}): ${sendErr?.error?.message || 'Erro desconhecido'}`
      );
    }
  }
}

export function registerNfseRoutes(app: Express, supabaseAdmin: SupabaseClient): void {
  // 1. GET Fiscal Config (never returns .pfx or password)
  app.get('/api/nfse/config', async (req: Request, res: Response) => {
    try {
      const actor = await authenticateRequest(req, supabaseAdmin);
      if (!actor) return res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });
      if (actor.role !== 'admin' && actor.role !== 'manager') {
        return res.status(403).json({ error: 'Apenas administradores ou gerentes podem acessar a configuração fiscal.' });
      }

      const config = await loadFiscalConfig(supabaseAdmin, actor.adminId);
      return res.json({ success: true, config });
    } catch (err: any) {
      console.error('[NFS-e GET /config] Erro:', err);
      return res.status(500).json({ error: err?.message || 'Erro ao carregar configurações fiscais.' });
    }
  });

  // 2. POST Fiscal Config (Admin only)
  app.post('/api/nfse/config', async (req: Request, res: Response) => {
    try {
      const actor = await authenticateRequest(req, supabaseAdmin);
      if (!actor) return res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });
      if (actor.role !== 'admin') {
        return res.status(403).json({ error: 'Apenas o administrador pode alterar configurações fiscais.' });
      }

      const current = await loadFiscalConfig(supabaseAdmin, actor.adminId);
      const body = req.body || {};

      const environment: NfseEnvironment =
        body.environment === 'producao' ? 'producao' : 'homologacao';

      const cnpj = onlyDigits(body.cnpj ?? current.cnpj).slice(0, 14);
      if (cnpj.length !== 14) {
        return res.status(400).json({ error: 'Informe um CNPJ válido com 14 dígitos.' });
      }

      const razaoSocial = String(body.razaoSocial ?? current.razaoSocial).trim().slice(0, 120);
      if (!razaoSocial) {
        return res.status(400).json({ error: 'Informe a Razão Social da sua empresa.' });
      }

      const codigoMunicipioIbge = onlyDigits(body.codigoMunicipioIbge ?? current.codigoMunicipioIbge).slice(0, 7);
      if (codigoMunicipioIbge.length !== 7) {
        return res.status(400).json({ error: 'Informe um Código IBGE de município válido com 7 dígitos.' });
      }

      const updated: NfseFiscalConfig = {
        ...current,
        environment,
        cnpj,
        razaoSocial,
        inscricaoMunicipal: onlyDigits(body.inscricaoMunicipal ?? current.inscricaoMunicipal).slice(0, 20),
        codigoMunicipioIbge,
        municipioNome: String(body.municipioNome ?? current.municipioNome).trim().slice(0, 80),
        cnae: String(body.cnae ?? current.cnae).trim().slice(0, 20),
        codigoTributacaoNacional: onlyDigits(body.codigoTributacaoNacional ?? current.codigoTributacaoNacional).slice(0, 6),
        nbs: String(body.nbs ?? current.nbs).trim().slice(0, 16),
        regimeTributario: 'simples_nacional',
        anexoSimples: String(body.anexoSimples ?? current.anexoSimples).trim().slice(0, 10),
        retencaoIss: Boolean(body.retencaoIss ?? false),
        aliquotaSimplesAprox: Math.max(0, Math.min(35, Number(body.aliquotaSimplesAprox ?? current.aliquotaSimplesAprox) || 0)),
        descricaoPadrao: String(body.descricaoPadrao ?? current.descricaoPadrao).trim().slice(0, 400),
        serieDpsHomologacao:
          onlyDigits(body.serieDpsHomologacao ?? current.serieDpsHomologacao).padStart(5, '0').slice(-5) || '00001',
        proximoNumeroDpsHomologacao: Math.max(
          1,
          parseInt(String(body.proximoNumeroDpsHomologacao ?? current.proximoNumeroDpsHomologacao), 10) || 1
        ),
        serieDpsProducao:
          onlyDigits(body.serieDpsProducao ?? current.serieDpsProducao).padStart(5, '0').slice(-5) || '00001',
        proximoNumeroDpsProducao: Math.max(
          1,
          parseInt(String(body.proximoNumeroDpsProducao ?? current.proximoNumeroDpsProducao), 10) || 1
        ),
        whatsappMessageTemplate:
          String(body.whatsappMessageTemplate ?? current.whatsappMessageTemplate).trim().slice(0, 1200) ||
          getDefaultFiscalConfig().whatsappMessageTemplate,
        ibsCbs: {
          enabled: Boolean(body.ibsCbs?.enabled ?? current.ibsCbs?.enabled ?? false),
          indFinal: body.ibsCbs?.indFinal === '0' ? '0' : '1',
          cIndOp:
            onlyDigits(body.ibsCbs?.cIndOp ?? current.ibsCbs?.cIndOp ?? '050101').slice(0, 6) || '050101',
          cst: onlyDigits(body.ibsCbs?.cst ?? current.ibsCbs?.cst ?? '000').slice(0, 3) || '000',
          cClassTrib:
            onlyDigits(body.ibsCbs?.cClassTrib ?? current.ibsCbs?.cClassTrib ?? '000001').slice(0, 6) || '000001',
        },
        certMeta: current.certMeta,
      };

      await saveFiscalConfig(supabaseAdmin, actor.adminId, updated);
      return res.json({ success: true, config: updated });
    } catch (err: any) {
      console.error('[NFS-e POST /config] Erro:', err);
      return res.status(500).json({ error: err?.message || 'Erro ao salvar configurações fiscais.' });
    }
  });

  // 2b. GET Authenticated CEP Lookup Proxy (ViaCEP + BrasilAPI fallback with IBGE cMun)
  app.get('/api/nfse/cep/:cep', async (req: Request, res: Response) => {
    try {
      const actor = await authenticateRequest(req, supabaseAdmin);
      if (!actor) return res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });
      if (actor.role === 'client') {
        return res.status(403).json({ error: 'Sem permissão para consultar CEP por esta rota.' });
      }

      const cepDigits = onlyDigits(req.params.cep);
      if (cepDigits.length !== 8) {
        return res.status(400).json({ error: 'Informe um CEP válido com 8 dígitos.' });
      }

      const result = await lookupBrazilianCep(cepDigits);
      return res.json({ success: true, data: result });
    } catch (err: any) {
      return res.status(404).json({
        success: false,
        error: err?.message || 'CEP não encontrado.',
      });
    }
  });

  // 2b-ii. GET Search CEP by Street Name (UF + Cidade + Logradouro)
  app.get('/api/nfse/cep-search', async (req: Request, res: Response) => {
    try {
      const actor = await authenticateRequest(req, supabaseAdmin);
      if (!actor) return res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });
      if (actor.role !== 'admin' && actor.role !== 'manager' && actor.role !== 'employee') {
        return res.status(403).json({ error: 'Sem permissão para consultar CEP.' });
      }

      const uf = String(req.query.uf || 'MS');
      const cidade = String(req.query.cidade || 'Campo Grande');
      const logradouro = String(req.query.logradouro || '');

      const results = await searchBrazilianCepByStreet(uf, cidade, logradouro);
      return res.json({ success: true, results });
    } catch (err: any) {
      return res.status(400).json({
        success: false,
        error: err?.message || 'Erro ao buscar CEP pelo nome da rua.',
      });
    }
  });

  // 2c. GET Structured Client Fiscal Profile (merges clients table + private structured address)
  // 2b. GET All Client Fiscal Profiles for Batch Pre-Validation (tenant-scoped)
  app.get('/api/nfse/client-profiles', async (req: Request, res: Response) => {
    try {
      const actor = await authenticateRequest(req, supabaseAdmin);
      if (!actor) return res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });
      if (actor.role !== 'admin' && actor.role !== 'manager' && actor.role !== 'employee') {
        return res.status(403).json({ error: 'Sem permissão para acessar perfis fiscais dos clientes.' });
      }

      const [{ data: clientsRows, error: clientsErr }, profilesMap] = await Promise.all([
        supabaseAdmin
          .from('clients')
          .select('id, cpf_cnpj, email, zip, city, state, address')
          .eq('admin_id', actor.adminId),
        loadClientFiscalProfilesMap(supabaseAdmin, actor.adminId),
      ]);

      if (clientsErr) {
        return res.status(500).json({ error: 'Erro ao listar clientes para validação fiscal.' });
      }

      const mergedProfiles: Record<string, ClientFiscalProfile> = {};
      for (const clientRow of clientsRows || []) {
        const cid = String(clientRow.id);
        const saved = profilesMap[cid];
        const mergedAddress: ClientFiscalAddress | null = saved?.address
          ? {
              ...saved.address,
              cep: saved.address.cep || onlyDigits(clientRow.zip).slice(0, 8),
              cidade: saved.address.cidade || String(clientRow.city || ''),
              uf: saved.address.uf || String(clientRow.state || ''),
            }
          : clientRow.zip || clientRow.city || clientRow.state
          ? {
              cep: onlyDigits(clientRow.zip).slice(0, 8),
              codigoMunicipioIbge: '',
              logradouro: '',
              numero: '',
              complemento: '',
              bairro: '',
              cidade: String(clientRow.city || ''),
              uf: String(clientRow.state || ''),
            }
          : null;

        mergedProfiles[cid] = {
          clientId: cid,
          cpfCnpj: clientRow.cpf_cnpj || saved?.cpfCnpj || '',
          email: clientRow.email || saved?.email || '',
          address: mergedAddress,
          updatedAt: saved?.updatedAt,
        };
      }

      return res.json({
        success: true,
        profiles: mergedProfiles,
      });
    } catch (err: any) {
      console.error('[NFS-e GET /client-profiles] Erro:', err);
      return res.status(500).json({ error: err?.message || 'Erro ao carregar perfis fiscais dos clientes.' });
    }
  });

  // 2c. GET Single Client Fiscal Profile
  app.get('/api/nfse/client-profile/:clientId', async (req: Request, res: Response) => {
    try {
      const actor = await authenticateRequest(req, supabaseAdmin);
      if (!actor) return res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });
      if (actor.role !== 'admin' && actor.role !== 'manager' && actor.role !== 'employee') {
        return res.status(403).json({ error: 'Sem permissão para acessar dados fiscais do cliente.' });
      }

      const { clientId } = req.params;
      const { data: clientRow } = await supabaseAdmin
        .from('clients')
        .select('id, admin_id, cpf_cnpj, email, zip, city, state, address')
        .eq('id', clientId)
        .maybeSingle();

      if (!clientRow || clientRow.admin_id !== actor.adminId) {
        return res.status(404).json({ error: 'Cliente não encontrado.' });
      }

      const profilesMap = await loadClientFiscalProfilesMap(supabaseAdmin, actor.adminId);
      const saved = profilesMap[clientId];

      const mergedAddress: ClientFiscalAddress | null = saved?.address
        ? {
            ...saved.address,
            cep: saved.address.cep || onlyDigits(clientRow.zip).slice(0, 8),
            cidade: saved.address.cidade || String(clientRow.city || ''),
            uf: saved.address.uf || String(clientRow.state || ''),
          }
        : clientRow.zip || clientRow.city || clientRow.state
        ? {
            cep: onlyDigits(clientRow.zip).slice(0, 8),
            codigoMunicipioIbge: '',
            logradouro: '',
            numero: '',
            complemento: '',
            bairro: '',
            cidade: String(clientRow.city || ''),
            uf: String(clientRow.state || ''),
          }
        : null;

      return res.json({
        success: true,
        profile: {
          clientId,
          cpfCnpj: clientRow.cpf_cnpj || saved?.cpfCnpj || '',
          email: clientRow.email || saved?.email || '',
          address: mergedAddress,
          updatedAt: saved?.updatedAt,
        } satisfies ClientFiscalProfile,
      });
    } catch (err: any) {
      console.error('[NFS-e GET /client-profile] Erro:', err);
      return res.status(500).json({ error: err?.message || 'Erro ao carregar perfil fiscal do cliente.' });
    }
  });

  // 2d. PUT Save Structured Client Fiscal Profile (syncs clients columns + private structured address)
  app.put('/api/nfse/client-profile/:clientId', async (req: Request, res: Response) => {
    try {
      const actor = await authenticateRequest(req, supabaseAdmin);
      if (!actor) return res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });
      if (actor.role !== 'admin' && actor.role !== 'manager' && actor.role !== 'employee') {
        return res.status(403).json({ error: 'Sem permissão para atualizar dados fiscais do cliente.' });
      }

      const { clientId } = req.params;
      const { data: clientRow } = await supabaseAdmin
        .from('clients')
        .select('id, admin_id')
        .eq('id', clientId)
        .maybeSingle();

      if (!clientRow || clientRow.admin_id !== actor.adminId) {
        return res.status(404).json({ error: 'Cliente não encontrado.' });
      }

      const body = req.body || {};
      const cleanAddress = sanitizeClientFiscalAddress(body.address);
      const cleanEmail = String(body.email || '').trim().slice(0, 80);
      const cleanCpfCnpj = String(body.cpfCnpj || '').trim().slice(0, 20);

      const profilesMap = await loadClientFiscalProfilesMap(supabaseAdmin, actor.adminId);
      const nextProfile: ClientFiscalProfile = {
        clientId,
        cpfCnpj: cleanCpfCnpj || profilesMap[clientId]?.cpfCnpj || '',
        email: cleanEmail,
        address: cleanAddress,
        updatedAt: new Date().toISOString(),
      };
      profilesMap[clientId] = nextProfile;
      await saveClientFiscalProfilesMap(supabaseAdmin, actor.adminId, profilesMap);

      // Sync existing Supabase columns cleanly without requiring schema migrations
      const supabaseUpdate: Record<string, any> = {};
      if (body.cpfCnpj !== undefined) supabaseUpdate.cpf_cnpj = cleanCpfCnpj;
      if (body.email !== undefined) supabaseUpdate.email = cleanEmail || null;
      if (cleanAddress) {
        if (cleanAddress.cep) supabaseUpdate.zip = cleanAddress.cep;
        if (cleanAddress.cidade) supabaseUpdate.city = cleanAddress.cidade;
        if (cleanAddress.uf) supabaseUpdate.state = cleanAddress.uf;
        if (body.syncFormattedAddress !== false) {
          const summary = formatStructuredAddressSummary(cleanAddress);
          if (summary) supabaseUpdate.address = summary;
        }
      }
      if (Object.keys(supabaseUpdate).length > 0) {
        await supabaseAdmin
          .from('clients')
          .update(supabaseUpdate)
          .eq('id', clientId)
          .eq('admin_id', actor.adminId);
      }

      // Sync new structured columns on public.clients if SQL migration has been applied
      if (cleanAddress) {
        try {
          const { error: extErr } = await supabaseAdmin
            .from('clients')
            .update({
              ibge_code: cleanAddress.codigoMunicipioIbge || null,
              street: cleanAddress.logradouro || null,
              street_number: cleanAddress.numero || null,
              complement: cleanAddress.complemento || null,
              neighborhood: cleanAddress.bairro || null,
            })
            .eq('id', clientId)
            .eq('admin_id', actor.adminId);
          if (extErr && !isMissingDbRelationOrColumnError(extErr)) {
            console.warn('[NFS-e PUT /client-profile] Aviso ao sincronizar colunas extras em clients:', extErr.message);
          }
        } catch {}
      }

      return res.json({ success: true, profile: nextProfile });
    } catch (err: any) {
      console.error('[NFS-e PUT /client-profile] Erro:', err);
      return res.status(500).json({ error: err?.message || 'Erro ao salvar perfil fiscal do cliente.' });
    }
  });

  // 2e. GET Client Pool Treatment Preferences (e.g. chlorineFree)
  app.get('/api/clients/pool-preferences', async (req: Request, res: Response) => {
    try {
      const actor = await authenticateRequest(req, supabaseAdmin);
      if (!actor) return res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });

      const map = await loadPoolPreferencesMap(supabaseAdmin, actor.adminId);
      const requestedClientId = typeof req.query.clientId === 'string' ? req.query.clientId.trim() : '';

      if (actor.role === 'client') {
        const targetId = requestedClientId || actor.clientId || '';
        if (!targetId) {
          return res.json({ success: true, preferences: {} });
        }
        const allowed = await verifyClientOwnership(actor, targetId, supabaseAdmin);
        if (!allowed) {
          return res.status(403).json({ error: 'Sem permissão para acessar preferências deste cliente.' });
        }
        return res.json({
          success: true,
          preferences: map[targetId] ? { [targetId]: map[targetId] } : {},
        });
      }

      if (requestedClientId) {
        return res.json({
          success: true,
          preferences: map[requestedClientId] ? { [requestedClientId]: map[requestedClientId] } : {},
        });
      }

      return res.json({ success: true, preferences: map });
    } catch (err: any) {
      console.error('[PoolPrefs GET] Erro:', err);
      return res.status(500).json({ error: err?.message || 'Erro ao carregar preferências da piscina.' });
    }
  });

  // 2f. PUT Save Client Pool Treatment Preference (Admin/Manager/Employee scoped to company)
  app.put('/api/clients/pool-preferences/:clientId', async (req: Request, res: Response) => {
    try {
      const actor = await authenticateRequest(req, supabaseAdmin);
      if (!actor) return res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });
      if (actor.role !== 'admin' && actor.role !== 'manager' && actor.role !== 'employee') {
        return res.status(403).json({ error: 'Sem permissão para alterar preferências da piscina.' });
      }

      const { clientId } = req.params;
      const { data: clientRow } = await supabaseAdmin
        .from('clients')
        .select('id, admin_id')
        .eq('id', clientId)
        .maybeSingle();

      if (!clientRow || clientRow.admin_id !== actor.adminId) {
        return res.status(404).json({ error: 'Cliente não encontrado.' });
      }

      const chlorineFree = Boolean(req.body?.chlorineFree);
      const map = await loadPoolPreferencesMap(supabaseAdmin, actor.adminId);
      const updated: ClientPoolPreference = {
        chlorineFree,
        updatedAt: new Date().toISOString(),
      };
      map[clientId] = updated;
      await savePoolPreferencesMap(supabaseAdmin, actor.adminId, map);

      // Espelha também na coluna clients.chlorine_free se a migração SQL já foi aplicada
      try {
        const { error: colErr } = await supabaseAdmin
          .from('clients')
          .update({ chlorine_free: chlorineFree })
          .eq('id', clientId)
          .eq('admin_id', actor.adminId);
        if (colErr && !isMissingDbRelationOrColumnError(colErr)) {
          console.warn('[PoolPrefs PUT] Aviso ao atualizar clients.chlorine_free:', colErr.message);
        }
      } catch {}

      return res.json({ success: true, preference: updated });
    } catch (err: any) {
      console.error('[PoolPrefs PUT] Erro:', err);
      return res.status(500).json({ error: err?.message || 'Erro ao salvar preferências da piscina.' });
    }
  });

  // 3. POST Upload & Validate Digital Certificate A1 (.pfx) (Admin only)
  app.post('/api/nfse/certificate', async (req: Request, res: Response) => {
    try {
      const actor = await authenticateRequest(req, supabaseAdmin);
      if (!actor) return res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });
      if (actor.role !== 'admin') {
        return res.status(403).json({ error: 'Apenas o administrador pode cadastrar o Certificado Digital A1.' });
      }

      const { pfxBase64, password } = req.body || {};
      if (!pfxBase64 || typeof pfxBase64 !== 'string') {
        return res.status(400).json({ error: 'Selecione um arquivo de certificado digital .pfx ou .p12.' });
      }
      if (!password || typeof password !== 'string') {
        return res.status(400).json({ error: 'Informe a senha do Certificado Digital A1.' });
      }

      const extracted = extractCertificateBundle(pfxBase64, password);

      await saveEncryptedCertVault(supabaseAdmin, actor.adminId, pfxBase64, password);

      const currentConfig = await loadFiscalConfig(supabaseAdmin, actor.adminId);
      const updatedConfig: NfseFiscalConfig = {
        ...currentConfig,
        cnpj: extracted.meta.cnpj || currentConfig.cnpj,
        certMeta: extracted.meta,
      };
      await saveFiscalConfig(supabaseAdmin, actor.adminId, updatedConfig);

      return res.json({
        success: true,
        certMeta: extracted.meta,
        config: updatedConfig,
      });
    } catch (err: any) {
      console.error('[NFS-e POST /certificate] Erro:', err?.message || err);
      return res.status(400).json({ error: err?.message || 'Falha ao validar Certificado Digital A1.' });
    }
  });

  // Serialização por empresa para evitar concorrência no mesmo número de DPS (E0014)
  const adminEmitLocks = new Map<string, Promise<void>>();
  const withAdminEmitLock = async <T,>(adminId: string, task: () => Promise<T>): Promise<T> => {
    const previous = adminEmitLocks.get(adminId) || Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const nextChain = previous.then(() => gate);
    adminEmitLocks.set(adminId, nextChain);
    await previous;
    try {
      return await task();
    } finally {
      release();
      if (adminEmitLocks.get(adminId) === nextChain) {
        adminEmitLocks.delete(adminId);
      }
    }
  };

  const normalizeDpsSerieKey = (serie: string | number | undefined): string => {
    const cleaned = String(serie ?? '').trim().replace(/^0+/, '');
    return cleaned || '0';
  };

  const computeMinNextDpsFromLedger = (
    ledger: NfseInvoiceRecord[],
    env: NfseEnvironment,
    serieDps: string
  ): number => {
    const targetSerie = normalizeDpsSerieKey(serieDps);
    let maxUsed = 0;
    for (const inv of ledger) {
      if (!inv || inv.environment !== env) continue;
      if (inv.status === 'erro') continue;
      if (normalizeDpsSerieKey(inv.serieDps) !== targetSerie) continue;
      const num = Number(inv.numeroDps || 0);
      if (Number.isFinite(num) && num > maxUsed) {
        maxUsed = Math.floor(num);
      }
    }
    return maxUsed > 0 ? maxUsed + 1 : 1;
  };

  // 4. POST Emit NFS-e directly via Government SEFIN Nacional API
  app.post('/api/nfse/emit', async (req: Request, res: Response) => {
    try {
      const actor = await authenticateRequest(req, supabaseAdmin);
      if (!actor) return res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });
      if (actor.role !== 'admin' && actor.role !== 'manager') {
        return res.status(403).json({ error: 'Sem permissão para emitir notas fiscais.' });
      }
      return await withAdminEmitLock(actor.adminId, async () => {

      const {
        clientId,
        paymentId,
        amount,
        refMonth,
        refYear,
        description,
        clientDocumentOverride,
        clientEmailOverride,
        clientAddressOverride,
        isTestEmission,
      } = req.body || {};

      const numericAmount = Number(amount);
      if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
        return res.status(400).json({ error: 'Valor da nota fiscal deve ser maior que zero.' });
      }

      const config = await loadFiscalConfig(supabaseAdmin, actor.adminId);
      if (!config.certMeta?.configured) {
        return res.status(400).json({
          error: 'Certificado Digital A1 ainda não configurado. Acesse Configurações > Emissão de NFS-e Nacional para enviar seu arquivo .pfx.',
        });
      }

      const vault = await loadDecryptedCertVault(supabaseAdmin, actor.adminId);
      if (!vault) {
        return res.status(400).json({
          error: 'Cofre do Certificado Digital A1 não encontrado. Reenvie o arquivo .pfx nas Configurações.',
        });
      }

      const certBundle = extractCertificateBundle(vault.pfxBase64, vault.password);

      let targetClient: any = null;
      let targetFiscalAddress: ClientFiscalAddress | null = null;
      if (!isTestEmission) {
        if (!clientId) {
          return res.status(400).json({ error: 'Cliente não informado para emissão da NFS-e.' });
        }
        const { data: clientRow } = await supabaseAdmin
          .from('clients')
          .select('id, admin_id, name, phone, email, cpf_cnpj, zip, city, state, address')
          .eq('id', clientId)
          .maybeSingle();

        if (!clientRow || clientRow.admin_id !== actor.adminId) {
          return res.status(404).json({ error: 'Cliente não encontrado ou não pertence à sua empresa.' });
        }
        targetClient = clientRow;

        const profilesMap = await loadClientFiscalProfilesMap(supabaseAdmin, actor.adminId);
        const existingProfile = profilesMap[clientRow.id];
        targetFiscalAddress = existingProfile?.address || null;

        const overrideAddress = sanitizeClientFiscalAddress(clientAddressOverride);
        const cleanDocOverride = onlyDigits(clientDocumentOverride);
        const cleanEmailOverride = typeof clientEmailOverride === 'string' ? clientEmailOverride.trim().slice(0, 80) : '';

        const clientDbUpdate: Record<string, any> = {};
        let profileChanged = false;

        // If user entered/corrected CPF/CNPJ in the prompt modal, persist it cleanly on client record
        if (cleanDocOverride.length === 11 || cleanDocOverride.length === 14) {
          targetClient.cpf_cnpj = clientDocumentOverride.trim();
          clientDbUpdate.cpf_cnpj = clientDocumentOverride.trim();
          profileChanged = true;
        }

        if (cleanEmailOverride && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmailOverride)) {
          targetClient.email = cleanEmailOverride;
          clientDbUpdate.email = cleanEmailOverride;
          profileChanged = true;
        }

        if (overrideAddress) {
          targetFiscalAddress = overrideAddress;
          profileChanged = true;
          if (overrideAddress.cep) clientDbUpdate.zip = overrideAddress.cep;
          if (overrideAddress.cidade) clientDbUpdate.city = overrideAddress.cidade;
          if (overrideAddress.uf) clientDbUpdate.state = overrideAddress.uf;
          const formattedLine = formatStructuredAddressSummary(overrideAddress);
          if (formattedLine && !clientRow.address) {
            clientDbUpdate.address = formattedLine;
          }
        }

        if (Object.keys(clientDbUpdate).length > 0) {
          await supabaseAdmin
            .from('clients')
            .update(clientDbUpdate)
            .eq('id', clientRow.id)
            .eq('admin_id', actor.adminId);
        }

        if (profileChanged) {
          profilesMap[clientRow.id] = {
            clientId: clientRow.id,
            cpfCnpj: targetClient.cpf_cnpj || existingProfile?.cpfCnpj || '',
            email: targetClient.email || existingProfile?.email || '',
            address: targetFiscalAddress,
            updatedAt: new Date().toISOString(),
          };
          await saveClientFiscalProfilesMap(supabaseAdmin, actor.adminId, profilesMap);
        }
      } else {
        if (config.environment !== 'homologacao') {
          return res.status(400).json({
            error: 'A emissão de teste só é permitida quando o ambiente está em Homologação (Produção Restrita).',
          });
        }
        targetFiscalAddress = sanitizeClientFiscalAddress(clientAddressOverride);
        targetClient = {
          id: 'teste_homologacao',
          name: 'Cliente Teste Homologacao RS Piscinas',
          cpf_cnpj: onlyDigits(clientDocumentOverride) || '',
          phone: '',
          email: typeof clientEmailOverride === 'string' ? clientEmailOverride.trim() : '',
        };
      }

      const env = config.environment;
      const serieDps = env === 'producao' ? config.serieDpsProducao : config.serieDpsHomologacao;
      const configuredNextDps =
        env === 'producao' ? config.proximoNumeroDpsProducao : config.proximoNumeroDpsHomologacao;

      // Sincroniza piso mínimo de DPS com notas já autorizadas/importadas da mesma série para evitar E0014
      const preEmitLedger = await loadInvoiceLedger(supabaseAdmin, actor.adminId);
      const ledgerMinNextDps = computeMinNextDpsFromLedger(preEmitLedger, env, serieDps);
      let numeroDps = Math.max(1, configuredNextDps || 1, ledgerMinNextDps);

      const persistNextDpsCounter = async (nextVal: number) => {
        const safeNext = Math.max(1, Math.floor(nextVal));
        if (env === 'producao') {
          if (config.proximoNumeroDpsProducao !== safeNext) {
            config.proximoNumeroDpsProducao = safeNext;
            await saveFiscalConfig(supabaseAdmin, actor.adminId, config);
          }
        } else {
          if (config.proximoNumeroDpsHomologacao !== safeNext) {
            config.proximoNumeroDpsHomologacao = safeNext;
            await saveFiscalConfig(supabaseAdmin, actor.adminId, config);
          }
        }
      };

      if (numeroDps > (configuredNextDps || 1)) {
        console.info(
          `[NFS-e POST /emit] Contador DPS ajustado automaticamente de ${configuredNextDps} para ${numeroDps} (série ${serieDps}) com base nas notas já existentes.`
        );
        await persistNextDpsCounter(numeroDps);
      }

      const todayIso = formatCampoGrandeDateToday();
      const monthNum = parseInt(String(refMonth || ''), 10) || parseInt(todayIso.slice(5, 7), 10);
      const yearNum = parseInt(String(refYear || ''), 10) || parseInt(todayIso.slice(0, 4), 10);
      const competencia = `${String(monthNum).padStart(2, '0')}/${yearNum}`;

      const descricaoServico =
        String(description || '').trim() ||
        `${config.descricaoPadrao} - Competência ${competencia}`;

      const sefinHost = ALLOWED_NFSE_HOSTS[env].sefin;

      let activeNt009Layout = true;
      let omitTomadorAddressForEmission = false;

      const transmitDps = async (
        candidateNumeroDps: number,
        useNt009Layout: boolean,
        omitTomadorAddress = false
      ) => {
        const dpsParams: BuildDpsParams = {
          config,
          numeroDps: candidateNumeroDps,
          serieDps,
          valor: numericAmount,
          dataCompetencia: todayIso,
          descricaoServico,
          useNt009Layout,
          tomador: {
            nome: targetClient.name,
            documento: targetClient.cpf_cnpj,
            telefone: targetClient.phone,
            email: targetClient.email,
            endereco: omitTomadorAddress ? null : targetFiscalAddress,
          },
        };
        const { signedXml } = buildSignedDpsXml(dpsParams, certBundle);
        const dpsXmlGZipB64 = zlib.gzipSync(Buffer.from(signedXml, 'utf-8')).toString('base64');
        return mtlsGovernmentRequest({
          hostname: sefinHost,
          path: '/SefinNacional/nfse',
          method: 'POST',
          certPem: certBundle.certPem,
          privateKeyPem: certBundle.privateKeyPem,
          chainPems: certBundle.chainPems,
          body: JSON.stringify({ dpsXmlGZipB64 }),
          accept: 'application/json',
        });
      };

      // Passos de auto-recuperação para [E0014]/[E0015] (DPS já utilizada anteriormente no Portal Nacional ou outro emissor)
      const E0014_STEP_PROGRESSION = [1, 1, 1, 1, 1, 5, 10, 25, 50, 100, 250, 500];
      let sefinRes = await transmitDps(numeroDps, activeNt009Layout, omitTomadorAddressForEmission);
      let responseText = sefinRes.body.toString('utf-8');

      for (let retryIdx = 0; retryIdx <= E0014_STEP_PROGRESSION.length; retryIdx++) {
        // Automatic compatibility fallback if environment has not yet switched to NT 009 schema
        if (
          sefinRes.statusCode >= 400 &&
          activeNt009Layout &&
          /E1235/i.test(responseText) &&
          /invalid child element\s+'(finNFSe|indDest)'/i.test(responseText)
        ) {
          activeNt009Layout = false;
          sefinRes = await transmitDps(numeroDps, activeNt009Layout, omitTomadorAddressForEmission);
          responseText = sefinRes.body.toString('utf-8');
        }

        // Automatic fallback for E0244 / E0245 / E0246:
        // Quando o município registrado no CPF/CNPJ na Receita Federal diverge do endereço onde está a piscina,
        // a SEFIN Nacional rejeita se <toma><end> for enviado, mas autoriza normalmente omitindo <toma><end> (bloco opcional no XSD).
        if (
          sefinRes.statusCode >= 400 &&
          !omitTomadorAddressForEmission &&
          targetFiscalAddress &&
          /\bE024[456]\b|c[oó]digo do munic[ií]pio informado na DPS para o endere[çc]o do tomador/i.test(responseText)
        ) {
          console.info(
            `[NFS-e POST /emit] Rejeição E0244/E0245/E0246 (município do tomador divergente na RFB) para ${targetClient.name}. Reenviando automaticamente sem o bloco opcional <toma><end>.`
          );
          omitTomadorAddressForEmission = true;
          sefinRes = await transmitDps(numeroDps, activeNt009Layout, omitTomadorAddressForEmission);
          responseText = sefinRes.body.toString('utf-8');
        }

        const isDuplicateDps =
          sefinRes.statusCode >= 400 &&
          /duplicid|j[aá] existe|\bE0014\b|\bE0015\b/i.test(responseText);

        if (!isDuplicateDps) {
          break;
        }

        const step = E0014_STEP_PROGRESSION[retryIdx];
        const nextCandidate = numeroDps + (step || 1);
        await persistNextDpsCounter(nextCandidate);

        if (retryIdx >= E0014_STEP_PROGRESSION.length) {
          break;
        }

        console.info(
          `[NFS-e POST /emit] Rejeição E0014/E0015 na DPS ${numeroDps} (série ${serieDps}). Avançando automaticamente para DPS ${nextCandidate} (tentativa ${retryIdx + 1}/${E0014_STEP_PROGRESSION.length}).`
        );
        numeroDps = nextCandidate;
        sefinRes = await transmitDps(numeroDps, activeNt009Layout, omitTomadorAddressForEmission);
        responseText = sefinRes.body.toString('utf-8');
      }

      // Advance DPS counter whenever government accepted the DPS number
      if (sefinRes.statusCode >= 200 && sefinRes.statusCode < 300) {
        await persistNextDpsCounter(numeroDps + 1);
      }

      if (sefinRes.statusCode < 200 || sefinRes.statusCode >= 300) {
        const readableErr = parseSefinError(responseText, sefinRes.statusCode);
        // Registra tentativa rejeitada no histórico para controle na tela de Notas Fiscais
        if (!isTestEmission && targetClient?.id) {
          try {
            const rejectedId = `nfse_err_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
            const rejectedRecord: NfseInvoiceRecord = {
              id: rejectedId,
              adminId: actor.adminId,
              clientId: targetClient.id,
              clientName: targetClient.name || 'Cliente',
              clientDocument: targetClient.cpf_cnpj || undefined,
              clientAddressSummary: formatStructuredAddressSummary(targetFiscalAddress) || null,
              paymentId: paymentId || null,
              environment: env,
              numeroNfse: `DPS-${numeroDps}`,
              serieDps,
              numeroDps,
              chaveAcesso: '',
              competencia,
              dataCompetencia: todayIso,
              valor: numericAmount,
              descricaoServico,
              status: 'erro',
              errorMessage: readableErr.slice(0, 600),
              hasPdf: false,
              pdfFileName: '',
              pdfStoragePath: null,
              xmlStoragePath: null,
              issuedAt: new Date().toISOString(),
              lastSentWhatsappAt: null,
              origin: 'system',
            };
            const ledger = await loadInvoiceLedger(supabaseAdmin, actor.adminId);
            // Substitui rejeição anterior do mesmo cliente/competência para não acumular erros repetidos
            const supersededIds: string[] = [];
            const dedupedLedger = ledger.filter((inv) => {
              if (
                inv.status === 'erro' &&
                inv.id.startsWith('nfse_err_') &&
                inv.clientId === targetClient.id &&
                inv.competencia === competencia &&
                inv.environment === env
              ) {
                supersededIds.push(inv.id);
                return false;
              }
              return true;
            });
            if (supersededIds.length > 0) {
              await deleteInvoiceRowsFromDb(supabaseAdmin, actor.adminId, supersededIds);
            }
            dedupedLedger.unshift(rejectedRecord);
            await saveInvoiceLedger(supabaseAdmin, actor.adminId, dedupedLedger);
          } catch (saveErr: any) {
            console.warn('[NFS-e POST /emit] Não foi possível registrar nota rejeitada:', saveErr?.message || saveErr);
          }
        }
        return res.status(422).json({
          success: false,
          error: readableErr,
          environment: env,
          numeroDps,
        });
      }

      let sefinJson: any = {};
      try {
        sefinJson = JSON.parse(responseText);
      } catch {
        return res.status(502).json({
          success: false,
          error: 'Resposta inesperada do Portal Nacional da NFS-e.',
        });
      }

      const chaveAcesso = String(sefinJson.chaveAcesso || sefinJson.ChaveAcesso || '').trim();
      const nfseXmlGZipB64 = String(sefinJson.nfseXmlGZipB64 || sefinJson.NfseXmlGZipB64 || '').trim();

      let authorizedXml = '';
      let numeroNfse = String(numeroDps);
      if (nfseXmlGZipB64) {
        try {
          authorizedXml = zlib.gunzipSync(Buffer.from(nfseXmlGZipB64, 'base64')).toString('utf-8');
          const extractedNum = extractTagFromXml(authorizedXml, 'nNFSe');
          if (extractedNum) numeroNfse = extractedNum;
        } catch {}
      }

      const invoiceId = `nfse_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      const safeAdmin = sanitizeIdSegment(actor.adminId);
      const safeClient = sanitizeIdSegment(targetClient.id);
      const safeClientSlug = String(targetClient.name || 'cliente')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-zA-Z0-9]+/g, '_')
        .replace(/^_|_$/g, '')
        .slice(0, 32);
      const pdfFileName = `NFSe_${numeroNfse}_${safeClientSlug || 'cliente'}.pdf`;

      let xmlStoragePath: string | null = null;
      if (authorizedXml) {
        xmlStoragePath = `records/${safeAdmin}/${invoiceId}.xml`;
        await savePrivateBuffer(
          supabaseAdmin,
          xmlStoragePath,
          Buffer.from(authorizedXml, 'utf-8'),
          'application/xml'
        );
      }

      const newRecord: NfseInvoiceRecord = {
        id: invoiceId,
        adminId: actor.adminId,
        clientId: targetClient.id,
        clientName: targetClient.name || 'Cliente',
        clientDocument: targetClient.cpf_cnpj || undefined,
        clientAddressSummary: formatStructuredAddressSummary(targetFiscalAddress) || null,
        paymentId: paymentId || null,
        environment: env,
        numeroNfse,
        serieDps,
        numeroDps,
        chaveAcesso,
        competencia,
        dataCompetencia: todayIso,
        valor: numericAmount,
        descricaoServico,
        status: 'autorizada',
        errorMessage: null,
        hasPdf: false,
        pdfFileName,
        pdfStoragePath: null,
        xmlStoragePath,
        issuedAt: new Date().toISOString(),
        lastSentWhatsappAt: null,
      };

      // Fetch official DANFSe from government ADN or generate clean A4 DANFSe from authorized XML
      await resolveOrBuildInvoicePdf({
        supabaseAdmin,
        adminId: actor.adminId,
        record: newRecord,
        certBundle,
        authorizedXml,
        config,
      });

      const ledger = await loadInvoiceLedger(supabaseAdmin, actor.adminId);
      // Remove automaticamente rejeições anteriores resolvidas deste mesmo cliente e competência
      const resolvedErrIds: string[] = [];
      const cleanedLedger = ledger.filter((inv) => {
        if (
          inv.status === 'erro' &&
          inv.id.startsWith('nfse_err_') &&
          inv.clientId === targetClient.id &&
          inv.competencia === competencia &&
          inv.environment === env
        ) {
          resolvedErrIds.push(inv.id);
          return false;
        }
        return true;
      });
      if (resolvedErrIds.length > 0) {
        await deleteInvoiceRowsFromDb(supabaseAdmin, actor.adminId, resolvedErrIds);
      }
      cleanedLedger.unshift(newRecord);
      await saveInvoiceLedger(supabaseAdmin, actor.adminId, cleanedLedger);

      return res.json({
        success: true,
        invoice: newRecord,
      });
      }); // fim withAdminEmitLock
    } catch (err: any) {
      console.error('[NFS-e POST /emit] Erro:', err);
      return res.status(500).json({
        success: false,
        error: err?.message || 'Erro interno ao emitir NFS-e.',
      });
    }
  });

  // 5. GET Issued Invoices (Admin/Manager sees company invoices; Client sees only their own)
  app.get('/api/nfse/invoices', async (req: Request, res: Response) => {
    try {
      const actor = await authenticateRequest(req, supabaseAdmin);
      if (!actor) return res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });

      const requestedClientId = String(req.query.clientId || '').trim();
      const rawLedger = await loadInvoiceLedger(supabaseAdmin, actor.adminId);
      const ledger = await pruneResolvedRejectedInvoices(supabaseAdmin, actor.adminId, rawLedger);

      if (actor.role === 'client') {
        const targetClientId = requestedClientId || actor.clientId || '';
        if (!targetClientId) {
          return res.json({ success: true, invoices: [] });
        }
        const allowed = await verifyClientOwnership(actor, targetClientId, supabaseAdmin);
        if (!allowed) {
          return res.status(403).json({ error: 'Sem permissão para visualizar notas deste cadastro.' });
        }
        const clientInvoices = ledger.filter(
          (inv) => inv.clientId === targetClientId && inv.status === 'autorizada'
        );
        return res.json({ success: true, invoices: clientInvoices });
      }

      if (actor.role !== 'admin' && actor.role !== 'manager') {
        return res.status(403).json({ error: 'Acesso não permitido.' });
      }

      const filtered = requestedClientId
        ? ledger.filter((inv) => inv.clientId === requestedClientId)
        : ledger;

      return res.json({ success: true, invoices: filtered });
    } catch (err: any) {
      console.error('[NFS-e GET /invoices] Erro:', err);
      return res.status(500).json({ error: err?.message || 'Erro ao listar notas fiscais.' });
    }
  });

  // 5b. DELETE Dismiss Rejected Emission Attempt (never deletes authorized fiscal invoices)
  app.delete('/api/nfse/invoices/:invoiceId', async (req: Request, res: Response) => {
    try {
      const actor = await authenticateRequest(req, supabaseAdmin);
      if (!actor) return res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });
      if (actor.role !== 'admin' && actor.role !== 'manager') {
        return res.status(403).json({ error: 'Sem permissão para descartar tentativas rejeitadas.' });
      }

      const targetId = String(req.params.invoiceId || '').trim();
      if (!targetId.startsWith('nfse_err_')) {
        return res.status(400).json({
          error: 'Apenas registros de tentativas rejeitadas podem ser descartados. Notas autorizadas não podem ser excluídas.',
        });
      }

      const ledger = await loadInvoiceLedger(supabaseAdmin, actor.adminId);
      const exists = ledger.some((inv) => inv.id === targetId && inv.status === 'erro');
      if (!exists) {
        return res.status(404).json({ error: 'Registro rejeitado não encontrado.' });
      }

      const nextLedger = ledger.filter((inv) => inv.id !== targetId);
      await deleteInvoiceRowsFromDb(supabaseAdmin, actor.adminId, [targetId]);
      await saveInvoiceLedger(supabaseAdmin, actor.adminId, nextLedger);

      return res.json({ success: true });
    } catch (err: any) {
      console.error('[NFS-e DELETE /invoices/:invoiceId] Erro:', err);
      return res.status(500).json({ error: err?.message || 'Erro ao descartar registro rejeitado.' });
    }
  });

  // 6. GET Official DANFSe PDF (authenticated streaming with automatic government re-fetch if needed)
  app.get('/api/nfse/invoices/:invoiceId/pdf', async (req: Request, res: Response) => {
    try {
      const actor = await authenticateRequest(req, supabaseAdmin);
      if (!actor) return res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });

      const { invoiceId } = req.params;
      const ledger = await loadInvoiceLedger(supabaseAdmin, actor.adminId);
      const record = ledger.find((inv) => inv.id === invoiceId);
      if (!record) {
        return res.status(404).json({ error: 'Nota fiscal não encontrada.' });
      }

      if (actor.role === 'client') {
        const allowed = await verifyClientOwnership(actor, record.clientId, supabaseAdmin);
        if (!allowed) {
          return res.status(403).json({ error: 'Sem permissão para baixar esta nota fiscal.' });
        }
      } else if (actor.role !== 'admin' && actor.role !== 'manager') {
        return res.status(403).json({ error: 'Sem permissão para baixar esta nota fiscal.' });
      }

      const pdfBuffer = await resolveOrBuildInvoicePdf({
        supabaseAdmin,
        adminId: actor.adminId,
        record,
        ledger,
      });

      if (!pdfBuffer) {
        return res.status(404).json({
          error: 'Não foi possível gerar ou obter o PDF (DANFSe) desta nota fiscal.',
        });
      }

      const isAttachment = req.query.download === '1' || req.query.download === 'true';
      const safeFileName = (record.pdfFileName || `NFSe_${record.numeroNfse}.pdf`).replace(/[^a-zA-Z0-9._-]/g, '_');
      res.status(200);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Length', String(pdfBuffer.length));
      res.setHeader('Content-Disposition', `${isAttachment ? 'attachment' : 'inline'}; filename="${safeFileName}"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-cache');
      return res.end(pdfBuffer);
    } catch (err: any) {
      console.error('[NFS-e GET /pdf] Erro:', err);
      return res.status(500).json({ error: err?.message || 'Erro ao carregar PDF da NFS-e.' });
    }
  });

  // 6b. POST Create Short-Lived Signed PDF Ticket (enables native Android/iOS browser & DownloadManager access)
  app.post('/api/nfse/invoices/:invoiceId/pdf-ticket', async (req: Request, res: Response) => {
    try {
      const actor = await authenticateRequest(req, supabaseAdmin);
      if (!actor) return res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });

      const { invoiceId } = req.params;
      const ledger = await loadInvoiceLedger(supabaseAdmin, actor.adminId);
      const record = ledger.find((inv) => inv.id === invoiceId);
      if (!record) {
        return res.status(404).json({ error: 'Nota fiscal não encontrada.' });
      }

      if (actor.role === 'client') {
        const allowed = await verifyClientOwnership(actor, record.clientId, supabaseAdmin);
        if (!allowed) {
          return res.status(403).json({ error: 'Sem permissão para acessar esta nota fiscal.' });
        }
      } else if (actor.role !== 'admin' && actor.role !== 'manager') {
        return res.status(403).json({ error: 'Sem permissão para acessar esta nota fiscal.' });
      }

      const download = Boolean(req.body?.download);
      const safeFileName = (record.pdfFileName || `NFSe_${record.numeroNfse}.pdf`).replace(/[^a-zA-Z0-9._-]/g, '_');
      const ticket = createSignedPdfTicket({
        adminId: actor.adminId,
        invoiceId: record.id,
        download,
        exp: Date.now() + 5 * 60 * 1000, // 5 minutos
      });

      const relativePath = `/api/nfse/pdf-ticket/${encodeURIComponent(ticket)}/${encodeURIComponent(safeFileName)}`;
      return res.json({
        success: true,
        ticket,
        fileName: safeFileName,
        relativePath,
      });
    } catch (err: any) {
      console.error('[NFS-e POST /pdf-ticket] Erro:', err);
      return res.status(500).json({ error: err?.message || 'Erro ao gerar link seguro do PDF.' });
    }
  });

  // 6c. GET Stream PDF via Short-Lived Signed Ticket (no Bearer header required; HMAC + TTL enforced)
  app.get('/api/nfse/pdf-ticket/:ticket/:fileName?', async (req: Request, res: Response) => {
    try {
      const payload = verifySignedPdfTicket(req.params.ticket);
      if (!payload) {
        res.status(403).setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.end(
          '<!doctype html><html lang="pt-BR"><body style="font-family:sans-serif;padding:24px;text-align:center;"><h3>Link temporário expirado</h3><p>Volte ao aplicativo RS Piscinas e toque novamente em Visualizar ou Baixar PDF.</p></body></html>'
        );
      }

      const ledger = await loadInvoiceLedger(supabaseAdmin, payload.adminId);
      const record = ledger.find((inv) => inv.id === payload.invoiceId);
      if (!record) {
        return res.status(404).send('Nota fiscal não encontrada.');
      }

      const pdfBuffer = await resolveOrBuildInvoicePdf({
        supabaseAdmin,
        adminId: payload.adminId,
        record,
        ledger,
      });

      if (!pdfBuffer) {
        return res.status(404).send('Não foi possível obter o PDF (DANFSe) desta nota fiscal.');
      }

      const isAttachment =
        payload.download || req.query.download === '1' || req.query.download === 'true';
      const safeFileName = (record.pdfFileName || `NFSe_${record.numeroNfse}.pdf`).replace(/[^a-zA-Z0-9._-]/g, '_');

      res.status(200);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Length', String(pdfBuffer.length));
      res.setHeader('Content-Disposition', `${isAttachment ? 'attachment' : 'inline'}; filename="${safeFileName}"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      return res.end(pdfBuffer);
    } catch (err: any) {
      console.error('[NFS-e GET /pdf-ticket] Erro:', err);
      return res.status(500).send('Erro ao carregar o PDF da nota fiscal.');
    }
  });

  // 7. POST Send Client Invoice via WhatsApp (respects configured Settings provider & message rules)
  app.post('/api/nfse/send-whatsapp', async (req: Request, res: Response) => {
    try {
      const actor = await authenticateRequest(req, supabaseAdmin);
      if (!actor) return res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });
      if (actor.role !== 'admin' && actor.role !== 'manager') {
        return res.status(403).json({ error: 'Sem permissão para enviar notas fiscais.' });
      }

      const { clientId, invoiceId, phoneOverride } = req.body || {};
      if (!clientId && !invoiceId) {
        return res.status(400).json({ error: 'Informe o cliente ou a nota fiscal para envio.' });
      }

      const ledger = await loadInvoiceLedger(supabaseAdmin, actor.adminId);
      let targetInvoice: NfseInvoiceRecord | undefined;

      if (invoiceId) {
        targetInvoice = ledger.find((inv) => inv.id === String(invoiceId) && inv.status === 'autorizada');
      } else if (clientId) {
        targetInvoice = ledger.find((inv) => inv.clientId === String(clientId) && inv.status === 'autorizada');
      }

      if (!targetInvoice) {
        return res.status(404).json({
          error: 'Nenhuma NFS-e autorizada foi encontrada para envio.',
        });
      }

      const resolvedClientId = String(clientId || targetInvoice.clientId || '');
      let clientName = targetInvoice.clientName || 'Cliente';
      let targetPhone = onlyDigits(typeof phoneOverride === 'string' ? phoneOverride : '');

      if (resolvedClientId && !resolvedClientId.startsWith('external_')) {
        const { data: clientRow } = await supabaseAdmin
          .from('clients')
          .select('id, admin_id, name, phone')
          .eq('id', resolvedClientId)
          .maybeSingle();

        if (clientRow && clientRow.admin_id === actor.adminId) {
          clientName = clientRow.name || clientName;
          if (!targetPhone && clientRow.phone) {
            targetPhone = clientRow.phone;
          }
        }
      }

      // Fallback: se a nota veio do Portal Nacional sem vínculo direto, tenta localizar o cliente pelo CPF/CNPJ
      if (!targetPhone && targetInvoice.clientDocument) {
        const docDigits = onlyDigits(targetInvoice.clientDocument);
        if (docDigits.length === 11 || docDigits.length === 14) {
          const { data: companyClients } = await supabaseAdmin
            .from('clients')
            .select('id, name, phone, cpf_cnpj')
            .eq('admin_id', actor.adminId);
          const matched = (companyClients || []).find((c) => onlyDigits(c.cpf_cnpj) === docDigits);
          if (matched?.phone) {
            targetPhone = matched.phone;
            clientName = matched.name || clientName;
          }
        }
      }

      if (!targetPhone) {
        return res.status(400).json({
          error: `O cliente ${clientName} não possui telefone/WhatsApp cadastrado para envio.`,
        });
      }

      // Ensure valid PDF buffer is available (official ADN or generated from authorized XML)
      const pdfBuffer = await resolveOrBuildInvoicePdf({
        supabaseAdmin,
        adminId: actor.adminId,
        record: targetInvoice,
        ledger,
      });

      if (!pdfBuffer) {
        return res.status(404).json({
          error: 'Não foi possível gerar ou carregar o PDF (DANFSe) desta nota fiscal.',
        });
      }

      const { data: adminRow } = await supabaseAdmin
        .from('users')
        .select('whatsapp_settings')
        .eq('id', actor.adminId)
        .maybeSingle();

      const waSettings = adminRow?.whatsapp_settings || {};
      const provider = resolveWhatsAppProvider(waSettings);
      const config = await loadFiscalConfig(supabaseAdmin, actor.adminId);
      const message = formatInvoiceWhatsappMessage(
        config.whatsappMessageTemplate,
        targetInvoice,
        waSettings.companyName || config.razaoSocial || 'RS Piscinas'
      );

      if (provider === 'manual') {
        targetInvoice.lastSentWhatsappAt = new Date().toISOString();
        await saveInvoiceLedger(supabaseAdmin, actor.adminId, ledger);
        return res.json({
          success: true,
          mode: 'manual',
          phone: targetPhone,
          message,
          invoice: targetInvoice,
        });
      }

      await dispatchPdfViaWhatsApp({
        provider,
        waSettings,
        phone: targetPhone,
        message,
        pdfBuffer,
        fileName: targetInvoice.pdfFileName || `NFSe_${targetInvoice.numeroNfse}.pdf`,
      });

      targetInvoice.lastSentWhatsappAt = new Date().toISOString();
      await saveInvoiceLedger(supabaseAdmin, actor.adminId, ledger);

      return res.json({
        success: true,
        mode: provider,
        invoice: targetInvoice,
        message: `NFS-e nº ${targetInvoice.numeroNfse} enviada em PDF para ${clientName} via ${provider === 'astracalls' ? 'AstraCalls' : provider === 'evolution' ? 'Evolution API' : 'WhatsApp Meta'}!`,
      });
    } catch (err: any) {
      console.error('[NFS-e POST /send-whatsapp] Erro:', err);
      return res.status(500).json({
        success: false,
        error: err?.message || 'Falha ao enviar a nota fiscal pelo WhatsApp.',
      });
    }
  });

  // 8. POST Batch Send Selected Invoices via WhatsApp (strictly obeys Settings provider & message rules)
  app.post('/api/nfse/send-whatsapp-batch', async (req: Request, res: Response) => {
    try {
      const actor = await authenticateRequest(req, supabaseAdmin);
      if (!actor) return res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });
      if (actor.role !== 'admin' && actor.role !== 'manager') {
        return res.status(403).json({ error: 'Sem permissão para enviar notas fiscais.' });
      }

      const rawIds: unknown[] = Array.isArray(req.body?.invoiceIds) ? req.body.invoiceIds : [];
      const uniqueIds: string[] = Array.from(
        new Set<string>(rawIds.map((id) => String(id || '').trim()).filter(Boolean))
      ).slice(0, 50);

      if (uniqueIds.length === 0) {
        return res.status(400).json({ error: 'Selecione ao menos uma nota fiscal para envio.' });
      }

      const ledger = await loadInvoiceLedger(supabaseAdmin, actor.adminId);
      const { data: companyClients } = await supabaseAdmin
        .from('clients')
        .select('id, name, phone, cpf_cnpj')
        .eq('admin_id', actor.adminId);

      const clientsList = companyClients || [];
      const clientById = new Map(clientsList.map((c) => [c.id, c]));

      const { data: adminRow } = await supabaseAdmin
        .from('users')
        .select('whatsapp_settings')
        .eq('id', actor.adminId)
        .maybeSingle();

      const waSettings = adminRow?.whatsapp_settings || {};
      const provider = resolveWhatsAppProvider(waSettings);
      const config = await loadFiscalConfig(supabaseAdmin, actor.adminId);
      const companyName = waSettings.companyName || config.razaoSocial || 'RS Piscinas';

      const results: Array<{
        invoiceId: string;
        numeroNfse: string;
        clientName: string;
        success: boolean;
        error?: string;
      }> = [];

      const manualItems: Array<{
        invoiceId: string;
        numeroNfse: string;
        clientName: string;
        phone: string;
        message: string;
      }> = [];

      let sentCount = 0;
      let failedCount = 0;

      for (let i = 0; i < uniqueIds.length; i++) {
        const invId = uniqueIds[i];
        const targetInvoice = ledger.find((inv) => inv.id === invId);
        if (!targetInvoice || targetInvoice.status !== 'autorizada') {
          failedCount++;
          results.push({
            invoiceId: invId,
            numeroNfse: targetInvoice?.numeroNfse || '-',
            clientName: targetInvoice?.clientName || 'Desconhecido',
            success: false,
            error: 'Nota fiscal não encontrada ou não autorizada.',
          });
          continue;
        }

        let matchedClient = clientById.get(targetInvoice.clientId);
        if (!matchedClient && targetInvoice.clientDocument) {
          const docDigits = onlyDigits(targetInvoice.clientDocument);
          if (docDigits.length === 11 || docDigits.length === 14) {
            matchedClient = clientsList.find((c) => onlyDigits(c.cpf_cnpj) === docDigits);
          }
        }

        const targetPhone = matchedClient?.phone || '';
        const clientName = matchedClient?.name || targetInvoice.clientName || 'Cliente';

        if (!targetPhone) {
          failedCount++;
          results.push({
            invoiceId: invId,
            numeroNfse: targetInvoice.numeroNfse,
            clientName,
            success: false,
            error: 'Cliente sem telefone/WhatsApp cadastrado.',
          });
          continue;
        }

        try {
          const message = formatInvoiceWhatsappMessage(
            config.whatsappMessageTemplate,
            targetInvoice,
            companyName
          );

          if (provider === 'manual') {
            targetInvoice.lastSentWhatsappAt = new Date().toISOString();
            sentCount++;
            manualItems.push({
              invoiceId: targetInvoice.id,
              numeroNfse: targetInvoice.numeroNfse,
              clientName,
              phone: targetPhone,
              message,
            });
            results.push({
              invoiceId: targetInvoice.id,
              numeroNfse: targetInvoice.numeroNfse,
              clientName,
              success: true,
            });
            continue;
          }

          const pdfBuffer = await resolveOrBuildInvoicePdf({
            supabaseAdmin,
            adminId: actor.adminId,
            record: targetInvoice,
          });

          if (!pdfBuffer) {
            throw new Error('Não foi possível gerar ou obter o PDF desta nota.');
          }

          await dispatchPdfViaWhatsApp({
            provider,
            waSettings,
            phone: targetPhone,
            message,
            pdfBuffer,
            fileName: targetInvoice.pdfFileName || `NFSe_${targetInvoice.numeroNfse}.pdf`,
          });

          targetInvoice.lastSentWhatsappAt = new Date().toISOString();
          sentCount++;
          results.push({
            invoiceId: targetInvoice.id,
            numeroNfse: targetInvoice.numeroNfse,
            clientName,
            success: true,
          });

          // Pausa breve entre envios via API para evitar bloqueio de taxa no WhatsApp
          if (i < uniqueIds.length - 1) {
            await new Promise((r) => setTimeout(r, 450));
          }
        } catch (sendErr: any) {
          failedCount++;
          results.push({
            invoiceId: targetInvoice.id,
            numeroNfse: targetInvoice.numeroNfse,
            clientName,
            success: false,
            error: sendErr?.message || 'Falha ao enviar via WhatsApp.',
          });
        }
      }

      await saveInvoiceLedger(supabaseAdmin, actor.adminId, ledger);

      return res.json({
        success: true,
        mode: provider,
        sentCount,
        failedCount,
        results,
        manualItems,
      });
    } catch (err: any) {
      console.error('[NFS-e POST /send-whatsapp-batch] Erro:', err);
      return res.status(500).json({
        success: false,
        error: err?.message || 'Falha ao enviar lote de notas fiscais via WhatsApp.',
      });
    }
  });

  // 9. POST Sync Historical & External Invoices from Official ADN Nacional DF-e API (mTLS A1)
  app.post('/api/nfse/sync-adn', async (req: Request, res: Response) => {
    try {
      const actor = await authenticateRequest(req, supabaseAdmin);
      if (!actor) return res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });
      if (actor.role !== 'admin' && actor.role !== 'manager') {
        return res.status(403).json({ error: 'Sem permissão para sincronizar notas do Portal Nacional.' });
      }

      const fullSync = Boolean(req.body?.fullSync);
      const requestedEnv = req.body?.environment;
      const config = await loadFiscalConfig(supabaseAdmin, actor.adminId);
      if (!config.certMeta?.configured) {
        return res.status(400).json({
          error: 'Certificado Digital A1 não configurado. Cadastre seu certificado em Configurações > NFS-e Nacional.',
        });
      }

      const vault = await loadDecryptedCertVault(supabaseAdmin, actor.adminId);
      if (!vault) {
        return res.status(400).json({
          error: 'Cofre do Certificado Digital A1 não encontrado. Reenvie o arquivo .pfx nas Configurações.',
        });
      }

      const certBundle = extractCertificateBundle(vault.pfxBase64, vault.password);
      // Allowlist estrita para o ambiente alvo (permite sincronizar Produção mesmo com emissão em Homologação)
      const env: NfseEnvironment =
        requestedEnv === 'producao'
          ? 'producao'
          : requestedEnv === 'homologacao'
            ? 'homologacao'
            : config.environment;
      const adnHost = ALLOWED_NFSE_HOSTS[env].adn;
      const ownCnpj = onlyDigits(config.cnpj || certBundle.meta.cnpj);

      const savedNsu =
        env === 'producao'
          ? Number(config.lastAdnNsuProducao || 0)
          : Number(config.lastAdnNsuHomologacao || 0);

      let currentNsu = fullSync ? 0 : savedNsu;
      let highestNsu = currentNsu;

      const ledger = await loadInvoiceLedger(supabaseAdmin, actor.adminId);
      const { data: companyClients } = await supabaseAdmin
        .from('clients')
        .select('id, name, cpf_cnpj, phone')
        .eq('admin_id', actor.adminId);
      const clientsList = companyClients || [];

      let importedCount = 0;
      let updatedCount = 0;
      let canceledCount = 0;
      let fetchedDocsCount = 0;
      let skippedReceivedCount = 0;
      let hasMore = false;

      // Variantes oficiais do endpoint ADN Contribuinte (OpenAPI Nacional DF-e)
      const pathVariants: Array<(nsu: number) => string> = [];
      if (ownCnpj.length === 14) {
        pathVariants.push((nsu) => `/contribuintes/DFe/${nsu}?cnpjConsulta=${ownCnpj}&lote=true`);
      }
      pathVariants.push((nsu) => `/contribuintes/DFe/${nsu}`);
      pathVariants.push((nsu) => `/DFe/${nsu}`);

      let activeVariantIdx = 0;
      const MAX_PAGES = 10;

      for (let page = 0; page < MAX_PAGES; page++) {
        let adnRes = await mtlsGovernmentRequest({
          hostname: adnHost,
          path: pathVariants[activeVariantIdx](currentNsu),
          method: 'GET',
          certPem: certBundle.certPem,
          privateKeyPem: certBundle.privateKeyPem,
          chainPems: certBundle.chainPems,
          accept: 'application/json',
        });

        let rawText = adnRes.body.toString('utf-8');
        let jsonBody: any = null;
        try {
          jsonBody = rawText ? JSON.parse(rawText) : null;
        } catch {
          jsonBody = null;
        }
        let statusProc = String(
          jsonBody?.StatusProcessamento || jsonBody?.statusProcessamento || ''
        ).toUpperCase();

        // Fallback automático de rota na primeira página caso o ADN rejeite query params ou utilize rota alternativa
        if (
          page === 0 &&
          statusProc !== 'NENHUM_DOCUMENTO_LOCALIZADO' &&
          (adnRes.statusCode === 400 || adnRes.statusCode === 404)
        ) {
          while (activeVariantIdx + 1 < pathVariants.length) {
            activeVariantIdx++;
            adnRes = await mtlsGovernmentRequest({
              hostname: adnHost,
              path: pathVariants[activeVariantIdx](currentNsu),
              method: 'GET',
              certPem: certBundle.certPem,
              privateKeyPem: certBundle.privateKeyPem,
              chainPems: certBundle.chainPems,
              accept: 'application/json',
            });
            rawText = adnRes.body.toString('utf-8');
            try {
              jsonBody = rawText ? JSON.parse(rawText) : null;
            } catch {
              jsonBody = null;
            }
            statusProc = String(
              jsonBody?.StatusProcessamento || jsonBody?.statusProcessamento || ''
            ).toUpperCase();

            if (
              statusProc === 'NENHUM_DOCUMENTO_LOCALIZADO' ||
              (adnRes.statusCode >= 200 && adnRes.statusCode < 300)
            ) {
              break;
            }
          }
        }

        // HTTP 404 ou 200 com NENHUM_DOCUMENTO_LOCALIZADO significa fim da fila DF-e
        if (statusProc === 'NENHUM_DOCUMENTO_LOCALIZADO') {
          hasMore = false;
          break;
        }

        if (adnRes.statusCode === 404 && !jsonBody) {
          hasMore = false;
          break;
        }

        if (adnRes.statusCode < 200 || adnRes.statusCode >= 300) {
          const readableErr = parseSefinError(rawText, adnRes.statusCode);
          if (page === 0) {
            return res.status(502).json({
              success: false,
              error: `Portal Nacional (ADN - ${env === 'producao' ? 'Produção' : 'Homologação'}) retornou erro na sincronização: ${readableErr}`,
            });
          }
          break;
        }

        const lote: any[] = Array.isArray(jsonBody?.LoteDFe)
          ? jsonBody.LoteDFe
          : Array.isArray(jsonBody?.loteDFe)
            ? jsonBody.loteDFe
            : [];

        if (lote.length === 0) {
          hasMore = false;
          break;
        }

        const previousNsu = currentNsu;
        let batchMaxNsu = currentNsu;

        for (const item of lote) {
          const itemNsu = Number(item?.NSU ?? item?.nsu ?? 0);
          if (Number.isFinite(itemNsu) && itemNsu > batchMaxNsu) {
            batchMaxNsu = itemNsu;
          }

          fetchedDocsCount++;
          const tipoDoc = String(item?.TipoDocumento || item?.tipoDocumento || '').toUpperCase();
          const tipoEvento = String(item?.TipoEvento || item?.tipoEvento || '').toLowerCase();
          const itemChave = String(item?.ChaveAcesso || item?.chaveAcesso || '').trim();
          const itemXml = decodeAdnArquivoXml(item?.ArquivoXml || item?.arquivoXml || '');

          if (!itemXml) continue;

          // Eventos de cancelamento (e101101) atualizam status da nota correspondente
          if (tipoDoc === 'EVENTO' || /<evento\b/i.test(itemXml)) {
            const isCancelEvent =
              tipoEvento.includes('101101') ||
              /<e101101\b/i.test(itemXml) ||
              /cancelamento/i.test(itemXml);
            if (isCancelEvent && itemChave) {
              const target = ledger.find(
                (inv) => inv.chaveAcesso === itemChave && inv.environment === env
              );
              if (target && target.status !== 'erro') {
                target.status = 'erro';
                target.errorMessage = 'Nota cancelada no Portal Nacional (NFS-e)';
                canceledCount++;
              }
            }
            continue;
          }

          const parsed = parseAuthorizedNfseXml(
            itemXml,
            itemChave,
            String(item?.DataHoraGeracao || item?.dataHoraGeracao || '')
          );
          if (!parsed) continue;

          // Filtra estritamente notas EMITIDAS pelo CNPJ da empresa (ignora notas tomadas de fornecedores)
          if (ownCnpj && parsed.prestCnpj && parsed.prestCnpj !== ownCnpj) {
            skippedReceivedCount++;
            continue;
          }

          const outcome = await upsertParsedNfseIntoLedger({
            supabaseAdmin,
            adminId: actor.adminId,
            env,
            xml: itemXml,
            parsed,
            ledger,
            clients: clientsList,
          });

          if (outcome === 'imported') importedCount++;
          else if (outcome === 'updated') updatedCount++;
        }

        if (batchMaxNsu > highestNsu) {
          highestNsu = batchMaxNsu;
        }
        if (batchMaxNsu <= previousNsu) {
          hasMore = false;
          break;
        }
        currentNsu = batchMaxNsu;

        // Se o lote veio menor que 50 itens, já alcançamos o último NSU disponível
        if (lote.length < 50) {
          hasMore = false;
          break;
        }

        // Se atingimos o limite de páginas deste lote com fila ainda cheia, sinaliza continuação automática
        if (page === MAX_PAGES - 1) {
          hasMore = true;
        }
      }

      // Persiste o último NSU sincronizado, ajusta próximo número de DPS conforme notas importadas e registra data
      const activeSyncSerie = env === 'producao' ? config.serieDpsProducao : config.serieDpsHomologacao;
      const syncedMinNextDps = computeMinNextDpsFromLedger(ledger, env, activeSyncSerie);
      if (env === 'producao') {
        config.lastAdnNsuProducao = highestNsu;
        config.proximoNumeroDpsProducao = Math.max(config.proximoNumeroDpsProducao || 1, syncedMinNextDps);
      } else {
        config.lastAdnNsuHomologacao = highestNsu;
        config.proximoNumeroDpsHomologacao = Math.max(config.proximoNumeroDpsHomologacao || 1, syncedMinNextDps);
      }
      config.lastAdnSyncAt = new Date().toISOString();
      await saveFiscalConfig(supabaseAdmin, actor.adminId, config);

      if (importedCount > 0 || updatedCount > 0 || canceledCount > 0) {
        await saveInvoiceLedger(supabaseAdmin, actor.adminId, ledger);
      }

      const freshLedger = await loadInvoiceLedger(supabaseAdmin, actor.adminId);

      return res.json({
        success: true,
        environment: env,
        importedCount,
        updatedCount,
        canceledCount,
        fetchedDocsCount,
        skippedReceivedCount,
        lastNsu: highestNsu,
        hasMore,
        invoices: freshLedger,
      });
    } catch (err: any) {
      console.error('[NFS-e POST /sync-adn] Erro:', err);
      return res.status(500).json({
        success: false,
        error: err?.message || 'Erro ao sincronizar notas fiscais com o Portal Nacional (ADN).',
      });
    }
  });

  // 10. POST Import Specific External NFS-e by 50-digit Chave de Acesso (mTLS A1)
  app.post('/api/nfse/import-key', async (req: Request, res: Response) => {
    try {
      const actor = await authenticateRequest(req, supabaseAdmin);
      if (!actor) return res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });
      if (actor.role !== 'admin' && actor.role !== 'manager') {
        return res.status(403).json({ error: 'Sem permissão para importar notas fiscais.' });
      }

      const rawKey = String(req.body?.chaveAcesso || '')
        .trim()
        .replace(/^NFS/i, '')
        .replace(/\D/g, '');
      if (rawKey.length !== 50) {
        return res.status(400).json({
          error: 'Informe uma Chave de Acesso válida da NFS-e Nacional com exatamente 50 dígitos numéricos.',
        });
      }

      const requestedEnv = req.body?.environment;
      const config = await loadFiscalConfig(supabaseAdmin, actor.adminId);
      if (!config.certMeta?.configured) {
        return res.status(400).json({
          error: 'Certificado Digital A1 não configurado. Cadastre seu certificado em Configurações.',
        });
      }
      const vault = await loadDecryptedCertVault(supabaseAdmin, actor.adminId);
      if (!vault) {
        return res.status(400).json({ error: 'Cofre do Certificado Digital A1 não encontrado.' });
      }

      const certBundle = extractCertificateBundle(vault.pfxBase64, vault.password);
      const env: NfseEnvironment =
        requestedEnv === 'producao'
          ? 'producao'
          : requestedEnv === 'homologacao'
            ? 'homologacao'
            : config.environment;
      const hosts = ALLOWED_NFSE_HOSTS[env];
      const encodedKey = encodeURIComponent(rawKey);

      const lookupAttempts = [
        { hostname: hosts.sefin, path: `/SefinNacional/nfse/${encodedKey}` },
        { hostname: hosts.adn, path: `/contribuintes/DFe/${encodedKey}` },
        { hostname: hosts.adn, path: `/DFe/${encodedKey}` },
      ];

      let fetchedXml = '';
      let lastError = '';

      for (const attempt of lookupAttempts) {
        try {
          const govRes = await mtlsGovernmentRequest({
            hostname: attempt.hostname,
            path: attempt.path,
            method: 'GET',
            certPem: certBundle.certPem,
            privateKeyPem: certBundle.privateKeyPem,
            chainPems: certBundle.chainPems,
            accept: 'application/json, application/xml, text/xml',
          });

          const text = govRes.body.toString('utf-8');
          if (govRes.statusCode >= 200 && govRes.statusCode < 300) {
            if (text.trim().startsWith('<')) {
              fetchedXml = text;
              break;
            }
            const parsedJson = JSON.parse(text);
            const b64 =
              parsedJson?.nfseXmlGZipB64 ||
              parsedJson?.NfseXmlGZipB64 ||
              parsedJson?.ArquivoXml ||
              parsedJson?.arquivoXml ||
              parsedJson?.LoteDFe?.[0]?.ArquivoXml ||
              '';
            const decoded = decodeAdnArquivoXml(b64);
            if (decoded) {
              fetchedXml = decoded;
              break;
            }
          } else {
            lastError = parseSefinError(text, govRes.statusCode);
          }
        } catch (attemptErr: any) {
          lastError = attemptErr?.message || 'Erro de comunicação';
        }
      }

      if (!fetchedXml) {
        return res.status(404).json({
          success: false,
          error:
            lastError ||
            `Não foi possível localizar essa Chave de Acesso no Portal Nacional da NFS-e (${env === 'producao' ? 'Produção' : 'Homologação'}).`,
        });
      }

      const parsed = parseAuthorizedNfseXml(fetchedXml, rawKey);
      if (!parsed) {
        return res.status(422).json({
          success: false,
          error: 'O XML retornado pelo Portal Nacional não corresponde a uma NFS-e válida.',
        });
      }

      const ledger = await loadInvoiceLedger(supabaseAdmin, actor.adminId);
      const { data: companyClients } = await supabaseAdmin
        .from('clients')
        .select('id, name, cpf_cnpj, phone')
        .eq('admin_id', actor.adminId);

      const outcome = await upsertParsedNfseIntoLedger({
        supabaseAdmin,
        adminId: actor.adminId,
        env,
        xml: fetchedXml,
        parsed,
        ledger,
        clients: companyClients || [],
      });

      await saveInvoiceLedger(supabaseAdmin, actor.adminId, ledger);
      const importedInvoice = ledger.find((inv) => inv.chaveAcesso === parsed.chaveAcesso) || ledger[0];

      return res.json({
        success: true,
        environment: env,
        outcome,
        invoice: importedInvoice,
      });
    } catch (err: any) {
      console.error('[NFS-e POST /import-key] Erro:', err);
      return res.status(500).json({
        success: false,
        error: err?.message || 'Erro ao importar nota fiscal pela Chave de Acesso.',
      });
    }
  });

  // 11a. POST Preview Accounting XML Export by Date Range (optionally syncs ADN first)
  app.post('/api/nfse/export-xml/preview', async (req: Request, res: Response) => {
    try {
      const actor = await authenticateRequest(req, supabaseAdmin);
      if (!actor) return res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });
      if (actor.role !== 'admin' && actor.role !== 'manager') {
        return res.status(403).json({ error: 'Sem permissão para exportar XMLs fiscais.' });
      }

      const startDate = String(req.body?.startDate || '').trim();
      const endDate = String(req.body?.endDate || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
        return res.status(400).json({ error: 'Informe uma data inicial e uma data final válidas (AAAA-MM-DD).' });
      }
      if (startDate > endDate) {
        return res.status(400).json({ error: 'A data inicial não pode ser maior que a data final.' });
      }

      const requestedEnv = req.body?.environment;
      const environment: XmlExportEnvFilter =
        requestedEnv === 'homologacao' || requestedEnv === 'all' ? requestedEnv : 'producao';
      const syncBeforeExport = Boolean(req.body?.syncBeforeExport);

      let syncedNewCount = 0;
      let syncWarning: string | null = null;

      if (syncBeforeExport) {
        try {
          const config = await loadFiscalConfig(supabaseAdmin, actor.adminId);
          if (config.certMeta?.configured) {
            const vault = await loadDecryptedCertVault(supabaseAdmin, actor.adminId);
            if (vault) {
              const certBundle = extractCertificateBundle(vault.pfxBase64, vault.password);
              const envsToSync: NfseEnvironment[] =
                environment === 'all' ? ['producao', 'homologacao'] : [environment];
              for (const syncTargetEnv of envsToSync) {
                const syncResult = await runQuickAdnSyncForExport({
                  supabaseAdmin,
                  adminId: actor.adminId,
                  env: syncTargetEnv,
                  config,
                  certBundle,
                });
                syncedNewCount += syncResult.importedCount;
              }
            }
          }
        } catch (syncErr: any) {
          syncWarning = syncErr?.message || 'Não foi possível consultar o Portal Nacional agora; exibindo notas já sincronizadas.';
        }
      }

      const ledger = await loadInvoiceLedger(supabaseAdmin, actor.adminId);
      const seenPreviewKeys = new Set<string>();
      const matched = ledger
        .filter((inv) => {
          if (inv.status !== 'autorizada') return false;
          if (environment !== 'all' && inv.environment !== environment) return false;
          const ymd = resolveInvoiceDateYmd(inv);
          if (!ymd) return false;
          if (ymd < startDate || ymd > endDate) return false;
          const dedupeKey = inv.chaveAcesso ? `${inv.environment}:${inv.chaveAcesso}` : inv.id;
          if (seenPreviewKeys.has(dedupeKey)) return false;
          seenPreviewKeys.add(dedupeKey);
          return true;
        })
        .sort((a, b) => {
          const da = resolveInvoiceDateYmd(a);
          const db = resolveInvoiceDateYmd(b);
          if (da !== db) return da.localeCompare(db);
          return Number(a.numeroNfse || 0) - Number(b.numeroNfse || 0);
        });

      const totalAmount = matched.reduce((acc, inv) => acc + (Number(inv.valor) || 0), 0);

      return res.json({
        success: true,
        startDate,
        endDate,
        environment,
        count: matched.length,
        totalAmount,
        syncedNewCount,
        syncWarning,
        invoices: matched.map((inv) => ({
          id: inv.id,
          numeroNfse: inv.numeroNfse,
          dataCompetencia: resolveInvoiceDateYmd(inv),
          issuedAt: inv.issuedAt,
          clientName: inv.clientName,
          clientDocument: inv.clientDocument || '',
          valor: Number(inv.valor) || 0,
          environment: inv.environment,
          origin: inv.origin || 'system',
          chaveAcesso: inv.chaveAcesso,
          hasXmlCached: Boolean(inv.xmlStoragePath),
        })),
      });
    } catch (err: any) {
      console.error('[NFS-e POST /export-xml/preview] Erro:', err);
      return res.status(500).json({
        success: false,
        error: err?.message || 'Erro ao pesquisar notas do período selecionado.',
      });
    }
  });

  // 11b. POST Download Consolidated Accounting XML (or ZIP) directly (Desktop / Web)
  app.post('/api/nfse/export-xml/download', async (req: Request, res: Response) => {
    try {
      const actor = await authenticateRequest(req, supabaseAdmin);
      if (!actor) return res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });
      if (actor.role !== 'admin' && actor.role !== 'manager') {
        return res.status(403).json({ error: 'Sem permissão para baixar XMLs fiscais.' });
      }

      const startDate = String(req.body?.startDate || '').trim();
      const endDate = String(req.body?.endDate || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
        return res.status(400).json({ error: 'Informe uma data inicial e uma data final válidas (AAAA-MM-DD).' });
      }
      if (startDate > endDate) {
        return res.status(400).json({ error: 'A data inicial não pode ser maior que a data final.' });
      }

      const requestedEnv = req.body?.environment;
      const environment: XmlExportEnvFilter =
        requestedEnv === 'homologacao' || requestedEnv === 'all' ? requestedEnv : 'producao';
      const format: XmlExportFormat = req.body?.format === 'zip' ? 'zip' : 'xml';

      const pkg = await buildAccountingXmlPackage({
        supabaseAdmin,
        adminId: actor.adminId,
        startDate,
        endDate,
        environment,
        format,
      });

      res.status(200);
      res.setHeader('Content-Type', pkg.contentType);
      res.setHeader('Content-Length', String(pkg.buffer.length));
      res.setHeader('Content-Disposition', `attachment; filename="${pkg.fileName}"`);
      res.setHeader('X-NFSe-Export-Count', String(pkg.includedCount));
      res.setHeader('X-NFSe-Export-Missing', String(pkg.missingXmlCount));
      res.setHeader(
        'Access-Control-Expose-Headers',
        'Content-Disposition, X-NFSe-Export-Count, X-NFSe-Export-Missing'
      );
      res.setHeader('Cache-Control', 'private, no-store');
      return res.end(pkg.buffer);
    } catch (err: any) {
      console.error('[NFS-e POST /export-xml/download] Erro:', err);
      return res.status(400).json({
        success: false,
        error: err?.message || 'Erro ao gerar arquivo XML das notas do período.',
      });
    }
  });

  // 11c. POST Create Short-Lived Signed Ticket for Native Android/iOS XML Batch Download
  app.post('/api/nfse/export-xml/ticket', async (req: Request, res: Response) => {
    try {
      const actor = await authenticateRequest(req, supabaseAdmin);
      if (!actor) return res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });
      if (actor.role !== 'admin' && actor.role !== 'manager') {
        return res.status(403).json({ error: 'Sem permissão para baixar XMLs fiscais.' });
      }

      const startDate = String(req.body?.startDate || '').trim();
      const endDate = String(req.body?.endDate || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
        return res.status(400).json({ error: 'Informe uma data inicial e uma data final válidas (AAAA-MM-DD).' });
      }
      if (startDate > endDate) {
        return res.status(400).json({ error: 'A data inicial não pode ser maior que a data final.' });
      }

      const requestedEnv = req.body?.environment;
      const environment: XmlExportEnvFilter =
        requestedEnv === 'homologacao' || requestedEnv === 'all' ? requestedEnv : 'producao';
      const format: XmlExportFormat = req.body?.format === 'zip' ? 'zip' : 'xml';

      const fileName = `NFSe_Contabilidade_${startDate}_a_${endDate}.${format}`;
      const ticket = createSignedXmlExportTicket({
        adminId: actor.adminId,
        startDate,
        endDate,
        environment,
        format,
        exp: Date.now() + 5 * 60 * 1000,
      });

      const relativePath = `/api/nfse/export-xml-ticket/${encodeURIComponent(ticket)}/${encodeURIComponent(fileName)}`;
      return res.json({
        success: true,
        ticket,
        fileName,
        relativePath,
      });
    } catch (err: any) {
      console.error('[NFS-e POST /export-xml/ticket] Erro:', err);
      return res.status(500).json({
        success: false,
        error: err?.message || 'Erro ao gerar link seguro de download do XML.',
      });
    }
  });

  // 11d. GET Stream Signed Accounting XML/ZIP Package (for Android DownloadManager / Chrome)
  app.get('/api/nfse/export-xml-ticket/:ticket/:fileName?', async (req: Request, res: Response) => {
    try {
      const payload = verifySignedXmlExportTicket(req.params.ticket);
      if (!payload) {
        res.status(403).setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.end(
          '<!doctype html><html lang="pt-BR"><body style="font-family:sans-serif;padding:24px;text-align:center;"><h3>Link de exportação expirado</h3><p>Volte ao aplicativo RS Piscinas e clique novamente em Baixar XML.</p></body></html>'
        );
      }

      const pkg = await buildAccountingXmlPackage({
        supabaseAdmin,
        adminId: payload.adminId,
        startDate: payload.startDate,
        endDate: payload.endDate,
        environment: payload.environment,
        format: payload.format,
      });

      res.status(200);
      res.setHeader('Content-Type', pkg.contentType);
      res.setHeader('Content-Length', String(pkg.buffer.length));
      res.setHeader('Content-Disposition', `attachment; filename="${pkg.fileName}"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      return res.end(pkg.buffer);
    } catch (err: any) {
      console.error('[NFS-e GET /export-xml-ticket] Erro:', err);
      res.status(400).setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.end(
        `<!doctype html><html lang="pt-BR"><body style="font-family:sans-serif;padding:24px;text-align:center;"><h3>Não foi possível gerar o arquivo XML</h3><p>${String(err?.message || 'Erro desconhecido').replace(/</g, '&lt;')}</p></body></html>`
      );
    }
  });
}

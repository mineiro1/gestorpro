export interface PoolChecklistState {
  peneirar: boolean;
  escovar: boolean;
  aspirar: boolean;
  lavarFiltro: boolean;
  lavarCapa: boolean;
  limparBordas: boolean;
  decantar: boolean;
  motorLigado: boolean;
  ausente: boolean;
}

export interface PoolParametersState {
  cloro: string;
  ph: string;
  alcalinidade: string;
  acidoCianurico: string;
}

export interface PoolProductsState {
  cloroGranulado: boolean;
  algicida: boolean;
  clarificante: boolean;
  gelClarificante: boolean;
  barrilha: boolean;
  sulfatoAluminio: boolean;
  elevadorAlcalinidade: boolean;
  sulfatoCobre: boolean;
  redutorPh: boolean;
  peroxidoHidrogenio: boolean;
  hipoclorito: boolean;
  cloroPastilha: boolean;
}

export interface PoolReportDraft {
  poolIndex: number; // 1-based
  poolName: string;
  notes: string;
  photos: string[];
  checklist: PoolChecklistState;
  parameters: PoolParametersState;
  products: PoolProductsState;
}

export interface ParsedVisitSection {
  mainNotes: string;
  tarefas: string[];
  parametros: { label: string; value: string }[];
  produtos: string[];
}

export interface ParsedPoolVisitReport extends ParsedVisitSection {
  poolIndex: number;
  poolName: string;
  photoIndices: number[]; // 0-based indices into visit.photo_urls
  photos: string[];
}

export interface ParsedMultiPoolVisit {
  isMultiPool: boolean;
  prefixNote: string;
  pools: ParsedPoolVisitReport[];
  unlinkedPhotos: string[];
}

export interface FlattenedPoolPhoto {
  photo: string;
  poolIndex: number;
  poolName: string;
  photoNumberInPool: number;
  globalIndex: number; // 0-based
}

export function createEmptyChecklist(): PoolChecklistState {
  return {
    peneirar: false,
    escovar: false,
    aspirar: false,
    lavarFiltro: false,
    lavarCapa: false,
    limparBordas: false,
    decantar: false,
    motorLigado: false,
    ausente: false,
  };
}

export function createEmptyParameters(): PoolParametersState {
  return {
    cloro: '',
    ph: '',
    alcalinidade: '',
    acidoCianurico: '',
  };
}

export function createEmptyProducts(): PoolProductsState {
  return {
    cloroGranulado: false,
    algicida: false,
    clarificante: false,
    gelClarificante: false,
    barrilha: false,
    sulfatoAluminio: false,
    elevadorAlcalinidade: false,
    sulfatoCobre: false,
    redutorPh: false,
    peroxidoHidrogenio: false,
    hipoclorito: false,
    cloroPastilha: false,
  };
}

export function createPoolDrafts(poolCount: number): PoolReportDraft[] {
  const safeCount = Math.max(1, Math.min(20, Math.floor(Number(poolCount) || 1)));
  return Array.from({ length: safeCount }, (_, idx) => ({
    poolIndex: idx + 1,
    poolName: `Piscina ${idx + 1}`,
    notes: '',
    photos: [],
    checklist: createEmptyChecklist(),
    parameters: createEmptyParameters(),
    products: createEmptyProducts(),
  }));
}

export function hasChecklistSelection(checklist: PoolChecklistState): boolean {
  return Boolean(
    checklist.peneirar ||
      checklist.escovar ||
      checklist.aspirar ||
      checklist.lavarFiltro ||
      checklist.lavarCapa ||
      checklist.limparBordas ||
      checklist.decantar ||
      checklist.motorLigado ||
      checklist.ausente
  );
}

export function getClientPoolCount(client: any): number {
  if (!client || client.isOneOffJob) return 1;
  const raw = client.pool_count ?? client.poolCount ?? 1;
  const parsed = parseInt(String(raw), 10);
  if (!Number.isFinite(parsed) || parsed < 1) return 1;
  return Math.min(20, parsed);
}

export function formatSinglePoolBody(draft: PoolReportDraft): string {
  const checkedItems: string[] = [];
  if (draft.checklist.peneirar) checkedItems.push('A piscina foi peneirada');
  if (draft.checklist.escovar) checkedItems.push('As paredes da piscina foram escovadas');
  if (draft.checklist.aspirar) checkedItems.push('A piscina foi aspirada');
  if (draft.checklist.lavarFiltro) checkedItems.push('O filtro da piscina foi limpo');
  if (draft.checklist.lavarCapa) checkedItems.push('A capa da piscina foi lavada');
  if (draft.checklist.limparBordas) checkedItems.push('As bordas da piscina foram limpas');
  if (draft.checklist.decantar) checkedItems.push('A piscina foi decantada');
  if (draft.checklist.motorLigado) checkedItems.push('O motor ficou ligado filtrando');
  if (draft.checklist.ausente) checkedItems.push('Cliente ausente, não foi possivel executar o serviço.');

  const checklistText =
    checkedItems.length > 0 ? `\n\nTarefas realizadas:\n- ${checkedItems.join('\n- ')}` : '';

  const paramItems: string[] = [];
  if (draft.parameters.cloro) paramItems.push(`Cloro: ${draft.parameters.cloro}`);
  if (draft.parameters.ph) paramItems.push(`pH: ${draft.parameters.ph}`);
  if (draft.parameters.alcalinidade) paramItems.push(`Alcalinidade: ${draft.parameters.alcalinidade}`);
  if (draft.parameters.acidoCianurico) paramItems.push(`Ácido Cianúrico: ${draft.parameters.acidoCianurico}`);
  const paramText =
    paramItems.length > 0 ? `\n\nParâmetros da Água:\n- ${paramItems.join('\n- ')}` : '';

  const prodItems: string[] = [];
  if (draft.products.cloroGranulado) prodItems.push('Cloro Granulado');
  if (draft.products.algicida) prodItems.push('Algicida');
  if (draft.products.clarificante) prodItems.push('Clarificante');
  if (draft.products.gelClarificante) prodItems.push('Gel Clarificante');
  if (draft.products.barrilha) prodItems.push('Barrilha');
  if (draft.products.sulfatoAluminio) prodItems.push('Sulfato de alumínio');
  if (draft.products.elevadorAlcalinidade) prodItems.push('Elevador de Alcalinidade');
  if (draft.products.sulfatoCobre) prodItems.push('Sulfato de cobre');
  if (draft.products.redutorPh) prodItems.push('Redutor de pH');
  if (draft.products.peroxidoHidrogenio) prodItems.push('Peróxido de Hidrogênio');
  if (draft.products.hipoclorito) prodItems.push('Hipoclorito');
  if (draft.products.cloroPastilha) prodItems.push('Cloro Pastilha');
  const prodText =
    prodItems.length > 0 ? `\n\nProdutos Utilizados:\n- ${prodItems.join('\n- ')}` : '';

  return (draft.notes.trim() + checklistText + paramText + prodText).trim();
}

/**
 * Serializa um ou múltiplos relatórios de piscina em:
 * - `finalNotes`: texto formatado legível contendo seções por piscina e vínculo exato das fotos
 * - `flatPhotos`: array linear de fotos na ordem exata para salvar em `visits.photo_urls`
 * - `photoMeta`: metadados (piscina + índice) para legenda correta no WhatsApp / histórico
 */
export function buildVisitReportPayload(drafts: PoolReportDraft[]): {
  finalNotes: string;
  flatPhotos: string[];
  photoMeta: FlattenedPoolPhoto[];
  summaryPlainNotes: string;
} {
  if (drafts.length <= 1) {
    const single = drafts[0] || createPoolDrafts(1)[0];
    const flatPhotos = [...single.photos];
    const photoMeta: FlattenedPoolPhoto[] = flatPhotos.map((photo, idx) => ({
      photo,
      poolIndex: 1,
      poolName: single.poolName.trim() || 'Piscina 1',
      photoNumberInPool: idx + 1,
      globalIndex: idx,
    }));
    return {
      finalNotes: formatSinglePoolBody(single),
      flatPhotos,
      photoMeta,
      summaryPlainNotes: single.notes.trim(),
    };
  }

  const flatPhotos: string[] = [];
  const photoMeta: FlattenedPoolPhoto[] = [];
  const blocks: string[] = [];
  const plainParts: string[] = [];

  drafts.forEach((draft, idx) => {
    const poolNumber = idx + 1;
    const cleanName = draft.poolName.trim() || `Piscina ${poolNumber}`;
    const poolPhotoIndices1Based: number[] = [];

    draft.photos.forEach((photo, pIdx) => {
      const globalIdx = flatPhotos.length;
      flatPhotos.push(photo);
      poolPhotoIndices1Based.push(globalIdx + 1);
      photoMeta.push({
        photo,
        poolIndex: poolNumber,
        poolName: cleanName,
        photoNumberInPool: pIdx + 1,
        globalIndex: globalIdx,
      });
    });

    const body = formatSinglePoolBody(draft);
    const photosLine =
      poolPhotoIndices1Based.length > 0
        ? `\n\nFotos vinculadas: ${poolPhotoIndices1Based.join(', ')}`
        : '';

    blocks.push(`=== PISCINA ${poolNumber}: ${cleanName} ===\n${body}${photosLine}`.trim());

    if (draft.notes.trim()) {
      plainParts.push(`${cleanName}: ${draft.notes.trim()}`);
    }
  });

  return {
    finalNotes: blocks.join('\n\n'),
    flatPhotos,
    photoMeta,
    summaryPlainNotes: plainParts.join(' | '),
  };
}

export function parseVisitSection(notes?: string | null): ParsedVisitSection {
  if (!notes) {
    return { mainNotes: '', tarefas: [], parametros: [], produtos: [] };
  }

  let mainNotes = notes;

  const extractSection = (text: string, header: string) => {
    const headerRegex = new RegExp(`(?:^|\\n\\n)${header}:\\n- `, 'i');
    const match = headerRegex.exec(text);
    if (!match) return { extracted: [] as string[], remaining: text };

    const startIdx = match.index;
    const contentStart = startIdx + match[0].length;
    const endIdx = text.indexOf('\n\n', contentStart);
    const content =
      endIdx === -1 ? text.substring(contentStart) : text.substring(contentStart, endIdx);
    const remaining =
      text.substring(0, startIdx) + (endIdx === -1 ? '' : text.substring(endIdx));

    return {
      extracted: content
        .split('\n- ')
        .map((s) => s.trim())
        .filter(Boolean),
      remaining,
    };
  };

  const prodResult = extractSection(mainNotes, 'Produtos Utilizados');
  mainNotes = prodResult.remaining;

  const paramResult = extractSection(mainNotes, 'Parâmetros da Água');
  mainNotes = paramResult.remaining;

  const tarResult = extractSection(mainNotes, 'Tarefas realizadas');
  mainNotes = tarResult.remaining;

  const parametros = paramResult.extracted.map((item) => {
    const sepIndex = item.indexOf(': ');
    if (sepIndex === -1) return { label: item.trim(), value: '' };
    return {
      label: item.substring(0, sepIndex).trim(),
      value: item.substring(sepIndex + 2).trim(),
    };
  });

  return {
    mainNotes: mainNotes.trim(),
    tarefas: tarResult.extracted,
    parametros,
    produtos: prodResult.extracted,
  };
}

const POOL_HEADER_REGEX = /^===\s*PISCINA\s+(\d+)\s*(?::\s*(.+?))?\s*===\s*$/gim;

/**
 * Interpreta o relatório de uma visita (tanto piscina única legada quanto múltiplas piscinas)
 * vinculando automaticamente cada foto de `photoUrls` à sua respectiva piscina.
 */
export function parseMultiPoolVisit(
  notes?: string | null,
  photoUrls?: string[] | null,
  legacyPhotoUrl?: string | null
): ParsedMultiPoolVisit {
  const allPhotos: string[] =
    Array.isArray(photoUrls) && photoUrls.length > 0
      ? photoUrls.filter(Boolean)
      : legacyPhotoUrl
      ? [legacyPhotoUrl]
      : [];

  if (!notes) {
    return {
      isMultiPool: false,
      prefixNote: '',
      pools: [
        {
          poolIndex: 1,
          poolName: 'Piscina 1',
          mainNotes: '',
          tarefas: [],
          parametros: [],
          produtos: [],
          photoIndices: allPhotos.map((_, idx) => idx),
          photos: allPhotos,
        },
      ],
      unlinkedPhotos: [],
    };
  }

  const normalized = notes.replace(/\r\n/g, '\n');
  const matches: Array<{ index: number; end: number; poolIndex: number; poolName: string }> = [];
  let match: RegExpExecArray | null;
  POOL_HEADER_REGEX.lastIndex = 0;

  while ((match = POOL_HEADER_REGEX.exec(normalized)) !== null) {
    const poolIdx = parseInt(match[1], 10) || matches.length + 1;
    const rawName = (match[2] || '').trim();
    matches.push({
      index: match.index,
      end: match.index + match[0].length,
      poolIndex: poolIdx,
      poolName: rawName || `Piscina ${poolIdx}`,
    });
  }

  if (matches.length === 0) {
    const parsedSingle = parseVisitSection(normalized);
    return {
      isMultiPool: false,
      prefixNote: '',
      pools: [
        {
          poolIndex: 1,
          poolName: 'Piscina 1',
          ...parsedSingle,
          photoIndices: allPhotos.map((_, idx) => idx),
          photos: allPhotos,
        },
      ],
      unlinkedPhotos: [],
    };
  }

  const prefixNote = normalized.substring(0, matches[0].index).trim();
  const usedPhotoIndices = new Set<number>();
  const pools: ParsedPoolVisitReport[] = [];

  for (let i = 0; i < matches.length; i++) {
    const current = matches[i];
    const nextStart = i + 1 < matches.length ? matches[i + 1].index : normalized.length;
    let chunk = normalized.substring(current.end, nextStart).trim();

    // Extrai linha "Fotos vinculadas: 1, 2" se presente
    const photoIndices: number[] = [];
    chunk = chunk
      .replace(/(?:^|\n+)Fotos vinculadas:\s*([^\n]+)/i, (_, numsRaw: string) => {
        const nums = numsRaw
          .split(/[,\s]+/)
          .map((n) => parseInt(n.trim(), 10))
          .filter((n) => Number.isFinite(n) && n >= 1);
        nums.forEach((n) => {
          const zeroIdx = n - 1;
          if (zeroIdx < allPhotos.length && !photoIndices.includes(zeroIdx)) {
            photoIndices.push(zeroIdx);
            usedPhotoIndices.add(zeroIdx);
          }
        });
        return '';
      })
      .trim();

    const parsedSection = parseVisitSection(chunk);
    const linkedPhotos = photoIndices.map((idx) => allPhotos[idx]).filter(Boolean);

    pools.push({
      poolIndex: current.poolIndex,
      poolName: current.poolName,
      ...parsedSection,
      photoIndices,
      photos: linkedPhotos,
    });
  }

  const unlinkedPhotos = allPhotos.filter((_, idx) => !usedPhotoIndices.has(idx));

  return {
    isMultiPool: true,
    prefixNote,
    pools,
    unlinkedPhotos,
  };
}

/**
 * Retorna rótulo amigável para cada foto de uma visita (ex: "Piscina 1 · Foto 1" ou "Foto 1")
 */
export function getVisitPhotoLabels(
  notes?: string | null,
  photoUrls?: string[] | null,
  legacyPhotoUrl?: string | null
): Array<{ url: string; label: string; poolName?: string }> {
  const parsed = parseMultiPoolVisit(notes, photoUrls, legacyPhotoUrl);
  const allPhotos: string[] =
    Array.isArray(photoUrls) && photoUrls.length > 0
      ? photoUrls.filter(Boolean)
      : legacyPhotoUrl
      ? [legacyPhotoUrl]
      : [];

  if (!parsed.isMultiPool) {
    return allPhotos.map((url, idx) => ({
      url,
      label: allPhotos.length === 1 ? 'Ver Foto' : `Foto ${idx + 1}`,
    }));
  }

  const labelByGlobalIdx = new Map<number, { label: string; poolName: string }>();
  parsed.pools.forEach((pool) => {
    pool.photoIndices.forEach((globalIdx, localIdx) => {
      labelByGlobalIdx.set(globalIdx, {
        label:
          pool.photoIndices.length > 1
            ? `${pool.poolName} · Foto ${localIdx + 1}`
            : pool.poolName,
        poolName: pool.poolName,
      });
    });
  });

  return allPhotos.map((url, idx) => {
    const mapped = labelByGlobalIdx.get(idx);
    return {
      url,
      label: mapped ? mapped.label : `Foto ${idx + 1}`,
      poolName: mapped?.poolName,
    };
  });
}

function mapParsedParamsToState(
  parametros: Array<{ label: string; value: string }>
): PoolParametersState {
  const result = createEmptyParameters();
  for (const item of parametros) {
    const normLabel = item.label
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
    const val = (item.value || '').trim();
    if (!val) continue;
    if (normLabel.includes('cloro') && !result.cloro) {
      result.cloro = val;
    } else if (normLabel === 'ph' || normLabel.includes('ph')) {
      if (!result.ph) result.ph = val;
    } else if (normLabel.includes('alcalin') && !result.alcalinidade) {
      result.alcalinidade = val;
    } else if (
      (normLabel.includes('cianur') || normLabel.includes('acido')) &&
      !result.acidoCianurico
    ) {
      result.acidoCianurico = val;
    }
  }
  return result;
}

export function hasAnyWaterParameter(params?: PoolParametersState | null): boolean {
  if (!params) return false;
  return Boolean(
    params.cloro.trim() ||
      params.ph.trim() ||
      params.alcalinidade.trim() ||
      params.acidoCianurico.trim()
  );
}

/**
 * Extrai os parâmetros físico-químicos (e nomes personalizados das piscinas)
 * da última visita concluída de um cliente, alinhados à quantidade de piscinas atual.
 */
export function extractLastVisitPoolParameters(
  notes?: string | null,
  poolCount = 1
): {
  pools: PoolParametersState[];
  poolNames: Array<string | undefined>;
  hasAny: boolean;
} {
  const safeCount = Math.max(1, Math.min(20, Math.floor(Number(poolCount) || 1)));
  const pools: PoolParametersState[] = Array.from({ length: safeCount }, () =>
    createEmptyParameters()
  );
  const poolNames: Array<string | undefined> = Array.from({ length: safeCount }, () => undefined);

  if (!notes) {
    return { pools, poolNames, hasAny: false };
  }

  const parsed = parseMultiPoolVisit(notes);
  let hasAny = false;

  for (let i = 0; i < safeCount; i++) {
    const sourcePool =
      parsed.pools.find((p) => p.poolIndex === i + 1) ||
      (i < parsed.pools.length ? parsed.pools[i] : undefined);
    if (!sourcePool) continue;

    const mapped = mapParsedParamsToState(sourcePool.parametros);
    if (hasAnyWaterParameter(mapped)) {
      pools[i] = mapped;
      hasAny = true;
    }
    if (parsed.isMultiPool && sourcePool.poolName) {
      poolNames[i] = sourcePool.poolName;
    }
  }

  return { pools, poolNames, hasAny };
}

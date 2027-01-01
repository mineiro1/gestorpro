import type { Express, Request, Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import { GoogleGenAI } from '@google/genai';
import { authenticateRequest } from './nfseService';

export type WaterKitType = 'comparador_gotas' | 'fita_teste' | 'medidor_digital' | 'desconhecido';
export type WaterScanConfidence = 'alta' | 'media' | 'baixa';

export interface WaterTestAnalysisResult {
  detected: boolean;
  parameters: {
    cloro: string;
    ph: string;
    alcalinidade: string;
    acidoCianurico: string;
  };
  kitType: WaterKitType;
  confidence: WaterScanConfidence;
  notes: string;
}

const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_IMAGE_BYTES = 6 * 1024 * 1024; // 6 MB decoded limit

let cachedAiClient: GoogleGenAI | null = null;
let cachedApiKey = '';

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) return null;
  if (!cachedAiClient || cachedApiKey !== apiKey) {
    cachedApiKey = apiKey;
    cachedAiClient = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
  }
  return cachedAiClient;
}

function sanitizeNumericParam(
  raw: unknown,
  min: number,
  max: number,
  decimals: number
): string {
  if (raw === null || raw === undefined) return '';
  const str = String(raw).trim().replace(',', '.');
  if (!str) return '';
  const match = str.match(/-?\d+(?:\.\d+)?/);
  if (!match) return '';
  const num = Number.parseFloat(match[0]);
  if (!Number.isFinite(num) || num < min || num > max) return '';
  if (decimals === 0) {
    return String(Math.round(num));
  }
  // Keep clean formatting (e.g. 7.2, 1.5, 2.0 -> 2.0 or 1.5; integer-like 0 -> 0)
  const fixed = num.toFixed(decimals);
  return fixed.replace(/\.00$/, '').replace(/(\.\d)0$/, '$1');
}

function normalizeKitType(raw: unknown): WaterKitType {
  const val = String(raw || '').trim().toLowerCase();
  if (val === 'comparador_gotas') return 'comparador_gotas';
  if (val === 'fita_teste') return 'fita_teste';
  if (val === 'medidor_digital') return 'medidor_digital';
  return 'desconhecido';
}

function normalizeConfidence(raw: unknown): WaterScanConfidence {
  const val = String(raw || '').trim().toLowerCase();
  if (val === 'alta') return 'alta';
  if (val === 'media' || val === 'média') return 'media';
  return 'baixa';
}

function extractBase64Payload(rawInput: string, providedMime?: string): {
  base64: string;
  mimeType: string;
} | null {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed) return null;

  let mimeType = String(providedMime || '').trim().toLowerCase();
  let base64 = trimmed;

  const dataUrlMatch = trimmed.match(/^data:([a-z0-9/+.-]+);base64,(.+)$/i);
  if (dataUrlMatch) {
    mimeType = dataUrlMatch[1].toLowerCase();
    base64 = dataUrlMatch[2].replace(/\s+/g, '');
  } else {
    base64 = trimmed.replace(/\s+/g, '');
  }

  if (mimeType === 'image/jpg') {
    mimeType = 'image/jpeg';
  }
  if (!mimeType) {
    mimeType = 'image/jpeg';
  }

  if (!ALLOWED_MIME_TYPES.has(mimeType)) {
    return null;
  }

  if (!/^[A-Za-z0-9+/=]+$/.test(base64)) {
    return null;
  }

  const estimatedBytes = Math.floor((base64.length * 3) / 4);
  if (estimatedBytes <= 0 || estimatedBytes > MAX_IMAGE_BYTES) {
    return null;
  }

  return { base64, mimeType };
}

const SYSTEM_INSTRUCTION = `Você é um especialista técnico em tratamento químico e análise colorimétrica de água de piscinas no Brasil.
Sua tarefa é ler com precisão os parâmetros físico-químicos da água a partir da foto de um estojo de teste de piscina enviado por um piscineiro em campo.

Tipos de equipamentos suportados:
1. "comparador_gotas": Estojo comparador visual com tubos (ex.: Genco, Hidroall, HTH, Brustec, Montreal, Nautilus) com reagente de Cloro (CL / OTO / DPD — tons de amarelo/rosa) e reagente de pH (vermelho de fenol — tons de amarelo, laranja, vermelho e magenta).
   - Compare cuidadosamente a cor do LÍQUIDO dentro de cada tubo com a escala de cores de referência impressa logo ao lado do respectivo tubo na própria foto, compensando a iluminação ambiente (sol, sombra ou balanço de branco).
   - Se o tubo de Cloro estiver totalmente incolor/transparente, o valor de cloro é "0".
   - Um comparador padrão de 2 tubos mede apenas Cloro e pH: nesse caso retorne "" (string vazia) para alcalinidade e acidoCianurico.
2. "fita_teste": Fita reagente multiparâmetro (3 em 1, 4 em 1, 5 em 1, 6 em 1 — Genco, HTH, Hidroall, etc.) posicionada junto à tabela de cores do frasco.
   - Compare cada almofada reagente com a respectiva fileira da tabela de cores (Cloro Livre, pH, Alcalinidade Total, Ácido Cianúrico / Estabilizador).
   - Só preencha os parâmetros que realmente estiverem presentes e legíveis na imagem.
3. "medidor_digital": Fotômetro ou medidor digital de pH/Cloro/Alcalinidade — leia diretamente os números exibidos no visor.

Regras rigorosas:
- NUNCA invente ou chute valores para parâmetros que não aparecem no estojo/foto. Retorne "" (string vazia) para qualquer parâmetro ausente ou ilegível.
- Use ponto como separador decimal (ex: "1.5", "2.0", "7.2", "7.4", "100", "40").
- Se a foto não mostrar um estojo de teste, fita ou medidor de água de piscina, ou estiver borrada/escura demais para leitura confiável, retorne todos os parâmetros como "", confidence como "baixa", kitType como "desconhecido" e explique brevemente em "notes" como melhorar a foto (ex: "Fotografe o estojo de frente contra um fundo branco ou claro").
- Seja objetivo em "notes" (1 frase curta em português do Brasil).`;

const RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    cloro: {
      type: 'string',
      description: 'Valor de Cloro em ppm com ponto decimal (ex: "1.5", "2.0", "0.5", "0") ou "" se não visível.',
    },
    ph: {
      type: 'string',
      description: 'Valor de pH com ponto decimal (ex: "7.2", "7.4", "6.8") ou "" se não visível.',
    },
    alcalinidade: {
      type: 'string',
      description: 'Valor de Alcalinidade Total em ppm (ex: "80", "100", "120") ou "" se não presente no kit/foto.',
    },
    acidoCianurico: {
      type: 'string',
      description: 'Valor de Ácido Cianúrico / Estabilizador em ppm (ex: "30", "40", "50") ou "" se não presente no kit/foto.',
    },
    kitType: {
      type: 'string',
      enum: ['comparador_gotas', 'fita_teste', 'medidor_digital', 'desconhecido'],
      description: 'Tipo de equipamento de teste identificado na foto.',
    },
    confidence: {
      type: 'string',
      enum: ['alta', 'media', 'baixa'],
      description: 'Nível de confiança visual da leitura colorimétrica ou numérica.',
    },
    notes: {
      type: 'string',
      description: 'Observação curta em português (máximo 160 caracteres) sobre a leitura realizada ou orientação para nova foto.',
    },
  },
  required: ['cloro', 'ph', 'alcalinidade', 'acidoCianurico', 'kitType', 'confidence', 'notes'],
};

async function analyzeWithRetry(
  ai: GoogleGenAI,
  base64: string,
  mimeType: string,
  chlorineFree: boolean
): Promise<string> {
  const userPrompt = chlorineFree
    ? 'Analise a foto deste estojo/fita/medidor de teste de água de piscina. Observação: esta piscina está marcada como sem cloro (tratamento alternativo), portanto confirme cuidadosamente se o tubo/almofada de cloro está zerado ou incolor. Retorne o JSON com os parâmetros identificados.'
    : 'Analise a foto deste estojo/fita/medidor de teste de água de piscina e retorne o JSON com os valores lidos para Cloro, pH, Alcalinidade e Ácido Cianúrico.';

  let lastError: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const interaction = await ai.interactions.create({
        model: 'gemini-helium',
        system_instruction: SYSTEM_INSTRUCTION,
        input: [
          {
            type: 'image',
            mime_type: mimeType,
            data: base64,
          },
          {
            type: 'text',
            text: userPrompt,
          },
        ],
        generation_config: {
          thinking_level: 'medium',
        },
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: RESPONSE_SCHEMA,
        },
        store: false,
      });

      const outputText = interaction.output_text?.trim();
      if (!outputText) {
        throw new Error('O serviço de leitura não retornou dados estruturados.');
      }
      return outputText;
    } catch (err: any) {
      lastError = err;
      const status = Number(err?.status || err?.code || 0);
      // Não faz retry em erros de cliente/autenticação/quota
      if (status === 400 || status === 401 || status === 403 || status === 404 || status === 429) {
        throw err;
      }
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 750));
      }
    }
  }
  throw lastError;
}

export function registerWaterTestRoutes(app: Express, supabaseAdmin: SupabaseClient) {
  app.post('/api/visits/analyze-water-test', async (req: Request, res: Response) => {
    const actor = await authenticateRequest(req, supabaseAdmin);
    if (!actor) {
      return res.status(401).json({
        success: false,
        error: 'Autenticação obrigatória para usar a leitura do estojo.',
      });
    }
    if (!['admin', 'manager', 'employee'].includes(actor.role)) {
      return res.status(403).json({
        success: false,
        error: 'Permissão insuficiente para realizar esta ação.',
      });
    }

    const ai = getGeminiClient();
    if (!ai) {
      return res.status(503).json({
        success: false,
        error: 'Serviço de leitura automática não configurado no servidor (chave da API ausente). Preencha os parâmetros manualmente.',
      });
    }

    const { imageBase64, mimeType, chlorineFree } = req.body || {};
    if (typeof imageBase64 !== 'string' || !imageBase64.trim()) {
      return res.status(400).json({
        success: false,
        error: 'Envie uma foto válida do estojo de teste.',
      });
    }

    const extracted = extractBase64Payload(imageBase64, typeof mimeType === 'string' ? mimeType : undefined);
    if (!extracted) {
      return res.status(400).json({
        success: false,
        error: 'Imagem inválida ou muito grande (aceito JPEG, PNG ou WebP até 6 MB).',
      });
    }

    try {
      const rawJson = await analyzeWithRetry(
        ai,
        extracted.base64,
        extracted.mimeType,
        Boolean(chlorineFree)
      );

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(rawJson);
      } catch {
        const jsonMatch = rawJson.match(/\{[\s\S]*\}/);
        if (!jsonMatch) {
          throw new Error('Não foi possível interpretar o resultado da leitura.');
        }
        parsed = JSON.parse(jsonMatch[0]);
      }

      const parameters = {
        cloro: sanitizeNumericParam(parsed.cloro, 0, 20, 2),
        ph: sanitizeNumericParam(parsed.ph, 4.0, 10.5, 2),
        alcalinidade: sanitizeNumericParam(parsed.alcalinidade, 0, 500, 0),
        acidoCianurico: sanitizeNumericParam(parsed.acidoCianurico, 0, 300, 0),
      };

      const detected = Boolean(
        parameters.cloro ||
        parameters.ph ||
        parameters.alcalinidade ||
        parameters.acidoCianurico
      );

      const kitType = normalizeKitType(parsed.kitType);
      const confidence: WaterScanConfidence = detected
        ? normalizeConfidence(parsed.confidence)
        : 'baixa';

      const rawNotes = typeof parsed.notes === 'string' ? parsed.notes.trim().slice(0, 220) : '';
      const notes =
        rawNotes ||
        (detected
          ? 'Leitura concluída. Confira os valores na tela e ajuste manualmente se necessário.'
          : 'Não foi possível identificar os valores no estojo. Tente fotografar com boa luz contra um fundo claro.');

      const result: WaterTestAnalysisResult = {
        detected,
        parameters,
        kitType,
        confidence,
        notes,
      };

      return res.json({ success: true, ...result });
    } catch (err: any) {
      const status = Number(err?.status || err?.code || 0);
      const msg = String(err?.message || 'Erro ao analisar a foto do estojo de teste.');
      console.error('[WaterTestAnalyzer] Falha na leitura:', status || '', msg);

      if (status === 401 || status === 403 || msg.includes('API_KEY_INVALID') || msg.includes('PERMISSION_DENIED')) {
        return res.status(502).json({
          success: false,
          error: 'Chave da API de leitura recusada. Verifique a chave em Settings > Secrets ou preencha os valores manualmente.',
        });
      }
      if (status === 429 || msg.includes('RESOURCE_EXHAUSTED')) {
        return res.status(429).json({
          success: false,
          error: 'Limite temporário de leituras atingido. Aguarde alguns instantes ou preencha os parâmetros manualmente.',
        });
      }

      return res.status(502).json({
        success: false,
        error: 'Não foi possível analisar a foto agora. Tente novamente ou preencha os parâmetros manualmente.',
      });
    }
  });
}

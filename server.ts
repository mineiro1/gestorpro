import express from "express";
import { createServer as createViteServer } from "vite";
import path from "path";
import cors from "cors";
import compression from "compression";
import { MercadoPagoConfig, Preference, Payment } from "mercadopago";
import * as dotenv from 'dotenv';
import fs from 'fs';
import crypto from 'crypto';
import { createClient } from '@supabase/supabase-js';

dotenv.config();

import { getBrazilianPhoneVariations } from './src/lib/phoneUtils';
import { authenticateRequest, registerNfseRoutes, sanitizeIdSegment, type AuthenticatedActor } from './server/nfseService';
import { registerPartnerRoutes } from './server/partnersService';
import { registerWaterTestRoutes } from './server/waterTestAnalyzer';
import { registerQuoteRoutes } from './server/quotesService';

const supabaseUrl = (process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL || '').trim();
const supabaseServiceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();

if (!supabaseUrl || !supabaseServiceKey) {
  console.error('[Server] VITE_SUPABASE_URL ou SUPABASE_SERVICE_ROLE_KEY não configurados nas variáveis de ambiente.');
}

import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
let fcmInitialized = false;
try {
  if (getApps().length > 0) {
    fcmInitialized = true;
  } else {
    let serviceAccount: any = null;
    if (fs.existsSync('./service-account.json')) {
      try {
        serviceAccount = JSON.parse(fs.readFileSync('./service-account.json', 'utf8'));
      } catch (e) {}
    } else if (process.env.FIREBASE_SERVICE_ACCOUNT) {
      try {
        const raw = process.env.FIREBASE_SERVICE_ACCOUNT.trim();
        serviceAccount = raw.startsWith('{') ? JSON.parse(raw) : JSON.parse(Buffer.from(raw, 'base64').toString('utf-8'));
      } catch (e) {}
    }

    if (serviceAccount && serviceAccount.private_key) {
      initializeApp({
        credential: cert(serviceAccount)
      });
      fcmInitialized = true;
      console.log("Firebase Admin Initialized for Push Notifications (Project: " + serviceAccount.project_id + ")");
    } else {
      console.warn("[Push Server] FIREBASE_SERVICE_ACCOUNT não configurado; notificações push FCM desativadas até configurar o segredo.");
    }
  }
} catch (e: any) {
  console.log("Error initializing Firebase Admin:", e.message);
}

const supabaseAdmin = createClient(
  supabaseUrl || 'https://placeholder.supabase.co',
  supabaseServiceKey || 'missing-service-role-key',
  {
    auth: {
      autoRefreshToken: false,
      persistSession: false
    }
  }
);

process.on('uncaughtException', (err) => {
  console.error('[Process] Uncaught Exception:', err);
});
process.on('unhandledRejection', (reason, promise) => {
  console.error('[Process] Unhandled Rejection at:', promise, 'reason:', reason);
});

async function startServer() {
  const app = express();
  const portArgIndex = process.argv.indexOf("--port");
  const parsedPort = portArgIndex !== -1 && process.argv[portArgIndex + 1] ? parseInt(process.argv[portArgIndex + 1], 10) : undefined;
  const PORT = Number(process.env.PORT) || parsedPort || 3000;

  app.use(cors());
  // Compressão HTTP Gzip/Deflate para JS, CSS, HTML e respostas JSON (reduz ~70-80% do tráfego no Render)
  app.use(compression({
    threshold: 1024,
    level: 6,
    filter: (req, res) => {
      if (req.headers['x-no-compression']) return false;
      const contentType = String(res.getHeader('Content-Type') || '');
      if (contentType.includes('text/event-stream')) return false;
      return compression.filter(req, res);
    },
  }));
  app.use(express.json({ limit: '50mb' }));
  app.use(express.urlencoded({ limit: '50mb', extended: true }));

  app.use((req, res, next) => {
    console.log(`[${req.method}] ${req.url}`);
    next();
  });

  const requireAuth = async (
    req: express.Request,
    res: express.Response,
    allowedRoles?: Array<AuthenticatedActor['role']>
  ): Promise<AuthenticatedActor | null> => {
    const actor = await authenticateRequest(req, supabaseAdmin);
    if (!actor) {
      res.status(401).json({ success: false, error: 'Autenticação obrigatória.' });
      return null;
    }
    if (allowedRoles && !allowedRoles.includes(actor.role)) {
      res.status(403).json({ success: false, error: 'Permissão insuficiente para esta ação.' });
      return null;
    }
    return actor;
  };

  const hasValidCronSecret = (req: express.Request): boolean => {
    const configured = (process.env.CRON_SECRET || '').trim();
    if (!configured) return false;
    const headerSecret = String(req.headers['x-cron-secret'] || '').trim();
    const authHeader = String(req.headers.authorization || '');
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const candidate = headerSecret || bearer;
    if (!candidate || candidate.length !== configured.length) return false;
    try {
      return crypto.timingSafeEqual(Buffer.from(candidate), Buffer.from(configured));
    } catch {
      return false;
    }
  };

  const isSafeExternalHttpUrl = (rawUrl: string): boolean => {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
      const host = parsed.hostname.toLowerCase();
      if (
        !host ||
        host === 'localhost' ||
        host === '0.0.0.0' ||
        host === '::1' ||
        host.endsWith('.local') ||
        host.endsWith('.internal') ||
        host === 'metadata.google.internal' ||
        /^127\./.test(host) ||
        /^10\./.test(host) ||
        /^169\.254\./.test(host) ||
        /^192\.168\./.test(host) ||
        /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
        /^fc|^fd|^fe80/i.test(host)
      ) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  };

  // API Routes
  app.get("/api/health", (req, res) => {
    res.status(200).json({ status: "ok", uptime: Math.floor(process.uptime()), timestamp: new Date().toISOString() });
  });

  app.get("/api/test-db", async (req, res) => {
    const actor = await requireAuth(req, res, ['admin']);
    if (!actor) return;
    try {
      const { data, error } = await supabaseAdmin.from("users").select("id").limit(1);
      if (error) {
         return res.json({ status: "error", message: error.message, code: error.code });
      }
      return res.json({ status: "success", rows: data.length });
    } catch(e: any) {
      return res.json({ status: "exception", message: e.message });
    }
  });

  // ==========================================
  // GESTÃO DE DESPESAS DA EMPRESA & COMPROVANTES
  // ==========================================
  const uploadsDir = path.join(process.cwd(), 'public', 'uploads', 'receipts');
  if (!fs.existsSync(uploadsDir)) {
    try { fs.mkdirSync(uploadsDir, { recursive: true }); } catch(e) {}
  }
  app.use('/uploads', express.static(path.join(process.cwd(), 'public', 'uploads'), {
    maxAge: '30d',
    etag: true,
    lastModified: true,
    setHeaders: (res) => {
      res.setHeader('Cache-Control', 'public, max-age=2592000');
    },
  }));

  const expensesDataDir = path.join(process.cwd(), 'data');
  if (!fs.existsSync(expensesDataDir)) {
    try { fs.mkdirSync(expensesDataDir, { recursive: true }); } catch(e) {}
  }

  // 1. Upload de Comprovante de Despesa (Câmera ou Galeria)
  app.post("/api/expenses/upload-receipt", async (req, res) => {
    const actor = await requireAuth(req, res, ['admin', 'manager']);
    if (!actor) return;
    try {
      const { fileBase64, fileName, mimeType } = req.body;
      if (!fileBase64) {
        return res.status(400).json({ success: false, message: "Arquivo não enviado" });
      }

      const cleanBase64 = fileBase64.includes(',') ? fileBase64.split(',')[1] : fileBase64;
      const buffer = Buffer.from(cleanBase64, 'base64');

      const ext = fileName?.split('.').pop()?.toLowerCase() || 'jpg';
      const safeExt = ['jpg', 'jpeg', 'png', 'webp', 'pdf'].includes(ext) ? ext : 'jpg';
      const fileId = `comprovante_${Date.now()}_${Math.random().toString(36).substring(2, 7)}.${safeExt}`;
      const effectiveMime = mimeType || (safeExt === 'png' ? 'image/png' : safeExt === 'pdf' ? 'application/pdf' : 'image/jpeg');

      let publicUrl: string | null = null;

      // 1. Upload no Supabase Storage (Bucket chat-media que é público e compartilhado entre todos os aparelhos)
      try {
        const storagePath = `comprovantes/${fileId}`;
        const { error: uploadErr } = await supabaseAdmin.storage
          .from('chat-media')
          .upload(storagePath, buffer, {
            contentType: effectiveMime,
            upsert: true
          });

        if (!uploadErr) {
          const { data: pubData } = supabaseAdmin.storage.from('chat-media').getPublicUrl(storagePath);
          publicUrl = pubData?.publicUrl || null;
          console.log(`[Expenses API] Comprovante salvo com sucesso no Supabase Storage: ${publicUrl}`);
        } else {
          console.warn('[Expenses API] Erro ao enviar para Supabase Storage:', uploadErr.message);
        }
      } catch (stErr: any) {
        console.warn('[Expenses API] Exceção no Supabase Storage:', stErr.message);
      }

      // 2. Gravação de segurança no disco local
      try {
        const localFilePath = path.join(uploadsDir, fileId);
        fs.writeFileSync(localFilePath, buffer);
        if (!publicUrl) {
          publicUrl = `/uploads/receipts/${fileId}`;
          console.log(`[Expenses API] Usando comprovante local: ${publicUrl}`);
        }
      } catch (fsErr: any) {
        console.warn('[Expenses API] Erro ao salvar comprovante no disco local:', fsErr.message);
      }

      if (!publicUrl) {
        publicUrl = `data:${effectiveMime};base64,${cleanBase64}`;
      }

      return res.json({ success: true, url: publicUrl });
    } catch (err: any) {
      console.error('[Expenses API] Erro no upload do comprovante:', err);
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // Helper para verificar se a tabela 'expenses' já existe no Supabase
  let hasExpensesTable: boolean | null = null;
  async function checkExpensesTableExists(): Promise<boolean> {
    if (hasExpensesTable === true) return true;
    try {
      const { error } = await supabaseAdmin.from('expenses').select('id').limit(1);
      if (!error) {
        hasExpensesTable = true;
        return true;
      }
      if (error && error.message && error.message.includes('schema cache')) {
        hasExpensesTable = false;
        return false;
      }
    } catch (e) {
      hasExpensesTable = false;
    }
    return false;
  }

  // 2. Buscar Despesas da Empresa (Leitura direta e autoritativa da tabela no banco de dados)
  app.get("/api/expenses", async (req, res) => {
    const actor = await requireAuth(req, res, ['admin', 'manager']);
    if (!actor) return;
    try {
      const adminId = actor.adminId;
      const safeAdminFileId = sanitizeIdSegment(adminId) || 'default';
      const isTableReady = await checkExpensesTableExists();

      // Fonte de Verdade Primária e Absoluta: Tabela 'expenses' no Supabase
      if (isTableReady) {
        try {
          const { data, error } = await supabaseAdmin
            .from('expenses')
            .select('*')
            .eq('admin_id', adminId)
            .order('date', { ascending: false });

          // Se a tabela respondeu com sucesso (mesmo que vazia com []), esse é o estado REAL do banco
          if (!error && Array.isArray(data)) {
            const list = data.map((r: any) => ({
              id: r.id,
              adminId: r.admin_id || adminId,
              description: r.description || '',
              amount: Number(r.amount) || 0,
              date: r.date || '',
              category: r.category || 'Geral',
              receiptUrl: r.receipt_url || r.receiptUrl || null,
              created_at: r.created_at
            }));

            // Mantém backup em disco sincronizado com a verdade do banco
            const diskFile = path.join(expensesDataDir, `expenses_${safeAdminFileId}.json`);
            try {
              fs.writeFileSync(diskFile, JSON.stringify(list, null, 2), 'utf8');
            } catch {}

            return res.json({ success: true, expenses: list, source: 'table_expenses' });
          }
        } catch (tblErr: any) {
          console.warn('[Expenses API] Erro ao consultar tabela expenses:', tblErr.message);
        }
      }

      // Fallback de emergência (APENAS se a tabela expenses falhar estruturalmente ou não existir)
      let fallbackList: any[] = [];
      try {
        const { data: rows } = await supabaseAdmin
          .from('settings')
          .select('id, monthlyprice, updated_at')
          .like('id', 'expense_%');

        if (rows && rows.length > 0) {
          for (const r of rows) {
            try {
              if (r.id.includes('__meta_')) {
                const b64 = r.id.split('__meta_')[1];
                const parsed = JSON.parse(Buffer.from(b64, 'base64').toString('utf-8'));
                if (!parsed.adminId || parsed.adminId === adminId) {
                  fallbackList.push({
                    id: parsed.id || r.id,
                    adminId: parsed.adminId || adminId,
                    description: parsed.description || 'Despesa',
                    amount: Number(r.monthlyprice || parsed.amount || 0),
                    date: parsed.date || (r.updated_at ? r.updated_at.split('T')[0] : ''),
                    category: parsed.category || 'Geral',
                    receiptUrl: parsed.receiptUrl || null,
                    created_at: parsed.created_at || r.updated_at
                  });
                }
              }
            } catch (pErr) {}
          }
        }
      } catch (settingsErr: any) {
        console.warn('[Expenses API] Erro ao consultar settings:', settingsErr.message);
      }

      fallbackList.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
      return res.json({ success: true, expenses: fallbackList, source: 'fallback' });
    } catch (err: any) {
      console.error('[Expenses API] Erro ao buscar despesas:', err);
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // 3. Cadastrar ou Atualizar Despesa (Salva em tabela no banco de dados e notifica aparelhos)
  app.post("/api/expenses", async (req, res) => {
    const actor = await requireAuth(req, res, ['admin', 'manager']);
    if (!actor) return;
    try {
      const expense = req.body;
      const adminId = actor.adminId;
      const safeAdminFileId = sanitizeIdSegment(adminId) || 'default';
      const expenseId = expense.id || `exp_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

      const fullExpense = {
        ...expense,
        adminId,
        id: expenseId,
        created_at: expense.created_at || new Date().toISOString()
      };

      const isTableReady = await checkExpensesTableExists();

      // 1. Gravação direta na tabela dedicada 'expenses' (Fonte Primária)
      if (isTableReady) {
        try {
          const { error: insErr } = await supabaseAdmin
            .from('expenses')
            .upsert({
              id: fullExpense.id,
              admin_id: adminId,
              description: fullExpense.description,
              amount: fullExpense.amount,
              date: fullExpense.date,
              category: fullExpense.category || 'Geral',
              receipt_url: fullExpense.receiptUrl || null,
              created_at: fullExpense.created_at,
              updated_at: new Date().toISOString()
            });

          if (!insErr) {
            console.log(`[Expenses API] Despesa salva na tabela 'expenses': ${fullExpense.id}`);
          }
        } catch (tblErr: any) {
          console.warn('[Expenses API] Falha ao gravar em expenses:', tblErr.message);
        }
      }

      // 2. Gravação redundante na tabela 'users' (whatsapp_settings.expenses)
      try {
        const { data: userRow } = await supabaseAdmin
          .from('users')
          .select('whatsapp_settings')
          .eq('id', adminId)
          .maybeSingle();

        const wa = userRow?.whatsapp_settings || {};
        const currentList: any[] = Array.isArray(wa.expenses) ? [...wa.expenses] : [];

        const idx = currentList.findIndex(e => e.id === expenseId);
        if (idx >= 0) {
          currentList[idx] = fullExpense;
        } else {
          currentList.unshift(fullExpense);
        }

        await supabaseAdmin
          .from('users')
          .update({
            whatsapp_settings: {
              ...wa,
              expenses: currentList
            }
          })
          .eq('id', adminId);

        // Grava no backup em disco
        const diskFile = path.join(expensesDataDir, `expenses_${safeAdminFileId}.json`);
        fs.writeFileSync(diskFile, JSON.stringify(currentList, null, 2), 'utf8');
      } catch (uErr: any) {
        console.warn('[Expenses API] Erro ao atualizar users:', uErr.message);
      }

      // 3. Broadcast Realtime para todos os aparelhos conectados (celular e navegador)
      try {
        await supabaseAdmin.channel(`realtime-expenses-${adminId}`).send({
          type: 'broadcast',
          event: 'expense_saved',
          payload: fullExpense
        });
      } catch (bcErr) {}

      console.log(`[Expenses API] Despesa persistida com sucesso: R$ ${fullExpense.amount} - ${fullExpense.description}`);
      return res.json({ success: true, expense: fullExpense });
    } catch (err: any) {
      console.error('[Expenses API] Erro ao cadastrar despesa:', err);
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // 4. Deletar Despesa no banco de dados (Exclusão total e imediata em todas as camadas)
  app.delete("/api/expenses/:id", async (req, res) => {
    const actor = await requireAuth(req, res, ['admin', 'manager']);
    if (!actor) return;
    try {
      const { id } = req.params;
      const adminId = actor.adminId;
      const safeAdminFileId = sanitizeIdSegment(adminId) || 'default';

      // 1. Deletar da tabela 'expenses' (autoritativa e isolada por admin)
      try {
        await supabaseAdmin.from('expenses').delete().eq('id', id).eq('admin_id', adminId);
        console.log(`[Expenses API] Linha deletada da tabela 'expenses': ${id}`);
      } catch (e: any) {
        console.warn('[Expenses API] Erro ao deletar de expenses:', e.message);
      }

      // 2. Deletar TODAS as linhas na tabela 'settings' vinculadas a esse ID (limpeza profunda)
      try {
        const { data: setRows } = await supabaseAdmin.from('settings').select('id').like('id', 'expense_%');
        if (setRows && setRows.length > 0) {
          const idsToDelete: string[] = [];
          for (const row of setRows) {
            if (row.id.includes(id)) {
              idsToDelete.push(row.id);
            } else if (row.id.includes('__meta_')) {
              try {
                const b64 = row.id.split('__meta_')[1];
                const parsed = JSON.parse(Buffer.from(b64, 'base64').toString('utf-8'));
                if (parsed.id === id) idsToDelete.push(row.id);
              } catch {}
            } else if (row.id.startsWith(`expense_${adminId}_`)) {
              try {
                const b64 = row.id.replace(`expense_${adminId}_`, '');
                const parsed = JSON.parse(Buffer.from(b64, 'base64').toString('utf-8'));
                if (parsed.id === id) idsToDelete.push(row.id);
              } catch {}
            }
          }
          if (idsToDelete.length > 0) {
            await supabaseAdmin.from('settings').delete().in('id', idsToDelete);
            console.log(`[Expenses API] Removidas ${idsToDelete.length} entradas órfãs da tabela 'settings'`);
          }
        }
      } catch (e: any) {
        console.warn('[Expenses API] Erro ao limpar settings:', e.message);
      }

      // 3. Deletar da tabela 'users' (whatsapp_settings.expenses)
      try {
        const { data: userRow } = await supabaseAdmin
          .from('users')
          .select('whatsapp_settings')
          .eq('id', adminId)
          .maybeSingle();

        const wa = userRow?.whatsapp_settings || {};
        if (Array.isArray(wa.expenses)) {
          const updatedList = wa.expenses.filter((e: any) => e.id !== id);

          await supabaseAdmin
            .from('users')
            .update({
              whatsapp_settings: {
                ...wa,
                expenses: updatedList
              }
            })
            .eq('id', adminId);

          const diskFile = path.join(expensesDataDir, `expenses_${safeAdminFileId}.json`);
          fs.writeFileSync(diskFile, JSON.stringify(updatedList, null, 2), 'utf8');
        }
      } catch (e: any) {
        console.warn('[Expenses API] Erro ao limpar users.whatsapp_settings:', e.message);
      }

      // 4. Limpar de data/expenses.json se existir
      try {
        const localFile = path.join(process.cwd(), 'data', 'expenses.json');
        if (fs.existsSync(localFile)) {
          const content = JSON.parse(fs.readFileSync(localFile, 'utf8'));
          if (content[adminId]) {
            content[adminId] = content[adminId].filter((e: any) => e.id !== id);
            fs.writeFileSync(localFile, JSON.stringify(content, null, 2), 'utf8');
          }
        }
      } catch (e) {}

      // 5. Broadcast Realtime para todos os aparelhos conectados (celular e navegador)
      try {
        await supabaseAdmin.channel(`realtime-expenses-${adminId}`).send({
          type: 'broadcast',
          event: 'expense_deleted',
          payload: { id, adminId }
        });
      } catch (bcErr) {}

      console.log(`[Expenses API] Despesa excluída com sucesso em todas as camadas e broadcast enviado: ${id}`);
      return res.json({ success: true, deletedId: id });
    } catch (err: any) {
      console.error('[Expenses API] Erro ao deletar despesa:', err);
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // Endpoint de Resolução de Login e Senha para o Portal do Cliente
  // Suporta com precisão os 4 formatos de telefone do Brasil:
  // 1. AstraCalls: DDI 55 + DDD + 8 dígitos (ex: 551187654321)
  // 2. Com DDI e com 9: DDI 55 + DDD + 9 dígitos (ex: 5511987654321)
  // 3. Sem DDI com 9: DDD + 9 dígitos (ex: 11987654321)
  // 4. Sem DDI sem 9: DDD + 8 dígitos (ex: 1187654321)
  app.post("/api/auth/client-resolve", async (req, res) => {
    try {
      const { login, password } = req.body || {};
      const cleanLogin = String(login || '').trim();
      const targetPassword = String(password || '').trim();
      if (!cleanLogin || !targetPassword) {
        return res.status(400).json({ success: false, message: "Login e senha são obrigatórios." });
      }

      // Se for email corporativo/pessoal que não é do portal do cliente (ex: servincg@gmail.com)
      if (cleanLogin.includes('@') && !cleanLogin.endsWith('@gestaopro.com') && !cleanLogin.endsWith('@serviplay.com')) {
        return res.json({ success: false, reason: "standard_email" });
      }

      const loginVariations = getBrazilianPhoneVariations(cleanLogin).all;
      const passVariations = getBrazilianPhoneVariations(targetPassword).all;

      // 1. Procurar em 'users'
      const { data: allUsers } = await supabaseAdmin
        .from('users')
        .select('id, name, email, phone, role, client_id, active, admin_id');

      let matchedUser = allUsers?.find(u => {
        const uPhone = (u.phone || '').replace(/\D/g, '');
        const uEmailPrefix = (u.email || '').split('@')[0].replace(/\D/g, '');
        return loginVariations.includes(uPhone) || loginVariations.includes(uEmailPrefix);
      });

      // 2. Se não encontrou em 'users', procurar em 'clients' para primeiro provisionamento
      let wasJustProvisioned = false;
      if (!matchedUser) {
        const { data: allClients } = await supabaseAdmin
          .from('clients')
          .select('id, name, phone, email, active, admin_id');

        const matchedClient = allClients?.find(c => {
          const cPhone = (c.phone || '').replace(/\D/g, '');
          return loginVariations.includes(cPhone);
        });

        if (matchedClient) {
          matchedUser = allUsers?.find(u => u.client_id === matchedClient.id);

          if (!matchedUser) {
            const clientPhoneVariations = getBrazilianPhoneVariations(matchedClient.phone || '').all;
            const passwordMatchesClientPhone = passVariations.some(p => clientPhoneVariations.includes(p));
            if (!passwordMatchesClientPhone) {
              return res.json({ success: false, reason: "credentials_mismatch" });
            }

            const primaryPhone = getBrazilianPhoneVariations(matchedClient.phone || cleanLogin).no55With9 || cleanLogin.replace(/\D/g, '');
            const clientEmail = `${primaryPhone}@gestaopro.com`;
            const defaultPassword = primaryPhone;

            let authUser = null;
            try {
              const { data: newAuth, error: createAuthErr } = await supabaseAdmin.auth.admin.createUser({
                email: clientEmail,
                password: defaultPassword,
                email_confirm: true,
                user_metadata: { name: matchedClient.name, role: 'client' }
              });
              if (newAuth?.user) {
                authUser = newAuth.user;
                wasJustProvisioned = true;
              } else if (createAuthErr?.message?.includes('already registered')) {
                const { data: existingList } = await supabaseAdmin.auth.admin.listUsers();
                authUser = (existingList?.users as any[])?.find((u: any) => u.email === clientEmail);
              }
            } catch (e) {}

            if (authUser) {
              const { data: newUser } = await supabaseAdmin.from('users').upsert({
                id: authUser.id,
                name: matchedClient.name,
                email: clientEmail,
                phone: primaryPhone,
                role: 'client',
                client_id: matchedClient.id,
                admin_id: matchedClient.admin_id,
                active: true
              }).select().single();
              matchedUser = newUser;
            }
          }
        }
      }

      if (!matchedUser) {
        return res.json({ success: false, reason: "credentials_mismatch" });
      }

      if (matchedUser.active === false) {
        return res.status(403).json({ success: false, error: "Esta conta está desativada no momento. Entre em contato com a empresa." });
      }

      // Somente resolve contas do portal do cliente
      if (matchedUser.role === 'client' || matchedUser.client_id) {
        const { data: authUserData } = await supabaseAdmin.auth.admin.getUserById(matchedUser.id);
        const authEmail = authUserData?.user?.email || matchedUser.email || `${matchedUser.phone}@gestaopro.com`;
        const authCheckKey = process.env.VITE_SUPABASE_ANON_KEY || supabaseServiceKey;
        const testClient = createClient(supabaseUrl, authCheckKey, {
          auth: { autoRefreshToken: false, persistSession: false }
        });

        // 1. Verifica a senha exata informada pelo usuário
        const { data: directAuth, error: directErr } = await testClient.auth.signInWithPassword({
          email: authEmail,
          password: targetPassword
        });

        if (!directErr && directAuth?.user) {
          return res.json({
            success: true,
            email: authEmail,
            role: 'client'
          });
        }

        // 2. Se a senha digitada for uma das variações do telefone do cliente,
        // só permite se a conta acabou de ser criada OU se a senha atual do usuário ainda for uma variação do próprio telefone
        // (impede sobrescrever a senha de clientes que já definiram uma senha personalizada)
        const userPhoneVariations = getBrazilianPhoneVariations(matchedUser.phone || '').all;
        const isPhoneMatch = passVariations.some(p => userPhoneVariations.includes(p));

        if (isPhoneMatch) {
          let verifiedDefaultPhonePassword: string | null = wasJustProvisioned ? (userPhoneVariations[0] || targetPassword) : null;

          if (!verifiedDefaultPhonePassword) {
            for (const phoneCandidate of userPhoneVariations) {
              const { data: varAuth, error: varErr } = await testClient.auth.signInWithPassword({
                email: authEmail,
                password: phoneCandidate
              });
              if (!varErr && varAuth?.user) {
                verifiedDefaultPhonePassword = phoneCandidate;
                break;
              }
            }
          }

          if (verifiedDefaultPhonePassword) {
            return res.json({
              success: true,
              email: authEmail,
              password: verifiedDefaultPhonePassword,
              role: 'client'
            });
          }
        }
      }

      return res.json({ success: false, reason: "credentials_mismatch" });
    } catch (err: any) {
      console.error("[client-resolve] Erro:", err);
      return res.status(500).json({ success: false, error: "Erro interno ao validar credenciais." });
    }
  });

  app.post("/api/create-preference", async (req, res) => {
    try {
      const { title, price, quantity, adminId, email, origin } = req.body;

      const mpToken = (process.env.MP_ACCESS_TOKEN || '').trim();
      if (!mpToken) {
        console.error("No MP access token");
        return res.status(500).json({ error: "Mercado Pago access token not configured." });
      }

      const client = new MercadoPagoConfig({ accessToken: mpToken });
      const preference = new Preference(client);

      const response = await preference.create({
        body: {
          items: [
            {
              id: "subscription_monthly",
              title: title,
              quantity: quantity,
              unit_price: Number(price),
              currency_id: "BRL"
            }
          ],
          payer: {
            email: email || "admin@gestaopro.com",
            name: "Cliente",
            surname: "GestãoPro",
          },
          external_reference: adminId, // We use this to identify the user on webhook
          back_urls: {
            success: `${(process.env.PUBLIC_URL || origin || req.headers.origin || 'https://www.rspiscinas.app.br')}/`,
            failure: `${(process.env.PUBLIC_URL || origin || req.headers.origin || 'https://www.rspiscinas.app.br')}/`,
            pending: `${(process.env.PUBLIC_URL || origin || req.headers.origin || 'https://www.rspiscinas.app.br')}/`
          },
          auto_return: "approved",
          notification_url: `${(process.env.PUBLIC_URL || origin || req.headers.origin || 'https://www.rspiscinas.app.br')}/api/mp-webhook`
        }
      });

      console.log(`Success: ${response.id}`);
      res.json({ id: response.id, init_point: response.init_point });
    } catch (error: any) {
      console.error(error);
      console.log(`Error: ${error?.message || JSON.stringify(error)}`);
      res.status(500).json({ error: error?.message || "Failed to create preference" });
    }
  });


async function processPayment(paymentId, adminId) {
  try {
    console.log('Processing payment:', paymentId, 'for admin:', adminId);
    // Check if already processed
    const { data: existing, error: selError } = await supabaseAdmin.from('settings').select('id').eq('id', 'payment_' + paymentId).single();
    if (selError && selError.code !== 'PGRST116') {
        console.error('Error checking existing payment (Possible RLS issue):', selError);
        throw new Error("Failed to check existing payment: " + selError.message);
    }
    
    if (existing) {
      console.log('Payment already processed:', paymentId);
      return;
    }
    
    // Get user
    const { data: userData, error: userError } = await supabaseAdmin.from("users").select("subscription_expires_at").eq("id", adminId).single();
    if (userError) {
       console.error('Error fetching user (Possible RLS issue):', userError);
       throw new Error("Failed to fetch user: " + userError.message);
    }

    let currentExpiry = new Date();
    if (userData && userData.subscription_expires_at) {
       const userExpiry = new Date(userData.subscription_expires_at);
       if (userExpiry > currentExpiry) {
           currentExpiry = userExpiry;
       }
    }
    currentExpiry.setDate(currentExpiry.getDate() + 30);
    
    // Update user
    const { data: updateData, error: updateError } = await supabaseAdmin.from("users").update({
      subscription_status: 'active',
      subscription_expires_at: currentExpiry.toISOString(),
    }).eq('id', adminId).select();
    
    if (!updateError && (!updateData || updateData.length === 0)) {
        throw new Error("Update silent failure: Check if SUPABASE_SERVICE_ROLE_KEY is valid. RLS might have blocked the update.");
    }

    if (updateError) {
        console.error('Error updating user (Possible RLS issue):', updateError);
        throw new Error("Failed to update user: " + updateError.message);
    }
    
    // Mark as processed
    const { error: insError } = await supabaseAdmin.from('settings').insert({ id: 'payment_' + paymentId });
    if (insError) {
        console.error('Error inserting settings (Possible RLS issue):', insError);
        throw new Error("Failed to insert payment record: " + insError.message);
    }
    
    console.log('Successfully processed payment:', paymentId);
  } catch (error) {
    console.error('Critical Error processing payment:', error);
    throw error;
  }
}


  
// In-memory idempotency cache (stores client message IDs for deduplication within 30-120 seconds)
const processedMessageClientIds = new Map<string, { timestamp: number; externalId: string; messageId?: string; success: boolean }>();

// Clean up stale idempotency records periodically
setInterval(() => {
  const now = Date.now();
  for (const [key, val] of processedMessageClientIds.entries()) {
    if (now - val.timestamp > 120000) {
      processedMessageClientIds.delete(key);
    }
  }
}, 60000);

  // Rotina contínua de expurgo de mensagens e sessões expiradas (> 30 min) ou encerradas
  async function cleanupExpiredAndClosedChatMessages() {
    try {
      const now = Date.now();
      const thirtyMinutesAgo = new Date(now - 30 * 60 * 1000).toISOString();

      // 1. Fechar sessões 'open' com mais de 30 minutos e deletar suas mensagens
      const { data: expiredOpenSessions } = await supabaseAdmin
        .from('chat_sessions')
        .select('id, client_id')
        .eq('status', 'open')
        .lt('created_at', thirtyMinutesAgo);

      if (expiredOpenSessions && expiredOpenSessions.length > 0) {
        const expiredIds = expiredOpenSessions.map(s => s.id);
        console.log(`[Chat Expiry Cleaner] Expurgando ${expiredIds.length} sessões abertas há mais de 30 minutos...`);
        await supabaseAdmin.from('chat_messages').delete().in('session_id', expiredIds);
        await supabaseAdmin.from('chat_sessions').update({ 
          status: 'closed', 
          closed_at: new Date().toISOString() 
        }).in('id', expiredIds);
      }

      // 2. Deletar mensagens de sessões que já possuem status 'closed'
      const { data: closedSessions } = await supabaseAdmin
        .from('chat_sessions')
        .select('id')
        .eq('status', 'closed');

      if (closedSessions && closedSessions.length > 0) {
        const closedIds = closedSessions.map(s => s.id);
        await supabaseAdmin.from('chat_messages').delete().in('session_id', closedIds);
      }
    } catch (e: any) {
      console.warn('[Chat Expiry Cleaner] Erro na limpeza periódica:', e.message);
    }
  }

  // Executar limpeza contínua a cada 30 segundos
  setInterval(cleanupExpiredAndClosedChatMessages, 30000);

  // Mutex e caches globais para impedir concorrência e duplicação de mensagens AstraCalls
  const activeSyncSessions = new Set<string>();
  const globalProcessedAstraIds = new Map<string, number>();
  const globalProcessedContentHashes = new Map<string, number>();

  function pruneGlobalProcessedSets() {
    const now = Date.now();
    for (const [k, time] of globalProcessedAstraIds.entries()) {
      if (now - time > 15 * 60 * 1000) globalProcessedAstraIds.delete(k);
    }
    for (const [k, time] of globalProcessedContentHashes.entries()) {
      if (now - time > 15 * 60 * 1000) globalProcessedContentHashes.delete(k);
    }
  }

  // Cache em memória de mídias baixadas/processadas do WhatsApp para evitar downloads repetidos
  const downloadedMediaCache = new Map<string, string>();

  async function decryptWhatsAppBuffer(encBuffer: Buffer, mediaKeyBase64: string, type: 'image' | 'audio' | 'video' | 'document'): Promise<Buffer> {
    const mediaKey = Buffer.from(mediaKeyBase64, 'base64');
    const infoMap: Record<string, string> = {
      image: 'WhatsApp Image Keys',
      audio: 'WhatsApp Audio Keys',
      video: 'WhatsApp Video Keys',
      document: 'WhatsApp Document Keys'
    };
    const info = infoMap[type] || 'WhatsApp Image Keys';
    const expanded = Buffer.from(crypto.hkdfSync('sha256', mediaKey, Buffer.alloc(32), info, 112));
    const iv = expanded.subarray(0, 16);
    const cipherKey = expanded.subarray(16, 48);
    const ciphertext = encBuffer.subarray(0, encBuffer.length - 10);
    const decipher = crypto.createDecipheriv('aes-256-cbc', cipherKey, iv);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  }

  async function resolveAndUploadWhatsAppMedia(rawMsg: any, messageIdKey?: string): Promise<{ mediaUrl?: string; thumbnail?: string }> {
    try {
      if (messageIdKey && downloadedMediaCache.has(messageIdKey)) {
        return { mediaUrl: downloadedMediaCache.get(messageIdKey)! };
      }

      let inner: any = null;
      let mediaType: 'image' | 'audio' | 'video' | 'document' | null = null;
      let ext = 'bin';
      let mime = 'application/octet-stream';

      const candidate = rawMsg?.raw || rawMsg?.message || rawMsg?.msgContent || rawMsg;
      
      let unwrapped = candidate;
      if (unwrapped?.ephemeralMessage?.message) unwrapped = unwrapped.ephemeralMessage.message;
      if (unwrapped?.viewOnceMessage?.message) unwrapped = unwrapped.viewOnceMessage.message;
      if (unwrapped?.viewOnceMessageV2?.message) unwrapped = unwrapped.viewOnceMessageV2.message;
      if (unwrapped?.documentWithCaptionMessage?.message) unwrapped = unwrapped.documentWithCaptionMessage.message;

      if (unwrapped?.imageMessage) {
        inner = unwrapped.imageMessage;
        mediaType = 'image';
        ext = 'jpg';
        mime = inner.mimetype || 'image/jpeg';
      } else if (unwrapped?.audioMessage) {
        inner = unwrapped.audioMessage;
        mediaType = 'audio';
        ext = 'ogg';
        mime = inner.mimetype || 'audio/ogg';
      } else if (unwrapped?.videoMessage) {
        inner = unwrapped.videoMessage;
        mediaType = 'video';
        ext = 'mp4';
        mime = inner.mimetype || 'video/mp4';
      } else if (unwrapped?.documentMessage) {
        inner = unwrapped.documentMessage;
        mediaType = 'document';
        ext = (inner.fileName?.split('.').pop() || 'pdf').toLowerCase().replace(/[^a-z0-9]/g, '');
        mime = inner.mimetype || 'application/pdf';
      }

      const directUrl = rawMsg.mediaUrl || rawMsg.url || inner?.url || inner?.URL;
      if (directUrl && (directUrl.startsWith('http://') || directUrl.startsWith('https://')) && !directUrl.includes('whatsapp.net')) {
        if (messageIdKey) downloadedMediaCache.set(messageIdKey, directUrl);
        return { mediaUrl: directUrl };
      }

      let thumbnail = '';
      if (inner?.JPEGThumbnail) {
        thumbnail = `data:image/jpeg;base64,${inner.JPEGThumbnail}`;
      }

      if (!inner || !mediaType) {
        return thumbnail ? { mediaUrl: thumbnail, thumbnail } : {};
      }

      const downloadUrl = inner.URL || inner.url || (inner.directPath ? `https://mmg.whatsapp.net${inner.directPath}` : '');
      const mediaKey = inner.mediaKey;

      if (downloadUrl && mediaKey) {
        try {
          const resp = await fetch(downloadUrl);
          if (resp.ok) {
            const encBuffer = Buffer.from(await resp.arrayBuffer());
            const decryptedBuffer = await decryptWhatsAppBuffer(encBuffer, mediaKey, mediaType);

            const fileName = `wa_${mediaType}_${Date.now()}_${Math.random().toString(36).substring(2, 7)}.${ext}`;
            const { error: uploadErr } = await supabaseAdmin.storage
              .from('chat-media')
              .upload(fileName, decryptedBuffer, {
                contentType: mime,
                upsert: true
              });

            if (!uploadErr) {
              const { data: pubData } = supabaseAdmin.storage.from('chat-media').getPublicUrl(fileName);
              if (pubData?.publicUrl) {
                if (messageIdKey) downloadedMediaCache.set(messageIdKey, pubData.publicUrl);
                return { mediaUrl: pubData.publicUrl, thumbnail };
              }
            } else {
              console.warn('[WhatsApp Media Storage] Erro ao enviar para o bucket chat-media:', uploadErr.message);
            }
          }
        } catch (dlErr: any) {
          console.warn('[WhatsApp Media Storage] Falha no download/descriptografia:', dlErr.message);
        }
      }

      if (thumbnail && mediaType === 'image') {
        if (messageIdKey) downloadedMediaCache.set(messageIdKey, thumbnail);
        return { mediaUrl: thumbnail, thumbnail };
      }

      return { thumbnail };
    } catch (err: any) {
      console.warn('[WhatsApp Media Processor] Erro no processamento de mídia:', err.message);
      return {};
    }
  }

  // Valida estritamente se um colaborador pode receber notificação de chat:
  // 1. O colaborador deve ter ABERTO a conversa com o cliente (sessão 'open' com employee_id correspondente)
  // 2. O tempo de 30 minutos NÃO pode estar finalizado
  // 3. A visita deste cliente no dia de hoje NÃO pode estar finalizada
  async function canNotifyEmployeeForChat(
    employeeId: string,
    clientId: string,
    session: any
  ): Promise<boolean> {
    try {
      if (!employeeId || !clientId) return false;

      // 1. Checa se o usuário é colaborador ou admin
      const { data: userRow } = await supabaseAdmin
        .from('users')
        .select('id, role')
        .eq('id', employeeId)
        .maybeSingle();

      if (userRow?.role === 'admin' || userRow?.role === 'superadmin') {
        return true; // Administradores recebem normalmente
      }

      // REGRA 1: Colaborador precisa ter ABERTO o chat com este cliente
      if (!session || session.status !== 'open') {
        console.log(`[Push Filter] Colaborador ${employeeId} ignorado: Sem sessão aberta para o cliente ${clientId}.`);
        return false;
      }

      if (session.employee_id !== employeeId) {
        console.log(`[Push Filter] Colaborador ${employeeId} ignorado: Sessão não foi aberta por este colaborador.`);
        return false;
      }

      // REGRA 2: Janela de 30 minutos NÃO pode estar expirada
      const now = Date.now();
      const sessionStartMs = session.created_at ? new Date(session.created_at).getTime() : 0;
      if (!sessionStartMs || (now - sessionStartMs) > 30 * 60 * 1000) {
        console.log(`[Push Filter] Colaborador ${employeeId} ignorado: Janela de 30 minutos expirou.`);
        return false;
      }

      // REGRA 3: A visita NÃO pode estar finalizada
      const todayDateStr = new Date().toISOString().split('T')[0];

      // a) Se a sessão possui visit_id vinculado
      if (session.visit_id) {
        const { data: vRecord } = await supabaseAdmin
          .from('visits')
          .select('id, status')
          .eq('id', session.visit_id)
          .maybeSingle();

        if (vRecord && ['finalizada', 'realizada', 'concluida', 'completed'].includes(vRecord.status)) {
          console.log(`[Push Filter] Colaborador ${employeeId} ignorado: Visita vinculada ${session.visit_id} está finalizada.`);
          return false;
        }
      }

      // b) Se existe visita concluída para este cliente na data de hoje
      const { data: completedVisitsToday } = await supabaseAdmin
        .from('visits')
        .select('id, status, time, date')
        .eq('client_id', clientId)
        .in('status', ['finalizada', 'realizada', 'concluida', 'completed'])
        .or(`time.eq.${todayDateStr},date.gte.${todayDateStr}`);

      if (completedVisitsToday && completedVisitsToday.length > 0) {
        console.log(`[Push Filter] Colaborador ${employeeId} ignorado: Visita de hoje do cliente ${clientId} já foi finalizada.`);
        return false;
      }

      // c) Se existe serviço avulso concluído hoje para este cliente
      const { data: completedJobsToday } = await supabaseAdmin
        .from('oneoffjobs')
        .select('id, status, date')
        .eq('client_id', clientId)
        .eq('status', 'concluido')
        .gte('date', todayDateStr);

      if (completedJobsToday && completedJobsToday.length > 0) {
        console.log(`[Push Filter] Colaborador ${employeeId} ignorado: Serviço avulso de hoje do cliente ${clientId} já foi finalizado.`);
        return false;
      }

      return true;
    } catch (err: any) {
      console.warn('[canNotifyEmployeeForChat] Erro na validação:', err);
      return false;
    }
  }

  // Sincronização direta e bidirecional de mensagens AstraCalls para sessões ativas (< 30 min)
  async function syncAstraCallsIncomingMessages({ clientId, sessionId, waSettings }: { clientId?: string; sessionId?: string; waSettings?: any } = {}) {
    const lockKey = String(sessionId || clientId || 'default');
    if (activeSyncSessions.has(lockKey)) {
      return { synced: 0, reason: 'already_syncing' };
    }
    activeSyncSessions.add(lockKey);
    pruneGlobalProcessedSets();

    try {
      const astracallsUrl = (waSettings?.astracallsUrl || process.env.ASTRACALLS_URL || 'https://calls.rspiscinas.app.br').trim().replace(/\/$/, '');
      const astracallsApiKey = waSettings?.astracallsApiKey || process.env.ASTRACALLS_API_KEY || '';
      const astraSessionId = (waSettings?.astracallsSessionId && waSettings.astracallsSessionId !== '8090cca3add0b8eb3e41efb9eec363e4')
        ? waSettings.astracallsSessionId
        : '757dd05190fdb99d166f4e1651fb4963';

      let session: any = null;
      if (sessionId) {
        const { data } = await supabaseAdmin.from('chat_sessions').select('*').eq('id', sessionId).maybeSingle();
        session = data;
      } else if (clientId) {
        const { data } = await supabaseAdmin.from('chat_sessions').select('*').eq('client_id', clientId).eq('status', 'open').order('created_at', { ascending: false }).limit(1);
        session = data?.[0];
      }

      if (!session || session.status !== 'open') {
        return { synced: 0, reason: 'no_open_session' };
      }

      const sessionStartMs = new Date(session.created_at).getTime();
      const now = Date.now();
      if (now - sessionStartMs > 30 * 60 * 1000) {
        await supabaseAdmin.from('chat_messages').delete().eq('session_id', session.id);
        await supabaseAdmin.from('chat_sessions').update({ status: 'closed', closed_at: new Date().toISOString() }).eq('id', session.id);
        return { synced: 0, reason: 'session_expired' };
      }

      const targetClientId = clientId || session.client_id;
      let client: any = null;
      const { data: cRow } = await supabaseAdmin.from('clients').select('id, name, phone, local_phone, admin_id, employee_id').eq('id', targetClientId).maybeSingle();
      if (cRow) {
        client = cRow;
      } else {
        const { data: aRow } = await supabaseAdmin.from('agenda_contacts').select('id, name, phone, admin_id').eq('id', targetClientId).maybeSingle();
        if (aRow) client = { ...aRow, local_phone: '', employee_id: aRow.admin_id };
      }

      if (!client) return { synced: 0, reason: 'client_not_found' };

      const rawPhone = client.phone || client.local_phone || '';
      const digits = String(rawPhone).replace(/\D/g, '');
      if (!digits) return { synced: 0, reason: 'no_phone' };

      // Coleta todas as variações brasileiras de telefone do cliente (com/sem 55, com/sem 9)
      const clientPhoneVariations = new Set<string>();
      if (client.phone) {
        getBrazilianPhoneVariations(client.phone).all.forEach(p => clientPhoneVariations.add(p));
      }
      if (client.local_phone) {
        getBrazilianPhoneVariations(client.local_phone).all.forEach(p => clientPhoneVariations.add(p));
      }

      const ddd = digits.length >= 10 ? digits.slice(-10, -8) : '67';
      const num8 = digits.slice(-8);

      const targetChatIds = new Set<string>([
        `55${ddd}${num8}@s.whatsapp.net`,
        `55${ddd}9${num8}@s.whatsapp.net`,
        `55${ddd}${num8}@c.us`,
        `55${ddd}9${num8}@c.us`
      ]);

      // Mapeia LIDs conhecidos que apontam para as variações de telefone deste cliente
      for (const [lid, realPhone] of lidToRealPhoneCache.entries()) {
        if (clientPhoneVariations.has(realPhone) || isMatchingClientPhone(client.phone, realPhone)) {
          targetChatIds.add(`${lid}@lid`);
        }
      }

      try {
        const cRes = await fetch(`${astracallsUrl}/api/sessions/${astraSessionId}/contacts`, {
          headers: { 'X-Api-Key': astracallsApiKey }
        });
        if (cRes.ok) {
          const contacts = await cRes.json();
          if (Array.isArray(contacts)) {
            const clientNameLower = (client.name || '').trim().toLowerCase();

            for (const c of contacts) {
              const cNum = String(c.number || c.id || '').replace(/\D/g, '');
              const cName = (c.name || c.pushName || c.pushname || c.fullName || '').trim().toLowerCase();
              const isMatchByPhone = cNum.endsWith(num8) || (cNum.length >= 8 && clientPhoneVariations.has(cNum));
              const isMatchByName = clientNameLower.length >= 3 && cName && (cName === clientNameLower || cName.includes(clientNameLower) || clientNameLower.includes(cName));

              if (isMatchByPhone || isMatchByName) {
                if (c.id) targetChatIds.add(c.id);
                if (c.jid) targetChatIds.add(c.jid);
                if (cNum && c.id?.includes('@lid')) {
                  lidToRealPhoneCache.set(cNum, client.phone || digits);
                }
              }
            }
          }
        }
      } catch (e) {}

      const { data: currentMsgs } = await supabaseAdmin
        .from('chat_messages')
        .select('id, content, media_url, created_at, sender_type')
        .eq('session_id', session.id);

      const existingExtIds = new Set<string>();
      const existingContentHashes = new Set<string>();

      (currentMsgs || []).forEach((m: any) => {
        try {
          const meta = typeof m.media_url === 'string' && m.media_url.startsWith('{') ? JSON.parse(m.media_url) : {};
          if (meta.external_id) existingExtIds.add(String(meta.external_id));
          if (meta.astra_id) existingExtIds.add(String(meta.astra_id));
        } catch (e) {}
        if (m.content) {
          const t = new Date(m.created_at).getTime();
          existingContentHashes.add(`${session.id}_${String(m.content).trim()}_${Math.floor(t / 20000)}`);
        }
      });

      const sessionEndMs = sessionStartMs + 30 * 60 * 1000;
      let newInsertedCount = 0;

      // Realiza busca direcionada nos chats mapeados para este cliente
      const endpointsToTry: string[] = [];
      for (const tId of targetChatIds) {
        endpointsToTry.push(`${astracallsUrl}/api/sessions/${astraSessionId}/messages?chatId=${encodeURIComponent(tId)}&limit=25&raw=true`);
      }

      for (const endpoint of endpointsToTry) {
        try {
          const mRes = await fetch(endpoint, {
            headers: { 'X-Api-Key': astracallsApiKey }
          });
          if (!mRes.ok) continue;
          const msgs = await mRes.json();
          if (!Array.isArray(msgs)) continue;

          for (const m of msgs) {
            // 1. Descartar mensagens enviadas por nós (colaborador/admin)
            const isFromMe = Boolean(
              m.key?.fromMe === true || 
              m.fromMe === true || 
              m.direction === 'outbound' || 
              m.direction === 'outgoing'
            );
            if (isFromMe) continue;

            // 2. Extrair remetente e ignorar grupos, canais e status
            const remoteJid = String(m.key?.remoteJid || m.remoteJid || m.from || m.chatId || m.chat || m.sender || '').trim();
            if (!remoteJid) continue;
            if (remoteJid.includes('@g.us') || remoteJid.includes('broadcast') || remoteJid.includes('@newsletter')) {
              continue;
            }

            // 3. REGRA ESTRITA: Validar se a mensagem pertence realmente a este cliente específico
            const senderDigits = cleanJidToPhone(remoteJid);
            const resolvedSender = lidToRealPhoneCache.get(senderDigits) || senderDigits;
            const isTargetJid = targetChatIds.has(remoteJid) || targetChatIds.has(`${senderDigits}@lid`) || targetChatIds.has(`${senderDigits}@s.whatsapp.net`);
            const isMatchingPhone = resolvedSender && (
              clientPhoneVariations.has(resolvedSender) ||
              isMatchingClientPhone(client.phone, resolvedSender) ||
              isMatchingClientPhone(client.local_phone, resolvedSender)
            );

            if (!isTargetJid && !isMatchingPhone) {
              // Mensagem de terceiros (pizzaria, contatos pessoais, outros clientes) -> IGNORA COMPLETAMENTE!
              continue;
            }

            // 4. REGRA DOS 30 MINUTOS: timestamp deve estar estritamente dentro da janela de 30 minutos
            let rawTs = m.messageTimestamp || m.timestamp;
            let msgTimeMs = 0;
            if (typeof rawTs === 'number') {
              msgTimeMs = rawTs < 10000000000 ? rawTs * 1000 : rawTs;
            } else if (typeof rawTs === 'string') {
              const num = Number(rawTs);
              if (!isNaN(num) && num > 0) {
                msgTimeMs = num < 10000000000 ? num * 1000 : num;
              } else {
                msgTimeMs = new Date(rawTs).getTime();
              }
            }
            if (!msgTimeMs || isNaN(msgTimeMs)) {
              msgTimeMs = Date.now();
            }

            if (msgTimeMs < sessionStartMs || msgTimeMs > sessionEndMs) {
              // Fora da janela de atendimento de 30 minutos -> descarta
              continue;
            }

            // 5. Extração robusta do ID único (Baileys m.key.id, AstraCalls m.id, etc.)
            const extId = String(m.key?.id || m.id || m.messageId || m.keyId || '').trim();
            if (extId && (existingExtIds.has(extId) || globalProcessedAstraIds.has(extId))) {
              // Já processada -> ignora duplicata
              continue;
            }

            // 6. Extrair conteúdo textual ou de mídia
            const msgObj = m.raw || m.message || m.msgContent || m;
            const extracted = extractMessageData(msgObj);
            let content = extracted.content || m.body || m.text || m.message || '';
            let mediaUrl = extracted.mediaUrl || m.mediaUrl || m.url || '';

            // Se for mensagem com mídia (áudio, imagem, vídeo ou documento), descriptografa e envia para o storage
            const hasRawMedia = Boolean(
              m.raw?.imageMessage || m.raw?.audioMessage || m.raw?.videoMessage || m.raw?.documentMessage ||
              m.message?.imageMessage || m.message?.audioMessage || m.message?.videoMessage || m.message?.documentMessage ||
              m.type === 'audio' || m.type === 'image' || m.type === 'video' || m.type === 'document' ||
              m.imageMessage || m.audioMessage || m.videoMessage || m.documentMessage
            );

            if (hasRawMedia) {
              const mediaRes = await resolveAndUploadWhatsAppMedia(m, extId);
              if (mediaRes.mediaUrl) {
                mediaUrl = mediaRes.mediaUrl;
              } else if (mediaRes.thumbnail && !mediaUrl) {
                mediaUrl = mediaRes.thumbnail;
              }
            }

            if (m.type === 'audio' && !content) content = '🎵 Mensagem de Áudio';
            if (m.type === 'image' && !content) content = '📸 Imagem';
            if (m.type === 'video' && !content) content = '🎥 Vídeo';
            if (m.type === 'document' && !content) content = '📄 Documento';

            if (!content && !mediaUrl) continue;

            // 7. Deduplicação em memória por hash de conteúdo dentro da janela temporal de 20 segundos
            const contentHash = `${session.id}_${String(content).trim()}_${Math.floor(msgTimeMs / 20000)}`;
            if (existingContentHashes.has(contentHash) || globalProcessedContentHashes.has(contentHash)) {
              continue;
            }

            // 8. Checagem atômica defensiva no banco de dados para evitar inserções concorrentes
            const { data: dbDups } = await supabaseAdmin
              .from('chat_messages')
              .select('id, content, media_url, created_at')
              .eq('session_id', session.id)
              .eq('sender_type', 'client')
              .order('created_at', { ascending: false })
              .limit(10);

            const isAlreadyInDb = (dbDups || []).some((dm: any) => {
              if (extId && typeof dm.media_url === 'string' && dm.media_url.includes(extId)) return true;
              if ((dm.content || '').trim() === String(content).trim()) {
                const diff = Math.abs(new Date(dm.created_at).getTime() - msgTimeMs);
                if (diff < 20000) return true;
              }
              return false;
            });

            if (isAlreadyInDb) {
              if (extId) {
                existingExtIds.add(extId);
                globalProcessedAstraIds.set(extId, Date.now());
              }
              existingContentHashes.add(contentHash);
              globalProcessedContentHashes.set(contentHash, Date.now());

              // REPARAÇÃO RETROATIVA: Se a mensagem já estava no banco sem a URL de mídia, atualiza agora
              if (mediaUrl) {
                const existingWithoutMedia = (dbDups || []).find((dm: any) => {
                  let parsed: any = {};
                  try {
                    if (typeof dm.media_url === 'string' && dm.media_url.startsWith('{')) {
                      parsed = JSON.parse(dm.media_url);
                    }
                  } catch (e) {}
                  const hasNoUrl = !parsed.url && (!dm.media_url || dm.media_url.startsWith('{'));
                  const isMatch = (extId && dm.media_url?.includes(extId)) || ((dm.content || '').trim() === String(content).trim());
                  return isMatch && hasNoUrl;
                });

                if (existingWithoutMedia) {
                  let currentMeta: any = {};
                  try { currentMeta = JSON.parse(existingWithoutMedia.media_url); } catch (e) {}
                  await supabaseAdmin.from('chat_messages').update({
                    media_url: JSON.stringify({ ...currentMeta, url: mediaUrl })
                  }).eq('id', existingWithoutMedia.id);
                }
              }
              continue;
            }

            const meta = {
              external_id: extId || undefined,
              astra_id: extId || undefined,
              url: mediaUrl || undefined,
              status: 'read'
            };

            const { error: insErr } = await supabaseAdmin.from('chat_messages').insert({
              session_id: session.id,
              sender_type: 'client',
              content: String(content),
              media_url: JSON.stringify(meta),
              created_at: new Date(msgTimeMs).toISOString()
            });

            if (!insErr) {
              if (extId) {
                existingExtIds.add(extId);
                globalProcessedAstraIds.set(extId, Date.now());
              }
              existingContentHashes.add(contentHash);
              globalProcessedContentHashes.set(contentHash, Date.now());
              newInsertedCount++;
            }
          }
        } catch (e) {}
      }

      if (newInsertedCount > 0) {
        const { data: unreadTech } = await supabaseAdmin
          .from('chat_messages')
          .select('id, media_url')
          .eq('session_id', session.id)
          .eq('sender_type', 'tech');

        if (unreadTech) {
          for (const utm of unreadTech) {
            let mMeta: any = {};
            try { mMeta = JSON.parse(utm.media_url); } catch(e) {}
            if (mMeta.status !== 'read') {
              await supabaseAdmin.from('chat_messages').update({
                media_url: JSON.stringify({ ...mMeta, status: 'read' })
              }).eq('id', utm.id);
            }
          }
        }

        const clientDisplayName = formatFirstTwoNames(client.name);
        const targetAdminId = client.admin_id || '698dfcdd-7c91-4df5-aaee-eae9e67f15ae';

        // 1. Notifica o administrador responsável
        if (typeof sendPushToAdmin === 'function') {
          sendPushToAdmin(targetAdminId, `💬 ${clientDisplayName}`, 'Nova mensagem recebida no WhatsApp', {
            clientId: client.id,
            sessionId: session.id,
            type: 'chat_message',
            channelId: 'chat_messages'
          }).catch(() => {});
        }

        // 2. Notifica o colaborador APENAS se cumprir as 3 regras:
        // - Abriu o chat com o cliente
        // - 30 minutos não expiraram
        // - A visita de hoje não foi finalizada
        const empId = client.employee_id || session.employee_id;
        if (empId && empId !== targetAdminId && typeof sendPushToUser === 'function') {
          const canNotifyEmp = await canNotifyEmployeeForChat(empId, client.id, session);
          if (canNotifyEmp) {
            sendPushToUser(empId, `💬 ${clientDisplayName}`, 'Nova mensagem recebida no WhatsApp', {
              clientId: client.id,
              sessionId: session.id,
              type: 'chat_message',
              channelId: 'chat_messages'
            }).catch(() => {});
          }
        }
      }

      return { synced: newInsertedCount, success: true, chatIds: Array.from(targetChatIds) };
    } catch (err: any) {
      return { synced: 0, error: err.message };
    } finally {
      activeSyncSessions.delete(lockKey);
    }
  }

  // Heartbeat automático a cada 4 segundos para sincronizar sessões abertas ativas (< 30 min)
  setInterval(async () => {
    try {
      const thirtyMinAgo = new Date(Date.now() - 30 * 60 * 1000).toISOString();
      const { data: openSessions } = await supabaseAdmin
        .from('chat_sessions')
        .select('id, client_id, created_at')
        .eq('status', 'open')
        .gte('created_at', thirtyMinAgo);

      if (openSessions && openSessions.length > 0) {
        for (const sess of openSessions) {
          await syncAstraCallsIncomingMessages({ sessionId: sess.id, clientId: sess.client_id });
        }
      }
    } catch (e) {}
  }, 4000);

  const handleGetChatMessages = async (req: any, res: any) => {
    const actor = await requireAuth(req, res);
    if (!actor) return;
    try {
      const requestedClientId = req.params?.clientId || req.body?.clientId || req.query?.clientId;
      const clientId = actor.role === 'client' ? actor.clientId : requestedClientId;
      if (!clientId) return res.status(400).json({ error: "Missing clientId" });

      // Expurgar mensagens de sessões expiradas ou encerradas
      await cleanupExpiredAndClosedChatMessages();

      // Sincronizar mensagens pendentes da AstraCalls antes de retornar
      try {
        await syncAstraCallsIncomingMessages({ clientId, waSettings: req.body?.waSettings });
      } catch(e) {}

      // Buscar APENAS sessão aberta ('open') do cliente
      const { data: openSessions } = await supabaseAdmin
        .from('chat_sessions')
        .select('id, created_at, status')
        .eq('client_id', clientId)
        .eq('status', 'open')
        .order('created_at', { ascending: false });

      if (!openSessions || openSessions.length === 0) {
        return res.json({ success: true, messages: [] });
      }

      const activeSession = openSessions[0];
      const now = Date.now();
      const createdMs = activeSession.created_at ? new Date(activeSession.created_at).getTime() : 0;

      // Se a sessão expirou (> 30 min), deleta as mensagens do chat/banco e fecha a sessão
      if (createdMs > 0 && now - createdMs > 30 * 60 * 1000) {
        await supabaseAdmin.from('chat_messages').delete().eq('session_id', activeSession.id);
        await supabaseAdmin.from('chat_sessions').update({ status: 'closed', closed_at: new Date().toISOString() }).eq('id', activeSession.id);
        return res.json({ success: true, messages: [] });
      }

      // Retorna APENAS as mensagens da sessão aberta ativa atual com deduplicação rigorosa
      const { data: rawLoadedMsgs, error } = await supabaseAdmin
        .from('chat_messages')
        .select('*')
        .eq('session_id', activeSession.id)
        .order('created_at', { ascending: true });

      if (error) {
        console.error("[/api/chat/messages] Erro ao buscar mensagens:", error);
        return res.status(500).json({ error: error.message });
      }

      const uniqueMsgs: any[] = [];
      const seenExtIds = new Set<string>();
      const duplicateIdsToDelete: string[] = [];

      for (const m of (rawLoadedMsgs || [])) {
        let meta: any = {};
        try {
          if (typeof m.media_url === 'string' && m.media_url.startsWith('{')) {
            meta = JSON.parse(m.media_url);
          }
        } catch(e) {}

        const extId = meta.external_id || meta.astra_id || '';
        const msgTime = new Date(m.created_at).getTime();
        const cleanContent = (m.content || '').trim();

        let isDuplicate = false;
        if (extId && seenExtIds.has(extId)) {
          isDuplicate = true;
        } else if (cleanContent) {
          // Checagem robusta de duplicidade por conteúdo dentro de 25 segundos
          const existingMatch = uniqueMsgs.find(u => {
            if (u.sender_type !== m.sender_type) return false;
            if ((u.content || '').trim() !== cleanContent) return false;
            const uTime = new Date(u.created_at).getTime();
            return Math.abs(uTime - msgTime) < 25000;
          });
          if (existingMatch) {
            isDuplicate = true;
          }
        }

        if (isDuplicate) {
          duplicateIdsToDelete.push(m.id);
        } else {
          if (extId) seenExtIds.add(extId);
          uniqueMsgs.push(m);
        }
      }

      if (duplicateIdsToDelete.length > 0) {
        console.log(`[/api/chat/messages] Removendo ${duplicateIdsToDelete.length} mensagens duplicadas do banco de dados.`);
        try {
          await supabaseAdmin.from('chat_messages').delete().in('id', duplicateIdsToDelete);
        } catch (delErr) {}
      }

      return res.json({ success: true, messages: uniqueMsgs });
    } catch (e: any) {
      console.error("[/api/chat/messages] Erro inesperado:", e);
      return res.status(500).json({ error: e.message });
    }
  };

  app.get("/api/chat/messages/:clientId", handleGetChatMessages);
  app.get("/api/chat/messages", handleGetChatMessages);
  app.post("/api/chat/messages/:clientId", handleGetChatMessages);
  app.post("/api/chat/messages", handleGetChatMessages);
  app.post("/api/chat/sync-messages", handleGetChatMessages);

  app.get("/api/chat/session/:clientId", async (req, res) => {
    const actor = await requireAuth(req, res);
    if (!actor) return;
    try {
      const clientId = actor.role === 'client' ? actor.clientId : req.params.clientId;
      if (!clientId) return res.status(400).json({ error: "Missing clientId" });

      const { data: allSessions, error } = await supabaseAdmin
        .from('chat_sessions')
        .select('id, status, created_at, closed_at, client_id, admin_id, employee_id, visit_id')
        .eq('client_id', clientId)
        .order('created_at', { ascending: false });

      if (error) {
        console.error("[/api/chat/session] Erro ao buscar sessões:", error);
        return res.status(500).json({ error: error.message });
      }

      const active = (allSessions || []).find(s => s.status === 'open' || s.status === 'active') || allSessions?.[0] || null;
      return res.json({ success: true, session: active, allSessions: allSessions || [] });
    } catch (e: any) {
      console.error("[/api/chat/session] Erro inesperado:", e);
      return res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/chat/close", async (req, res) => {
    const actor = await requireAuth(req, res, ['admin', 'manager', 'employee']);
    if (!actor) return;
    try {
      const { clientId, sessionId } = req.body;
      if (!clientId && !sessionId) return res.status(400).json({ error: "Missing clientId or sessionId" });

      let query = supabaseAdmin.from('chat_sessions').select('id');
      if (sessionId) {
        query = query.eq('id', sessionId);
      } else {
        query = query.eq('client_id', clientId);
      }

      const { data: targetSessions } = await query;
      if (targetSessions && targetSessions.length > 0) {
        const sIds = targetSessions.map((s: any) => s.id);
        console.log(`[/api/chat/close] Encerrando chat e excluindo todas as mensagens de ${sIds.length} sessões...`);
        // Deleta todas as mensagens do chat no banco de dados
        await supabaseAdmin.from('chat_messages').delete().in('session_id', sIds);
        // Atualiza status da sessão para closed
        await supabaseAdmin.from('chat_sessions').update({ 
          status: 'closed', 
          closed_at: new Date().toISOString() 
        }).in('id', sIds);
      }

      return res.json({ success: true, closed: true, deleted: true });
    } catch(e: any) {
      console.error("[/api/chat/close] Erro:", e);
      return res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/chat/session/ensure", async (req, res) => {
    const actor = await requireAuth(req, res);
    if (!actor) return;
    try {
      const { clientId: reqClientId, visitId } = req.body;
      const clientId = actor.role === 'client' ? actor.clientId : reqClientId;
      const adminId = actor.adminId;
      const employeeId = actor.uid;
      if (!clientId) return res.status(400).json({ error: "Missing clientId" });

      const now = Date.now();

      // 1. Procurar sessão open existente
      const { data: openSessions } = await supabaseAdmin
        .from('chat_sessions')
        .select('*')
        .eq('client_id', clientId)
        .eq('status', 'open')
        .order('created_at', { ascending: false });

      if (openSessions && openSessions.length > 0) {
        const currentSession = openSessions[0];
        const createdMs = currentSession.created_at ? new Date(currentSession.created_at).getTime() : 0;

        // Se a sessão existente ainda estiver dentro do limite de 30 minutos, reutiliza
        if (createdMs > 0 && now - createdMs <= 30 * 60 * 1000) {
          if (openSessions.length > 1) {
            const extraIds = openSessions.slice(1).map((s: any) => s.id);
            await supabaseAdmin.from('chat_messages').delete().in('session_id', extraIds);
            await supabaseAdmin.from('chat_sessions').update({ status: 'closed', closed_at: new Date().toISOString() }).in('id', extraIds);
          }
          return res.json({ success: true, session: currentSession });
        } else {
          // Sessão existente expirou (> 30 min): deletar mensagens e fechar
          console.log(`[/api/chat/session/ensure] Sessão existente expirou (>30min). Deletando mensagens e fechando...`);
          const expiredIds = openSessions.map((s: any) => s.id);
          await supabaseAdmin.from('chat_messages').delete().in('session_id', expiredIds);
          await supabaseAdmin.from('chat_sessions').update({ status: 'closed', closed_at: new Date().toISOString() }).in('id', expiredIds);
        }
      }

      // 2. Descobrir dados do cliente se adminId ou employeeId não foram passados
      let resolvedAdminId = adminId;
      let resolvedEmpId = employeeId || adminId;

      const { data: clientRow } = await supabaseAdmin.from('clients').select('admin_id, employee_id').eq('id', clientId).maybeSingle();
      if (clientRow) {
        resolvedAdminId = resolvedAdminId || clientRow.admin_id;
        resolvedEmpId = resolvedEmpId || clientRow.employee_id || clientRow.admin_id;
      }

      // Se ainda não temos adminId, buscar o primeiro usuário admin ativo
      if (!resolvedAdminId || !resolvedEmpId) {
        const { data: anyAdmin } = await supabaseAdmin.from('users').select('id').eq('role', 'admin').limit(1).maybeSingle();
        if (anyAdmin?.id) {
          resolvedAdminId = resolvedAdminId || anyAdmin.id;
          resolvedEmpId = resolvedEmpId || anyAdmin.id;
        }
      }

      // 3. Criar nova sessão de atendimento de 30 minutos
      const { data: newSession, error: createErr } = await supabaseAdmin
        .from('chat_sessions')
        .insert({
          client_id: clientId,
          visit_id: visitId || null,
          admin_id: resolvedAdminId,
          employee_id: resolvedEmpId,
          status: 'open',
          created_at: new Date().toISOString()
        })
        .select()
        .single();

      if (createErr) {
        console.error("[/api/chat/session/ensure] Erro ao criar sessão:", createErr);
        return res.status(500).json({ error: createErr.message });
      }

      return res.json({ success: true, session: newSession });
    } catch (e: any) {
      console.error("[/api/chat/session/ensure] Erro inesperado:", e);
      return res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/chat/upload", async (req, res) => {
    const actor = await requireAuth(req, res);
    if (!actor) return;
    try {
      const { mediaBase64, mimeType, fileName: customFileName } = req.body;
      if (!mediaBase64) {
        return res.status(400).json({ error: "Missing mediaBase64" });
      }

      if (mediaBase64.startsWith('http://') || mediaBase64.startsWith('https://')) {
        return res.json({ success: true, publicUrl: mediaBase64 });
      }

      const rawBase64 = mediaBase64.includes('base64,') ? mediaBase64.split('base64,')[1] : mediaBase64;
      const buffer = Buffer.from(rawBase64, 'base64');

      const cleanMimeType = typeof mimeType === 'string' && mimeType.trim()
        ? mimeType.split(';')[0].trim().toLowerCase()
        : 'application/octet-stream';

      let ext = 'bin';
      if (cleanMimeType.includes('png')) ext = 'png';
      else if (cleanMimeType.includes('jpeg') || cleanMimeType.includes('jpg')) ext = 'jpg';
      else if (cleanMimeType.includes('webp')) ext = 'webp';
      else if (cleanMimeType.includes('mp4') || cleanMimeType.includes('m4a') || cleanMimeType.includes('aac')) ext = 'mp4';
      else if (cleanMimeType.includes('webm')) ext = 'webm';
      else if (cleanMimeType.includes('ogg')) ext = 'ogg';
      else if (cleanMimeType.includes('mp3') || cleanMimeType.includes('mpeg')) ext = 'mp3';
      else if (cleanMimeType.includes('pdf')) ext = 'pdf';

      let fileName = '';
      if (customFileName && typeof customFileName === 'string') {
        const sanitized = customFileName.trim().replace(/\.\.+/g, '_').replace(/[^a-zA-Z0-9._-]/g, '_');
        const hasKnownAudioOrMediaExt = /\.(webm|ogg|mp4|m4a|mp3|png|jpg|jpeg|webp|pdf)$/i.test(sanitized);
        if (hasKnownAudioOrMediaExt) {
          fileName = sanitized.replace(/\.(webm|ogg|mp4|m4a|mp3)$/i, `.${ext}`);
        } else {
          fileName = `${sanitized}.${ext}`;
        }
      } else {
        fileName = `${Date.now()}_${Math.random().toString(36).substring(2, 8)}.${ext}`;
      }

      const { error: uploadErr } = await supabaseAdmin.storage
        .from('chat-media')
        .upload(fileName, buffer, {
          contentType: cleanMimeType,
          upsert: true
        });

      if (uploadErr) {
        console.error("[/api/chat/upload] Erro Supabase storage:", uploadErr);
        return res.status(500).json({ error: uploadErr.message });
      }

      const { data: pubData } = supabaseAdmin.storage.from('chat-media').getPublicUrl(fileName);
      if (!pubData?.publicUrl) {
        return res.status(500).json({ error: "Could not generate public URL" });
      }

      return res.json({ success: true, publicUrl: pubData.publicUrl });
    } catch (e: any) {
      console.error("[/api/chat/upload] Exception:", e);
      return res.status(500).json({ error: e.message || "Upload failed" });
    }
  });

  app.post("/api/chat/send", async (req, res) => {
    const actor = await requireAuth(req, res, ['admin', 'manager', 'employee']);
    if (!actor) return;
    try {
      let { text, clientPhone, waSettings, messageId, sessionId, senderName, message_client_id, mediaBase64, mimeType, mediaUrl } = req.body;
      if ((!text && !mediaBase64 && !mediaUrl) || !clientPhone) return res.status(400).json({ error: "Missing fields" });

      const cleanDigits = String(clientPhone).replace(/\D/g, '');
      const targetNumber = cleanDigits.startsWith('55') ? cleanDigits : `55${cleanDigits}`;

      // Gerar ou sanitizar message_client_id para controle estrito de idempotência
      const clientMsgId = String(message_client_id || req.headers['x-idempotency-key'] || (messageId ? `mid_${messageId}` : `txt_${targetNumber}_${(text || '').trim().substring(0, 30)}_${mediaBase64 ? 'media' : 'txt'}`));
      const now = Date.now();

      // 1. Verificação de Idempotência em Memória (< 30 segundos)
      if (processedMessageClientIds.has(clientMsgId)) {
        const cached = processedMessageClientIds.get(clientMsgId)!;
        if (cached.success && now - cached.timestamp < 30000) {
          console.log(`[Idempotência] Ignorando envio duplicado (Memória): ${clientMsgId}`);
          return res.json({
            success: true,
            duplicated: true,
            externalId: cached.externalId || undefined,
            messageId: cached.messageId || messageId,
            message_client_id: clientMsgId
          });
        }
      }

      // Se waSettings não estiver completo ou sem provider, buscar configurações do admin no banco
      let needAdminLookup = !waSettings || !waSettings.provider;
      if (waSettings) {
        if (waSettings.provider === 'evolution' && (!waSettings.evolutionApiKey || !waSettings.evolutionInstanceName)) needAdminLookup = true;
        else if (waSettings.provider === 'meta' && !waSettings.metaToken) needAdminLookup = true;
        else if (waSettings.provider === 'astracalls' && !waSettings.astracallsApiKey) needAdminLookup = true;
        else if (!waSettings.provider && !waSettings.evolutionApiKey && !waSettings.metaToken && !waSettings.astracallsApiKey) needAdminLookup = true;
      }

      if (needAdminLookup) {
        let adminToSearch = req.body.adminId;
        if (!adminToSearch && req.body.clientId) {
          const { data: clientRow } = await supabaseAdmin.from('clients').select('admin_id').eq('id', req.body.clientId).maybeSingle();
          if (clientRow?.admin_id) adminToSearch = clientRow.admin_id;
        }

        if (adminToSearch) {
          const { data: specificAdmin } = await supabaseAdmin.from('users').select('whatsapp_settings').eq('id', adminToSearch).maybeSingle();
          if (specificAdmin?.whatsapp_settings && Object.keys(specificAdmin.whatsapp_settings).length > 0) {
            waSettings = { ...(specificAdmin.whatsapp_settings || {}), ...(waSettings || {}) };
            if (specificAdmin.whatsapp_settings.provider) {
              waSettings.provider = specificAdmin.whatsapp_settings.provider;
            }
          }
        }

        if (!waSettings?.provider || (!waSettings?.evolutionApiKey && !waSettings?.metaToken)) {
          const { data: adminUsers } = await supabaseAdmin
            .from('users')
            .select('whatsapp_settings')
            .eq('role', 'admin')
            .not('whatsapp_settings', 'is', null);
          const validAdmin = adminUsers?.find(u => 
            u.whatsapp_settings?.provider || 
            u.whatsapp_settings?.evolutionApiKey || 
            u.whatsapp_settings?.metaToken ||
            u.whatsapp_settings?.useAstracalls ||
            u.whatsapp_settings?.astracallsUrl
          );
          if (validAdmin?.whatsapp_settings) {
            waSettings = { ...(validAdmin.whatsapp_settings || {}), ...(waSettings || {}) };
            if (validAdmin.whatsapp_settings.provider) {
              waSettings.provider = validAdmin.whatsapp_settings.provider;
            }
          }
        }
      }

      // 3. Se houver mídia em base64, fazer upload para o Supabase Storage (bucket 'chat-media') para obter uma URL pública estável
      let publicMediaUrl = mediaUrl || '';
      if (mediaBase64 && (!publicMediaUrl || !publicMediaUrl.startsWith('http'))) {
        try {
          const rawBase64 = mediaBase64.includes('base64,') ? mediaBase64.split('base64,')[1] : mediaBase64;
          const buffer = Buffer.from(rawBase64, 'base64');
          
          let ext = 'bin';
          if (mimeType?.includes('png')) ext = 'png';
          else if (mimeType?.includes('jpeg') || mimeType?.includes('jpg')) ext = 'jpg';
          else if (mimeType?.includes('webp')) ext = 'webp';
          else if (mimeType?.includes('mp4')) ext = 'mp4';
          else if (mimeType?.includes('webm')) ext = 'webm';
          else if (mimeType?.includes('ogg')) ext = 'ogg';
          else if (mimeType?.includes('mp3') || mimeType?.includes('mpeg')) ext = 'mp3';
          else if (mimeType?.includes('pdf')) ext = 'pdf';

          const fileName = `${Date.now()}_${Math.random().toString(36).substring(2, 8)}.${ext}`;
          
          const { error: uploadErr } = await supabaseAdmin.storage
            .from('chat-media')
            .upload(fileName, buffer, {
              contentType: mimeType || 'application/octet-stream',
              upsert: true
            });

          if (!uploadErr) {
            const { data: pubData } = supabaseAdmin.storage.from('chat-media').getPublicUrl(fileName);
            if (pubData?.publicUrl) {
              publicMediaUrl = pubData.publicUrl;
            }
          } else {
            console.warn("[/api/chat/send] Erro upload Storage Supabase:", uploadErr);
          }
        } catch (storageErr) {
          console.error("[/api/chat/send] Falha no processamento de mídia storage:", storageErr);
        }
      }

      let externalId = '';
      let sendSuccess = false;
      let lastSendError = '';

      // Determine active provider strictly honoring user preference
      const resolveSendProvider = (settings?: any): 'astracalls' | 'evolution' | 'meta' | 'manual' => {
        if (!settings) return 'manual';
        const p = settings.provider;
        if (p === 'manual' || p === 'web') return 'manual';
        if (p === 'evolution') {
          if (settings.evolutionApiKey && settings.evolutionInstanceName) return 'evolution';
          return 'manual';
        }
        if (p === 'meta') {
          if (settings.metaToken) return 'meta';
          return 'manual';
        }
        if (p === 'astracalls') return 'astracalls';

        if (settings.useEvolutionApi && settings.evolutionApiKey && settings.evolutionInstanceName) return 'evolution';
        if (settings.useMetaApi && settings.metaToken) return 'meta';
        if (settings.useAstraCalls || settings.useAstracalls || settings.astracallsUrl) return 'astracalls';
        return 'manual';
      };

      const provider = resolveSendProvider(waSettings);

      // 1. Provedor: AstraCalls
      if (provider === 'astracalls') {
        const astracallsUrl = (waSettings?.astracallsUrl || 'https://calls.rspiscinas.app.br').trim().replace(/\/$/, '');
        const astracallsApiKey = waSettings?.astracallsApiKey || process.env.ASTRACALLS_API_KEY || '';
        let sessionId = (waSettings?.astracallsSessionId && waSettings.astracallsSessionId !== '8090cca3add0b8eb3e41efb9eec363e4')
          ? waSettings.astracallsSessionId
          : '757dd05190fdb99d166f4e1651fb4963';

        try {
          if (!waSettings?.astracallsSessionId || waSettings?.astracallsSessionId === '8090cca3add0b8eb3e41efb9eec363e4') {
            try {
              const sessRes = await fetch(`${astracallsUrl}/api/sessions`, {
                headers: { 'X-Api-Key': astracallsApiKey }
              });
              if (sessRes.ok) {
                const sData = await sessRes.json();
                const openSess = sData?.sessions?.find((s: any) => s.state === 'open' || s.paired) || sData?.sessions?.[0];
                if (openSess?.id) sessionId = openSess.id;
              }
            } catch (e) {}
          }

          const rawClean = targetNumber.replace(/\D/g, '');
          let twelveDigit = '';
          let thirteenDigit = '';

          let baseNum = rawClean;
          if (!baseNum.startsWith('55')) {
            if (baseNum.length === 10 || baseNum.length === 11) baseNum = '55' + baseNum;
            else if (baseNum.length === 8 || baseNum.length === 9) baseNum = '5567' + baseNum;
          }

          if (baseNum.startsWith('55') && baseNum.length >= 12) {
            const ddd = baseNum.substring(2, 4);
            const rest = baseNum.substring(4);
            if (baseNum.length === 13 && rest.startsWith('9')) {
              thirteenDigit = baseNum;
              twelveDigit = `55${ddd}${rest.substring(1)}`;
            } else if (baseNum.length === 12) {
              twelveDigit = baseNum;
              thirteenDigit = `55${ddd}9${rest}`;
            }
          }

          // Para AstraCalls: O formato de 12 dígitos sem o 9 (ex: 556791907236) DEVE ser o primeiro a ser enviado!
          const numbersToTry: string[] = [];
          if (twelveDigit) numbersToTry.push(twelveDigit);
          if (thirteenDigit) numbersToTry.push(thirteenDigit);
          if (!twelveDigit && !thirteenDigit) numbersToTry.push(targetNumber);

          // Preparação e sanitização estrita da mídia em Base64 puro para o AstraCalls
          let cleanBase64Media = '';
          if (typeof mediaBase64 === 'string' && mediaBase64.trim().length > 0) {
            cleanBase64Media = mediaBase64.includes('base64,') ? mediaBase64.split('base64,')[1].trim() : mediaBase64.trim();
          } else if (publicMediaUrl && publicMediaUrl.startsWith('http')) {
            try {
              const imgFetch = await fetch(publicMediaUrl);
              if (imgFetch.ok) {
                const arr = await imgFetch.arrayBuffer();
                cleanBase64Media = Buffer.from(arr).toString('base64');
              }
            } catch (dlErr) {}
          }

          let lastResponseText = '';
          for (const num of numbersToTry) {
            let sendEndpoint = `${astracallsUrl}/api/sessions/${sessionId}/messages/text`;
            let payload: any = {
              to: num,
              phone: num,
              recipient: num,
              text: text || '',
              message: text || ''
            };

            if (cleanBase64Media && mimeType) {
              const cleanCaption = (text && text !== '📸 Foto' && text !== '🎥 Vídeo') ? text : '';
              if (mimeType.startsWith('image/')) {
                sendEndpoint = `${astracallsUrl}/api/sessions/${sessionId}/messages/image`;
                payload = {
                  to: num,
                  base64: cleanBase64Media,
                  caption: cleanCaption
                };
              } else if (mimeType.startsWith('video/')) {
                sendEndpoint = `${astracallsUrl}/api/sessions/${sessionId}/messages/video`;
                payload = {
                  to: num,
                  base64: cleanBase64Media,
                  caption: cleanCaption
                };
              } else if (mimeType.startsWith('audio/')) {
                sendEndpoint = `${astracallsUrl}/api/sessions/${sessionId}/messages/audio`;
                payload = {
                  to: num,
                  base64: cleanBase64Media
                };
              } else {
                sendEndpoint = `${astracallsUrl}/api/sessions/${sessionId}/messages/document`;
                payload = {
                  to: num,
                  base64: cleanBase64Media,
                  filename: 'documento',
                  caption: text || ''
                };
              }
            }

            let response = await fetch(sendEndpoint, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'X-Api-Key': astracallsApiKey
              },
              body: JSON.stringify(payload)
            });

            let parsed: any = null;
            let respText = await response.text().catch(() => '');
            try { parsed = JSON.parse(respText); } catch (e) { parsed = { text: respText }; }

            // Se AstraCalls retornar 404 ("no such session"), auto-descobre a nova sessão aberta e retenta imediatamente
            if (response.status === 404 || (parsed?.error && String(parsed.error).includes('no such session'))) {
              try {
                const refreshRes = await fetch(`${astracallsUrl}/api/sessions`, {
                  headers: { 'X-Api-Key': astracallsApiKey }
                });
                if (refreshRes.ok) {
                  const rData = await refreshRes.json();
                  const freshSess = rData?.sessions?.find((s: any) => s.state === 'open' || s.paired) || rData?.sessions?.[0];
                  if (freshSess?.id && freshSess.id !== sessionId) {
                    console.log(`[AstraCalls Auto-Heal] Sessão defasada detectada. Atualizando para sessão ativa ${freshSess.id}...`);
                    sessionId = freshSess.id;
                    sendEndpoint = sendEndpoint.replace(/\/api\/sessions\/[^/]+/, `/api/sessions/${sessionId}`);
                    response = await fetch(sendEndpoint, {
                      method: 'POST',
                      headers: {
                        'Content-Type': 'application/json',
                        'X-Api-Key': astracallsApiKey
                      },
                      body: JSON.stringify(payload)
                    });
                    respText = await response.text().catch(() => '');
                    try { parsed = JSON.parse(respText); } catch (e) { parsed = { text: respText }; }

                    // Atualiza em background no Supabase para manter o banco sincronizado
                    const adminIdToSync = waSettings?.adminId || '698dfcdd-7c91-4df5-aaee-eae9e67f15ae';
                    supabaseAdmin.from('users').select('whatsapp_settings').eq('id', adminIdToSync).maybeSingle().then(({ data: uData }) => {
                      if (uData?.whatsapp_settings) {
                        supabaseAdmin.from('users').update({
                          whatsapp_settings: { ...uData.whatsapp_settings, astracallsSessionId: freshSess.id }
                        }).eq('id', adminIdToSync).then(() => {});
                      }
                    });
                  }
                }
              } catch (healErr) {}
            }

            if (response.ok) {
              sendSuccess = true;
              try {
                externalId = parsed?.id || parsed?.messageId || parsed?.key?.id || `astra_${Date.now()}`;
              } catch (e) {
                externalId = `astra_${Date.now()}`;
              }
              break;
            } else {
              lastResponseText = respText;
            }
          }

          if (!sendSuccess) {
            lastSendError = `Erro AstraCalls: ${lastResponseText}`;
            console.warn("[/api/chat/send] AstraCalls error response:", lastResponseText);
          }
        } catch (astraErr: any) {
          lastSendError = `Falha na conexão com AstraCalls: ${astraErr.message}`;
          console.error("[/api/chat/send] Erro conexao AstraCalls:", astraErr.message);
        }
      } else if (provider === 'evolution') {
        let baseUrl = waSettings.evolutionApiUrl.trim().replace(/\/$/, '');
        if (!baseUrl.startsWith('http')) baseUrl = 'https://' + baseUrl;

        const numbersToTry = getBrazilianPhoneVariations(targetNumber).all;
        if (!numbersToTry.includes(targetNumber)) numbersToTry.unshift(targetNumber);

        let lastEvoErr: any = null;

        for (const currentTarget of numbersToTry) {
          let evoUrl = `${baseUrl}/message/sendText/${waSettings.evolutionInstanceName}`;
          let evoBody: any = {
            number: currentTarget,
            text: text || '',
            options: { delay: 500, presence: 'composing', linkPreview: false }
          };

          if (publicMediaUrl || mediaBase64) {
            const isUrl = Boolean(publicMediaUrl && publicMediaUrl.startsWith('http')) || (typeof mediaBase64 === 'string' && (mediaBase64.startsWith('http://') || mediaBase64.startsWith('https://')));
            const rawBase64 = typeof mediaBase64 === 'string' ? (mediaBase64.includes('base64,') ? mediaBase64.split('base64,')[1] : mediaBase64).trim() : '';
            const mediaValue = (publicMediaUrl && publicMediaUrl.startsWith('http')) ? publicMediaUrl : (isUrl ? mediaBase64 : rawBase64);
            const defaultExt = mimeType?.includes('png') ? 'recibo.png' : (mimeType?.includes('pdf') ? 'recibo.pdf' : 'imagem.jpg');
            if (mimeType?.startsWith('audio/')) {
              evoUrl = `${baseUrl}/message/sendWhatsAppAudio/${waSettings.evolutionInstanceName}`;
              evoBody = {
                number: currentTarget,
                audio: mediaValue,
                options: { delay: 500, presence: 'recording', encoding: true }
              };
            } else {
              evoUrl = `${baseUrl}/message/sendMedia/${waSettings.evolutionInstanceName}`;
              const mediatype = mimeType?.startsWith('video/') ? 'video' : (mimeType?.startsWith('image/') ? 'image' : 'document');
              evoBody = {
                number: currentTarget,
                media: mediaValue,
                mediatype: mediatype,
                mimetype: mimeType || 'image/png',
                caption: text || '',
                fileName: defaultExt
              };
            }
          }

          try {
            const response = await fetch(evoUrl, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'apikey': waSettings.evolutionApiKey
              },
              body: JSON.stringify(evoBody)
            });

            if (response.ok) {
              sendSuccess = true;
              try {
                const evoData = await response.json();
                externalId = evoData?.key?.id || 
                             evoData?.data?.key?.id || 
                             evoData?.messageId || 
                             evoData?.id || 
                             evoData?.messages?.[0]?.key?.id || 
                             evoData?.messages?.[0]?.id || '';
              } catch (e) {}
              break;
            } else {
              const errData = await response.json().catch(() => ({}));
              lastEvoErr = errData?.message || JSON.stringify(errData);
            }
          } catch (evoFetchErr: any) {
            lastEvoErr = evoFetchErr.message;
          }
        }

        if (!sendSuccess) {
          lastSendError = `Erro Evolution API: ${lastEvoErr || 'Falha no envio'}`;
          console.warn("[/api/chat/send] Evolution API error response:", lastEvoErr);
        }
      } else if (provider === 'meta' || waSettings?.useMetaApi || waSettings?.metaToken) {
        if (!waSettings?.metaToken) throw new Error("Token Meta obrigatório");
        
        let baseUrl = (waSettings.metaServerUrl || 'https://graph.facebook.com/v19.0').trim().replace(/\/$/, '');
        if (!baseUrl.startsWith('http')) {
          baseUrl = 'https://' + baseUrl;
        }
        const isWame = baseUrl && !baseUrl.includes('graph.facebook.com');
        
        let url, headers, body;
        if (isWame) {
           headers = { 'Content-Type': 'application/json' };
           
           if (publicMediaUrl) {
             if (mimeType?.startsWith('image/')) {
               url = `${baseUrl}/${waSettings.metaToken}/message/image`;
               body = JSON.stringify({
                 to: targetNumber,
                 url: publicMediaUrl,
                 caption: text || ''
               });
             } else if (mimeType?.startsWith('video/')) {
               url = `${baseUrl}/${waSettings.metaToken}/message/video`;
               body = JSON.stringify({
                 to: targetNumber,
                 url: publicMediaUrl,
                 caption: text || ''
               });
             } else if (mimeType?.startsWith('audio/')) {
               url = `${baseUrl}/${waSettings.metaToken}/message/audio`;
               body = JSON.stringify({
                 to: targetNumber,
                 url: publicMediaUrl
               });
             } else {
               url = `${baseUrl}/${waSettings.metaToken}/message/document`;
               body = JSON.stringify({
                 to: targetNumber,
                 url: publicMediaUrl,
                 mimetype: mimeType || 'application/octet-stream',
                 filename: 'arquivo',
                 caption: text || ''
               });
             }
           } else {
             url = `${baseUrl}/${waSettings.metaToken}/message/text`;
             body = JSON.stringify({
               to: targetNumber,
               text: text || '',
               linkPreview: false,
               preview_url: false,
               options: { linkPreview: false }
             });
           }
        } else {
           const phoneId = waSettings.metaPhoneNumberId ? `/${waSettings.metaPhoneNumberId}` : '';
           url = `${baseUrl}${phoneId}/messages`;
           headers = {
              'Authorization': `Bearer ${waSettings.metaToken}`,
              'Content-Type': 'application/json'
           };
           if (publicMediaUrl) {
             const isVideo = mimeType?.startsWith('video/');
             const mediaType = isVideo ? 'video' : 'image';
             body = JSON.stringify({
               messaging_product: "whatsapp",
               recipient_type: "individual",
               to: targetNumber,
               type: mediaType,
               [mediaType]: {
                 caption: text || '',
                 link: publicMediaUrl
               }
             });
           } else {
             body = JSON.stringify({
                messaging_product: "whatsapp",
                recipient_type: "individual",
                to: targetNumber,
                type: "text",
                text: { preview_url: false, body: text || '' }
             });
           }
        }
        
        try {
          const response = await fetch(url, { method: 'POST', headers, body });
          if (response.ok) {
            sendSuccess = true;
            try {
              const metaData = await response.json();
              externalId = metaData?.messages?.[0]?.id || 
                           metaData?.id || 
                           metaData?.key?.id || 
                           metaData?.data?.key?.id || '';
            } catch (e) {}
          } else {
            const errText = await response.text().catch(() => '');
            lastSendError = errText;
            console.warn("[/api/chat/send] Meta/WAME API error response:", errText);
          }
        } catch (metaFetchErr: any) {
          lastSendError = metaFetchErr.message;
          console.error("[/api/chat/send] Erro conexão Meta/WAME API:", metaFetchErr);
        }
      } else {
        lastSendError = "Nenhum provedor de WhatsApp (Meta ou Evolution) está ativo nas configurações.";
      }
      
      const mediaPayload = {
        status: sendSuccess ? 'sent' : 'failed',
        external_id: externalId || undefined,
        message_client_id: clientMsgId,
        url: publicMediaUrl || mediaBase64 || undefined,
        sender_name: senderName || 'Colaborador',
        sent_at: sendSuccess ? new Date().toISOString() : undefined,
        error: sendSuccess ? undefined : (lastSendError || 'Falha no envio')
      };

      let insertedRow: any = null;

      // Atualiza o registro da mensagem no banco ou cria caso não exista
      if (messageId) {
        try {
          const { data: currentMsg } = await supabaseAdmin
            .from('chat_messages')
            .select('media_url')
            .eq('id', messageId)
            .single();

          let meta: any = {};
          if (currentMsg?.media_url) {
            try { meta = JSON.parse(currentMsg.media_url); } catch(e) {}
          }

          const { data: updated } = await supabaseAdmin
            .from('chat_messages')
            .update({
              media_url: JSON.stringify({
                ...meta,
                ...mediaPayload
              })
            })
            .eq('id', messageId)
            .select()
            .single();
          if (updated) insertedRow = updated;
        } catch (dbErr) {
          console.error("[/api/chat/send] Erro ao atualizar external_id no banco:", dbErr);
        }
      } else {
        let validSessionId: string | null = null;
        const nowTime = Date.now();

        if (sessionId) {
          const { data: sessCheck } = await supabaseAdmin
            .from('chat_sessions')
            .select('id, status, created_at')
            .eq('id', sessionId)
            .maybeSingle();

          const sessAge = sessCheck?.created_at ? (nowTime - new Date(sessCheck.created_at).getTime()) : 9999999;
          if (sessCheck && sessCheck.status === 'open' && sessAge <= 30 * 60 * 1000) {
            validSessionId = sessCheck.id;
          }
        }

        const targetClientId = req.body.clientId;
        if (!validSessionId && targetClientId) {
          const { data: existingSessions } = await supabaseAdmin
            .from('chat_sessions')
            .select('id, status, created_at')
            .eq('client_id', targetClientId)
            .eq('status', 'open')
            .order('created_at', { ascending: false });

          validSessionId = (existingSessions || []).find((s: any) => {
            const cTime = s.created_at ? new Date(s.created_at).getTime() : 0;
            return cTime > 0 && nowTime - cTime <= 30 * 60 * 1000;
          })?.id || null;

          if (!validSessionId) {
            const { data: clientRow } = await supabaseAdmin.from('clients').select('admin_id, employee_id').eq('id', targetClientId).maybeSingle();
            let adminId = clientRow?.admin_id;
            let employeeId = clientRow?.employee_id || adminId;

            if (!adminId) {
              const { data: anyAdmin } = await supabaseAdmin.from('users').select('id').eq('role', 'admin').limit(1).maybeSingle();
              adminId = anyAdmin?.id;
              employeeId = adminId;
            }

            const { data: createdSess } = await supabaseAdmin.from('chat_sessions').insert({
              client_id: targetClientId,
              admin_id: adminId || null,
              employee_id: employeeId || null,
              status: 'open',
              created_at: new Date().toISOString()
            }).select('id').single();
            validSessionId = createdSess?.id || null;
          }
        }

        if (validSessionId) {
          try {
            const { data: created } = await supabaseAdmin
              .from('chat_messages')
              .insert({
                session_id: validSessionId,
                sender_type: 'tech',
                content: text,
                media_url: JSON.stringify(mediaPayload)
              })
              .select()
              .single();
            if (created) {
              messageId = created.id;
              insertedRow = created;
            }
          } catch (dbErr) {
            console.error("[/api/chat/send] Erro ao inserir mensagem no banco:", dbErr);
          }
        }
      }

      // Atualiza o cache com a resposta definitiva
      processedMessageClientIds.set(clientMsgId, {
        timestamp: Date.now(),
        externalId: externalId || '',
        messageId: messageId || '',
        success: sendSuccess
      });

      res.json({
        success: sendSuccess,
        externalId: externalId || undefined,
        messageId,
        message: insertedRow,
        message_client_id: clientMsgId,
        error: sendSuccess ? undefined : lastSendError
      });
    } catch(e: any) {
      console.error("[/api/chat/send] Erro:", e);
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/call/start", async (req, res) => {
    const actor = await requireAuth(req, res, ['admin', 'manager', 'employee']);
    if (!actor) return;
    try {
      const { clientId, phone, clientName: requestedClientName } = req.body;
      if (!clientId && !phone) {
        return res.status(400).json({ error: "Missing clientId or phone" });
      }

      let rawNumber = '';
      let clientName = typeof requestedClientName === 'string' && requestedClientName.trim() ? requestedClientName.trim() : 'Cliente';
      let resolvedClientId: string | null = null;

      const actorAdminId = (actor.adminId || actor.uid || '').trim();

      if (clientId) {
        const { data: client } = await supabaseAdmin
          .from('clients')
          .select('id, name, phone, admin_id')
          .eq('id', clientId)
          .eq('admin_id', actorAdminId)
          .maybeSingle();

        if (client) {
          resolvedClientId = client.id;
          if (client.name && String(client.name).trim()) {
            clientName = String(client.name).trim();
          }
          if (client.phone) {
            rawNumber = client.phone;
          }
        }
      }

      if (!rawNumber && phone) {
        rawNumber = phone;
      }

      // Se ainda não temos o nome real do cliente (ex: ligação feita apenas por telefone), tenta localizar na base do admin
      if ((!clientName || clientName.toLowerCase() === 'cliente') && rawNumber) {
        const digitsOnly = String(rawNumber).replace(/\D/g, '');
        const last8 = digitsOnly.slice(-8);
        if (last8.length === 8) {
          const { data: matchedClients } = await supabaseAdmin
            .from('clients')
            .select('id, name, phone')
            .eq('admin_id', actorAdminId)
            .limit(500);
          const matched = (matchedClients || []).find((c: any) => {
            const cDigits = String(c.phone || '').replace(/\D/g, '');
            return cDigits.length >= 8 && cDigits.slice(-8) === last8;
          });
          if (matched) {
            resolvedClientId = resolvedClientId || matched.id;
            if (matched.name && String(matched.name).trim()) {
              clientName = String(matched.name).trim();
            }
          }
        }
      }

      const cleanDigits = String(rawNumber || '').replace(/\D/g, '');
      if (!cleanDigits) {
        return res.status(404).json({ error: "Número do cliente não encontrado" });
      }

      // Normalização inteligente de DDI 55 e 9º dígito para AstraCalls VoIP
      let baseNumber = cleanDigits;
      if (!baseNumber.startsWith('55')) {
        if (baseNumber.length === 10 || baseNumber.length === 11) baseNumber = '55' + baseNumber;
        else if (baseNumber.length === 8 || baseNumber.length === 9) baseNumber = '5567' + baseNumber;
      }

      let twelveDigit = '';
      let thirteenDigit = '';
      if (baseNumber.startsWith('55') && baseNumber.length >= 12) {
        const ddd = baseNumber.substring(2, 4);
        const rest = baseNumber.substring(4);
        if (baseNumber.length === 13 && rest.startsWith('9')) {
          thirteenDigit = baseNumber;
          twelveDigit = `55${ddd}${rest.substring(1)}`;
        } else if (baseNumber.length === 12) {
          twelveDigit = baseNumber;
          thirteenDigit = `55${ddd}9${rest}`;
        }
      }

      // Para AstraCalls VoIP: O formato de 12 dígitos sem o 9 DEVE vir em primeiro lugar!
      const variants: string[] = [];
      if (twelveDigit) variants.push(twelveDigit);
      if (thirteenDigit) variants.push(thirteenDigit);
      if (!twelveDigit && !thirteenDigit) variants.push(baseNumber);

      // 2. AstraCalls session settings
      const astracallsUrl = (process.env.ASTRACALLS_URL || 'https://calls.rspiscinas.app.br').trim().replace(/\/$/, '');
      const astracallsApiKey = process.env.ASTRACALLS_API_KEY || '';
      let sessionId = '757dd05190fdb99d166f4e1651fb4963';

      try {
        const sessRes = await fetch(`${astracallsUrl}/api/sessions`, {
          headers: { 'X-Api-Key': astracallsApiKey }
        });
        if (sessRes.ok) {
          const sData = await sessRes.json();
          const openSess = sData?.sessions?.find((s: any) => s.state === 'open' || s.paired) || sData?.sessions?.[0];
          if (openSess?.id) sessionId = openSess.id;
        }
      } catch (e) {}

      // 3. Initiate Real VoIP Call on AstraCalls (tentando variantes se necessário)
      let realCallId = `call_${Date.now()}`;
      let callCreated = false;

      for (const targetNumber of variants) {
        try {
          console.log(`[AstraCalls VoIP] Tentando chamada para ${targetNumber} na sessão ${sessionId}...`);
          const callRes = await fetch(`${astracallsUrl}/api/sessions/${sessionId}/calls`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Api-Key': astracallsApiKey
            },
            body: JSON.stringify({
              phone: targetNumber,
              to: targetNumber,
              duration_ms: 300000,
              record: false,
              video: false
            })
          });

          if (callRes.ok) {
            const callData = await callRes.json();
            realCallId = callData?.call?.callId || callData?.callId || realCallId;
            console.log(`[AstraCalls VoIP] Chamada iniciada com sucesso no WhatsApp para ${targetNumber}! CallId: ${realCallId}`);
            callCreated = true;
            break;
          } else {
            const errBody = await callRes.text();
            console.warn(`[AstraCalls VoIP] Tentativa para ${targetNumber} retornou ${callRes.status}:`, errBody);
          }
        } catch (voipErr: any) {
          console.error(`[AstraCalls VoIP] Erro ao disparar para ${targetNumber}:`, voipErr.message);
        }
      }

      console.log(`[Call Started] In-App Call initiated for client ${clientName} (callId: ${realCallId})`);

      return res.json({
        success: true,
        callId: realCallId,
        sessionId,
        astracallsUrl,
        astracallsApiKey,
        clientId: resolvedClientId || clientId || null,
        clientName,
        status: "connecting"
      });
    } catch (e: any) {
      console.error("[/api/call/start] Erro:", e);
      return res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/call/webrtc", async (req, res) => {
    const actor = await requireAuth(req, res, ['admin', 'manager', 'employee']);
    if (!actor) return;
    try {
      const { callId, sessionId, sdp_offer } = req.body;
      const astracallsUrl = (process.env.ASTRACALLS_URL || 'https://calls.rspiscinas.app.br').trim().replace(/\/$/, '');
      const astracallsApiKey = process.env.ASTRACALLS_API_KEY || '';
      const sid = (sessionId && sessionId !== '8090cca3add0b8eb3e41efb9eec363e4') ? sessionId : '757dd05190fdb99d166f4e1651fb4963';

      const webrtcRes = await fetch(`${astracallsUrl}/api/sessions/${sid}/calls/${callId}/webrtc`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Key': astracallsApiKey
        },
        body: JSON.stringify({ sdp_offer })
      });

      const data = await webrtcRes.json();
      return res.status(webrtcRes.status).json(data);
    } catch (e: any) {
      return res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/call/hangup", async (req, res) => {
    const actor = await requireAuth(req, res, ['admin', 'manager', 'employee']);
    if (!actor) return;
    try {
      const { callId, sessionId, clientId, duration, clientName, callerName } = req.body;
      console.log(`[Call Ended] Call hung up: ${callId || clientId} (duration: ${duration || 0}s)`);

      const sid = (sessionId && sessionId !== '8090cca3add0b8eb3e41efb9eec363e4') ? sessionId : '757dd05190fdb99d166f4e1651fb4963';
      const astracallsUrl = (process.env.ASTRACALLS_URL || 'https://calls.rspiscinas.app.br').trim().replace(/\/$/, '');
      const astracallsApiKey = process.env.ASTRACALLS_API_KEY || '';

      if (callId) {
        try {
          await fetch(`${astracallsUrl}/api/sessions/${sid}/calls/${callId}`, {
            method: 'DELETE',
            headers: { 'X-Api-Key': astracallsApiKey }
          }).catch(() => {});
        } catch (e) {}
      }

      // O registro completo da chamada (com admin_id e recording_url) é salvo exclusivamente via POST /api/calls/log.

      return res.json({ success: true });
    } catch (e: any) {
      return res.status(500).json({ error: e.message });
    }
  });

  // Query live AstraCalls call state to detect exactly when the recipient answers
  app.get(["/api/call/status", "/call/status"], async (req, res) => {
    const actor = await requireAuth(req, res, ['admin', 'manager', 'employee']);
    if (!actor) return;
    try {
      const callId = req.query.callId as string;
      const sid = (req.query.sessionId as string && req.query.sessionId !== '8090cca3add0b8eb3e41efb9eec363e4')
        ? (req.query.sessionId as string)
        : '757dd05190fdb99d166f4e1651fb4963';
      const astracallsUrl = (process.env.ASTRACALLS_URL || 'https://calls.rspiscinas.app.br').trim().replace(/\/$/, '');
      const astracallsApiKey = process.env.ASTRACALLS_API_KEY || '';

      if (!callId) return res.status(400).json({ error: "Missing callId" });

      try {
        const directRes = await fetch(`${astracallsUrl}/api/sessions/${sid}/calls/${callId}`, {
          headers: { 'X-Api-Key': astracallsApiKey }
        });
        if (directRes.ok) {
          const data = await directRes.json();
          return res.json({ success: true, call: data });
        }
      } catch (err) {}

      // Tenta listar chamadas ativas da sessão
      try {
        const listRes = await fetch(`${astracallsUrl}/api/sessions/${sid}/calls`, {
          headers: { 'X-Api-Key': astracallsApiKey }
        });
        if (listRes.ok) {
          const listData = await listRes.json();
          const calls = Array.isArray(listData) ? listData : (listData?.calls || []);
          const found = calls.find((c: any) => c.callId === callId || c.id === callId);
          if (found) {
            return res.json({ success: true, call: found });
          }
        }
      } catch (err) {}

      return res.json({ success: false, notFound: true });
    } catch (e: any) {
      return res.status(500).json({ error: e.message });
    }
  });

  // Endpoints para Gerenciamento do AstraCalls & Evolution (estritamente isolados por administrador)
  app.get("/api/astracalls/status", async (req, res) => {
    const actor = await requireAuth(req, res, ['admin', 'manager']);
    if (!actor) return;
    try {
      const { data: userRow } = await supabaseAdmin
        .from('users')
        .select('whatsapp_settings')
        .eq('id', actor.adminId)
        .maybeSingle();
      const ws = (userRow?.whatsapp_settings || {}) as any;

      const astracallsUrl = String(ws.astracallsUrl || ws.wavoipApiUrl || '').trim().replace(/\/$/, '');
      const astracallsApiKey = String(ws.astracallsApiKey || ws.wavoipApiKey || '').trim();

      if (!astracallsUrl) {
        return res.json({
          success: false,
          online: false,
          notConfigured: true,
          message: 'Servidor AstraCalls ainda não configurado para esta conta.',
        });
      }

      if (!isSafeExternalHttpUrl(astracallsUrl)) {
        return res.status(400).json({ success: false, online: false, error: 'URL do servidor AstraCalls inválida ou bloqueada.' });
      }

      const response = await fetch(`${astracallsUrl}/api/sessions`, {
        headers: { 'X-Api-Key': astracallsApiKey }
      });

      if (response.ok) {
        const data = await response.json();
        const activeSess = data?.sessions?.find((s: any) => s.state === 'open' || s.paired) || data?.sessions?.[0] || null;

        if (activeSess?.id && ws.astracallsSessionId && ws.astracallsSessionId !== activeSess.id) {
          // Atualiza SOMENTE o administrador autenticado
          await supabaseAdmin.from('users').update({
            whatsapp_settings: { ...ws, astracallsSessionId: activeSess.id }
          }).eq('id', actor.adminId);
        }

        return res.json({
          success: true,
          online: activeSess?.state === 'open' || activeSess?.paired === true,
          url: astracallsUrl,
          session: activeSess,
          sessions: data?.sessions || []
        });
      } else {
        return res.json({
          success: false,
          online: false,
          url: astracallsUrl,
          status: response.status
        });
      }
    } catch (e: any) {
      return res.json({
        success: false,
        online: false,
        error: e.message
      });
    }
  });

  // Sincroniza a sessão ativa do AstraCalls exclusivamente na conta do administrador autenticado
  app.post("/api/astracalls/sync-session", async (req, res) => {
    const actor = await requireAuth(req, res, ['admin', 'manager']);
    if (!actor) return;
    try {
      const { data: userRow } = await supabaseAdmin
        .from('users')
        .select('whatsapp_settings')
        .eq('id', actor.adminId)
        .maybeSingle();
      const ws = (userRow?.whatsapp_settings || {}) as any;

      const bodyUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
      const bodyApiKey = typeof req.body?.apiKey === 'string' ? req.body.apiKey.trim() : '';
      const astracallsUrl = (bodyUrl || String(ws.astracallsUrl || ws.wavoipApiUrl || '')).trim().replace(/\/$/, '');
      const astracallsApiKey = (bodyApiKey || String(ws.astracallsApiKey || ws.wavoipApiKey || '')).trim();

      if (!astracallsUrl) {
        return res.status(400).json({ success: false, error: 'Informe a URL do seu servidor AstraCalls antes de sincronizar.' });
      }
      if (!isSafeExternalHttpUrl(astracallsUrl)) {
        return res.status(400).json({ success: false, error: 'URL do servidor AstraCalls inválida ou bloqueada.' });
      }

      const response = await fetch(`${astracallsUrl}/api/sessions`, {
        headers: { 'X-Api-Key': astracallsApiKey }
      });

      if (!response.ok) {
        return res.status(502).json({ success: false, error: "Servidor AstraCalls inacessível" });
      }

      const data = await response.json();
      const activeSess = data?.sessions?.find((s: any) => s.state === 'open' || s.paired) || data?.sessions?.[0];

      if (!activeSess?.id) {
        return res.status(404).json({ success: false, error: "Nenhuma sessão ativa encontrada no AstraCalls" });
      }

      // Atualiza exclusivamente este administrador no Supabase
      await supabaseAdmin.from('users').update({
        whatsapp_settings: {
          ...ws,
          astracallsUrl,
          astracallsApiKey,
          astracallsSessionId: activeSess.id,
        }
      }).eq('id', actor.adminId);

      return res.json({
        success: true,
        sessionId: activeSess.id,
        session: activeSess,
        message: `Sessão ${activeSess.id} sincronizada com sucesso!`
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // Dispara reconexão e geração de QR code do AstraCalls (estritamente para o servidor deste admin)
  app.post("/api/astracalls/pair", async (req, res) => {
    const actor = await requireAuth(req, res, ['admin', 'manager']);
    if (!actor) return;
    try {
      const { data: userRow } = await supabaseAdmin
        .from('users')
        .select('whatsapp_settings')
        .eq('id', actor.adminId)
        .maybeSingle();
      const ws = (userRow?.whatsapp_settings || {}) as any;

      const { sessionId, url, apiKey } = req.body || {};
      const astracallsUrl = String(url || ws.astracallsUrl || ws.wavoipApiUrl || '').trim().replace(/\/$/, '');
      if (!astracallsUrl) {
        return res.status(400).json({ success: false, error: 'Configure a URL do seu servidor AstraCalls antes de parear.' });
      }
      if (!isSafeExternalHttpUrl(astracallsUrl)) {
        return res.status(400).json({ success: false, error: "URL do servidor AstraCalls inválida ou bloqueada." });
      }
      const astracallsApiKey = String(apiKey || ws.astracallsApiKey || ws.wavoipApiKey || '').trim();

      let targetSessionId = String(sessionId || ws.astracallsSessionId || '').trim();
      if (!targetSessionId) {
        const sRes = await fetch(`${astracallsUrl}/api/sessions`, {
          headers: { 'X-Api-Key': astracallsApiKey }
        });
        if (sRes.ok) {
          const sData = await sRes.json();
          targetSessionId = sData?.sessions?.[0]?.id || '';
        }
      }

      if (!targetSessionId) {
        return res.status(400).json({ success: false, error: "Nenhuma sessão encontrada para pareamento." });
      }

      const pairRes = await fetch(`${astracallsUrl}/api/sessions/${targetSessionId}/pair`, {
        method: 'POST',
        headers: {
          'X-Api-Key': astracallsApiKey,
          'X-Client-Id': 'gestaopro-web'
        }
      });

      return res.json({
        success: pairRes.ok || pairRes.status === 204,
        status: pairRes.status,
        sessionId: targetSessionId
      });
    } catch (e: any) {
      return res.status(500).json({ success: false, error: e.message });
    }
  });

  // Status de Conexão da Evolution API (estritamente a instância deste administrador)
  app.get("/api/evolution/status", async (req, res) => {
    const actor = await requireAuth(req, res, ['admin', 'manager']);
    if (!actor) return;
    try {
      const { data: userRow } = await supabaseAdmin.from('users').select('whatsapp_settings').eq('id', actor.adminId).maybeSingle();
      const ws = (userRow?.whatsapp_settings || {}) as any;
      const evoUrl = String(req.query.url || ws.evolutionApiUrl || '').trim().replace(/\/$/, '');
      const evoKey = String(req.query.key || ws.evolutionApiKey || '').trim();
      const evoInstRaw = String(req.query.instance || ws.evolutionInstanceName || '').trim();

      if (!evoUrl || !evoInstRaw) {
        return res.json({
          success: false,
          online: false,
          notConfigured: true,
          state: 'not_configured',
        });
      }

      if (!isSafeExternalHttpUrl(evoUrl)) {
        return res.status(400).json({ success: false, online: false, error: 'URL Evolution API inválida ou não permitida.' });
      }
      const evoInst = encodeURIComponent(evoInstRaw);

      const response = await fetch(`${evoUrl}/instance/connectionState/${evoInst}`, {
        headers: { 'apikey': evoKey }
      });

      if (response.ok) {
        const data = await response.json();
        const state = data?.instance?.state || (data?.state) || 'close';
        return res.json({
          success: true,
          online: state === 'open',
          state,
          instance: evoInstRaw
        });
      } else {
        return res.json({
          success: false,
          online: false,
          status: response.status
        });
      }
    } catch (e: any) {
      return res.json({
        success: false,
        online: false,
        error: e.message
      });
    }
  });

  app.post("/api/astracalls/test-message", async (req, res) => {
    const actor = await requireAuth(req, res, ['admin', 'manager']);
    if (!actor) return;
    try {
      const { phone, message } = req.body;
      if (!phone) return res.status(400).json({ error: "Telefone obrigatório" });

      const { data: userRow } = await supabaseAdmin
        .from('users')
        .select('whatsapp_settings')
        .eq('id', actor.adminId)
        .maybeSingle();
      const ws = (userRow?.whatsapp_settings || {}) as any;

      const astracallsUrl = String(req.body?.url || ws.astracallsUrl || ws.wavoipApiUrl || '').trim().replace(/\/$/, '');
      const astracallsApiKey = String(req.body?.apiKey || ws.astracallsApiKey || ws.wavoipApiKey || '').trim();
      let sessionId = String(req.body?.sessionId || ws.astracallsSessionId || '').trim();

      if (!astracallsUrl) {
        return res.status(400).json({ error: 'Configure a URL do seu servidor AstraCalls antes de enviar testes.' });
      }
      if (!isSafeExternalHttpUrl(astracallsUrl)) {
        return res.status(400).json({ error: 'URL do servidor AstraCalls inválida ou bloqueada.' });
      }

      const cleanDigits = String(phone).replace(/\D/g, '');
      let baseNum = cleanDigits;
      if (!baseNum.startsWith('55')) {
        if (baseNum.length === 10 || baseNum.length === 11) baseNum = '55' + baseNum;
        else if (baseNum.length === 8 || baseNum.length === 9) baseNum = '5567' + baseNum;
      }

      let targetNumber = baseNum;
      if (baseNum.startsWith('55')) {
        const ddd = baseNum.substring(2, 4);
        const rest = baseNum.substring(4);
        if (baseNum.length === 13 && rest.startsWith('9')) {
          targetNumber = `55${ddd}${rest.substring(1)}`;
        }
      }

      if (!sessionId) {
        try {
          const sessRes = await fetch(`${astracallsUrl}/api/sessions`, {
            headers: { 'X-Api-Key': astracallsApiKey }
          });
          if (sessRes.ok) {
            const sData = await sessRes.json();
            const openSess = sData?.sessions?.find((s: any) => s.state === 'open' || s.paired) || sData?.sessions?.[0];
            if (openSess?.id) sessionId = openSess.id;
          }
        } catch (e) {}
      }

      if (!sessionId) {
        return res.status(400).json({ error: 'Informe ou sincronize o Session ID do seu AstraCalls antes de enviar testes.' });
      }

      const companyLabel = String(ws.companyName || 'sua empresa').trim();
      const defaultMsg = `Olá! Esta é uma mensagem de teste da integração WhatsApp (${companyLabel}).`;

      const resp = await fetch(`${astracallsUrl}/api/sessions/${sessionId}/messages/text`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Key': astracallsApiKey
        },
        body: JSON.stringify({
          to: targetNumber,
          phone: targetNumber,
          recipient: targetNumber,
          text: message || defaultMsg,
          message: message || defaultMsg
        })
      });

      const responseText = await resp.text().catch(() => '');
      return res.json({
        success: resp.ok,
        status: resp.status,
        targetUsed: targetNumber,
        response: responseText
      });
    } catch (e: any) {
      return res.status(500).json({ error: e.message });
    }
  });

  // Batch Phone Number Normalization / Standardization Tool for AstraCalls & WhatsApp
  app.post("/api/admin/standardize-phones", async (req, res) => {
    const actor = await requireAuth(req, res, ['admin']);
    if (!actor) return;
    try {
      // 1. Fetch clients scoped to authenticated admin
      const { data: clients, error: cErr } = await supabaseAdmin
        .from('clients')
        .select('id, name, phone, local_phone')
        .eq('admin_id', actor.adminId);
      
      if (cErr) throw cErr;

      let updatedCount = 0;
      const updatedClients: any[] = [];

      for (const c of clients || []) {
        if (!c.phone) continue;
        const clean = c.phone.replace(/\D/g, '');
        let standardPhone = c.phone.trim();
        let needsUpdate = false;

        // Visual CRM phone mask standard: (67) 99190-7236 or (67) 9190-7236
        if (/^\d{10,13}$/.test(standardPhone)) {
          let num = standardPhone;
          if (num.startsWith('55') && (num.length === 12 || num.length === 13)) {
            num = num.substring(2);
          }
          if (num.length === 11) {
            standardPhone = `(${num.substring(0, 2)}) ${num.substring(2, 7)}-${num.substring(7)}`;
            needsUpdate = true;
          } else if (num.length === 10) {
            standardPhone = `(${num.substring(0, 2)}) ${num.substring(2, 6)}-${num.substring(6)}`;
            needsUpdate = true;
          }
        }

        if (needsUpdate && standardPhone !== c.phone) {
          const { error: upErr } = await supabaseAdmin
            .from('clients')
            .update({ phone: standardPhone })
            .eq('id', c.id);
          
          if (!upErr) {
            updatedCount++;
            updatedClients.push({ id: c.id, name: c.name, before: c.phone, after: standardPhone });
          }
        }
      }

      // 2. Fetch agenda_contacts scoped strictly to authenticated admin
      const { data: agenda, error: aErr } = await supabaseAdmin
        .from('agenda_contacts')
        .select('id, name, phone')
        .eq('admin_id', actor.adminId);
      
      if (!aErr && agenda) {
        for (const a of agenda) {
          if (!a.phone) continue;
          let standardPhone = a.phone.trim();
          let needsUpdate = false;
          if (/^\d{10,13}$/.test(standardPhone)) {
            let num = standardPhone;
            if (num.startsWith('55') && (num.length === 12 || num.length === 13)) {
              num = num.substring(2);
            }
            if (num.length === 11) {
              standardPhone = `(${num.substring(0, 2)}) ${num.substring(2, 7)}-${num.substring(7)}`;
              needsUpdate = true;
            } else if (num.length === 10) {
              standardPhone = `(${num.substring(0, 2)}) ${num.substring(2, 6)}-${num.substring(6)}`;
              needsUpdate = true;
            }
          }
          if (needsUpdate && standardPhone !== a.phone) {
            await supabaseAdmin.from('agenda_contacts').update({ phone: standardPhone }).eq('id', a.id);
            updatedCount++;
          }
        }
      }

      return res.json({
        success: true,
        totalChecked: (clients?.length || 0) + (agenda?.length || 0),
        updatedCount,
        details: updatedClients
      });
    } catch (e: any) {
      console.error("[/api/admin/standardize-phones] Erro:", e);
      return res.status(500).json({ error: e.message });
    }
  });

  // Call Logs Store (in-memory cache synced with call_logs / settings table — estritamente isolado por admin_id)
  const inMemoryCallLogs: any[] = [];
  const CALL_LOGS_LEGACY_OWNER_EMAIL = 'servincg@gmail.com';

  const extractClientNameFromRecordingUrl = (recordingUrl?: string | null): string => {
    if (!recordingUrl || typeof recordingUrl !== 'string') return '';
    try {
      const cleanPath = recordingUrl.split('?')[0];
      const filePart = decodeURIComponent(cleanPath.split('/').pop() || '');
      const markerIdx = filePart.indexOf('_ligacao_');
      if (markerIdx > 0) {
        const candidate = filePart.slice(0, markerIdx).replace(/_/g, ' ').trim();
        if (candidate && candidate.toLowerCase() !== 'cliente') return candidate;
      }
    } catch {}
    return '';
  };

  const parseSettingsCallLogMeta = (rowId: string): Record<string, any> | null => {
    try {
      if (typeof rowId === 'string' && rowId.includes('__meta_')) {
        const b64 = rowId.split('__meta_')[1];
        const parsed = JSON.parse(Buffer.from(b64, 'base64').toString('utf-8'));
        if (parsed && typeof parsed === 'object') {
          // Suporta tanto o formato legado quanto o formato compacto (a, ci, cid, cn, cl, d, st, u)
          let recUrl = parsed.recording_url || parsed.u || '';
          if (recUrl && !recUrl.startsWith('http://') && !recUrl.startsWith('https://') && !recUrl.startsWith('/')) {
            const { data: pub } = supabaseAdmin.storage.from('chat-media').getPublicUrl(recUrl);
            if (pub?.publicUrl) recUrl = pub.publicUrl;
          }
          return {
            admin_id: parsed.admin_id || parsed.a || null,
            call_id: parsed.call_id || parsed.ci || null,
            client_id: parsed.client_id || parsed.cid || null,
            client_name: parsed.client_name || parsed.cn || 'Cliente',
            caller_name: parsed.caller_name || parsed.cl || 'Colaborador',
            duration: Number(parsed.duration ?? parsed.d ?? 0),
            status: parsed.status || parsed.st || 'completed',
            recording_url: recUrl,
          };
        }
      }
    } catch {}
    return null;
  };

  const resolveCallLogOwnershipMap = async (clientIds: string[]): Promise<Map<string, { adminId: string; name: string }>> => {
    const map = new Map<string, { adminId: string; name: string }>();
    const uniqueIds = Array.from(new Set(clientIds.filter((id) => typeof id === 'string' && id.trim().length > 0)));
    if (uniqueIds.length === 0) return map;
    try {
      const { data: clientRows } = await supabaseAdmin
        .from('clients')
        .select('id, admin_id, name')
        .in('id', uniqueIds);
      if (Array.isArray(clientRows)) {
        for (const c of clientRows) {
          if (c?.id && c?.admin_id) {
            map.set(String(c.id), {
              adminId: String(c.admin_id),
              name: typeof c.name === 'string' ? c.name.trim() : '',
            });
          }
        }
      }
    } catch {}
    return map;
  };

  const isCallLogOwnedByActor = (
    item: { admin_id?: string | null; client_id?: string | null },
    actorAdminId: string,
    isLegacyOwner: boolean,
    clientAdminMap: Map<string, { adminId: string; name: string }>
  ): boolean => {
    const explicitAdminId = typeof item.admin_id === 'string' ? item.admin_id.trim() : '';
    if (explicitAdminId) {
      return explicitAdminId === actorAdminId;
    }
    const cid = typeof item.client_id === 'string' ? item.client_id.trim() : '';
    if (cid && clientAdminMap.has(cid)) {
      return clientAdminMap.get(cid)?.adminId === actorAdminId;
    }
    // Registros legados anteriores ao isolamento multi-admin (sem admin_id e sem client_id válido)
    // ficam visíveis somente ao proprietário original, nunca para outros administradores.
    return isLegacyOwner;
  };

  app.get("/api/calls/history", async (req, res) => {
    const actor = await requireAuth(req, res, ['admin', 'manager', 'employee']);
    if (!actor) return;
    const actorAdminId = (actor.adminId || actor.uid || '').trim();
    const isLegacyOwner = (actor.email || '').trim().toLowerCase() === CALL_LOGS_LEGACY_OWNER_EMAIL;
    if (!actorAdminId) {
      return res.json({ success: true, logs: [] });
    }

    try {
      const dedicatedLogs: any[] = [];
      try {
        const { data: ownedRows, error: ownedErr } = await supabaseAdmin
          .from('call_logs')
          .select('*')
          .eq('admin_id', actorAdminId)
          .order('created_at', { ascending: false })
          .limit(100);

        if (!ownedErr && Array.isArray(ownedRows)) {
          for (const r of ownedRows) {
            dedicatedLogs.push({
              id: r.id,
              admin_id: r.admin_id || actorAdminId,
              call_id: r.call_id || r.id,
              client_id: r.client_id || null,
              client_name: r.client_name || "Cliente",
              caller_name: r.caller_name || "Colaborador",
              duration: Number(r.duration || 0),
              status: r.status || "completed",
              has_recording: Boolean(r.has_recording || r.recording_url),
              recording_url: r.recording_url || "",
              created_at: r.created_at
            });
          }
        }

        // Busca registros legados sem admin_id para validar propriedade via client_id (ou proprietário legado)
        const { data: legacyRows, error: legacyErr } = await supabaseAdmin
          .from('call_logs')
          .select('*')
          .is('admin_id', null)
          .order('created_at', { ascending: false })
          .limit(100);

        if (!legacyErr && Array.isArray(legacyRows)) {
          for (const r of legacyRows) {
            dedicatedLogs.push({
              id: r.id,
              admin_id: null,
              call_id: r.call_id || r.id,
              client_id: r.client_id || null,
              client_name: r.client_name || "Cliente",
              caller_name: r.caller_name || "Colaborador",
              duration: Number(r.duration || 0),
              status: r.status || "completed",
              has_recording: Boolean(r.has_recording || r.recording_url),
              recording_url: r.recording_url || "",
              created_at: r.created_at
            });
          }
        }
      } catch {}

      const { data: rows } = await supabaseAdmin
        .from('settings')
        .select('id, monthlyprice, updated_at')
        .like('id', 'call_log_%')
        .order('updated_at', { ascending: false })
        .limit(200);

      const dbLogs: any[] = [];
      if (rows && rows.length > 0) {
        for (const r of rows) {
          const parsed = parseSettingsCallLogMeta(r.id);
          if (parsed) {
            dbLogs.push({
              id: r.id,
              admin_id: typeof parsed.admin_id === 'string' ? parsed.admin_id : null,
              call_id: parsed.call_id || r.id,
              client_id: parsed.client_id || null,
              client_name: parsed.client_name || "Cliente",
              caller_name: parsed.caller_name || "Colaborador",
              duration: Number(r.monthlyprice || parsed.duration || 0),
              status: parsed.status || "completed",
              has_recording: !!parsed.recording_url,
              recording_url: parsed.recording_url || "",
              created_at: r.updated_at
            });
            continue;
          }

          const parts = r.id.split('_');
          const ts = parts[2] ? Number(parts[2]) : new Date(r.updated_at).getTime();
          dbLogs.push({
            id: r.id,
            admin_id: null,
            call_id: `call_${ts}`,
            client_id: null,
            client_name: "Cliente",
            caller_name: "Colaborador",
            duration: Number(r.monthlyprice || 0),
            status: "completed",
            has_recording: false,
            recording_url: "",
            created_at: r.updated_at || new Date(ts).toISOString()
          });
        }
      }

      const merged = [...dedicatedLogs, ...inMemoryCallLogs, ...dbLogs];
      const clientIdsToCheck = merged
        .filter((item) => item.client_id)
        .map((item) => String(item.client_id));
      const clientAdminMap = await resolveCallLogOwnershipMap(clientIdsToCheck);

      const scoped = merged
        .filter((item) => isCallLogOwnedByActor(item, actorAdminId, isLegacyOwner, clientAdminMap))
        .map((item) => {
          const currentName = typeof item.client_name === 'string' ? item.client_name.trim() : '';
          if (!currentName || currentName.toLowerCase() === 'cliente') {
            const cid = item.client_id ? String(item.client_id) : '';
            const dbName = cid && clientAdminMap.get(cid)?.adminId === actorAdminId ? clientAdminMap.get(cid)?.name : '';
            const urlName = extractClientNameFromRecordingUrl(item.recording_url);
            const enrichedName = dbName || urlName || 'Cliente';
            return { ...item, client_name: enrichedName };
          }
          return item;
        });

      const unique = Array.from(new Map(scoped.map((item) => [item.id, item])).values());
      unique.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());

      return res.json({ success: true, logs: unique });
    } catch (e: any) {
      const safeMemoryLogs = inMemoryCallLogs.filter((item) => item.admin_id === actorAdminId);
      return res.json({ success: true, logs: safeMemoryLogs });
    }
  });

  app.post("/api/calls/log", async (req, res) => {
    const actor = await requireAuth(req, res, ['admin', 'manager', 'employee']);
    if (!actor) return;
    const actorAdminId = (actor.adminId || actor.uid || '').trim();
    if (!actorAdminId) {
      return res.status(403).json({ success: false, error: 'Administrador não identificado.' });
    }

    try {
      const { clientName, clientId, clientPhone, callerName, duration, callId, status, recording_url } = req.body;

      let resolvedClientName = typeof clientName === 'string' && clientName.trim() ? clientName.trim() : '';
      let verifiedClientId: string | null = null;

      // Valida clientId quando informado: bloqueia acesso cruzado a clientes de outro admin,
      // mas permite ligações para contatos da Agenda ou serviços avulsos (que não existem na tabela clients).
      if (typeof clientId === 'string' && clientId.trim().length > 0) {
        const cleanCid = clientId.trim();
        const { data: anyClient } = await supabaseAdmin
          .from('clients')
          .select('id, name, admin_id')
          .eq('id', cleanCid)
          .maybeSingle();

        if (anyClient) {
          if (String(anyClient.admin_id || '').trim() !== actorAdminId) {
            return res.status(403).json({ success: false, error: 'Cliente não pertence à sua conta.' });
          }
          verifiedClientId = anyClient.id;
          if ((!resolvedClientName || resolvedClientName.toLowerCase() === 'cliente') && anyClient.name) {
            resolvedClientName = String(anyClient.name).trim();
          }
        } else if (!resolvedClientName || resolvedClientName.toLowerCase() === 'cliente') {
          // Pode ser um serviço avulso (oneoffjobs) do mesmo administrador
          const { data: avulso } = await supabaseAdmin
            .from('oneoffjobs')
            .select('client_name')
            .eq('id', cleanCid)
            .eq('admin_id', actorAdminId)
            .maybeSingle();
          if (avulso?.client_name) {
            resolvedClientName = String(avulso.client_name).trim();
          }
        }
      }

      // Fallback pelo telefone do cliente (últimos 8 dígitos) dentro dos clientes do próprio administrador
      if ((!resolvedClientName || resolvedClientName.toLowerCase() === 'cliente') && typeof clientPhone === 'string' && clientPhone.trim()) {
        const digits = clientPhone.replace(/\D/g, '');
        const last8 = digits.slice(-8);
        if (last8.length === 8) {
          const { data: candidates } = await supabaseAdmin
            .from('clients')
            .select('id, name, phone')
            .eq('admin_id', actorAdminId)
            .limit(500);
          const matched = (candidates || []).find((c: any) => {
            const cDigits = String(c.phone || '').replace(/\D/g, '');
            return cDigits.length >= 8 && cDigits.slice(-8) === last8;
          });
          if (matched) {
            verifiedClientId = verifiedClientId || matched.id;
            if (matched.name) resolvedClientName = String(matched.name).trim();
          }
        }
      }

      const cleanRecordingUrl = typeof recording_url === 'string' ? recording_url.trim() : '';
      if (!resolvedClientName || resolvedClientName.toLowerCase() === 'cliente') {
        const extracted = extractClientNameFromRecordingUrl(cleanRecordingUrl);
        if (extracted) resolvedClientName = extracted;
      }

      const finalClientName = resolvedClientName || 'Cliente';

      const metaObj = {
        admin_id: actorAdminId,
        call_id: callId || `call_${Date.now()}`,
        client_id: verifiedClientId,
        client_name: finalClientName,
        caller_name: typeof callerName === 'string' && callerName.trim() ? callerName.trim() : (actor.name || 'Colaborador'),
        duration: Number(duration || 0),
        status: typeof status === 'string' && status.trim() ? status.trim() : 'completed',
        recording_url: cleanRecordingUrl
      };

      const shortLogId = `call_log_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      const createdAt = new Date().toISOString();

      let savedId = shortLogId;
      let savedDedicated = false;
      try {
        const { error: callInsErr } = await supabaseAdmin.from('call_logs').insert({
          id: shortLogId,
          admin_id: actorAdminId,
          call_id: metaObj.call_id,
          client_id: metaObj.client_id,
          client_name: metaObj.client_name,
          caller_name: metaObj.caller_name,
          duration: metaObj.duration,
          status: metaObj.status,
          has_recording: Boolean(metaObj.recording_url),
          recording_url: metaObj.recording_url || null,
          created_at: createdAt
        });
        if (!callInsErr) {
          savedDedicated = true;
        } else {
          console.warn('[/api/calls/log] Erro ao inserir em call_logs, usando fallback settings:', callInsErr.message);
        }
      } catch (e: any) {
        console.warn('[/api/calls/log] Exceção ao inserir em call_logs:', e?.message || e);
      }

      if (!savedDedicated) {
        // Fallback compacto para tabela settings caso a tabela call_logs ainda não exista
        const compactRecordingRef = cleanRecordingUrl.includes('/chat-media/')
          ? cleanRecordingUrl.split('/chat-media/')[1]
          : cleanRecordingUrl;
        const compactMeta = {
          a: actorAdminId,
          ci: metaObj.call_id,
          cid: verifiedClientId,
          cn: metaObj.client_name,
          cl: metaObj.caller_name,
          d: metaObj.duration,
          st: metaObj.status,
          u: compactRecordingRef,
        };
        const b64 = Buffer.from(JSON.stringify(compactMeta)).toString('base64');
        savedId = `call_log_${Date.now()}__meta_${b64}`;
        try {
          const { error: setErr } = await supabaseAdmin.from('settings').insert({
            id: savedId,
            monthlyprice: Number(duration || 0),
            updated_at: createdAt
          });
          if (setErr) {
            console.warn('[/api/calls/log] Fallback settings falhou:', setErr.message);
          }
        } catch (e: any) {
          console.warn('[/api/calls/log] Exceção no fallback settings:', e?.message || e);
        }
      }

      const newEntry = {
        id: savedId,
        ...metaObj,
        has_recording: Boolean(metaObj.recording_url),
        created_at: createdAt
      };

      inMemoryCallLogs.unshift(newEntry);

      return res.json({ success: true, log: newEntry });
    } catch (e: any) {
      return res.status(500).json({ error: e.message });
    }
  });

  app.delete(["/api/calls/log/:id", "/calls/log/:id"], async (req, res) => {
    const actor = await requireAuth(req, res, ['admin', 'manager']);
    if (!actor) return;
    const actorAdminId = (actor.adminId || actor.uid || '').trim();
    const isLegacyOwner = (actor.email || '').trim().toLowerCase() === CALL_LOGS_LEGACY_OWNER_EMAIL;
    if (!actorAdminId) {
      return res.status(403).json({ success: false, error: 'Administrador não identificado.' });
    }

    try {
      const { id } = req.params;
      if (!id || typeof id !== 'string') {
        return res.status(400).json({ success: false, error: 'ID inválido.' });
      }

      // Verifica propriedade do registro antes de permitir exclusão
      let targetMeta: { admin_id?: string | null; client_id?: string | null } | null = null;

      const memItem = inMemoryCallLogs.find((l) => l.id === id);
      if (memItem) {
        targetMeta = { admin_id: memItem.admin_id || null, client_id: memItem.client_id || null };
      }

      if (!targetMeta) {
        try {
          const { data: dbRow } = await supabaseAdmin
            .from('call_logs')
            .select('id, admin_id, client_id')
            .eq('id', id)
            .maybeSingle();
          if (dbRow) {
            targetMeta = { admin_id: dbRow.admin_id || null, client_id: dbRow.client_id || null };
          }
        } catch {}
      }

      if (!targetMeta) {
        const parsed = parseSettingsCallLogMeta(id);
        if (parsed) {
          targetMeta = {
            admin_id: typeof parsed.admin_id === 'string' ? parsed.admin_id : null,
            client_id: typeof parsed.client_id === 'string' ? parsed.client_id : null,
          };
        } else if (id.startsWith('call_log_')) {
          targetMeta = { admin_id: null, client_id: null };
        }
      }

      if (!targetMeta) {
        return res.status(404).json({ success: false, error: 'Gravação não encontrada.' });
      }

      const clientAdminMap = targetMeta.client_id
        ? await resolveCallLogOwnershipMap([String(targetMeta.client_id)])
        : new Map<string, { adminId: string; name: string }>();

      if (!isCallLogOwnedByActor(targetMeta, actorAdminId, isLegacyOwner, clientAdminMap)) {
        return res.status(403).json({ success: false, error: 'Você não tem permissão para excluir esta gravação.' });
      }

      const idx = inMemoryCallLogs.findIndex((l) => l.id === id);
      if (idx !== -1) inMemoryCallLogs.splice(idx, 1);
      try {
        await supabaseAdmin.from('call_logs').delete().eq('id', id);
      } catch {}
      try {
        await supabaseAdmin.from('settings').delete().eq('id', id);
      } catch {}
      return res.json({ success: true });
    } catch (e: any) {
      return res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/chat/sync-status", async (req, res) => {
    const actor = await requireAuth(req, res);
    if (!actor) return;
    try {
      let { messageIds, waSettings, clientId, sessionId } = req.body;
      if (actor.role === 'client') {
        clientId = actor.clientId;
      }

      // Sincroniza mensagens do cliente via AstraCalls se houver conversa ativa em andamento (< 30 min)
      let syncRes: any = null;
      if (clientId || sessionId) {
        try {
          syncRes = await syncAstraCallsIncomingMessages({ clientId, sessionId, waSettings });
        } catch (e: any) {
          console.warn('Erro ao sincronizar mensagens AstraCalls em sync-status:', e.message);
        }
      }

      if (!Array.isArray(messageIds) || messageIds.length === 0) {
        return res.json({ updated: 0, statusMap: {}, syncedIncoming: syncRes?.synced || 0 });
      }

      // Se waSettings não veio ou está vazio (ex: usuário colaborador), buscar as configurações do admin no banco
      if (!waSettings?.metaToken && !waSettings?.evolutionApiKey) {
        const { data: adminUsers } = await supabaseAdmin
          .from('users')
          .select('whatsapp_settings')
          .not('whatsapp_settings', 'is', null);
        const validAdmin = adminUsers?.find(u => u.whatsapp_settings?.metaToken || u.whatsapp_settings?.evolutionApiKey);
        if (validAdmin?.whatsapp_settings) {
          waSettings = validAdmin.whatsapp_settings;
        }
      }

      const { data: msgs } = await supabaseAdmin
        .from('chat_messages')
        .select('id, session_id, media_url, sender_type, created_at')
        .in('id', messageIds)
        .eq('sender_type', 'tech');

      if (!msgs || msgs.length === 0) {
        return res.json({ updated: 0, statusMap: {} });
      }

      let updatedCount = 0;
      const statusMap: Record<string, string> = {};

      // Consultar em paralelo todas as mensagens pendentes para resposta ultra rápida (< 250ms)
      await Promise.all(
        msgs.map(async (msg) => {
          let meta: any = {};
          try { meta = JSON.parse(msg.media_url); } catch(e) {}
          
          if (meta.status === 'read') {
            statusMap[msg.id] = 'read';
            return;
          }

          let remoteStatus: 'sent' | 'delivered' | 'read' | null = null;
          const externalId = meta.external_id;

          if (externalId) {
            // 1. Consulta na API WAME / Meta
            if ((waSettings?.useMetaApi || waSettings?.metaToken) && waSettings?.metaToken) {
              let baseUrl = (waSettings.metaServerUrl || 'https://graph.facebook.com/v19.0').trim().replace(/\/$/, '');
              if (!baseUrl.startsWith('http')) baseUrl = 'https://' + baseUrl;
              const isWame = baseUrl && !baseUrl.includes('graph.facebook.com');

              if (isWame) {
                try {
                  const checkUrl = `${baseUrl}/${waSettings.metaToken}/message/${externalId}`;
                  const controller = new AbortController();
                  const timeoutId = setTimeout(() => controller.abort(), 2500);
                  const checkRes = await fetch(checkUrl, { signal: controller.signal });
                  clearTimeout(timeoutId);

                  if (checkRes.ok) {
                    const msgDetails = await checkRes.json();
                    const label = String(msgDetails?.data?.statusLabel || msgDetails?.statusLabel || msgDetails?.data?.status_label || '').toLowerCase().trim();
                    const numStatus = msgDetails?.data?.status ?? msgDetails?.status ?? msgDetails?.update?.status;
                    const ack = msgDetails?.data?.ack ?? msgDetails?.ack ?? msgDetails?.update?.ack;

                    if (label === 'read' || label === 'played' || label === 'viewed' || numStatus === 4 || numStatus === 5 || ack === 4 || ack === 5) {
                      remoteStatus = 'read';
                    } else if (label === 'delivered' || numStatus === 3 || ack === 3) {
                      remoteStatus = 'delivered';
                    } else if (label === 'sent' || numStatus === 2 || ack === 2) {
                      remoteStatus = 'sent';
                    }
                  }
                } catch(e) {}
              }
            } else if (waSettings?.useEvolutionApi && waSettings?.evolutionApiUrl && waSettings?.evolutionApiKey && waSettings?.evolutionInstanceName) {
              // 2. Consulta na Evolution API
              try {
                let baseUrl = waSettings.evolutionApiUrl.trim().replace(/\/$/, '');
                if (!baseUrl.startsWith('http')) baseUrl = 'https://' + baseUrl;
                const checkUrl = `${baseUrl}/chat/findMessages/${waSettings.evolutionInstanceName}`;
                const controller = new AbortController();
                const timeoutId = setTimeout(() => controller.abort(), 2500);
                const checkRes = await fetch(checkUrl, {
                  method: 'POST',
                  signal: controller.signal,
                  headers: {
                    'Content-Type': 'application/json',
                    'apikey': waSettings.evolutionApiKey
                  },
                  body: JSON.stringify({
                    where: {
                      key: {
                        id: externalId
                      }
                    }
                  })
                });
                clearTimeout(timeoutId);

                if (checkRes.ok) {
                  const evoData = await checkRes.json();
                  const rec = evoData?.messages?.records?.[0] || evoData?.records?.[0] || (Array.isArray(evoData) ? evoData[0] : evoData);
                  const rawStatus = rec?.status ?? rec?.update?.status ?? rec?.ack ?? rec?.update?.ack ?? rec?.statusLabel;
                  const str = String(rawStatus || '').toUpperCase().trim();
                  if (str === '4' || str === '5' || str === 'READ' || str === 'PLAYED' || str === 'READ_RECEIPT' || str === 'VIEWED') {
                    remoteStatus = 'read';
                  } else if (str === '3' || str === 'DELIVERY_ACK' || str === 'DELIVERED' || str === 'RECEIVED') {
                    remoteStatus = 'delivered';
                  } else if (str === '2' || str === 'SERVER_ACK' || str === 'SENT') {
                    remoteStatus = 'sent';
                  }
                }
              } catch(e) {}
            }
          }

          // 3. Se o cliente respondeu após esta mensagem no chat, considera lida imediatamente
          if (!remoteStatus || remoteStatus !== 'read') {
            try {
              const { data: replyMsg } = await supabaseAdmin
                .from('chat_messages')
                .select('id')
                .eq('session_id', msg.session_id)
                .eq('sender_type', 'client')
                .gt('created_at', msg.created_at)
                .limit(1);

              if (replyMsg && replyMsg.length > 0) {
                remoteStatus = 'read';
              }
            } catch(e) {}
          }

          // Se ainda estiver 'sending' e já passou mais de 5 segundos, promove para 'sent'
          if (!remoteStatus && (meta.status === 'sending' || !meta.status)) {
            const msgTime = new Date(msg.created_at).getTime();
            if (Date.now() - msgTime > 5000) {
              remoteStatus = 'sent';
            }
          }

          if (remoteStatus) {
            statusMap[msg.id] = remoteStatus;
            if (remoteStatus !== meta.status) {
              await supabaseAdmin
                .from('chat_messages')
                .update({
                  media_url: JSON.stringify({
                    ...meta,
                    status: remoteStatus,
                    status_updated_at: new Date().toISOString()
                  })
                })
                .eq('id', msg.id);
              updatedCount++;
            }
          }
        })
      );

      res.json({ updated: updatedCount, statusMap });
    } catch(e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // Helper to extract message status updates across AstraCalls, Meta, WAME and Evolution formats
  function extractStatusUpdates(body: any): Array<{ id: string; status: 'sent' | 'delivered' | 'read' | 'failed'; phone?: string; timestamp?: string; reason?: string }> {
    const results: Array<{ id: string; status: 'sent' | 'delivered' | 'read' | 'failed'; phone?: string; timestamp?: string; reason?: string }> = [];
    if (!body) return results;

    const mapStatus = (raw: any): 'sent' | 'delivered' | 'read' | 'failed' | null => {
      if (raw === undefined || raw === null) return null;
      const str = String(raw).toUpperCase().trim();
      if (str === '4' || str === '5' || str === 'READ' || str === 'PLAYED' || str === 'READ_RECEIPT' || str === 'VIEWED' || str === 'SEEN' || str === 'OPENED') {
        return 'read';
      }
      if (str === '3' || str === 'DELIVERY_ACK' || str === 'DELIVERED' || str === 'RECEIVED' || str === 'DELIVERED_ACK') {
        return 'delivered';
      }
      if (str === '2' || str === 'SERVER_ACK' || str === 'SENT' || str === 'PENDING' || str === 'ACCEPTED' || str === 'OK') {
        return 'sent';
      }
      if (str === 'FAILED' || str === 'ERROR' || str === 'UNDELIVERED' || str === 'REJECTED' || str === 'DROPPED' || str === 'EXPIRED') {
        return 'failed';
      }
      return null;
    };

    const isReceiptEvent = String(body?.event || body?.type || '').toLowerCase().includes('receipt') || String(body?.event || body?.type || '').toLowerCase().includes('read');

    const inspectItem = (item: any) => {
      if (!item || typeof item !== 'object') return;
      const id = item?.key?.id || item?.id || item?.keyId || item?.messageId || item?.message_id || item?.msgId || item?.update?.key?.id || item?.data?.key?.id || item?.data?.messageId || item?.data?.id;
      const phone = item?.phone || item?.to || item?.recipient || item?.recipient_id || item?.remoteJid || item?.key?.remoteJid || item?.data?.phone || item?.data?.to;
      const timestamp = item?.timestamp || item?.readTimestamp || item?.update?.readTimestamp || item?.read_at || item?.delivered_at || item?.created_at;
      const reason = item?.reason || item?.error || item?.errors?.[0]?.message || item?.message;

      if (!id && !phone) return;

      if (isReceiptEvent || item?.receipt?.readTimestamp || item?.update?.readTimestamp || item?.read_at) {
        results.push({ id: String(id || ''), status: 'read', phone: phone ? String(phone) : undefined, timestamp: timestamp ? String(timestamp) : undefined });
        return;
      }

      const rawStatus = item?.update?.status ?? item?.status ?? item?.ack ?? item?.update?.ack ?? item?.statusLabel ?? item?.update?.statusLabel ?? item?.receipt?.status ?? item?.delivery_status ?? item?.data?.status ?? item?.data?.ack;
      const mapped = mapStatus(rawStatus);
      if (mapped) {
        results.push({ id: String(id || ''), status: mapped, phone: phone ? String(phone) : undefined, timestamp: timestamp ? String(timestamp) : undefined, reason: reason ? String(reason) : undefined });
      }
    };

    // 1. Meta / WhatsApp Cloud API webhook formats
    if (body.entry && Array.isArray(body.entry)) {
      for (const entry of body.entry) {
        if (entry.changes && Array.isArray(entry.changes)) {
          for (const change of entry.changes) {
            const val = change.value;
            if (val?.statuses && Array.isArray(val.statuses)) {
              for (const st of val.statuses) {
                const mapped = mapStatus(st.status);
                if (st.id && mapped) {
                  results.push({
                    id: String(st.id),
                    status: mapped,
                    phone: st.recipient_id ? String(st.recipient_id) : undefined,
                    timestamp: st.timestamp ? String(st.timestamp) : undefined,
                    reason: st.errors && st.errors[0] ? String(st.errors[0].message || st.errors[0].title) : undefined
                  });
                }
              }
            }
          }
        }
      }
    }

    if (body.statuses && Array.isArray(body.statuses)) {
      for (const st of body.statuses) {
        const mapped = mapStatus(st.status);
        if (st.id && mapped) {
          results.push({
            id: String(st.id),
            status: mapped,
            phone: st.recipient_id ? String(st.recipient_id) : undefined,
            timestamp: st.timestamp ? String(st.timestamp) : undefined
          });
        }
      }
    }

    // 2. AstraCalls webhook formats
    if (body.event === 'message.status' || body.event === 'message.ack' || body.event === 'message_status' || body.event === 'messages.update' || body.type === 'message_status') {
      const astraId = body.messageId || body.id || body.message_id || body.msgId || body.data?.messageId || body.data?.id;
      const astraStatus = body.status || body.ack || body.data?.status || body.data?.ack;
      const mapped = mapStatus(astraStatus);
      if (mapped) {
        results.push({
          id: String(astraId || ''),
          status: mapped,
          phone: body.phone || body.to || body.recipient || body.data?.phone || body.data?.to,
          timestamp: body.timestamp || body.delivered_at || body.read_at,
          reason: body.error || body.reason
        });
      }
    }

    // 3. Array or Object inspections (Evolution, AstraCalls, Custom Webhook)
    if (Array.isArray(body)) {
      body.forEach(inspectItem);
    } else {
      inspectItem(body);
      if (Array.isArray(body.data)) {
        body.data.forEach(inspectItem);
      } else if (body.data && typeof body.data === 'object') {
        inspectItem(body.data);
      }
      if (Array.isArray(body.updates)) {
        body.updates.forEach(inspectItem);
      }
      if (Array.isArray(body.messages)) {
        body.messages.forEach(inspectItem);
      }
    }

    return results;
  }

  async function processStatusUpdates(body: any): Promise<{ updated: number; results: any[] }> {
    const updates = extractStatusUpdates(body);
    if (updates.length === 0) return { updated: 0, results: [] };

    let updatedCount = 0;
    const processedResults: any[] = [];

    for (const update of updates) {
      const { id: externalId, status: newStatus, phone, timestamp, reason } = update;
      let targetMessageId: string | null = null;
      let targetMediaUrl: string | null = null;

      // 1. Match by External ID in media_url JSON
      if (externalId && externalId.length > 3) {
        let { data: foundMsgs } = await supabaseAdmin
          .from('chat_messages')
          .select('id, media_url, sender_type, created_at')
          .eq('sender_type', 'tech')
          .ilike('media_url', `%${externalId}%`)
          .order('created_at', { ascending: false })
          .limit(1);

        if (!foundMsgs || foundMsgs.length === 0) {
          if (externalId.length > 8) {
            const shortId = externalId.slice(-12);
            const { data: fallback } = await supabaseAdmin
              .from('chat_messages')
              .select('id, media_url, sender_type, created_at')
              .eq('sender_type', 'tech')
              .ilike('media_url', `%${shortId}%`)
              .order('created_at', { ascending: false })
              .limit(1);
            foundMsgs = fallback;
          }
        }

        if (foundMsgs && foundMsgs.length > 0) {
          targetMessageId = foundMsgs[0].id;
          targetMediaUrl = foundMsgs[0].media_url;
        }
      }

      // 2. Fallback: Match by recipient Phone number if External ID was not matched
      if (!targetMessageId && phone) {
        const cleanPhone = String(phone).replace(/\D/g, '');
        if (cleanPhone.length >= 8) {
          const { data: clients } = await supabaseAdmin.from('clients').select('id, phone, local_phone');
          const matched = (clients || []).find((c: any) => isMatchingClientPhone(c.phone || '', cleanPhone) || isMatchingClientPhone(c.local_phone || '', cleanPhone));
          
          if (matched?.id) {
            const { data: sess } = await supabaseAdmin.from('chat_sessions').select('id').eq('client_id', matched.id).order('created_at', { ascending: false }).limit(1);
            if (sess && sess.length > 0) {
              const { data: latestTechMsgs } = await supabaseAdmin
                .from('chat_messages')
                .select('id, media_url, sender_type, created_at')
                .eq('session_id', sess[0].id)
                .eq('sender_type', 'tech')
                .order('created_at', { ascending: false })
                .limit(1);
              if (latestTechMsgs && latestTechMsgs.length > 0) {
                targetMessageId = latestTechMsgs[0].id;
                targetMediaUrl = latestTechMsgs[0].media_url;
              }
            }
          }
        }
      }

      if (targetMessageId) {
        let existing: any = {};
        try {
          if (targetMediaUrl && targetMediaUrl.trim().startsWith('{')) {
            existing = JSON.parse(targetMediaUrl);
          }
        } catch (e) {}

        // Never downgrade from 'read' to 'delivered' or 'sent'
        if (existing.status === 'read' && newStatus !== 'read') {
          continue;
        }

        const updatePayload: any = {
          ...existing,
          status: newStatus,
          status_updated_at: timestamp ? new Date(isNaN(Number(timestamp)) ? timestamp : Number(timestamp) * (String(timestamp).length <= 10 ? 1000 : 1)).toISOString() : new Date().toISOString()
        };

        if (externalId) updatePayload.external_id = externalId;
        if (reason) updatePayload.error_reason = reason;

        await supabaseAdmin
          .from('chat_messages')
          .update({
            media_url: JSON.stringify(updatePayload)
          })
          .eq('id', targetMessageId);

        updatedCount++;
        processedResults.push({ messageId: targetMessageId, externalId, status: newStatus });
      }
    }

    console.log(`[Status Webhook] Atualizadas ${updatedCount} mensagens para novos status de entrega/leitura.`);
    return { updated: updatedCount, results: processedResults };
  }

  // Webhook for WAME / Meta API
  const recentProcessedMsgIds = new Map<string, number>();

  function isDuplicateIncomingMsg(uniqueKey: string): boolean {
    const now = Date.now();
    for (const [k, time] of recentProcessedMsgIds.entries()) {
      if (now - time > 30000) {
        recentProcessedMsgIds.delete(k);
      }
    }
    if (recentProcessedMsgIds.has(uniqueKey)) {
      return true;
    }
    recentProcessedMsgIds.set(uniqueKey, now);
    return false;
  }

  // Robust phone matcher for Brazilian numbers with/without 55, with/without 9th digit, DDD match
  function isMatchingClientPhone(storedRaw: string, incomingRaw: string): boolean {
    if (!storedRaw || !incomingRaw) return false;
    const stored = String(storedRaw).replace(/\D/g, '');
    const incoming = String(incomingRaw).replace(/\D/g, '');
    if (stored.length < 6 || incoming.length < 6) return false;

    const storedNo55 = stored.replace(/^55/, '');
    const incomingNo55 = incoming.replace(/^55/, '');

    if (stored === incoming || storedNo55 === incomingNo55) return true;

    // Check last 8 digits (always identical regardless of 9th digit)
    const storedLast8 = stored.slice(-8);
    const incomingLast8 = incoming.slice(-8);
    if (storedLast8.length === 8 && incomingLast8.length === 8 && storedLast8 === incomingLast8) {
      const storedDDD = storedNo55.length >= 10 ? storedNo55.slice(0, 2) : '';
      const incomingDDD = incomingNo55.length >= 10 ? incomingNo55.slice(0, 2) : '';
      if (storedDDD && incomingDDD) {
        return storedDDD === incomingDDD;
      }
      return true;
    }

    if (stored.includes(incoming) || incoming.includes(stored)) return true;
    if (storedNo55.includes(incomingNo55) || incomingNo55.includes(storedNo55)) return true;

    return false;
  }

  function cleanJidToPhone(rawJid: any): string {
    if (!rawJid) return '';
    const str = String(rawJid);
    const withoutDomain = str.split('@')[0];
    const withoutDevice = withoutDomain.split(':')[0];
    return withoutDevice.replace(/\D/g, '');
  }

  // Cache bidirecional de LIDs (Linked Identity Device) do WhatsApp Web/Multi-Device para telefones reais
  const lidToRealPhoneCache = new Map<string, string>();
  let lastAstraContactsFetch = 0;

  async function refreshAstraContactsCache(force = false) {
    const now = Date.now();
    if (!force && lastAstraContactsFetch > 0 && now - lastAstraContactsFetch < 10 * 60 * 1000) {
      return;
    }
    try {
      const astracallsUrl = (process.env.ASTRACALLS_URL || 'https://calls.rspiscinas.app.br').trim().replace(/\/$/, '');
      const astracallsApiKey = process.env.ASTRACALLS_API_KEY || '';
      let sessionId = '757dd05190fdb99d166f4e1651fb4963';

      try {
        const sRes = await fetch(`${astracallsUrl}/api/sessions`, {
          headers: { 'X-Api-Key': astracallsApiKey }
        });
        if (sRes.ok) {
          const sData = await sRes.json();
          const openSess = sData?.sessions?.find((s: any) => s.state === 'open' || s.paired) || sData?.sessions?.[0];
          if (openSess?.id) sessionId = openSess.id;
        }
      } catch (e) {}

      const res = await fetch(`${astracallsUrl}/api/sessions/${sessionId}/contacts`, {
        headers: { 'X-Api-Key': astracallsApiKey }
      });
      if (!res.ok) return;
      const contacts = await res.json();
      if (!Array.isArray(contacts)) return;

      lastAstraContactsFetch = now;
      const nonLidContacts = contacts.filter((c: any) => !c.id?.includes('@lid') && (c.number || c.id));
      const lidContacts = contacts.filter((c: any) => c.id?.includes('@lid') || (c.number && c.number.length > 13));

      for (const lid of lidContacts) {
        const cleanLid = cleanJidToPhone(lid.id || lid.number);
        if (!cleanLid) continue;
        const lidName = (lid.name || lid.pushName || lid.pushname || lid.fullName || '').trim().toLowerCase();
        if (!lidName) continue;

        const phoneMatch = nonLidContacts.find((c: any) => {
          const cName = (c.name || c.pushName || c.pushname || c.fullName || '').trim().toLowerCase();
          return cName && cName === lidName;
        });

        if (phoneMatch) {
          const realPhone = cleanJidToPhone(phoneMatch.number || phoneMatch.id);
          if (realPhone) {
            lidToRealPhoneCache.set(cleanLid, realPhone);
          }
        }
      }
      console.log(`[AstraCalls Cache] Mapeamento de LIDs atualizado: ${lidToRealPhoneCache.size} LIDs mapeados para números de telefone.`);
    } catch (err: any) {
      console.warn('[AstraCalls Cache] Erro ao carregar contatos AstraCalls:', err.message);
    }
  }

  async function resolveLidToRealPhone(
    cleanLid: string,
    rawRemote: string,
    msgData: any = {},
    body: any = {},
    allTargets: any[] = []
  ): Promise<string | null> {
    if (!cleanLid) return null;

    // 1. Verificar cache em memória
    if (lidToRealPhoneCache.has(cleanLid)) {
      return lidToRealPhoneCache.get(cleanLid)!;
    }

    // 2. Se não está no cache, atualizar cache forçadamente de contatos
    await refreshAstraContactsCache(true);
    if (lidToRealPhoneCache.has(cleanLid)) {
      return lidToRealPhoneCache.get(cleanLid)!;
    }

    // 3. Tentar resolução via pushName do webhook com os contatos ou clientes cadastrados
    const pushName = String(msgData?.pushName || body?.pushName || msgData?.verifiedName || body?.verifiedName || '').trim().toLowerCase();
    if (pushName && pushName.length >= 3) {
      const targetByName = allTargets.find((t: any) => {
        const tName = String(t.name || '').trim().toLowerCase();
        return tName && (tName === pushName || tName.includes(pushName) || pushName.includes(tName));
      });

      if (targetByName?.phone) {
        const resolved = cleanJidToPhone(targetByName.phone);
        if (resolved) {
          lidToRealPhoneCache.set(cleanLid, resolved);
          return resolved;
        }
      }
    }

    return null;
  }


  function extractMessageData(rawMsg: any): { content: string; mediaUrl: string } {
    if (!rawMsg) return { content: '', mediaUrl: '' };
    if (typeof rawMsg === 'string') return { content: rawMsg, mediaUrl: '' };

    // Recursively unwrap WhatsApp Baileys wrappers
    if (rawMsg.ephemeralMessage?.message) return extractMessageData(rawMsg.ephemeralMessage.message);
    if (rawMsg.viewOnceMessage?.message) return extractMessageData(rawMsg.viewOnceMessage.message);
    if (rawMsg.viewOnceMessageV2?.message) return extractMessageData(rawMsg.viewOnceMessageV2.message);
    if (rawMsg.documentWithCaptionMessage?.message) return extractMessageData(rawMsg.documentWithCaptionMessage.message);
    if (rawMsg.editedMessage?.message?.protocolMessage?.editedMessage) return extractMessageData(rawMsg.editedMessage.message.protocolMessage.editedMessage);

    if (rawMsg.conversation) return { content: rawMsg.conversation, mediaUrl: '' };
    if (rawMsg.extendedTextMessage?.text) return { content: rawMsg.extendedTextMessage.text, mediaUrl: '' };
    if (rawMsg.text) return { content: typeof rawMsg.text === 'string' ? rawMsg.text : (rawMsg.text?.body || ''), mediaUrl: '' };
    if (rawMsg.body) return { content: rawMsg.body, mediaUrl: '' };
    if (rawMsg.caption) return { content: rawMsg.caption, mediaUrl: '' };

    if (rawMsg.audioMessage) {
      return { content: '🎵 Mensagem de Áudio', mediaUrl: rawMsg.audioMessage.url || rawMsg.audioMessage.URL || rawMsg.audioMessage.directPath || '' };
    }
    if (rawMsg.imageMessage) {
      return { content: rawMsg.imageMessage.caption || '📸 Imagem', mediaUrl: rawMsg.imageMessage.url || rawMsg.imageMessage.URL || rawMsg.imageMessage.directPath || '' };
    }
    if (rawMsg.videoMessage) {
      return { content: rawMsg.videoMessage.caption || '🎥 Vídeo', mediaUrl: rawMsg.videoMessage.url || rawMsg.videoMessage.URL || rawMsg.videoMessage.directPath || '' };
    }
    if (rawMsg.documentMessage) {
      return { content: `📄 Documento: ${rawMsg.documentMessage.fileName || rawMsg.documentMessage.title || 'Arquivo'}`, mediaUrl: rawMsg.documentMessage.url || rawMsg.documentMessage.URL || '' };
    }
    if (rawMsg.stickerMessage) {
      return { content: '🏷️ Figurinha', mediaUrl: rawMsg.stickerMessage.url || rawMsg.stickerMessage.URL || '' };
    }

    if (rawMsg.buttonsResponseMessage?.selectedButtonId || rawMsg.buttonsResponseMessage?.selectedDisplayText) {
      return { content: rawMsg.buttonsResponseMessage.selectedDisplayText || rawMsg.buttonsResponseMessage.selectedButtonId, mediaUrl: '' };
    }
    if (rawMsg.templateButtonReplyMessage?.selectedId || rawMsg.templateButtonReplyMessage?.selectedDisplayText) {
      return { content: rawMsg.templateButtonReplyMessage.selectedDisplayText || rawMsg.templateButtonReplyMessage.selectedId, mediaUrl: '' };
    }
    if (rawMsg.listResponseMessage?.title || rawMsg.listResponseMessage?.singleSelectReply?.selectedRowId) {
      return { content: rawMsg.listResponseMessage.title || rawMsg.listResponseMessage.singleSelectReply?.selectedRowId, mediaUrl: '' };
    }

    return { content: '', mediaUrl: '' };
  }

  const handleWameWebhook = async (req: any, res: any) => {
    try {
      console.log("Wame/Meta Webhook Received:", JSON.stringify(req.body));
      const body = req.body || {};

      // 1. Process status updates (delivered / read / sent)
      await processStatusUpdates(body);

      // Check if message was sent by us (fromMe = true) - DO NOT treat as client message!
      const isFromMe = Boolean(
        body.fromMe === true ||
        body.key?.fromMe === true ||
        body.data?.fromMe === true ||
        body.data?.key?.fromMe === true ||
        (Array.isArray(body.data) && body.data.some((d: any) => d?.key?.fromMe === true || d?.fromMe === true)) ||
        (body.entry && body.entry.some((e: any) => e?.changes?.some((c: any) => c?.value?.messages?.some((m: any) => m?.from_me === true))))
      );

      if (isFromMe) {
        return res.status(200).send("EVENT_RECEIVED");
      }

      let phone = "";
      let content = "";
      let mediaUrl = "";
      let externalMsgId = "";
      
      // Extract candidate item from all possible container structures
      let rawItem: any = null;
      if (Array.isArray(body.data?.messages) && body.data.messages.length > 0) {
        rawItem = body.data.messages[0];
      } else if (Array.isArray(body.messages) && body.messages.length > 0) {
        rawItem = body.messages[0];
      } else if (Array.isArray(body.data) && body.data.length > 0) {
        rawItem = body.data[0];
      } else if (body.data && typeof body.data === 'object') {
        rawItem = body.data;
      } else {
        rawItem = body;
      }

      if (rawItem) {
        if (rawItem.key?.fromMe === true || rawItem.fromMe === true) {
          return res.status(200).send("EVENT_RECEIVED");
        }

        if (rawItem.key?.remoteJid) {
          phone = cleanJidToPhone(rawItem.key.remoteJid);
        } else if (rawItem.remoteJid) {
          phone = cleanJidToPhone(rawItem.remoteJid);
        } else if (rawItem.phoneNumber) {
          phone = cleanJidToPhone(rawItem.phoneNumber);
        } else if (rawItem.phone) {
          phone = cleanJidToPhone(rawItem.phone);
        } else if (rawItem.from) {
          phone = cleanJidToPhone(rawItem.from);
        } else if (rawItem.sender) {
          phone = cleanJidToPhone(rawItem.sender);
        }

        if (rawItem.key?.id || rawItem.id) {
          externalMsgId = String(rawItem.key?.id || rawItem.id);
        }

        const msgObj = rawItem.message || rawItem.msgContent || rawItem;
        const extracted = extractMessageData(msgObj);
        content = extracted.content;
        mediaUrl = extracted.mediaUrl || mediaUrl;
      }

      // Format Meta Cloud API / WAME
      if (!phone && (body.object === "whatsapp_business_account" || body.object === "wame") && body.entry && body.entry[0]?.changes) {
         const value = body.entry[0].changes[0].value;
         if (value.messages && value.messages.length > 0) {
            const msg = value.messages[0];
            if (msg.from_me) {
              return res.status(200).send("EVENT_RECEIVED");
            }
            phone = cleanJidToPhone(msg.from);
            externalMsgId = msg.id || "";
            if (msg.type === "text" && msg.text) {
               content = msg.text.body;
            } else if (msg.type === "audio") {
               content = "🎵 Mensagem de Áudio";
               mediaUrl = msg.audio?.url || "";
            } else if (msg.type === "image") {
               content = msg.image?.caption || "📷 Imagem";
               mediaUrl = msg.image?.url || "";
            } else if (msg.type === "video") {
               content = msg.video?.caption || "🎥 Vídeo";
               mediaUrl = msg.video?.url || "";
            }
         }
      } else if (!phone && body.phone && (body.message || body.text)) {
          phone = cleanJidToPhone(body.phone);
          const extracted = extractMessageData(body.message || body.text);
          content = extracted.content || String(body.message || body.text);
      } else if (!phone && body.contact && (body.message || body.text)) {
          phone = cleanJidToPhone(body.contact);
          const extracted = extractMessageData(body.message || body.text);
          content = extracted.content || String(body.message || body.text);
      } else if (!phone && body.from && (body.body || body.message || body.text)) {
          phone = cleanJidToPhone(body.from);
          const extracted = extractMessageData(body.body || body.message || body.text);
          content = extracted.content || String(body.body || body.message || body.text);
      } else if (!phone && body.sender && (body.text || body.message)) {
          phone = cleanJidToPhone(body.sender);
          const extracted = extractMessageData(body.text || body.message);
          content = extracted.content || String(body.text || body.message);
      }
      
      // Se tiver mediaUrl mas não tiver conteúdo em texto, define texto descritivo
      if (!content && mediaUrl) {
        if (mediaUrl.includes('audio') || mediaUrl.includes('.ogg') || mediaUrl.includes('.mp3') || mediaUrl.includes('.webm')) {
          content = "🎵 Mensagem de Áudio";
        } else if (mediaUrl.includes('video') || mediaUrl.includes('.mp4')) {
          content = "🎥 Vídeo";
        } else {
          content = "📸 Imagem";
        }
      }

      if (!phone || (!content && !mediaUrl)) {
        console.log(`[Webhook WAME] Ignorando payload sem telefone ou sem dados: phone="${phone}", content="${content}"`);
        return res.status(200).send("EVENT_RECEIVED");
      }
      const cleanIncoming = phone.replace(/\D/g, '');

      // Deduplicação de mensagens recebidas
      const dedupKey = externalMsgId ? `msg_${externalMsgId}` : `txt_${cleanIncoming}_${content}`;
      if (isDuplicateIncomingMsg(dedupKey)) {
        console.log("Ignorando mensagem duplicada recebida no webhook:", dedupKey);
        return res.status(200).send("EVENT_RECEIVED");
      }
      
      const [{ data: clients }, { data: agendaContacts }] = await Promise.all([
        supabaseAdmin.from('clients').select('id, name, phone, local_phone, admin_id, employee_id'),
        supabaseAdmin.from('agenda_contacts').select('id, name, phone, admin_id')
      ]);

      const allTargets = [
        ...(clients || []).map((c: any) => ({ ...c, is_agenda: false })),
        ...(agendaContacts || []).map((a: any) => ({ ...a, local_phone: '', employee_id: a.admin_id, is_agenda: true }))
      ];

      let candidatePhones = [cleanIncoming];
      const isLid = phone.includes('@lid') || cleanIncoming.length > 13;
      if (isLid) {
        const resolved = await resolveLidToRealPhone(cleanIncoming, phone, rawItem, body, allTargets);
        if (resolved) {
          candidatePhones.push(resolved);
        }
      }

      const matchedClient = allTargets.find((c: any) => {
         return candidatePhones.some(cand => 
           isMatchingClientPhone(c.phone || '', cand) || isMatchingClientPhone(c.local_phone || '', cand)
         );
      });
      
      if (!matchedClient) {
        console.log("[Webhook WAME] Nenhum cliente ou contato da agenda correspondente encontrado para o número:", phone, cleanIncoming, "Candidatos:", candidatePhones);
        return res.status(200).send("EVENT_RECEIVED");
      }

      console.log(`[Webhook WAME] Mensagem recebida de ${matchedClient.name} (${cleanIncoming}): "${content}"`);

      const { data: sessions } = await supabaseAdmin
        .from('chat_sessions')
        .select('*')
        .eq('client_id', matchedClient.id)
        .order('created_at', { ascending: false });
        
      const now = new Date().getTime();
      let activeSession: any = null;

      // Localiza sessões abertas válidas criadas nos últimos 30 minutos
      const openSessions = (sessions || []).filter((s: any) => s.status === 'open');
      if (openSessions.length > 0) {
        for (const sess of openSessions) {
          const createdTime = new Date(sess.created_at).getTime();
          if (now - createdTime <= 30 * 60 * 1000) {
            if (!activeSession) {
              activeSession = sess;
            } else {
              // Fecha duplicada e deleta mensagens
              await supabaseAdmin.from('chat_messages').delete().eq('session_id', sess.id);
              await supabaseAdmin.from('chat_sessions').update({ status: 'closed', closed_at: new Date().toISOString() }).eq('id', sess.id);
            }
          } else {
            // Se a sessão expirou (> 30 min), deleta as mensagens do chat/banco e fecha
            console.log(`[Webhook WAME] Sessão expirou (>30 min). Deletando mensagens da sessão ${sess.id}...`);
            await supabaseAdmin.from('chat_messages').delete().eq('session_id', sess.id);
            await supabaseAdmin.from('chat_sessions').update({ status: 'closed', closed_at: new Date().toISOString() }).eq('id', sess.id);
          }
        }
      }

      // REGRA ESTRITA: Se não houver sessão aberta nos últimos 30 minutos pelo colaborador/admin,
      // as mensagens NÃO devem aparecer no chat e devem ser descartadas do banco de dados!
      if (!activeSession) {
        console.log(`[Webhook WAME] Mensagem descartada de ${matchedClient.name} (${cleanIncoming}): Nenhuma conversa ativa de 30 minutos em andamento iniciada pelo colaborador.`);
        return res.status(200).send("EVENT_RECEIVED");
      }

      const wameMeta = {
        external_id: externalMsgId || undefined,
        url: mediaUrl || undefined,
        status: 'read'
      };

      await supabaseAdmin.from('chat_messages').insert({
         session_id: activeSession.id,
         sender_type: 'client',
         content: content,
         media_url: JSON.stringify(wameMeta)
      });

      // Cliente respondeu: marca mensagens anteriores enviadas pelo colaborador como lidas
      const { data: unreadTechMsgs } = await supabaseAdmin
         .from('chat_messages')
         .select('id, media_url')
         .eq('session_id', activeSession.id)
         .eq('sender_type', 'tech');
      if (unreadTechMsgs) {
         for (const utm of unreadTechMsgs) {
            let existing: any = {};
            try { existing = JSON.parse(utm.media_url); } catch(e) {}
            if (existing.status !== 'read') {
               await supabaseAdmin.from('chat_messages').update({
                  media_url: JSON.stringify({ ...existing, status: 'read' })
               }).eq('id', utm.id);
            }
         }
      }

      // Dispara push notification para os responsáveis (admin e funcionário responsável autorizado pelas 3 regras)
      const targetAdminId = matchedClient.admin_id || activeSession.admin_id || '698dfcdd-7c91-4df5-aaee-eae9e67f15ae';
      const notifyUsers = new Set<string>([targetAdminId]);

      const candidateEmployees = new Set<string>();
      if (activeSession.employee_id && activeSession.employee_id !== targetAdminId) candidateEmployees.add(activeSession.employee_id);
      if (matchedClient.employee_id && matchedClient.employee_id !== targetAdminId) candidateEmployees.add(matchedClient.employee_id);

      for (const empId of candidateEmployees) {
        const canNotify = await canNotifyEmployeeForChat(empId, matchedClient.id, activeSession);
        if (canNotify) {
          notifyUsers.add(empId);
        }
      }

      const clientDisplayName = formatFirstTwoNames(matchedClient.name);
      for (const uId of notifyUsers) {
        sendPushToUser(uId, `💬 ${clientDisplayName}`, content, {
          clientId: matchedClient.id,
          sessionId: activeSession.id,
          type: 'chat_message',
          channelId: 'chat_messages'
        }).catch(err => console.error('[Push Notification Error]', err));
      }
      
      return res.status(200).send("EVENT_RECEIVED");
    } catch(e) {
      console.error("Webhook Error:", e);
      return res.status(500).send("Error");
    }
  };

  const handleWameGet = (req: any, res: any) => {
    const mode = req.query["hub.mode"];
    const challenge = req.query["hub.challenge"];
    if (mode === "subscribe" && challenge) {
      return res.status(200).send(challenge);
    }
    return res.status(200).send("OK");
  };

  app.get("/api/webhook/wame", handleWameGet);
  app.get("/webhook/wame", handleWameGet);
  app.post("/api/webhook/wame", handleWameWebhook);
  app.post("/webhook/wame", handleWameWebhook);

  const handleEvolutionWebhook = async (req: any, res: any) => {
    try {
      console.log("Evolution Webhook Received:", JSON.stringify(req.body));
      const body = req.body || {};

      // 1. Process status updates (delivered / read / sent)
      await processStatusUpdates(body);

      const msgData = body.data || body;
      
      if (!msgData || (!msgData.key && !msgData.message && !body.message)) return res.status(200).send("OK");
      if (msgData.key?.fromMe || msgData.fromMe) return res.status(200).send("OK");

      let remoteJid = msgData.key?.remoteJid || msgData.remoteJid || body.remoteJid || "";
      if (!remoteJid && msgData.from) remoteJid = msgData.from;
      if (!remoteJid) return res.status(200).send("OK");
      
      const cleanIncoming = remoteJid.split('@')[0].replace(/\D/g, '');
      let externalMsgId = msgData.key?.id || msgData.id || "";
      
      let content = "";
      if (msgData.message?.conversation) content = msgData.message.conversation;
      else if (msgData.message?.extendedTextMessage?.text) content = msgData.message.extendedTextMessage.text;
      else if (typeof msgData.message === 'string') content = msgData.message;
      else if (typeof body.message === 'string') content = body.message;
      
      let mediaUrl = "";
      if (msgData.message?.audioMessage || msgData.message?.imageMessage || msgData.message?.videoMessage || msgData.message?.documentMessage) {
        const mediaRes = await resolveAndUploadWhatsAppMedia(msgData, externalMsgId);
        if (mediaRes.mediaUrl) {
          mediaUrl = mediaRes.mediaUrl;
        } else if (mediaRes.thumbnail) {
          mediaUrl = mediaRes.thumbnail;
        }
      }

      if (msgData.message?.audioMessage && !content) content = "🎵 Mensagem de Áudio";
      else if (msgData.message?.imageMessage && !content) content = "📸 Imagem";
      else if (msgData.message?.videoMessage && !content) content = "🎥 Vídeo";
      else if (msgData.message?.documentMessage && !content) content = "📄 Documento";

      if (!content && !mediaUrl) return res.status(200).send("OK");

      // Deduplicação
      const dedupKey = externalMsgId ? `evo_${externalMsgId}` : `evo_txt_${cleanIncoming}_${content}`;
      if (isDuplicateIncomingMsg(dedupKey)) {
        console.log("Ignorando mensagem duplicada Evolution:", dedupKey);
        return res.status(200).send("OK");
      }

      const [{ data: clients }, { data: agendaContacts }] = await Promise.all([
        supabaseAdmin.from('clients').select('id, name, phone, local_phone, admin_id, employee_id'),
        supabaseAdmin.from('agenda_contacts').select('id, name, phone, admin_id')
      ]);

      const allTargets = [
        ...(clients || []).map((c: any) => ({ ...c, is_agenda: false })),
        ...(agendaContacts || []).map((a: any) => ({ ...a, local_phone: '', employee_id: a.admin_id, is_agenda: true }))
      ];

      let candidatePhones = [cleanIncoming];
      const isLid = remoteJid.includes('@lid') || cleanIncoming.length > 13;
      if (isLid) {
        const resolved = await resolveLidToRealPhone(cleanIncoming, remoteJid, msgData, body, allTargets);
        if (resolved) {
          candidatePhones.push(resolved);
        }
      }

      const matchedClient = allTargets.find((c: any) => {
         return candidatePhones.some(cand => 
           isMatchingClientPhone(c.phone || '', cand) || isMatchingClientPhone(c.local_phone || '', cand)
         );
      });
      
      if (!matchedClient) {
        console.log("[Webhook Evolution] Nenhum cliente ou contato da agenda correspondente encontrado para o número:", cleanIncoming, "Candidatos:", candidatePhones);
        return res.status(200).send("OK");
      }

      const { data: sessions } = await supabaseAdmin
        .from('chat_sessions')
        .select('*')
        .eq('client_id', matchedClient.id)
        .order('created_at', { ascending: false });
        
      const now = new Date().getTime();
      let activeSession: any = null;

      // Localiza sessões abertas válidas criadas nos últimos 30 minutos
      const openSessions = (sessions || []).filter((s: any) => s.status === 'open');
      if (openSessions.length > 0) {
        for (const sess of openSessions) {
          const createdTime = new Date(sess.created_at).getTime();
          if (now - createdTime <= 30 * 60 * 1000) {
            if (!activeSession) {
              activeSession = sess;
            } else {
              // Fecha duplicada e deleta mensagens
              await supabaseAdmin.from('chat_messages').delete().eq('session_id', sess.id);
              await supabaseAdmin.from('chat_sessions').update({ status: 'closed', closed_at: new Date().toISOString() }).eq('id', sess.id);
            }
          } else {
            // Se a sessão expirou (> 30 min), deleta as mensagens do chat/banco e fecha
            console.log(`[Webhook Evolution] Sessão expirou (>30 min). Deletando mensagens da sessão ${sess.id}...`);
            await supabaseAdmin.from('chat_messages').delete().eq('session_id', sess.id);
            await supabaseAdmin.from('chat_sessions').update({ status: 'closed', closed_at: new Date().toISOString() }).eq('id', sess.id);
          }
        }
      }

      // REGRA ESTRITA: Se não houver sessão aberta nos últimos 30 minutos pelo colaborador/admin,
      // as mensagens NÃO devem aparecer no chat e devem ser descartadas do banco de dados!
      if (!activeSession) {
        console.log(`[Webhook Evolution] Mensagem descartada de ${matchedClient.name} (${cleanIncoming}): Nenhuma conversa ativa de 30 minutos em andamento iniciada pelo colaborador.`);
        return res.status(200).send("OK");
      }

      const evoMeta = {
        external_id: externalMsgId || undefined,
        url: mediaUrl || undefined,
        status: 'read'
      };

      await supabaseAdmin.from('chat_messages').insert({
         session_id: activeSession.id,
         sender_type: 'client',
         content: content,
         media_url: JSON.stringify(evoMeta)
      });

      // Cliente respondeu: marca mensagens anteriores enviadas pelo colaborador como lidas
      const { data: unreadTechMsgs } = await supabaseAdmin
         .from('chat_messages')
         .select('id, media_url')
         .eq('session_id', activeSession.id)
         .eq('sender_type', 'tech');
      if (unreadTechMsgs) {
         for (const utm of unreadTechMsgs) {
            let existing: any = {};
            try { existing = JSON.parse(utm.media_url); } catch(e) {}
            if (existing.status !== 'read') {
               await supabaseAdmin.from('chat_messages').update({
                  media_url: JSON.stringify({ ...existing, status: 'read' })
               }).eq('id', utm.id);
            }
         }
      }

      // Dispara push notification para os responsáveis (admin e funcionário responsável autorizado pelas 3 regras)
      const targetAdminId = matchedClient.admin_id || activeSession.admin_id || '698dfcdd-7c91-4df5-aaee-eae9e67f15ae';
      const notifyUsers = new Set<string>([targetAdminId]);

      const candidateEmployees = new Set<string>();
      if (activeSession.employee_id && activeSession.employee_id !== targetAdminId) candidateEmployees.add(activeSession.employee_id);
      if (matchedClient.employee_id && matchedClient.employee_id !== targetAdminId) candidateEmployees.add(matchedClient.employee_id);

      for (const empId of candidateEmployees) {
        const canNotify = await canNotifyEmployeeForChat(empId, matchedClient.id, activeSession);
        if (canNotify) {
          notifyUsers.add(empId);
        }
      }

      const clientDisplayName = formatFirstTwoNames(matchedClient.name);
      for (const uId of notifyUsers) {
        sendPushToUser(uId, `💬 ${clientDisplayName}`, content, {
          clientId: matchedClient.id,
          sessionId: activeSession.id,
          type: 'chat_message',
          channelId: 'chat_messages'
        }).catch(err => console.error('[Push Notification Error]', err));
      }
      
      return res.status(200).send("OK");
    } catch(e) {
      console.error("Webhook Error:", e);
      return res.status(500).send("Error");
    }
  };

  app.post("/api/webhook/evolution", handleEvolutionWebhook);
  app.post("/webhook/evolution", handleEvolutionWebhook);
  app.get("/api/webhook/evolution", handleWameGet);
  app.get("/webhook/evolution", handleWameGet);

  // Meta / WhatsApp Cloud API aliases
  app.post("/api/webhook/meta", handleWameWebhook);
  app.post("/webhook/meta", handleWameWebhook);
  app.get("/api/webhook/meta", handleWameGet);
  app.get("/webhook/meta", handleWameGet);

  // AstraCalls Webhook (status de entrega, leitura e mensagens recebidas)
  const handleAstraCallsWebhook = async (req: any, res: any) => {
    try {
      console.log("AstraCalls Webhook Received:", JSON.stringify(req.body));
      const body = req.body || {};

      // 1. Process status updates (sent, delivered, read, failed)
      const statusResult = await processStatusUpdates(body);

      // If it's only a status event, reply immediately
      const isStatusEvent = body.event === 'message.status' || body.event === 'message.ack' || body.event === 'message_status' || body.type === 'message_status';
      if (isStatusEvent) {
        return res.status(200).json({ success: true, event: body.event, ...statusResult });
      }

      // 2. Process incoming client message if present (suporta objetos diretos e arrays de mensagens)
      const rawItem = body.data?.messages?.[0] || body.messages?.[0] || (Array.isArray(body.data) ? body.data[0] : null) || (Array.isArray(body) ? body[0] : null) || body.data || body;
      const msgData = rawItem || body;
      const isFromMe = Boolean(
        msgData.key?.fromMe === true ||
        msgData.fromMe === true ||
        body.fromMe === true ||
        msgData.direction === 'outbound' ||
        msgData.direction === 'outgoing'
      );

      if (isFromMe) {
        return res.status(200).json({ success: true, fromMe: true, ...statusResult });
      }

      let rawRemote = msgData.key?.remoteJid || msgData.remoteJid || msgData.chat || msgData.chatId || msgData.from || msgData.sender || msgData.phone || msgData.to || body.chat || body.from || body.chatId || "";
      if (!rawRemote || rawRemote.includes('@g.us') || rawRemote.includes('broadcast') || rawRemote.includes('@newsletter')) {
        return res.status(200).json({ success: true, ignored: 'group_or_broadcast' });
      }
      const cleanIncoming = cleanJidToPhone(rawRemote);

      let extracted = extractMessageData(msgData.raw || msgData.message || msgData);
      let content = extracted.content || msgData.body || msgData.text || msgData.message || msgData.content || body.body || body.text || body.message || "";
      let mediaUrl = extracted.mediaUrl || msgData.mediaUrl || msgData.url || "";
      let externalMsgId = String(msgData.key?.id || msgData.id || body.id || body.messageId || "");

      const hasRawMedia = Boolean(
        msgData.raw?.imageMessage || msgData.raw?.audioMessage || msgData.raw?.videoMessage || msgData.raw?.documentMessage ||
        msgData.message?.imageMessage || msgData.message?.audioMessage || msgData.message?.videoMessage || msgData.message?.documentMessage ||
        msgData.type === 'audio' || msgData.type === 'image' || msgData.type === 'video' || msgData.type === 'document' ||
        msgData.imageMessage || msgData.audioMessage || msgData.videoMessage || msgData.documentMessage
      );

      if (hasRawMedia) {
        const mediaRes = await resolveAndUploadWhatsAppMedia(msgData, externalMsgId);
        if (mediaRes.mediaUrl) {
          mediaUrl = mediaRes.mediaUrl;
        } else if (mediaRes.thumbnail && !mediaUrl) {
          mediaUrl = mediaRes.thumbnail;
        }
      }

      if (msgData.type === 'audio' && !content) content = "🎵 Mensagem de Áudio";
      if (msgData.type === 'image' && !content) content = "📸 Imagem";
      if (msgData.type === 'video' && !content) content = "🎥 Vídeo";
      if (msgData.type === 'document' && !content) content = "📄 Documento";

      if (!cleanIncoming || (!content && !mediaUrl)) {
        return res.status(200).json({ success: true, ...statusResult });
      }

      // Deduplicação
      const dedupKey = externalMsgId ? `astra_${externalMsgId}` : `astra_txt_${cleanIncoming}_${content}`;
      if (isDuplicateIncomingMsg(dedupKey)) {
        console.log("Ignorando mensagem duplicada AstraCalls:", dedupKey);
        return res.status(200).json({ success: true, duplicate: true });
      }

      const [{ data: clients }, { data: agendaContacts }] = await Promise.all([
        supabaseAdmin.from('clients').select('id, name, phone, local_phone, admin_id, employee_id'),
        supabaseAdmin.from('agenda_contacts').select('id, name, phone, admin_id')
      ]);

      const allTargets = [
        ...(clients || []).map((c: any) => ({ ...c, is_agenda: false })),
        ...(agendaContacts || []).map((a: any) => ({ ...a, local_phone: '', employee_id: a.admin_id, is_agenda: true }))
      ];

      // 1. Resolver candidato a telefone real (incluindo resolução precisa de LID)
      let candidatePhones = [cleanIncoming];
      const isLid = rawRemote.includes('@lid') || cleanIncoming.length > 13;
      if (isLid) {
        const resolved = await resolveLidToRealPhone(cleanIncoming, rawRemote, msgData, body, allTargets);
        if (resolved) {
          candidatePhones.push(resolved);
        }
      }

      const matchedClient = allTargets.find((c: any) => {
         return candidatePhones.some(cand => 
           isMatchingClientPhone(c.phone || '', cand) || isMatchingClientPhone(c.local_phone || '', cand)
         );
      });

      if (!matchedClient) {
        console.log("[Webhook AstraCalls] Mensagem ignorada (número não pertence a cliente cadastrado):", cleanIncoming, rawRemote, "Candidatos:", candidatePhones);
        return res.status(200).json({ success: true, matched: false });
      }

      const { data: sessions } = await supabaseAdmin
        .from('chat_sessions')
        .select('*')
        .eq('client_id', matchedClient.id)
        .order('created_at', { ascending: false });

      const now = new Date().getTime();
      let activeSession: any = null;

      // Localiza sessões abertas válidas criadas nos últimos 30 minutos
      const openSessions = (sessions || []).filter((s: any) => s.status === 'open');
      if (openSessions.length > 0) {
        for (const sess of openSessions) {
          const createdTime = new Date(sess.created_at).getTime();
          if (now - createdTime <= 30 * 60 * 1000) {
            if (!activeSession) {
              activeSession = sess;
            } else {
              // Fecha duplicada e deleta mensagens
              await supabaseAdmin.from('chat_messages').delete().eq('session_id', sess.id);
              await supabaseAdmin.from('chat_sessions').update({ status: 'closed', closed_at: new Date().toISOString() }).eq('id', sess.id);
            }
          } else {
            // Se a sessão expirou (> 30 min), deleta as mensagens do chat/banco e fecha
            console.log(`[Webhook AstraCalls] Sessão expirou (>30 min). Deletando mensagens da sessão ${sess.id}...`);
            await supabaseAdmin.from('chat_messages').delete().eq('session_id', sess.id);
            await supabaseAdmin.from('chat_sessions').update({ status: 'closed', closed_at: new Date().toISOString() }).eq('id', sess.id);
          }
        }
      }

      // REGRA ESTRITA: Se não houver sessão aberta nos últimos 30 minutos pelo colaborador/admin,
      // as mensagens NÃO devem aparecer no chat e devem ser descartadas do banco de dados!
      if (!activeSession) {
        console.log(`[Webhook AstraCalls] Mensagem descartada de ${matchedClient.name} (${cleanIncoming}): Nenhuma conversa ativa de 30 minutos em andamento iniciada pelo colaborador.`);
        return res.status(200).json({ success: true, activeSession: false });
      }

      if (activeSession) {
        if (externalMsgId && globalProcessedAstraIds.has(externalMsgId)) {
          return res.status(200).json({ success: true, duplicate: true });
        }

        const { data: recentMsgs } = await supabaseAdmin
          .from('chat_messages')
          .select('id, content, media_url, created_at')
          .eq('session_id', activeSession.id)
          .eq('sender_type', 'client')
          .order('created_at', { ascending: false })
          .limit(10);

        const isDup = (recentMsgs || []).some((rm: any) => {
          if (externalMsgId && typeof rm.media_url === 'string' && rm.media_url.includes(externalMsgId)) return true;
          if ((rm.content || '').trim() === String(content).trim()) {
            const diff = Math.abs(new Date(rm.created_at).getTime() - now);
            if (diff < 20000) return true;
          }
          return false;
        });

        if (isDup) {
          if (externalMsgId) globalProcessedAstraIds.set(externalMsgId, Date.now());
          return res.status(200).json({ success: true, duplicate: true });
        }

        const metadataPayload = {
          external_id: externalMsgId || undefined,
          astra_id: externalMsgId || undefined,
          url: mediaUrl || undefined,
          status: 'read'
        };

        await supabaseAdmin.from('chat_messages').insert({
           session_id: activeSession.id,
           sender_type: 'client',
           content: String(content),
           media_url: JSON.stringify(metadataPayload)
        });

        if (externalMsgId) globalProcessedAstraIds.set(externalMsgId, Date.now());

        // Cliente respondeu: marca mensagens anteriores do tech como lidas
        const { data: unreadTech } = await supabaseAdmin
          .from('chat_messages')
          .select('id, media_url')
          .eq('session_id', activeSession.id)
          .eq('sender_type', 'tech');

        if (unreadTech) {
          for (const utm of unreadTech) {
            let mMeta: any = {};
            try { mMeta = JSON.parse(utm.media_url); } catch(e) {}
            if (mMeta.status !== 'read') {
              await supabaseAdmin.from('chat_messages').update({
                media_url: JSON.stringify({ ...mMeta, status: 'read' })
              }).eq('id', utm.id);
            }
          }
        }

        // Dispara push notification para os responsáveis (admin e funcionário responsável autorizado pelas 3 regras)
        const targetAdminId = matchedClient.admin_id || activeSession.admin_id || '698dfcdd-7c91-4df5-aaee-eae9e67f15ae';
        const notifyUsers = new Set<string>([targetAdminId]);

        const candidateEmployees = new Set<string>();
        if (activeSession.employee_id && activeSession.employee_id !== targetAdminId) candidateEmployees.add(activeSession.employee_id);
        if (matchedClient.employee_id && matchedClient.employee_id !== targetAdminId) candidateEmployees.add(matchedClient.employee_id);

        for (const empId of candidateEmployees) {
          const canNotify = await canNotifyEmployeeForChat(empId, matchedClient.id, activeSession);
          if (canNotify) {
            notifyUsers.add(empId);
          }
        }

        const clientDisplayName = formatFirstTwoNames(matchedClient.name);
        for (const uId of notifyUsers) {
          sendPushToUser(uId, `💬 ${clientDisplayName}`, String(content), {
            clientId: matchedClient.id,
            sessionId: activeSession.id,
            type: 'chat_message',
            channelId: 'chat_messages'
          }).catch(err => console.error('[Push Notification Error]', err));
        }
      }

      return res.status(200).json({ success: true, processed: true });
    } catch (e: any) {
      console.error("[Webhook AstraCalls Error]", e);
      return res.status(500).json({ error: e.message });
    }
  };

  app.post("/api/webhook/astracalls", handleAstraCallsWebhook);
  app.post("/webhook/astracalls", handleAstraCallsWebhook);
  app.post("/api/astracalls/webhook", handleAstraCallsWebhook);
  app.get("/api/webhook/astracalls", handleWameGet);
  app.get("/webhook/astracalls", handleWameGet);
  app.get("/api/astracalls/webhook", handleWameGet);

  // Dedicated Universal Status Webhook (AstraCalls, Evolution, Meta, custom integrations)
  const handleUniversalStatusWebhook = async (req: any, res: any) => {
    try {
      console.log("[Status Webhook Received]:", JSON.stringify(req.body));
      const result = await processStatusUpdates(req.body || {});
      return res.status(200).json({
        success: true,
        message: "Status updates processed successfully",
        ...result
      });
    } catch (e: any) {
      console.error("[Status Webhook Error]:", e);
      return res.status(500).json({ error: e.message });
    }
  };

  app.post("/api/webhook/status", handleUniversalStatusWebhook);
  app.post("/webhook/status", handleUniversalStatusWebhook);
  app.post("/api/webhook/messages/status", handleUniversalStatusWebhook);
  app.get("/api/webhook/status", handleWameGet);
  app.get("/webhook/status", handleWameGet);
  app.get("/api/webhook/messages/status", handleWameGet);

app.all("/api/sync-payment", async (req, res) => {
    const payment_id = req.body?.payment_id || req.query?.payment_id || req.query?.id;
    if (!payment_id) return res.status(400).json({ error: "Missing payment_id" });
    
    const mpToken = (process.env.MP_ACCESS_TOKEN || '').trim();
    if (!mpToken) {
      return res.status(500).json({ error: "Mercado Pago access token not configured." });
    }
    
    try {
      const client = new MercadoPagoConfig({ accessToken: mpToken });
      const paymentDetails = new Payment(client);
      const paymentInfo = await paymentDetails.get({ id: String(payment_id) });
      
      console.log("Sync Info:", paymentInfo.status, paymentInfo.external_reference);
      if (paymentInfo.status === "approved" && paymentInfo.external_reference) {
        await processPayment(paymentInfo.id, paymentInfo.external_reference);
        return res.json({ success: true });
      } else {
        return res.status(400).json({ error: "Payment not approved or missing external_reference" });
      }
    } catch (e: any) {
      console.error(e);
      return res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/mp-webhook", async (req, res) => {
    console.log("Received MP Webhook:", req.query, req.body);
    let dataId = req.query["data.id"] || req.query.id || (req.body && req.body.data && req.body.data.id) || (req.body && req.body.id);
    let type = req.query.type || req.query.topic || (req.body && req.body.type) || (req.body && req.body.topic) || (req.body && req.body.action);
    
    console.log("Extracted Webhook Data - type:", type, "dataId:", dataId);

    if ((type === "payment" || type === "payment.created" || type === "payment.updated") && dataId) {
      const mpToken = (process.env.MP_ACCESS_TOKEN || '').trim();

      if (!mpToken || !supabaseUrl) {
        console.error("Missing MP token or Supabase is not initialized.");
        return res.status(200).send("OK. But not processed due to missing config.");
      }

      try {
        const client = new MercadoPagoConfig({ accessToken: mpToken });
        const paymentDetails = new Payment(client);
        const paymentInfo = await paymentDetails.get({ id: dataId as string });
        
        console.log("Payment Info:", paymentInfo.status, paymentInfo.external_reference);

        if (paymentInfo.status === "approved" && paymentInfo.external_reference) {
          const adminId = paymentInfo.external_reference;
          
          await processPayment(paymentInfo.id, adminId);
        }
      } catch (error) {
        console.error("Webhook processing error:", error);
      }
    }
    
    res.status(200).send("OK");
  });

  app.get('/api/test-env', async (req, res) => {
    const actor = await requireAuth(req, res, ['admin']);
    if (!actor) return;
    res.json({
        hasServiceKey: !!process.env.SUPABASE_SERVICE_ROLE_KEY,
        hasAnonKey: !!process.env.VITE_SUPABASE_ANON_KEY
    });
  });

  // Helper to extract the first two names from a full client name
  function formatFirstTwoNames(fullName: string | null | undefined): string {
    if (!fullName || typeof fullName !== 'string') return 'Cliente';
    const parts = fullName.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return 'Cliente';
    if (parts.length === 1) return parts[0];
    return `${parts[0]} ${parts[1]}`;
  }

  // Cache para evitar notificações duplicadas (chave -> timestamp)
  const recentPushCache = new Map<string, number>();
  function shouldSendPush(key: string): boolean {
    if (!key) return true;
    const now = Date.now();
    // Limpa chaves antigas com mais de 2 minutos
    for (const [k, time] of recentPushCache.entries()) {
      if (now - time > 120000) recentPushCache.delete(k);
    }
    if (recentPushCache.has(key) && (now - recentPushCache.get(key)!) < 30000) {
      console.log(`[Push Server] Notificação bloqueada por deduplicação (já enviada nos últimos 30s): ${key}`);
      return false;
    }
    recentPushCache.set(key, now);
    return true;
  }

  // Helper to send push notification to all devices registered for a specific user (admin or employee)
  async function sendPushToUser(userId: string, title: string, body: string, data: Record<string, string> = {}) {
    try {
      if (!userId) {
        console.warn('[Push Server] userId não fornecido. Envio abortado por segurança.');
        return false;
      }

      // 1. Coleta todos os tokens ativos pertencentes EXCLUSIVAMENTE ao userId informado
      const { data: users } = await supabaseAdmin
        .from('users')
        .select('id, name, fcm_token, whatsapp_settings')
        .eq('id', userId);

      let rawTokens: string[] = [];
      (users || []).forEach(u => {
        if (u.fcm_token) rawTokens.push(u.fcm_token);
        if (Array.isArray(u.whatsapp_settings?.devices)) {
          u.whatsapp_settings.devices.forEach((d: any) => {
            if (d?.token) rawTokens.push(d.token);
          });
        }
      });

      // Deduplica tokens garantindo que nenhum dispositivo receba 2x (sem misturar contas)
      const tokens = Array.from(new Set(rawTokens.filter(Boolean)));

      if (tokens.length === 0) {
        console.log(`[Push Server] Nenhum token FCM registrado no momento para o usuário ${userId}. Envio cancelado.`);
        return false;
      }

      console.log(`[Push Server] Disparando push notification para ${tokens.length} dispositivo(s) do usuário ${userId}: "${title}"`);

      let sentCount = 0;
      for (const token of tokens) {
        if (fcmInitialized) {
          try {
            const isChat = data?.channelId === 'chat_messages' || data?.type === 'chat_message';
            const soundName = isChat ? 'chat_notification' : 'notificacao';
            const soundFile = isChat ? 'chat_notification.mp3' : 'notificacao.mp3';
            const channelTarget = data?.channelId || (isChat ? 'chat_messages' : 'atendimentos_v2');

await getMessaging().send({
              token,
              notification: {
                title,
                body
              },
              data: {
                title,
                body,
                ...data,
                click_action: 'FCM_PLUGIN_ACTIVITY',
                url: data.url || (isChat ? '/messages' : '/routes'),
                channelId: channelTarget,
                channel_id: channelTarget,
                sound: soundName
              },
              android: {
                priority: 'high',
                ttl: 2419200,
                directBootOk: true,
                notification: {
                  channelId: channelTarget,
                  title,
                  body,
                  sound: soundName,
                  priority: 'max',
                  visibility: 'public',
                  defaultVibrateTimings: true,
                  localOnly: false,
                  notificationCount: 1,
                  tag: data.tag || (data.visitId ? `visit_${data.visitId}` : (data.jobId ? `job_${data.jobId}` : (data.clientId ? `billing_${data.clientId}` : undefined)))
                }
              },
              apns: {
                headers: {
                  'apns-priority': '10',
                  'apns-push-type': 'alert'
                },
                payload: {
                  aps: {
                    sound: soundFile,
                    badge: 1,
                    contentAvailable: true,
                    alert: {
                      title,
                      body
                    }
                  }
                }
              }
            });
            sentCount++;
            console.log(`[Push Server] Push entregue via FCM para token ${token.substring(0, 10)}...`);
          } catch (fcmErr: any) {
            console.error(`[Push Server] Erro ao enviar token ${token.substring(0, 10)}...:`, fcmErr?.message || fcmErr);
            if (fcmErr?.code === 'messaging/registration-token-not-registered' || fcmErr?.code === 'messaging/invalid-registration-token') {
              // Limpar apenas o token expirado na coluna principal se for igual
              await supabaseAdmin.from('users').update({ fcm_token: null }).eq('fcm_token', token);
            }
          }
        } else {
          console.log(`[Push Server] Firebase Admin não inicializado no servidor. Token do usuário registrado: ${token.substring(0, 12)}...`);
        }
      }
      return sentCount > 0;
    } catch (e: any) {
      console.error('[Push Server] Erro geral ao disparar push:', e);
      return false;
    }
  }

// Helper específico para envio de push EXCLUSIVAMENTE ao Administrador responsável
  async function sendPushToAdmin(adminId: string, title: string, body: string, data: Record<string, string> = {}) {
    let sent = false;
    const targetIds = new Set<string>();

    // 1. Define o Administrador Responsável
    if (adminId && adminId.trim() !== '') {
      targetIds.add(adminId.trim());
    } else {
      // Fallback seguro para o Administrador principal
      targetIds.add('698dfcdd-7c91-4df5-aaee-eae9e67f15ae');
    }

    // 2. REGRA DE SEGURANÇA: Se o colaborador for diferente do Admin, garante que o colaborador não esteja na lista de destino
    const currentEmployeeId = data.employeeId || data.employee_id;
    if (currentEmployeeId) {
      // Só remove se o ID do colaborador for diferente do ID do Administrador destinatário
      for (const id of Array.from(targetIds)) {
        if (id === currentEmployeeId && targetIds.size > 1) {
          targetIds.delete(id);
        }
      }
    }

    // Remove explicitamente a conta de colaborador do Renivaldo caso esteja na lista
    if (!targetIds.has('698dfcdd-7c91-4df5-aaee-eae9e67f15ae') || targetIds.size > 1) {
      targetIds.delete('81bb13fb-c0de-48c6-ad01-3019e9b48026');
    }

    // 3. Validação rigorosa: Garante que NENHUM usuário com cargo de 'employee' ou 'client' receba esta notificação
    const validatedAdminIds: string[] = [];
    for (const uid of targetIds) {
      try {
        const { data: userRow } = await supabaseAdmin
          .from('users')
          .select('id, role')
          .eq('id', uid)
          .maybeSingle();

        // Só envia se for confirmado como administrador ou gerente
        if (userRow && (userRow.role === 'admin' || userRow.role === 'manager')) {
          validatedAdminIds.push(uid);
        }
      } catch (err) {
        console.warn(`[Push Server] Falha ao validar permissão do usuário ${uid}:`, err);
      }
    }

    if (validatedAdminIds.length === 0) {
      // Fallback: se o adminId fornecido for o admin padrão, autoriza
      if (targetIds.has('698dfcdd-7c91-4df5-aaee-eae9e67f15ae')) {
        validatedAdminIds.push('698dfcdd-7c91-4df5-aaee-eae9e67f15ae');
      } else {
        console.log(`[Push Server] Nenhum administrador destinatário válido para o push.`);
        return false;
      }
    }

    // 4. Coletar tokens de colaboradores para garantir que nenhum dispositivo de colaborador receba o push do admin
    const employeeTokens = new Set<string>();
    try {
      const { data: employeeUsers } = await supabaseAdmin
        .from('users')
        .select('fcm_token, whatsapp_settings')
        .eq('role', 'employee');

      (employeeUsers || []).forEach(emp => {
        if (emp.fcm_token) employeeTokens.add(emp.fcm_token);
        if (Array.isArray(emp.whatsapp_settings?.devices)) {
          emp.whatsapp_settings.devices.forEach((d: any) => {
            if (d?.token) employeeTokens.add(d.token);
          });
        }
      });
    } catch (empErr) {
      console.warn('[Push Server] Aviso ao carregar tokens de colaboradores:', empErr);
    }

    // 5. Despacha o push unicamente para o(s) administrador(es) responsável(is), filtrando tokens de colaboradores
    for (const uid of validatedAdminIds) {
      // Busca tokens do admin
      const { data: adminUser } = await supabaseAdmin
        .from('users')
        .select('fcm_token, whatsapp_settings')
        .eq('id', uid)
        .maybeSingle();

      const adminTokens = new Set<string>();
      if (adminUser?.fcm_token) adminTokens.add(adminUser.fcm_token);
      if (Array.isArray(adminUser?.whatsapp_settings?.devices)) {
        adminUser.whatsapp_settings.devices.forEach((d: any) => {
          if (d?.token) adminTokens.add(d.token);
        });
      }

      // Remove tokens que estejam associados a qualquer colaborador
      const cleanTokens = Array.from(adminTokens).filter(tok => !employeeTokens.has(tok));

      if (cleanTokens.length === 0 && adminUser?.fcm_token) {
        cleanTokens.push(adminUser.fcm_token);
      }

      for (const tok of cleanTokens) {
        if (!fcmInitialized) break;
        try {
          const isChat = data?.channelId === 'chat_messages' || data?.type === 'chat_message';
          const targetChannel = data?.channelId || (isChat ? 'chat_messages' : 'atendimentos_v3');
          const targetSound = isChat ? 'chat_notification' : 'notificacao';
          const targetSoundFile = isChat ? 'chat_notification.mp3' : 'notificacao.mp3';

          await getMessaging().send({
            token: tok,
            notification: {
              title,
              body
            },
            data: {
              title,
              body,
              ...data,
              click_action: 'FCM_PLUGIN_ACTIVITY',
              url: data.url || (isChat ? '/messages' : '/routes'),
              channelId: targetChannel,
              channel_id: targetChannel,
              sound: targetSound
            },
            android: {
              priority: 'high',
              ttl: 2419200,
              directBootOk: true,
              notification: {
                channelId: targetChannel,
                title,
                body,
                sound: targetSound,
                priority: 'max',
                visibility: 'public',
                defaultVibrateTimings: true,
                localOnly: false,
                notificationCount: 1,
                tag: data.tag || (data.visitId ? `visit_${data.visitId}` : (data.sessionId ? `chat_${data.sessionId}` : undefined))
              }
            },
            apns: {
              headers: {
                'apns-priority': '10',
                'apns-push-type': 'alert'
              },
              payload: {
                aps: {
                  sound: targetSoundFile,
                  badge: 1,
                  contentAvailable: true,
                  alert: {
                    title,
                    body
                  }
                }
              }
            }
          });
          sent = true;
          console.log(`[Push Server] Push de finalização entregue com sucesso para o token do admin: ${tok.substring(0, 10)}...`);
        } catch (tokErr: any) {
          console.error(`[Push Server] Erro ao enviar push para token ${tok.substring(0, 10)}...:`, tokErr?.message || tokErr);
        }
      }
    }

    return sent;
  }

  // Helper específico para envio de push ao Colaborador
  async function sendPushToEmployee(employeeId: string, title: string, body: string, data: Record<string, string> = {}) {
    return sendPushToUser(employeeId, title, body, data);
  }

  // Sanitizador de registros: remove tokens de colaboradores que foram parar indevidamente no admin
  async function sanitizeDeviceRegistries() {
    try {
      const { data: employees } = await supabaseAdmin
        .from('users')
        .select('id, fcm_token, whatsapp_settings')
        .eq('role', 'employee');

      const employeeTokens = new Set<string>();
      (employees || []).forEach(emp => {
        if (emp.fcm_token) employeeTokens.add(emp.fcm_token);
        if (Array.isArray(emp.whatsapp_settings?.devices)) {
          emp.whatsapp_settings.devices.forEach((d: any) => {
            if (d?.token) employeeTokens.add(d.token);
          });
        }
      });

      const { data: admins } = await supabaseAdmin
        .from('users')
        .select('id, name, fcm_token, whatsapp_settings')
        .eq('role', 'admin');

      for (const adm of (admins || [])) {
        let currentDevices = Array.isArray(adm.whatsapp_settings?.devices) ? adm.whatsapp_settings.devices : [];
        const originalCount = currentDevices.length;
        let cleanedDevices = currentDevices.filter((d: any) => !employeeTokens.has(d?.token));

        // Se a lista de dispositivos do admin ficou vazia mas ele possui fcm_token válido e não pertence ao colaborador
        if (cleanedDevices.length === 0 && adm.fcm_token && !employeeTokens.has(adm.fcm_token)) {
          cleanedDevices.push({
            token: adm.fcm_token,
            deviceId: `dev_${adm.fcm_token.slice(0, 12)}`,
            platform: 'android',
            deviceName: 'Celular Administrador',
            lastSeen: new Date().toISOString()
          });
        }

        if (cleanedDevices.length !== originalCount || (currentDevices.length === 0 && cleanedDevices.length > 0)) {
          console.log(`[Push Sanitizer] Atualizando dispositivos do admin ${adm.name} (${adm.id}) para ${cleanedDevices.length} aparelho(s).`);
          await supabaseAdmin.from('users').update({
            whatsapp_settings: {
              ...adm.whatsapp_settings,
              devices: cleanedDevices
            }
          }).eq('id', adm.id);
        }
      }
    } catch (err: any) {
      console.warn('[Push Sanitizer] Aviso na rotina de sanitização:', err?.message || err);
    }
  }

  // Endpoint to register/update device in the multi-device registry (100% isolado por usuário)
  app.post("/api/notifications/register-device", async (req, res) => {
    const actor = await requireAuth(req, res, ['admin', 'manager', 'employee']);
    if (!actor) return;
    try {
      const { token, platform, deviceId, deviceName } = req.body || {};
      const userId = actor.uid;
      if (!userId || !token) {
        return res.status(400).json({ error: "Missing userId or token" });
      }

      // 1. Atualiza users.fcm_token como token principal do usuário
      await supabaseAdmin.from('users').update({ fcm_token: token }).eq('id', userId);

      // 2. Busca informações do usuário
      const { data: userRow } = await supabaseAdmin.from('users').select('id, role, whatsapp_settings').eq('id', userId).maybeSingle();

      const currentSettings = userRow?.whatsapp_settings || {};
      let devices: any[] = Array.isArray(currentSettings.devices) ? currentSettings.devices : [];

      const cleanDevId = deviceId || `dev_${token.slice(0, 16)}`;
      devices = devices.filter((d: any) => d && d.token && d.token !== token && d.deviceId !== cleanDevId);

      devices.unshift({
        token,
        deviceId: cleanDevId,
        platform: platform || 'android',
        deviceName: deviceName || 'Celular Android',
        lastSeen: new Date().toISOString()
      });

      devices = devices.slice(0, 10);

      // 2a. Grava também na tabela dedicada public.device_tokens (se já criada)
      try {
        const cleanDevIdEarly = deviceId || `dev_${token.slice(0, 16)}`;
        await supabaseAdmin.from('device_tokens').upsert(
          {
            id: `${userId}__${cleanDevIdEarly}`,
            user_id: userId,
            device_id: cleanDevIdEarly,
            token,
            platform: platform || 'android',
            device_name: deviceName || 'Celular Android',
            last_seen: new Date().toISOString(),
          },
          { onConflict: 'id' }
        );
      } catch {}

      // Atualiza EXCLUSIVAMENTE o usuário proprietário do aparelho (sem misturar com admin)
      await supabaseAdmin.from('users').update({
        whatsapp_settings: {
          ...currentSettings,
          devices
        }
      }).eq('id', userId);

      console.log(`[Push Server] Dispositivo registrado com sucesso e isolado para o usuário ${userId}.`);
      return res.json({ success: true });
    } catch (err: any) {
      console.error('[Push Server] Erro ao registrar dispositivo:', err);
      return res.status(500).json({ error: err.message });
    }
  });

  // Processador central de finalização de visita / serviço
  async function handleVisitCompleted(visitRecord: any, isOneOffJob = false): Promise<boolean> {
    try {
      if (!visitRecord) return false;
      const visitId = String(visitRecord.id || visitRecord.client_id || Date.now());
      const dedupeKey = isOneOffJob ? `job_${visitId}` : `visit_${visitId}`;

      // Deduplicação inteligente de 10 segundos
      if (!shouldSendPush(dedupeKey)) {
        return false;
      }

      // 1. Identificar o colaborador (Garantindo que o nome do colaborador sempre apareça)
      let empName = (visitRecord.techName || visitRecord.employee_name || '').trim();
      let employeeAdminId: string | null = null;

      if (!empName && visitRecord.employee_id) {
        try {
          const { data: empUser } = await supabaseAdmin
            .from('users')
            .select('id, name, admin_id')
            .eq('id', visitRecord.employee_id)
            .maybeSingle();
          if (empUser?.name) empName = empUser.name.trim();
          if (empUser?.admin_id) employeeAdminId = empUser.admin_id;
        } catch (e) {
          console.warn('[Push Server] Erro ao buscar dados do colaborador:', e);
        }
      }

      if (!empName) {
        empName = 'Colaborador';
      }

      // 2. Identificar o cliente
      let clientName = isOneOffJob ? (visitRecord.client_name || 'Cliente') : 'Cliente';
      let clientAdminId: string | null = null;
      if (!isOneOffJob && visitRecord.client_id) {
        try {
          const { data: cliData } = await supabaseAdmin
            .from('clients')
            .select('id, name, admin_id')
            .eq('id', visitRecord.client_id)
            .maybeSingle();
          if (cliData?.name) clientName = cliData.name;
          if (cliData?.admin_id) clientAdminId = cliData.admin_id;
        } catch (e) {
          console.warn('[Push Server] Erro ao buscar dados do cliente:', e);
        }
      }

      // 3. Determinar o Administrador Responsável pelo Colaborador
      let targetAdminId = visitRecord.admin_id || employeeAdminId || clientAdminId;
      if (!targetAdminId) {
        targetAdminId = '698dfcdd-7c91-4df5-aaee-eae9e67f15ae';
      }

      // Mensagem clara contendo o nome do colaborador e o nome do cliente
      const title = isOneOffJob ? `🏊 Serviço Finalizado: ${clientName}` : `🏊 Visita Finalizada: ${clientName}`;
      const body = `O colaborador ${empName} finalizou o atendimento no cliente ${clientName}.`;

      console.log(`[Online Push Engine] Notificando administrador (${targetAdminId}): "${title}" - "${body}"`);

      const sent = await sendPushToAdmin(
        targetAdminId,
        title,
        body,
        {
          url: '/routes',
          channelId: 'atendimentos_v3',
          type: isOneOffJob ? 'job_completed' : 'visit_completed',
          visitId: String(visitId),
          clientId: String(visitRecord.client_id || ''),
          employeeId: String(visitRecord.employee_id || ''),
          tag: `visit_${visitId}`
        }
      );

      // REGRA ESTRITA DO USUÁRIO: Ao finalizar a visita, fechar o chat e DELETAR todas as mensagens trocadas do banco de dados
      if (visitRecord.client_id) {
        try {
          const { data: clientSessions } = await supabaseAdmin
            .from('chat_sessions')
            .select('id')
            .eq('client_id', visitRecord.client_id);

          if (clientSessions && clientSessions.length > 0) {
            const sIds = clientSessions.map((s: any) => s.id);
            console.log(`[Visit Completed] Finalizando atendimento e deletando mensagens de ${sIds.length} sessões do cliente ${visitRecord.client_id}...`);
            await supabaseAdmin.from('chat_messages').delete().in('session_id', sIds);
            await supabaseAdmin.from('chat_sessions').update({ 
              status: 'closed', 
              closed_at: new Date().toISOString() 
            }).in('id', sIds);
          }
        } catch (chatDelErr) {
          console.warn('[Visit Completed] Erro ao deletar mensagens de chat da visita:', chatDelErr);
        }
      }

      // Se falhar o envio, libera imediatamente a chave de deduplicação para permitir retentativas
      if (!sent) {
        recentPushCache.delete(dedupeKey);
      }

      return sent;
    } catch (err: any) {
      console.error('[Online Push Engine] Erro ao processar finalização de visita:', err);
      const fallbackKey = isOneOffJob ? `job_${visitRecord?.id || visitRecord?.client_id}` : `visit_${visitRecord?.id || visitRecord?.client_id}`;
      recentPushCache.delete(fallbackKey);
      return false;
    }
  }

  // Endpoint to immediately trigger attendance completion push notification (mantido como redundância segura)
  app.post("/api/notifications/notify-visit-completion", async (req, res) => {
    const actor = await requireAuth(req, res, ['admin', 'manager', 'employee']);
    if (!actor) return;
    try {
      const { visitId, employeeId, clientId, clientName, techName, type } = req.body || {};
      const isJob = type === 'job';
      const visitRecord = {
        id: visitId || clientId || `${isJob ? 'job' : 'visit'}_${Date.now()}`,
        admin_id: actor.adminId,
        employee_id: actor.role === 'employee' ? actor.uid : (employeeId || actor.uid),
        client_id: clientId,
        client_name: clientName,
        techName: techName || actor.name || null,
        status: isJob ? 'concluido' : 'finalizada'
      };

      const sent = await handleVisitCompleted(visitRecord, isJob);
      return res.json({ success: true, sent });
    } catch (err: any) {
      console.error('[Push Server] Erro no endpoint notify-visit-completion:', err);
      return res.status(500).json({ error: err.message });
    }
  });

  // Webhook universal para eventos do banco de dados Supabase
  app.post(["/api/webhooks/database", "/api/webhooks/visit-completed"], async (req, res) => {
    try {
      const payload = req.body || {};
      const { type, table, record, old_record } = payload;
      const row = record || payload;
      const targetTable = table || (row.client_id !== undefined ? 'visits' : (row.price !== undefined ? 'oneoffjobs' : 'visits'));
      console.log(`[Server Database Webhook] Recebido evento: Tabela ${targetTable}, Tipo ${type || 'direct'}, Status ${row?.status}`);

      if (targetTable === 'visits' && row && (row.status === 'finalizada' || row.status === 'realizada')) {
        await handleVisitCompleted(row, false);
      } else if (targetTable === 'oneoffjobs' && row && row.status === 'concluido') {
        await handleVisitCompleted(row, true);
      }

      return res.json({ success: true, processed: true });
    } catch (e: any) {
      console.error('[Server Webhook Error]:', e);
      return res.status(500).json({ error: e.message });
    }
  });

  // Endpoint to send a test push notification to verify Capacitor setup (POST-only & admin/manager authenticated)
  app.post("/api/notifications/test-push", async (req, res) => {
    const actor = await requireAuth(req, res, ['admin', 'manager']);
    if (!actor) return;
    try {
      const targetId = actor.uid;
      const { data: user } = await supabaseAdmin
        .from('users')
        .select('id, fcm_token, name')
        .eq('id', targetId)
        .maybeSingle();

      if (!user) {
        return res.status(404).json({ success: false, error: 'Usuário não encontrado.' });
      }
      if (!user.fcm_token) {
        return res.status(400).json({
          success: false,
          error: `O administrador "${user.name || 'atual'}" ainda não possui dispositivo/token FCM registrado no aplicativo.`
        });
      }

      const sent = await sendPushToAdmin(
        targetId,
        '🏊 Teste de Notificação Push',
        'Seu dispositivo está conectado e configurado para receber alertas em tempo real das rotas e cobranças!',
        {
          url: '/routes',
          channelId: 'atendimentos_v2',
          type: 'test_push'
        }
      );

      return res.json({
        success: sent,
        sent,
        hasToken: true,
        fcmInitialized
      });
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  // Endpoint to check FCM server status (admin-only)
  app.get("/api/notifications/status", async (req, res) => {
    const actor = await requireAuth(req, res, ['admin']);
    if (!actor) return;
    res.json({
      fcmInitialized,
      hasServiceAccount: fs.existsSync('./service-account.json') || !!process.env.FIREBASE_SERVICE_ACCOUNT
    });
  });

  // Endpoint manual caso o admin deseje forçar a limpeza ou chamar via cron autenticado
  app.post("/api/chat/purge-midnight", async (req, res) => {
    if (!hasValidCronSecret(req)) {
      const actor = await requireAuth(req, res, ['admin', 'manager']);
      if (!actor) return;
    }
    try {
      await purgeOldChatMessages();
      return res.json({ success: true, message: "Mensagens anteriores à meia-noite de hoje foram deletadas." });
    } catch (e: any) {
      return res.status(500).json({ error: e.message });
    }
  });

  // Endpoint to manually trigger or test daily 7:00 AM billing reminders (authenticated admin or cron secret)
  app.all(["/api/notifications/trigger-due-reminders", "/api/cron/billing-reminders"], async (req, res) => {
    let filterAdminId: string | null = null;
    if (hasValidCronSecret(req)) {
      const rawId = req.query?.adminId || req.body?.adminId || req.query?.userId || req.body?.userId || null;
      filterAdminId = typeof rawId === 'string' && rawId.trim() ? rawId.trim() : null;
    } else {
      const actor = await requireAuth(req, res, ['admin', 'manager']);
      if (!actor) return;
      filterAdminId = actor.adminId;
    }
    try {
      const summary = await sendDailyBillingReminders(filterAdminId);
      return res.json({
        success: true,
        timestamp: new Date().toISOString(),
        filterAdminId: filterAdminId || 'all_admins_strictly_isolated',
        summary
      });
    } catch (e: any) {
      return res.status(500).json({ error: e.message });
    }
  });

  // In-memory cache de telemetria + histórico diário de rastro GPS da frota
  const serverFleetTelemetry = new Map<string, any>();
  const serverFleetTrails = new Map<string, Array<{ lat: number; lng: number; at: string; speedKmH?: number }>>();

  const getFleetLocalYmd = (isoOrDate?: string | Date): string => {
    try {
      const d = isoOrDate ? new Date(isoOrDate) : new Date();
      if (Number.isNaN(d.getTime())) return new Date().toISOString().slice(0, 10);
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Campo_Grande',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(d);
    } catch {
      return new Date().toISOString().slice(0, 10);
    }
  };

  const appendTrailPoint = (
    userId: string,
    lat: number,
    lng: number,
    at: string,
    speedKmH = 0
  ) => {
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      return;
    }
    const todayYmd = getFleetLocalYmd();
    const existing = (serverFleetTrails.get(userId) || []).filter(
      (pt) => typeof pt.at === 'string' && getFleetLocalYmd(pt.at) === todayYmd
    );
    const prev = existing[existing.length - 1];
    if (prev) {
      const dLat = (lat - prev.lat) * 111320;
      const dLng = (lng - prev.lng) * 111320 * Math.cos((lat * Math.PI) / 180);
      const distMeters = Math.hypot(dLat, dLng);
      if (distMeters < 10) {
        serverFleetTrails.set(userId, existing);
        return;
      }
    }
    existing.push({ lat, lng, at, speedKmH });
    serverFleetTrails.set(userId, existing.slice(-250));
  };

  app.get("/api/config/public", (_req, res) => {
    const googleMapsApiKey = (
      process.env.VITE_GOOGLE_MAPS_API_KEY ||
      process.env.GOOGLE_MAPS_API_KEY ||
      process.env.GOOGLE_MAPS_PLATFORM_API_KEY ||
      ''
    ).trim();
    res.setHeader('Cache-Control', 'no-store');
    res.json({ googleMapsApiKey });
  });

  app.post("/api/fleet/telemetry", async (req, res) => {
    try {
      const {
        userId,
        adminId,
        name,
        email,
        role,
        lat,
        lng,
        speedKmH,
        heading,
        accuracy,
        status,
        currentClientName,
        trackingMode,
        motionState,
        simulated,
        batteryLevel,
        isCharging,
        trailBatch,
      } = req.body || {};

      const parsedLat = Number(lat);
      const parsedLng = Number(lng);
      if (
        !userId ||
        !Number.isFinite(parsedLat) ||
        !Number.isFinite(parsedLng) ||
        Math.abs(parsedLat) > 90 ||
        Math.abs(parsedLng) > 180
      ) {
        return res.status(400).json({ error: "Missing or invalid userId or coordinates" });
      }

      // Verifica se o userId corresponde a um colaborador/admin real no banco (e valida JWT se enviado)
      if (req.headers.authorization) {
        const actor = await authenticateRequest(req, supabaseAdmin);
        if (!actor || (actor.uid !== String(userId) && actor.role !== 'admin')) {
          return res.status(403).json({ error: "Não autorizado a enviar telemetria para este usuário." });
        }
      }
      const { data: staffRow } = await supabaseAdmin
        .from('users')
        .select('*')
        .eq('id', String(userId))
        .maybeSingle();
      if (!staffRow || staffRow.active === false || !['admin', 'manager', 'employee'].includes(staffRow.role)) {
        return res.status(403).json({ error: "Usuário não autorizado para telemetria de frota." });
      }

      const normalizedStatus =
        status === 'em_atendimento'
          ? 'em_atendimento'
          : status === 'estacionado'
          ? 'estacionado'
          : 'deslocamento';

      const nowIso = new Date().toISOString();
      const telemetryObj = {
        userId: String(userId),
        adminId: adminId ? String(adminId) : null,
        name: String(name || 'Técnico').slice(0, 120),
        email: String(email || '').slice(0, 160),
        role: String(role || 'employee').slice(0, 40),
        lat: parsedLat,
        lng: parsedLng,
        speedKmH: Number.isFinite(Number(speedKmH)) ? Math.max(0, Math.round(Number(speedKmH))) : 0,
        heading: heading !== null && heading !== undefined && Number.isFinite(Number(heading)) ? Number(heading) : null,
        accuracy: Number.isFinite(Number(accuracy)) ? Math.max(0, Math.round(Number(accuracy))) : 0,
        status: normalizedStatus,
        currentClientName: currentClientName ? String(currentClientName).slice(0, 160) : null,
        trackingMode: trackingMode ? String(trackingMode).slice(0, 40) : 'web_lightweight',
        motionState: motionState === 'stationary' ? 'stationary' : 'moving',
        simulated: Boolean(simulated),
        batteryLevel:
          batteryLevel !== null && batteryLevel !== undefined && Number.isFinite(Number(batteryLevel))
            ? Math.min(100, Math.max(0, Math.round(Number(batteryLevel))))
            : null,
        isCharging: typeof isCharging === 'boolean' ? isCharging : null,
        updatedAt: nowIso,
      };

      serverFleetTelemetry.set(telemetryObj.userId, telemetryObj);

      if (Array.isArray(trailBatch)) {
        for (const item of trailBatch.slice(-60)) {
          appendTrailPoint(
            telemetryObj.userId,
            Number(item?.lat),
            Number(item?.lng),
            typeof item?.at === 'string' ? item.at : nowIso,
            Number(item?.speedKmH || 0)
          );
        }
      }
      appendTrailPoint(telemetryObj.userId, parsedLat, parsedLng, nowIso, telemetryObj.speedKmH);

      const currentDailyTrail = serverFleetTrails.get(telemetryObj.userId) || [];
      const todayYmd = getFleetLocalYmd(nowIso);

      // Atualiza na coluna jsonb existente users.whatsapp_settings.fleet_telemetry para sobreviver a reinícios do servidor
      (async () => {
        try {
          const existingWa =
            staffRow?.whatsapp_settings && typeof staffRow.whatsapp_settings === 'object'
              ? staffRow.whatsapp_settings
              : {};
          const { error: wsErr } = await supabaseAdmin
            .from('users')
            .update({
              whatsapp_settings: {
                ...existingWa,
                fleet_telemetry: {
                  lat: parsedLat,
                  lng: parsedLng,
                  accuracy: telemetryObj.accuracy,
                  speedKmH: telemetryObj.speedKmH,
                  heading: telemetryObj.heading,
                  status: telemetryObj.status,
                  currentClientName: telemetryObj.currentClientName,
                  trackingMode: telemetryObj.trackingMode,
                  motionState: telemetryObj.motionState,
                  simulated: telemetryObj.simulated,
                  batteryLevel: telemetryObj.batteryLevel,
                  isCharging: telemetryObj.isCharging,
                  updatedAt: nowIso,
                  trailDate: todayYmd,
                  dailyTrail: currentDailyTrail.slice(-250),
                },
              },
            })
            .eq('id', telemetryObj.userId);
          if (wsErr) {
            console.warn('[FleetServer] Erro ao persistir telemetria:', wsErr.message);
          }
        } catch (err: any) {
          console.warn('[FleetServer] Erro ao persistir telemetria:', err?.message || err);
        }
      })();

      return res.json({ success: true, timestamp: nowIso });
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  // Retorna o rastro GPS do dia do próprio colaborador (ou de um técnico da empresa para admin/gerente)
  // Usado para detectar chegada automática na casa do cliente mesmo quando o app estava fechado em 2º plano
  app.get("/api/fleet/my-trail", async (req, res) => {
    const actor = await requireAuth(req, res, ['admin', 'manager', 'employee']);
    if (!actor) return;
    try {
      const requestedEmpId =
        typeof req.query.employeeId === 'string' ? req.query.employeeId.trim() : '';
      let targetUserId = actor.uid;

      if (requestedEmpId && requestedEmpId !== actor.uid) {
        if (actor.role === 'admin' || actor.role === 'manager') {
          const { data: empRow } = await supabaseAdmin
            .from('users')
            .select('id, admin_id')
            .eq('id', requestedEmpId)
            .maybeSingle();
          if (empRow && (empRow.id === actor.adminId || empRow.admin_id === actor.adminId)) {
            targetUserId = empRow.id;
          }
        }
      }

      const todayYmd = getFleetLocalYmd();
      let points = (serverFleetTrails.get(targetUserId) || []).filter(
        (pt) => getFleetLocalYmd(pt.at) === todayYmd
      );

      if (points.length === 0) {
        const { data: userRow } = await supabaseAdmin
          .from('users')
          .select('*')
          .eq('id', targetUserId)
          .maybeSingle();

        const rawLoc = userRow?.whatsapp_settings?.fleet_telemetry || userRow?.last_location;
        let locObj: any = null;
        if (typeof rawLoc === 'object' && rawLoc !== null) {
          locObj = rawLoc;
        } else if (typeof rawLoc === 'string') {
          try {
            locObj = JSON.parse(rawLoc);
          } catch {}
        }

        if (
          locObj?.trailDate === todayYmd &&
          Array.isArray(locObj?.dailyTrail) &&
          locObj.dailyTrail.length > 0
        ) {
          points = locObj.dailyTrail
            .filter(
              (pt: any) =>
                Number.isFinite(Number(pt?.lat)) &&
                Number.isFinite(Number(pt?.lng)) &&
                typeof pt?.at === 'string'
            )
            .map((pt: any) => ({
              lat: Number(pt.lat),
              lng: Number(pt.lng),
              at: pt.at,
              speedKmH: Number(pt.speedKmH || 0),
            }));
          serverFleetTrails.set(targetUserId, points);
        }
      }

      return res.json({ success: true, date: todayYmd, points });
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/fleet/telemetry", async (req, res) => {
    const actor = await requireAuth(req, res, ['admin', 'manager']);
    if (!actor) return;
    try {
      const adminId = actor.adminId;
      const telemetryMap: Record<string, any> = {};
      const trailsMap: Record<string, Array<{ lat: number; lng: number; at: string; speedKmH?: number }>> = {};

      // 1. Dados em memória do servidor (tempo real contínuo)
      for (const [uId, tel] of serverFleetTelemetry.entries()) {
        if (!adminId || tel.adminId === adminId || tel.userId === adminId) {
          const updatedMs = tel.updatedAt ? new Date(tel.updatedAt).getTime() : 0;
          telemetryMap[uId] = {
            ...tel,
            isLive: updatedMs > 0 && Date.now() - updatedMs < 300000,
          };
          const trail = serverFleetTrails.get(uId);
          if (trail && trail.length > 0) {
            trailsMap[uId] = trail;
          }
        }
      }

      // 2. Complementa com dados persistidos do banco para técnicos cuja última posição está no Supabase
      if (adminId) {
        const { data: dbUsers } = await supabaseAdmin
          .from('users')
          .select('*')
          .or(`admin_id.eq.${adminId},id.eq.${adminId}`);

        if (dbUsers) {
          const todayYmd = getFleetLocalYmd();
          for (const u of dbUsers) {
            const rawLoc = u.whatsapp_settings?.fleet_telemetry || u.last_location;
            let locObj: any = null;
            if (typeof rawLoc === 'object' && rawLoc !== null) {
              locObj = rawLoc;
            } else if (typeof rawLoc === 'string') {
              try {
                locObj = JSON.parse(rawLoc);
              } catch {}
            }

            // Hidrata rastro diário persistido caso o servidor tenha reiniciado
            if (
              (!trailsMap[u.id] || trailsMap[u.id].length === 0) &&
              locObj &&
              locObj.trailDate === todayYmd &&
              Array.isArray(locObj.dailyTrail) &&
              locObj.dailyTrail.length > 0
            ) {
              const validTrail = locObj.dailyTrail
                .filter(
                  (pt: any) =>
                    pt &&
                    Number.isFinite(Number(pt.lat)) &&
                    Number.isFinite(Number(pt.lng))
                )
                .map((pt: any) => ({
                  lat: Number(pt.lat),
                  lng: Number(pt.lng),
                  at: String(pt.at || locObj.updatedAt || u.location_updated_at || ''),
                  speedKmH: Number(pt.speedKmH || 0),
                }));
              if (validTrail.length > 0) {
                trailsMap[u.id] = validTrail;
                serverFleetTrails.set(u.id, validTrail);
              }
            }

            if (!telemetryMap[u.id] && rawLoc) {
              let lat: number | null = null;
              let lng: number | null = null;
              if (locObj && locObj.lat !== undefined && locObj.lng !== undefined) {
                lat = parseFloat(locObj.lat);
                lng = parseFloat(locObj.lng);
              } else if (typeof rawLoc === 'string') {
                const parts = rawLoc.split(',');
                if (parts.length >= 2) {
                  lat = parseFloat(parts[0]);
                  lng = parseFloat(parts[1]);
                }
              }

              if (lat !== null && lng !== null && !Number.isNaN(lat) && !Number.isNaN(lng)) {
                const updatedAt = String(locObj?.updatedAt || u.location_updated_at || '');
                telemetryMap[u.id] = {
                  userId: u.id,
                  adminId,
                  name: u.name || 'Colaborador',
                  email: u.email || '',
                  role: u.role || 'employee',
                  lat,
                  lng,
                  speedKmH: Number(locObj?.speedKmH || 0),
                  heading: locObj?.heading ?? null,
                  accuracy: Number(locObj?.accuracy || 0),
                  status:
                    locObj?.status === 'em_atendimento'
                      ? 'em_atendimento'
                      : locObj?.status === 'estacionado'
                      ? 'estacionado'
                      : 'deslocamento',
                  currentClientName: locObj?.currentClientName || null,
                  trackingMode: locObj?.trackingMode || 'web_lightweight',
                  motionState: locObj?.motionState || 'stationary',
                  simulated: Boolean(locObj?.simulated),
                  batteryLevel: locObj?.batteryLevel ?? null,
                  isCharging: typeof locObj?.isCharging === 'boolean' ? locObj.isCharging : null,
                  updatedAt,
                  isLive: updatedAt
                    ? Date.now() - new Date(updatedAt).getTime() < 300000
                    : false,
                };
              }
            }
          }
        }
      }

      return res.json({ success: true, telemetry: telemetryMap, trails: trailsMap });
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  // ==========================================
  // SUPERADMIN: CRIAÇÃO SEGURA DE NOVO ADMINISTRADOR
  // ==========================================
  const SUPERADMIN_OWNER_EMAIL = 'servincg@gmail.com';
  const SUPERADMIN_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

  app.post('/api/superadmin/create-admin', async (req, res) => {
    const actor = await requireAuth(req, res, ['admin']);
    if (!actor) return;

    const actorEmail = (actor.email || '').trim().toLowerCase();
    if (actorEmail !== SUPERADMIN_OWNER_EMAIL) {
      return res.status(403).json({
        success: false,
        error: 'Acesso negado. Apenas o proprietário do sistema pode cadastrar novos administradores.',
      });
    }

    try {
      const rawName = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
      const rawEmail = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
      const rawPhone = typeof req.body?.phone === 'string' ? req.body.phone.trim() : '';
      const rawPassword = typeof req.body?.password === 'string' ? req.body.password : '';
      const rawCompanyName = typeof req.body?.companyName === 'string' ? req.body.companyName.trim() : '';
      const rawPlan = typeof req.body?.subscriptionPlan === 'string' ? req.body.subscriptionPlan.trim() : 'active_30d';

      if (rawName.length < 2 || rawName.length > 120) {
        return res.status(400).json({
          success: false,
          error: 'Informe um nome completo válido (entre 2 e 120 caracteres).',
        });
      }

      if (!rawEmail || rawEmail.length > 160 || !SUPERADMIN_EMAIL_REGEX.test(rawEmail)) {
        return res.status(400).json({
          success: false,
          error: 'Informe um endereço de e-mail válido.',
        });
      }

      if (rawPassword.length < 6 || rawPassword.length > 128) {
        return res.status(400).json({
          success: false,
          error: 'A senha inicial deve ter entre 6 e 128 caracteres.',
        });
      }

      const normalizedPhone = rawPhone.slice(0, 25);
      const normalizedCompanyName = rawCompanyName.slice(0, 120);

      const allowedPlans = new Set(['trial_7d', 'active_30d', 'active_365d']);
      const selectedPlan = allowedPlans.has(rawPlan) ? rawPlan : 'active_30d';

      const now = new Date();
      const expiresAt = new Date(now.getTime());
      let subscriptionStatus: 'trial' | 'active' = 'active';

      if (selectedPlan === 'trial_7d') {
        subscriptionStatus = 'trial';
        expiresAt.setDate(expiresAt.getDate() + 7);
      } else if (selectedPlan === 'active_365d') {
        subscriptionStatus = 'active';
        expiresAt.setDate(expiresAt.getDate() + 365);
      } else {
        subscriptionStatus = 'active';
        expiresAt.setDate(expiresAt.getDate() + 30);
      }

      // Verifica duplicidade na tabela de usuários
      const { data: existingProfile, error: existingErr } = await supabaseAdmin
        .from('users')
        .select('id')
        .ilike('email', rawEmail)
        .maybeSingle();

      if (existingErr) {
        console.error('[SuperAdmin] Erro ao verificar e-mail existente:', existingErr.message);
        return res.status(500).json({
          success: false,
          error: 'Erro ao validar disponibilidade do e-mail.',
        });
      }

      if (existingProfile) {
        return res.status(409).json({
          success: false,
          error: 'Já existe uma conta cadastrada com este e-mail.',
        });
      }

      // Provisiona conta no Supabase Auth (senha armazenada apenas com hash no Auth)
      const { data: authData, error: authError } = await supabaseAdmin.auth.admin.createUser({
        email: rawEmail,
        password: rawPassword,
        email_confirm: true,
        user_metadata: {
          name: rawName,
          role: 'admin',
          phone: normalizedPhone,
        },
      });

      if (authError || !authData?.user) {
        const msg = authError?.message || '';
        if (/already\s+been\s+registered|already\s+exists|duplicate/i.test(msg)) {
          return res.status(409).json({
            success: false,
            error: 'Este e-mail já está registrado no sistema de autenticação.',
          });
        }
        console.error('[SuperAdmin] Falha ao criar usuário no Auth:', msg);
        return res.status(400).json({
          success: false,
          error: 'Não foi possível criar a conta de acesso. Verifique os dados informados.',
        });
      }

      const newAdminId = authData.user.id;
      const nowIso = now.toISOString();
      const expiresAtIso = expiresAt.toISOString();

      const profilePayload: Record<string, any> = {
        id: newAdminId,
        name: rawName,
        email: rawEmail,
        phone: normalizedPhone,
        role: 'admin',
        admin_id: newAdminId,
        active: true,
        subscription_status: subscriptionStatus,
        subscription_expires_at: expiresAtIso,
        created_at: nowIso,
      };

      if (normalizedCompanyName) {
        profilePayload.whatsapp_settings = {
          companyName: normalizedCompanyName,
        };
      }

      const { error: profileInsertError } = await supabaseAdmin
        .from('users')
        .upsert(profilePayload);

      if (profileInsertError) {
        console.error('[SuperAdmin] Erro ao salvar perfil do novo admin, revertendo Auth:', profileInsertError.message);
        try {
          await supabaseAdmin.auth.admin.deleteUser(newAdminId);
        } catch (rollbackErr: any) {
          console.error('[SuperAdmin] Falha no rollback do Auth:', rollbackErr?.message || rollbackErr);
        }
        return res.status(500).json({
          success: false,
          error: 'Falha ao salvar o perfil do administrador. Nenhuma conta parcial foi mantida.',
        });
      }

      console.log(`[SuperAdmin] Novo administrador criado por ${actorEmail}: ${newAdminId} (${rawEmail}) plano=${selectedPlan}`);

      return res.status(201).json({
        success: true,
        admin: {
          id: newAdminId,
          name: rawName,
          email: rawEmail,
          phone: normalizedPhone,
          companyName: normalizedCompanyName || null,
          subscription_status: subscriptionStatus,
          subscription_expires_at: expiresAtIso,
          created_at: nowIso,
        },
      });
    } catch (err: any) {
      console.error('[SuperAdmin] Erro inesperado ao criar administrador:', err?.message || err);
      return res.status(500).json({
        success: false,
        error: 'Erro interno ao cadastrar novo administrador.',
      });
    }
  });

  // Rotas de despesas centralizadas na seção principal de despesas do servidor (/api/expenses)

  // Background listener for Push Notifications (incoming client chat messages, finished visits, one-off jobs)
  supabaseAdmin.channel('push-notifications-db-events')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'visits' }, async (payload) => {
       const newVisit = payload.new as any;
       if (!newVisit || (newVisit.status !== 'finalizada' && newVisit.status !== 'realizada')) return;
       console.log(`[Realtime DB Event] Visita finalizada/realizada detectada via WebSocket: ${newVisit.id}`);
       await handleVisitCompleted(newVisit, false);
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'oneoffjobs' }, async (payload) => {
       const newJob = payload.new as any;
       if (!newJob || newJob.status !== 'concluido') return;
       console.log(`[Realtime DB Event] Serviço avulso concluído detectado via WebSocket: ${newJob.id}`);
       await handleVisitCompleted(newJob, true);
    })
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'chat_messages' }, async (payload) => {
       const newMsg = payload.new as any;
       if (newMsg.sender_type === 'client') {
          const { data: session } = await supabaseAdmin
            .from('chat_sessions')
            .select('id, admin_id, employee_id, client_id, status, created_at, closed_at')
            .eq('id', newMsg.session_id)
            .single();

          if (!session || session.status === 'closed') {
            return; // Sessão encerrada: não envia notificação push
          }

          const now = Date.now();
          const createdMs = session.created_at ? new Date(session.created_at).getTime() : 0;
          if (createdMs > 0 && now - createdMs > 30 * 60 * 1000) {
            await supabaseAdmin.from('chat_messages').delete().eq('session_id', session.id);
            await supabaseAdmin.from('chat_sessions')
              .update({ status: 'closed', closed_at: new Date().toISOString() })
              .eq('id', session.id);
            return;
          }

          let clientName = 'Cliente';
          if (session.client_id) {
            const { data: clientData } = await supabaseAdmin
              .from('clients')
              .select('name')
              .eq('id', session.client_id)
              .maybeSingle();
            if (clientData?.name) clientName = clientData.name;
          }

          const notifyUsers = new Set<string>();
          if (session.admin_id) notifyUsers.add(session.admin_id);
          if (session.employee_id) notifyUsers.add(session.employee_id);
          if (notifyUsers.size === 0) notifyUsers.add('698dfcdd-7c91-4df5-aaee-eae9e67f15ae');

          const clientDisplayName = formatFirstTwoNames(clientName);
          for (const uId of notifyUsers) {
            await sendPushToUser(
              uId,
              `💬 ${clientDisplayName}`,
              newMsg.content || 'Mensagem recebida',
              {
                url: '/messages',
                channelId: 'chat_messages',
                type: 'chat_message',
                clientId: String(session.client_id || ''),
                sessionId: String(newMsg.session_id || '')
              }
            );
          }
       }
    })
    .subscribe();

  /**
   * Rotina de limpeza diária: às 00:00 (e ao iniciar),
   * deleta todas as mensagens de chat dos dias anteriores e finaliza/remove sessões antigas.
   */
  async function purgeOldChatMessages() {
    try {
      // Início do dia civil local (meia-noite)
      const now = new Date();
      const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
      const startOfTodayIso = startOfToday.toISOString();

      console.log(`[Midnight Chat Cleaner] Executando limpeza de mensagens anteriores a ${startOfTodayIso}...`);

      // Deleta mensagens gravadas antes de hoje
      const { error: msgErr, count: msgCount } = await supabaseAdmin
        .from('chat_messages')
        .delete({ count: 'exact' })
        .lt('created_at', startOfTodayIso);

      if (msgErr) {
        console.error('[Midnight Chat Cleaner] Erro ao deletar mensagens antigas:', msgErr.message);
      } else {
        console.log(`[Midnight Chat Cleaner] Mensagens antigas deletadas com sucesso: ${msgCount ?? 'todas anteriores'}`);
      }

      // Fecha sessões abertas anteriores a hoje
      await supabaseAdmin
        .from('chat_sessions')
        .update({ status: 'closed', closed_at: startOfTodayIso })
        .eq('status', 'open')
        .lt('created_at', startOfTodayIso);

    } catch (e: any) {
      console.error('[Midnight Chat Cleaner] Exceção na rotina de limpeza:', e.message);
    }
  }

  // Agenda a execução da limpeza pontualmente às 00:00:00 diariamente
  function scheduleMidnightPurge() {
    const now = new Date();
    const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 5, 0);
    const msUntilMidnight = nextMidnight.getTime() - now.getTime();

    console.log(`[Midnight Chat Cleaner] Próxima limpeza agendada para ${nextMidnight.toISOString()} (em ${Math.round(msUntilMidnight / 60000)} minutos).`);

    setTimeout(() => {
      purgeOldChatMessages();
      // Repete a cada 24 horas a partir de então
      setInterval(purgeOldChatMessages, 24 * 60 * 60 * 1000);
    }, msUntilMidnight);
  }

  // Executa uma limpeza ao inicializar para expurgar mensagens órfãs anteriores e agenda para 00:00
  cleanupExpiredAndClosedChatMessages();
  purgeOldChatMessages();
  scheduleMidnightPurge();
  refreshAstraContactsCache();

  /**
   * Rotina Diária das 07:00 da manhã (Horário de Brasília):
   * Envia notificações push para o administrador informando:
   * 1. Clientes com mensalidade vencendo HOJE para realizar a cobrança
   * 2. Clientes com mensalidades já ATRASADAS para realizar a cobrança
   */
  async function sendDailyBillingReminders(filterAdminId: string | null = null): Promise<{ dueTodayCount: number; overdueCount: number; errors: any[] }> {
    const summary = { dueTodayCount: 0, overdueCount: 0, errors: [] as any[] };
    try {
      // Obter data atual no fuso de Brasília (YYYY-MM-DD)
      const now = new Date();
      const brParts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Sao_Paulo',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      }).formatToParts(now);

      const year = brParts.find(p => p.type === 'year')?.value || `${now.getFullYear()}`;
      const month = brParts.find(p => p.type === 'month')?.value || `${String(now.getMonth() + 1).padStart(2, '0')}`;
      const day = brParts.find(p => p.type === 'day')?.value || `${String(now.getDate()).padStart(2, '0')}`;
      const todayStr = `${year}-${month}-${day}`;

      console.log(`[7AM Billing Reminder] Verificando vencimentos (Data: ${todayStr}, Filtro Admin: ${filterAdminId || 'TODOS'})...`);

      // Buscar todos os clientes ativos com data de vencimento e admin_id definido
      let query = supabaseAdmin
        .from('clients')
        .select('id, name, due_date, monthly_price, admin_id, employee_id, active')
        .not('due_date', 'is', null)
        .not('admin_id', 'is', null);

      if (filterAdminId) {
        query = query.eq('admin_id', filterAdminId);
      }

      const { data: clients, error: clientErr } = await query;

      if (clientErr) {
        console.error('[7AM Billing Reminder] Erro ao buscar clientes:', clientErr.message);
        summary.errors.push(clientErr.message);
        return summary;
      }

      if (!clients || clients.length === 0) {
        console.log('[7AM Billing Reminder] Nenhum cliente encontrado.');
        return summary;
      }

      for (const client of clients) {
        if (!client.due_date) continue;
        if (client.active === false) continue;
        if (!client.admin_id) continue;

        // Se um filtro de admin específico foi solicitado, ignora clientes de outros admins
        if (filterAdminId && client.admin_id !== filterAdminId) continue;

        const targetAdminId = client.admin_id;
        const clientName = client.name || 'Cliente';
        const clientDueDate = client.due_date;

        const isDueToday = clientDueDate === todayStr;
        const isOverdue = clientDueDate < todayStr;

        if (isDueToday) {
          // Vence HOJE
          summary.dueTodayCount++;
          const title = `💰 Vencimento Hoje: ${clientName}`;
          const body = `Hoje vence a mensalidade de ${clientName}. Realize a cobrança!`;

          await sendPushToAdmin(
            targetAdminId,
            title,
            body,
            {
              url: '/billing',
              channelId: 'cobrancas',
              type: 'billing_due_today',
              clientId: String(client.id)
            }
          );
        } else if (isOverdue) {
          // Já está ATRASADO
          summary.overdueCount++;
          const [dYear, dMonth, dDay] = clientDueDate.split('-');
          const formattedDueDate = dDay && dMonth ? `${dDay}/${dMonth}/${dYear}` : clientDueDate;
          const title = `⚠️ Cobrança Atrasada: ${clientName}`;
          const body = `O cliente ${clientName} está com mensalidade em atraso (venceu em ${formattedDueDate}). Realize a cobrança!`;

          await sendPushToAdmin(
            targetAdminId,
            title,
            body,
            {
              url: '/billing',
              channelId: 'cobrancas',
              type: 'billing_overdue',
              clientId: String(client.id)
            }
          );
        }
      }

      console.log(`[7AM Billing Reminder] Concluído exclusivamente para administradores: ${summary.dueTodayCount} vencendo hoje, ${summary.overdueCount} atrasados.`);
    } catch (err: any) {
      console.error('[7AM Billing Reminder] Erro inesperado na rotina de cobrança:', err);
      summary.errors.push(err?.message || String(err));
    }
    return summary;
  }

  // Agenda a execução da rotina de cobrança diariamente às 07:00 da manhã (Horário de Brasília)
  function schedule7AMBillingReminders() {
    function calculateMsUntil7AM(): number {
      const now = new Date();
      // Converte hora atual para horário de Brasília
      const brTimeStr = now.toLocaleString("en-US", { timeZone: "America/Sao_Paulo" });
      const brDate = new Date(brTimeStr);

      const targetDate = new Date(brDate);
      targetDate.setHours(7, 0, 0, 0);

      // Se já passou das 07:00 de hoje no Brasil, agenda para as 07:00 de amanhã
      if (brDate.getTime() >= targetDate.getTime()) {
        targetDate.setDate(targetDate.getDate() + 1);
      }

      return targetDate.getTime() - brDate.getTime();
    }

    const msUntil7AM = calculateMsUntil7AM();
    console.log(`[7AM Billing Reminder] Próxima notificação agendada para daqui a ${Math.round(msUntil7AM / 60000)} minutos (07:00 Horário de Brasília).`);

    setTimeout(() => {
      sendDailyBillingReminders();
      // Repete diariamente a cada 24 horas
      setInterval(sendDailyBillingReminders, 24 * 60 * 60 * 1000);
    }, msUntil7AM);
  }

  // Conjunto de chaves de atendimentos já notificados para prevenir notificações repetidas
  const notifiedVisitKeys = new Set<string>();

  /**
   * Inicialização e carregamento histórico de atendimentos finalizados.
   * Evita disparar notificações em massa para visitas antigas já salvas no banco,
   * preservando visitas dos últimos 10 minutos caso o servidor reinicie.
   */
  async function primeHistoricalVisits() {
    try {
      const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
      const { data: existingVisits } = await supabaseAdmin
        .from('visits')
        .select('id, date, created_at')
        .in('status', ['finalizada', 'realizada'])
        .lt('created_at', tenMinutesAgo)
        .order('created_at', { ascending: false })
        .limit(100);
      (existingVisits || []).forEach(v => notifiedVisitKeys.add(`visit_${v.id}`));

      const { data: existingJobs } = await supabaseAdmin
        .from('oneoffjobs')
        .select('id, updated_at')
        .eq('status', 'concluido')
        .lt('updated_at', tenMinutesAgo)
        .order('updated_at', { ascending: false })
        .limit(100);
      (existingJobs || []).forEach(j => notifiedVisitKeys.add(`job_${j.id}`));

      console.log(`[Online Push Engine] Inicializado com ${notifiedVisitKeys.size} atendimentos históricos registrados.`);
    } catch (e: any) {
      console.warn('[Online Push Engine] Aviso ao carregar histórico:', e?.message || e);
    }
  }

  /**
   * Monitor online autônomo do banco de dados:
   * Consulta periodicamente novas visitas com status='finalizada' e serviços avulsos status='concluido'.
   * Se o banco de dados receber a visita como concluída, o servidor dispara a notificação para o admin
   * responsável pelo colaborador de forma 100% autônoma e independente do celular do colaborador.
   */
  let isWatcherRunning = false;
  async function runOnlineDatabaseWatcher() {
    if (isWatcherRunning) return;
    isWatcherRunning = true;
    try {
      // 1. Visitas normais finalizadas nos últimos 60 minutos
      // Busca tanto por created_at (visitas novas) quanto por date (visitas pré-agendadas atualizadas para finalizada)
      const sinceDate = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      const { data: recentVisits, error: vErr } = await supabaseAdmin
        .from('visits')
        .select('id, admin_id, client_id, employee_id, status, created_at, date')
        .in('status', ['finalizada', 'realizada'])
        .or(`created_at.gte.${sinceDate},date.gte.${sinceDate}`)
        .order('date', { ascending: false })
        .limit(30);

      if (!vErr && recentVisits && recentVisits.length > 0) {
        for (const v of recentVisits) {
          const dedupeKey = `visit_${v.id}`;
          if (!notifiedVisitKeys.has(dedupeKey)) {
            console.log(`[Online Database Watcher] Nova visita finalizada detectada no banco: ${v.id}. Disparando notificação para o admin responsável...`);
            notifiedVisitKeys.add(dedupeKey);
            await handleVisitCompleted(v, false);
          }
        }
      }

      // 2. Serviços avulsos concluídos nos últimos 60 minutos
      const { data: recentJobs, error: jErr } = await supabaseAdmin
        .from('oneoffjobs')
        .select('id, admin_id, employee_id, status, client_name, updated_at')
        .eq('status', 'concluido')
        .gte('updated_at', sinceDate)
        .order('updated_at', { ascending: false })
        .limit(30);

      if (!jErr && recentJobs && recentJobs.length > 0) {
        for (const j of recentJobs) {
          const dedupeKey = `job_${j.id}`;
          if (!notifiedVisitKeys.has(dedupeKey)) {
            console.log(`[Online Database Watcher] Novo serviço avulso concluído detectado no banco: ${j.id}. Disparando notificação para o admin responsável...`);
            notifiedVisitKeys.add(dedupeKey);
            await handleVisitCompleted(j, true);
          }
        }
      }
    } catch (err: any) {
      console.error('[Online Database Watcher] Erro no ciclo de monitoramento:', err?.message || err);
    } finally {
      isWatcherRunning = false;
    }
  }

  // Inicialização dos serviços em segundo plano
  primeHistoricalVisits();
  sanitizeDeviceRegistries();
  schedule7AMBillingReminders();
  setInterval(runOnlineDatabaseWatcher, 5000);

  // Rotas de Emissão de NFS-e Nacional (API Direta SEFIN Nacional + Cofre Certificado A1)
  registerNfseRoutes(app, supabaseAdmin);

  // Rotas dedicadas de Lojas Parceiras e Técnicos Parceiros (tabelas partner_stores / partner_technicians)
  registerPartnerRoutes(app, supabaseAdmin);

  // Rota de leitura automática de estojo de teste de água via câmera
  registerWaterTestRoutes(app, supabaseAdmin);

  // Rotas de orçamentos de serviços avulsos (link direto WhatsApp + Portal do Cliente + agendamento manual)
  registerQuoteRoutes(app, supabaseAdmin);

  // Vite middleware for development (must be mounted AFTER all API routes)
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
      },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath, {
      etag: true,
      lastModified: true,
      setHeaders: (res, filePath) => {
        const normalizedPath = filePath.replace(/\\/g, '/');
        const baseName = path.basename(normalizedPath).toLowerCase();

        // Arquivos de entrada / PWA nunca ficam presos em cache antigo
        if (baseName === 'index.html' || baseName === 'sw.js' || baseName === 'manifest.json') {
          res.setHeader('Cache-Control', 'no-cache, must-revalidate');
          return;
        }

        // Bundles gerados pelo Vite em /assets/* possuem hash no nome (100% imutáveis por 1 ano)
        if (normalizedPath.includes('/dist/assets/')) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          return;
        }

        // Mídia estática (imagens, ícones, áudios, vídeos, fontes): cache longo de 7 dias + CDN
        if (/\.(png|jpe?g|webp|gif|svg|ico|mp3|mp4|woff2?|ttf|eot)$/i.test(baseName)) {
          res.setHeader('Cache-Control', 'public, max-age=604800, stale-while-revalidate=86400');
          return;
        }

        res.setHeader('Cache-Control', 'public, max-age=3600');
      },
    }));
    
    // Prevent silent SyntaxErrors: Return 404 for missing assets instead of index.html
    app.get('/assets/*', (req, res) => {
      res.status(404).send('Asset not found');
    });

    app.get('*', (req, res) => {
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const server = app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);

    // Auto-registro do Webhook no AstraCalls
    setTimeout(async () => {
      try {
        const { data: adminUsers } = await supabaseAdmin.from('users').select('whatsapp_settings').not('whatsapp_settings', 'is', null);
        const validAdmin = adminUsers?.find(u => u.whatsapp_settings?.useAstracalls || u.whatsapp_settings?.astracallsUrl);
        const wa = validAdmin?.whatsapp_settings;
        if (wa?.astracallsUrl || wa?.useAstracalls) {
          const astracallsUrl = (wa.astracallsUrl || 'https://calls.rspiscinas.app.br').trim().replace(/\/$/, '');
          const astracallsApiKey = wa.astracallsApiKey || process.env.ASTRACALLS_API_KEY || '';
          const sessionId = (wa.astracallsSessionId && wa.astracallsSessionId !== '8090cca3add0b8eb3e41efb9eec363e4')
            ? wa.astracallsSessionId
            : '757dd05190fdb99d166f4e1651fb4963';
          const webhookUrl = `${(process.env.PUBLIC_URL || 'https://www.rspiscinas.app.br')}/api/webhook/astracalls`;

          await fetch(`${astracallsUrl}/api/sessions/${sessionId}/webhook`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Api-Key': astracallsApiKey
            },
            body: JSON.stringify({ url: webhookUrl, webhook: webhookUrl })
          }).catch(() => null);
        }
      } catch (err) {}
    }, 3000);
  });

  server.on('error', (err: any) => {
    console.error(`[Server Error]:`, err);
  });
}

startServer();

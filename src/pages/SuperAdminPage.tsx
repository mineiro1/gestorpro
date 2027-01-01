import React, { useEffect, useState } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { supabase } from '../lib/supabase';
import { getApiUrl } from '../lib/apiConfig';
import { getAuthHeaders } from '../lib/authFetch';
import { toast } from '../lib/feedbackBus';
import {
  ShieldAlert,
  CheckCircle,
  Clock,
  XCircle,
  Search,
  DollarSign,
  Save,
  UserPlus,
  Eye,
  EyeOff,
  KeyRound,
  Copy,
  X,
  Building2,
  Mail,
  Phone,
  User,
} from 'lucide-react';

type InitialPlan = 'trial_7d' | 'active_30d' | 'active_365d';

interface CreatedAdminSummary {
  name: string;
  email: string;
  password: string;
  companyName?: string;
  expiresAt: string;
  status: string;
}

function generateStrongPassword(length = 12): string {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digits = '23456789';
  const symbols = '@#$%&*!';
  const all = upper + lower + digits + symbols;
  const bytes = new Uint32Array(length);
  if (typeof window !== 'undefined' && window.crypto?.getRandomValues) {
    window.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < length; i++) {
      bytes[i] = Math.floor(Math.random() * 0xffffffff);
    }
  }
  const chars = [
    upper[bytes[0] % upper.length],
    lower[bytes[1] % lower.length],
    digits[bytes[2] % digits.length],
    symbols[bytes[3] % symbols.length],
  ];
  for (let i = 4; i < length; i++) {
    chars.push(all[bytes[i] % all.length]);
  }
  return chars.join('');
}

export default function SuperAdminPage() {
  const { userProfile } = useAuth();
  const isOwner = (userProfile?.email || '').trim().toLowerCase() === 'servincg@gmail.com';

  const [admins, setAdmins] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState('');
  const [monthlyPrice, setMonthlyPrice] = useState<string>('99.90');
  const [savingPrice, setSavingPrice] = useState(false);
  const [priceMessage, setPriceMessage] = useState({ text: '', type: '' });
  const [processingId, setProcessingId] = useState<string | null>(null);

  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [adminToDelete, setAdminToDelete] = useState<string | null>(null);

  // Modal de criação de novo administrador
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [creatingAdmin, setCreatingAdmin] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [createError, setCreateError] = useState('');
  const [createdSummary, setCreatedSummary] = useState<CreatedAdminSummary | null>(null);
  const [newAdminForm, setNewAdminForm] = useState({
    name: '',
    companyName: '',
    email: '',
    phone: '',
    password: '',
    subscriptionPlan: 'active_30d' as InitialPlan,
  });

  useEffect(() => {
    if (!isOwner) return;
    fetchAdmins();
    fetchPlatformSettings();
  }, [isOwner]);

  const fetchPlatformSettings = async () => {
    try {
      const { data } = await supabase.from('settings').select('*').eq('id', 'platform').single();
      if (data && data.monthlyprice) {
        setMonthlyPrice(data.monthlyprice.toString().replace('.', ','));
      }
    } catch (e) {
      console.error('Error fetching settings:', e);
    }
  };

  const handleSavePrice = async () => {
    setSavingPrice(true);
    setPriceMessage({ text: '', type: '' });
    try {
      const numericPrice = parseFloat(monthlyPrice.replace(',', '.'));
      if (isNaN(numericPrice) || numericPrice < 0) {
        setPriceMessage({ text: 'Valor inválido', type: 'error' });
        setSavingPrice(false);
        return;
      }

      const { error } = await supabase.from('settings').upsert({ id: 'platform', monthlyprice: numericPrice });
      if (error) {
        throw error;
      }

      setPriceMessage({ text: 'Valor da mensalidade atualizado!', type: 'success' });
      toast.success('Valor da mensalidade atualizado com sucesso.');
    } catch (e) {
      console.error('Error saving price:', e);
      setPriceMessage({ text: 'Erro ao salvar', type: 'error' });
      toast.error('Erro ao salvar o valor da mensalidade.');
    }
    setSavingPrice(false);
    setTimeout(() => setPriceMessage({ text: '', type: '' }), 4000);
  };

  const fetchAdmins = async () => {
    setLoading(true);
    try {
      const { data: snap } = await supabase.from('users').select('*').eq('role', 'admin');
      if (snap) {
        const adminData = await Promise.all(
          snap.map(async (docSnap: any) => {
            const { count } = await supabase
              .from('clients')
              .select('*', { count: 'exact', head: true })
              .eq('admin_id', docSnap.id);
            return {
              ...docSnap,
              createdAt: docSnap.created_at,
              subscriptionStatus: docSnap.subscription_status,
              subscriptionExpiresAt: docSnap.subscription_expires_at,
              clientsCount: count || 0,
            };
          })
        );

        adminData.sort((a, b) => {
          const da = a.createdAt ? new Date(a.createdAt).getTime() : 0;
          const db = b.createdAt ? new Date(b.createdAt).getTime() : 0;
          return db - da;
        });

        setAdmins(adminData);
      }
    } catch (e) {
      console.error(e);
    }
    setLoading(false);
  };

  const openCreateModal = () => {
    setCreateError('');
    setCreatedSummary(null);
    setShowPassword(false);
    setNewAdminForm({
      name: '',
      companyName: '',
      email: '',
      phone: '',
      password: '',
      subscriptionPlan: 'active_30d',
    });
    setCreateModalOpen(true);
  };

  const closeCreateModal = () => {
    if (creatingAdmin) return;
    setCreateModalOpen(false);
    setCreatedSummary(null);
    setCreateError('');
  };

  const handleGeneratePassword = () => {
    const generated = generateStrongPassword(12);
    setNewAdminForm((prev) => ({ ...prev, password: generated }));
    setShowPassword(true);
  };

  const handleCreateAdminSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreateError('');

    const trimmedName = newAdminForm.name.trim();
    const trimmedEmail = newAdminForm.email.trim().toLowerCase();
    const trimmedPhone = newAdminForm.phone.trim();
    const trimmedCompany = newAdminForm.companyName.trim();
    const passwordValue = newAdminForm.password;

    if (trimmedName.length < 2) {
      setCreateError('Informe o nome completo do administrador.');
      return;
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(trimmedEmail)) {
      setCreateError('Informe um endereço de e-mail válido.');
      return;
    }

    if (passwordValue.length < 6) {
      setCreateError('A senha inicial deve ter no mínimo 6 caracteres.');
      return;
    }

    setCreatingAdmin(true);
    try {
      const headers = await getAuthHeaders({ 'Content-Type': 'application/json' });
      const response = await fetch(getApiUrl('/api/superadmin/create-admin'), {
        method: 'POST',
        headers,
        body: JSON.stringify({
          name: trimmedName,
          companyName: trimmedCompany,
          email: trimmedEmail,
          phone: trimmedPhone,
          password: passwordValue,
          subscriptionPlan: newAdminForm.subscriptionPlan,
        }),
      });

      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload?.success) {
        const message = payload?.error || 'Não foi possível cadastrar o novo administrador.';
        setCreateError(message);
        toast.error(message);
        return;
      }

      toast.success(`Administrador ${trimmedName} cadastrado com sucesso!`);
      setCreatedSummary({
        name: trimmedName,
        email: trimmedEmail,
        password: passwordValue,
        companyName: trimmedCompany || undefined,
        expiresAt: payload.admin?.subscription_expires_at || '',
        status: payload.admin?.subscription_status || 'active',
      });
      await fetchAdmins();
    } catch (err: any) {
      const message = err?.message || 'Erro de conexão ao cadastrar administrador.';
      setCreateError(message);
      toast.error(message);
    } finally {
      setCreatingAdmin(false);
    }
  };

  const handleCopyCredentials = async () => {
    if (!createdSummary) return;
    const accessUrl = typeof window !== 'undefined' ? `${window.location.origin}/login` : '/login';
    const text = [
      `Acesso Administrador - GestorPro`,
      createdSummary.companyName ? `Empresa: ${createdSummary.companyName}` : null,
      `Nome: ${createdSummary.name}`,
      `Login: ${accessUrl}`,
      `E-mail: ${createdSummary.email}`,
      `Senha inicial: ${createdSummary.password}`,
    ]
      .filter(Boolean)
      .join('\n');

    try {
      await navigator.clipboard.writeText(text);
      toast.success('Credenciais copiadas para a área de transferência!');
    } catch {
      toast.error('Não foi possível copiar automaticamente. Copie os dados manualmente.');
    }
  };

  const handleManualUnlock = async (adminId: string) => {
    setProcessingId(adminId);
    try {
      const newExpiry = new Date();
      newExpiry.setDate(newExpiry.getDate() + 30);

      const { error } = await supabase
        .from('users')
        .update({
          subscription_status: 'active',
          subscription_expires_at: newExpiry.toISOString(),
        })
        .eq('id', adminId);
      if (error) throw error;
      toast.success('Acesso liberado por mais 30 dias.');
      fetchAdmins();
    } catch (e: any) {
      console.error('Update Manual Error Unlock:', e);
      toast.error('Falha ao desbloquear: ' + (e.message || 'Erro desconhecido.'));
    } finally {
      setProcessingId(null);
    }
  };

  const handleManualBlock = async (adminId: string) => {
    setProcessingId(adminId);
    try {
      const past = new Date();
      past.setDate(past.getDate() - 1);

      const { error } = await supabase
        .from('users')
        .update({
          subscription_status: 'expired',
          subscription_expires_at: past.toISOString(),
        })
        .eq('id', adminId);
      if (error) throw error;
      toast.success('Administrador bloqueado com sucesso.');
      fetchAdmins();
    } catch (e: any) {
      console.error('Update Manual Error Block:', e);
      toast.error('Falha ao bloquear: ' + (e.message || 'Erro desconhecido.'));
    } finally {
      setProcessingId(null);
    }
  };

  const handleDeleteAdminClick = (adminId: string) => {
    setAdminToDelete(adminId);
    setDeleteModalOpen(true);
  };

  const confirmDeleteAdmin = async () => {
    if (!adminToDelete) return;
    setProcessingId(adminToDelete);
    try {
      const { data: adminSessions } = await supabase.from('chat_sessions').select('id').eq('admin_id', adminToDelete);
      if (adminSessions && adminSessions.length > 0) {
        const sessionIds = adminSessions.map((s) => s.id);
        await supabase.from('chat_messages').delete().in('session_id', sessionIds);
        await supabase.from('chat_sessions').delete().in('id', sessionIds);
      }
      await supabase.from('visits').delete().eq('admin_id', adminToDelete);
      await supabase.from('payments').delete().eq('admin_id', adminToDelete);
      await supabase.from('agenda_contacts').delete().eq('admin_id', adminToDelete);
      await supabase.from('oneoffjobs').delete().eq('admin_id', adminToDelete);
      await supabase.from('clients').delete().eq('admin_id', adminToDelete);
      await supabase.from('users').delete().eq('admin_id', adminToDelete);

      const { error } = await supabase.from('users').delete().eq('id', adminToDelete);
      if (error) throw error;

      toast.success('Administrador excluído com sucesso.');
      fetchAdmins();
      setDeleteModalOpen(false);
      setAdminToDelete(null);
    } catch (e: any) {
      console.error('Delete Admin Error:', e);
      toast.error('Falha ao excluir admin: ' + (e.message || 'Erro desconhecido.'));
    } finally {
      setProcessingId(null);
    }
  };

  const getStatusBadge = (status: string, expiry: any) => {
    let isExpired = false;
    if (expiry) {
      const expDate = new Date(expiry);
      isExpired = new Date() > expDate;
    }

    if (isExpired || status === 'expired') {
      return (
        <span className="px-2 py-1 bg-red-100 text-red-700 rounded-full text-xs font-semibold flex items-center w-fit">
          <XCircle size={12} className="mr-1" /> Bloqueado/Expirado
        </span>
      );
    }
    if (status === 'trial') {
      return (
        <span className="px-2 py-1 bg-yellow-100 text-yellow-700 rounded-full text-xs font-semibold flex items-center w-fit">
          <Clock size={12} className="mr-1" /> Teste (7 dias)
        </span>
      );
    }
    return (
      <span className="px-2 py-1 bg-green-100 text-green-700 rounded-full text-xs font-semibold flex items-center w-fit">
        <CheckCircle size={12} className="mr-1" /> Ativo
      </span>
    );
  };

  if (!isOwner) {
    return (
      <div className="p-8 text-center text-red-500">
        Acesso restrito. Apenas o criador do sistema tem acesso a esta página.
      </div>
    );
  }

  const filteredAdmins = admins.filter(
    (a) =>
      a.name?.toLowerCase().includes(searchTerm.toLowerCase()) ||
      a.email?.toLowerCase().includes(searchTerm.toLowerCase()) ||
      a.whatsapp_settings?.companyName?.toLowerCase().includes(searchTerm.toLowerCase())
  );

  return (
    <div className="max-w-6xl mx-auto pb-12">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-8">
        <div className="flex items-center">
          <ShieldAlert className="text-secondary mr-3 shrink-0" size={32} />
          <h1 className="text-2xl sm:text-3xl font-bold text-gray-800">Painel do Desenvolvedor (SuperAdmin)</h1>
        </div>
        <button
          type="button"
          onClick={openCreateModal}
          className="inline-flex items-center justify-center px-4 py-2.5 bg-primary text-white font-semibold rounded-lg hover:bg-primary/90 transition-colors shadow-sm"
        >
          <UserPlus size={18} className="mr-2" />
          Novo Administrador
        </button>
      </div>

      <div className="bg-white rounded-xl shadow-sm p-6 mb-8 border-t-4 border-secondary">
        <h2 className="text-lg font-bold mb-4 flex items-center">
          <DollarSign className="mr-2 text-primary" size={20} />
          Configurações de Pagamento
        </h2>
        <div className="flex flex-col sm:flex-row items-end gap-4 max-w-sm">
          <div className="w-full">
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Valor da Mensalidade (R$)
            </label>
            <input
              type="text"
              value={monthlyPrice}
              onChange={(e) => setMonthlyPrice(e.target.value)}
              placeholder="ex: 99,90"
              className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-primary focus:border-primary outline-none"
            />
          </div>
          <button
            onClick={handleSavePrice}
            disabled={savingPrice}
            className="w-full sm:w-auto px-4 py-2 bg-primary text-white rounded-lg hover:bg-primary/90 transition-colors flex items-center justify-center whitespace-nowrap disabled:opacity-50"
          >
            <Save size={18} className="mr-2" />
            {savingPrice ? 'Salvando...' : 'Salvar Valor'}
          </button>
        </div>
        {priceMessage.text && (
          <div className={`mt-2 text-sm ${priceMessage.type === 'error' ? 'text-red-500' : 'text-green-500'}`}>
            {priceMessage.text}
          </div>
        )}
      </div>

      <div className="bg-white rounded-xl shadow-sm p-6 mb-8 border-t-4 border-secondary">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-4">
          <h2 className="text-lg font-bold">Administradores do Sistema ({admins.length})</h2>
          <button
            type="button"
            onClick={openCreateModal}
            className="inline-flex items-center justify-center px-3.5 py-2 bg-secondary text-white text-sm font-semibold rounded-lg hover:bg-secondary/90 transition-colors"
          >
            <UserPlus size={16} className="mr-1.5" />
            Cadastrar Admin
          </button>
        </div>
        <div className="relative mb-4">
          <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 text-gray-400" size={20} />
          <input
            type="text"
            placeholder="Buscar por nome, empresa ou e-mail..."
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            className="w-full pl-10 pr-4 py-2 border border-gray-300 rounded-lg focus:ring-primary focus:border-primary outline-none"
          />
        </div>

        {loading ? (
          <p>Carregando...</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-gray-50 border-b border-gray-200">
                  <th className="p-4 font-medium text-gray-600">ID / Data Cadastro</th>
                  <th className="p-4 font-medium text-gray-600">Cliente (Admin)</th>
                  <th className="p-4 font-medium text-gray-600">Status</th>
                  <th className="p-4 font-medium text-gray-600">Total Clientes</th>
                  <th className="p-4 font-medium text-gray-600">Ações Manuais</th>
                </tr>
              </thead>
              <tbody>
                {filteredAdmins.map((admin) => (
                  <tr key={admin.id} className="border-b border-gray-100 last:border-0 hover:bg-gray-50">
                    <td className="p-4">
                      <div className="text-xs text-gray-500 mb-1">{admin.id}</div>
                      <div className="text-sm">
                        {admin.createdAt ? new Date(admin.createdAt).toLocaleDateString('pt-BR') : 'N/A'}
                      </div>
                    </td>
                    <td className="p-4">
                      <div className="font-semibold">{admin.name}</div>
                      {admin.whatsapp_settings?.companyName && (
                        <div className="text-xs font-medium text-primary mt-0.5">
                          {admin.whatsapp_settings.companyName}
                        </div>
                      )}
                      <div className="text-sm text-gray-500">
                        {admin.email}
                        {admin.phone ? ` | ${admin.phone}` : ''}
                      </div>
                      <div className="text-xs text-gray-400 mt-1">
                        Autenticação protegida (senha criptografada)
                      </div>
                    </td>
                    <td className="p-4">
                      {getStatusBadge(admin.subscriptionStatus, admin.subscriptionExpiresAt)}
                      <div className="text-xs text-gray-500 mt-1">
                        Expira:{' '}
                        {admin.subscriptionExpiresAt
                          ? new Date(admin.subscriptionExpiresAt).toLocaleDateString('pt-BR')
                          : 'Sem data'}
                      </div>
                    </td>
                    <td className="p-4 font-mono">{admin.clientsCount}</td>
                    <td className="p-4 space-x-2">
                      <button
                        onClick={() => handleManualUnlock(admin.id)}
                        disabled={processingId === admin.id}
                        className="px-3 py-1 bg-blue-100 text-blue-700 rounded hover:bg-blue-200 transition-colors text-sm font-medium disabled:opacity-50"
                      >
                        {processingId === admin.id ? 'Aguarde...' : 'Liberar 30d'}
                      </button>
                      <button
                        onClick={() => handleManualBlock(admin.id)}
                        disabled={processingId === admin.id}
                        className="px-3 py-1 bg-yellow-100 text-yellow-700 rounded hover:bg-yellow-200 transition-colors text-sm font-medium disabled:opacity-50 mt-1 sm:mt-0"
                      >
                        Bloquear
                      </button>
                      <button
                        onClick={() => handleDeleteAdminClick(admin.id)}
                        disabled={processingId === admin.id}
                        className="px-3 py-1 bg-red-100 text-red-700 rounded hover:bg-red-200 transition-colors text-sm font-medium disabled:opacity-50 mt-1 sm:mt-0"
                      >
                        Excluir
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Modal: Novo Administrador */}
      {createModalOpen && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-2xl shadow-xl max-w-lg w-full overflow-hidden">
            <div className="flex items-center justify-between px-6 py-4 border-b border-gray-200 bg-gray-50">
              <div className="flex items-center">
                <UserPlus className="text-primary mr-2" size={22} />
                <h3 className="text-lg font-bold text-gray-900">Novo Administrador</h3>
              </div>
              <button
                type="button"
                onClick={closeCreateModal}
                disabled={creatingAdmin}
                className="p-1.5 text-gray-400 hover:text-gray-600 rounded-lg hover:bg-gray-200/70 transition-colors"
                aria-label="Fechar"
              >
                <X size={20} />
              </button>
            </div>

            {createdSummary ? (
              <div className="p-6 space-y-5">
                <div className="p-4 rounded-xl bg-green-50 border border-green-200">
                  <div className="flex items-center text-green-800 font-semibold mb-1">
                    <CheckCircle size={18} className="mr-2" />
                    Administrador criado com sucesso!
                  </div>
                  <p className="text-xs text-green-700">
                    Por segurança, a senha não fica visível depois que você fechar esta janela. Copie e envie as credenciais agora.
                  </p>
                </div>

                <div className="bg-gray-50 border border-gray-200 rounded-xl p-4 space-y-2 text-sm">
                  {createdSummary.companyName && (
                    <div>
                      <span className="text-gray-500">Empresa: </span>
                      <span className="font-semibold text-gray-900">{createdSummary.companyName}</span>
                    </div>
                  )}
                  <div>
                    <span className="text-gray-500">Nome: </span>
                    <span className="font-semibold text-gray-900">{createdSummary.name}</span>
                  </div>
                  <div>
                    <span className="text-gray-500">E-mail: </span>
                    <span className="font-mono font-semibold text-gray-900">{createdSummary.email}</span>
                  </div>
                  <div>
                    <span className="text-gray-500">Senha inicial: </span>
                    <span className="font-mono font-semibold text-gray-900 bg-white px-2 py-0.5 rounded border border-gray-200">
                      {createdSummary.password}
                    </span>
                  </div>
                  {createdSummary.expiresAt && (
                    <div>
                      <span className="text-gray-500">Validade inicial: </span>
                      <span className="font-semibold text-gray-900">
                        {new Date(createdSummary.expiresAt).toLocaleDateString('pt-BR')}
                      </span>
                    </div>
                  )}
                </div>

                <div className="flex flex-col sm:flex-row justify-end gap-3 pt-2">
                  <button
                    type="button"
                    onClick={handleCopyCredentials}
                    className="inline-flex items-center justify-center px-4 py-2.5 bg-primary text-white font-semibold rounded-lg hover:bg-primary/90 transition-colors"
                  >
                    <Copy size={16} className="mr-2" />
                    Copiar Credenciais
                  </button>
                  <button
                    type="button"
                    onClick={openCreateModal}
                    className="px-4 py-2.5 border border-gray-300 text-gray-700 font-medium rounded-lg hover:bg-gray-50 transition-colors"
                  >
                    Cadastrar Outro
                  </button>
                  <button
                    type="button"
                    onClick={closeCreateModal}
                    className="px-4 py-2.5 text-gray-600 font-medium rounded-lg hover:bg-gray-100 transition-colors"
                  >
                    Fechar
                  </button>
                </div>
              </div>
            ) : (
              <form onSubmit={handleCreateAdminSubmit} className="p-6 space-y-4">
                {createError && (
                  <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-sm text-red-700">
                    {createError}
                  </div>
                )}

                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">
                    Nome completo *
                  </label>
                  <div className="relative">
                    <User className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" size={17} />
                    <input
                      type="text"
                      required
                      maxLength={120}
                      value={newAdminForm.name}
                      onChange={(e) => setNewAdminForm((prev) => ({ ...prev, name: e.target.value }))}
                      placeholder="Ex: João Silva"
                      className="w-full pl-9 pr-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-primary/30 focus:border-primary outline-none"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">
                      Nome da empresa (opcional)
                    </label>
                    <div className="relative">
                      <Building2 className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" size={17} />
                      <input
                        type="text"
                        maxLength={120}
                        value={newAdminForm.companyName}
                        onChange={(e) => setNewAdminForm((prev) => ({ ...prev, companyName: e.target.value }))}
                        placeholder="Ex: AquaClean Piscinas"
                        className="w-full pl-9 pr-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-primary/30 focus:border-primary outline-none"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">
                      Telefone / WhatsApp
                    </label>
                    <div className="relative">
                      <Phone className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" size={17} />
                      <input
                        type="tel"
                        maxLength={25}
                        value={newAdminForm.phone}
                        onChange={(e) => setNewAdminForm((prev) => ({ ...prev, phone: e.target.value }))}
                        placeholder="(67) 99999-9999"
                        className="w-full pl-9 pr-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-primary/30 focus:border-primary outline-none"
                      />
                    </div>
                  </div>
                </div>

                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">
                    E-mail de acesso *
                  </label>
                  <div className="relative">
                    <Mail className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" size={17} />
                    <input
                      type="email"
                      required
                      maxLength={160}
                      autoComplete="off"
                      value={newAdminForm.email}
                      onChange={(e) => setNewAdminForm((prev) => ({ ...prev, email: e.target.value }))}
                      placeholder="admin@empresa.com.br"
                      className="w-full pl-9 pr-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-primary/30 focus:border-primary outline-none"
                    />
                  </div>
                </div>

                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="block text-sm font-medium text-gray-700">
                      Senha inicial *
                    </label>
                    <button
                      type="button"
                      onClick={handleGeneratePassword}
                      className="text-xs font-semibold text-primary hover:underline flex items-center"
                    >
                      <KeyRound size={13} className="mr-1" />
                      Gerar senha forte
                    </button>
                  </div>
                  <div className="relative">
                    <input
                      type={showPassword ? 'text' : 'password'}
                      required
                      minLength={6}
                      maxLength={128}
                      autoComplete="new-password"
                      value={newAdminForm.password}
                      onChange={(e) => setNewAdminForm((prev) => ({ ...prev, password: e.target.value }))}
                      placeholder="Mínimo de 6 caracteres"
                      className="w-full pl-3 pr-10 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-primary/30 focus:border-primary outline-none font-mono text-sm"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((prev) => !prev)}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600"
                      aria-label={showPassword ? 'Ocultar senha' : 'Mostrar senha'}
                    >
                      {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
                    </button>
                  </div>
                </div>

                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">
                    Plano / Período inicial
                  </label>
                  <select
                    value={newAdminForm.subscriptionPlan}
                    onChange={(e) =>
                      setNewAdminForm((prev) => ({ ...prev, subscriptionPlan: e.target.value as InitialPlan }))
                    }
                    className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-primary/30 focus:border-primary outline-none bg-white"
                  >
                    <option value="active_30d">Ativo — 30 dias</option>
                    <option value="trial_7d">Período de Teste — 7 dias</option>
                    <option value="active_365d">Ativo — 1 ano (365 dias)</option>
                  </select>
                </div>

                <div className="flex justify-end gap-3 pt-3 border-t border-gray-100">
                  <button
                    type="button"
                    onClick={closeCreateModal}
                    disabled={creatingAdmin}
                    className="px-4 py-2 text-gray-600 hover:bg-gray-100 rounded-lg transition-colors"
                  >
                    Cancelar
                  </button>
                  <button
                    type="submit"
                    disabled={creatingAdmin}
                    className="px-5 py-2 bg-primary text-white font-semibold rounded-lg hover:bg-primary/90 transition-colors disabled:opacity-50"
                  >
                    {creatingAdmin ? 'Cadastrando...' : 'Criar Administrador'}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}

      {deleteModalOpen && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-xl p-6 max-w-sm w-full">
            <h3 className="text-lg font-bold text-gray-900 mb-2">Excluir Administrador</h3>
            <p className="text-gray-600 mb-6">
              Tem certeza que deseja excluir permanentemente este administrador? Isso revogará o acesso dele imediatamente.
            </p>
            <div className="flex justify-end space-x-3">
              <button
                onClick={() => setDeleteModalOpen(false)}
                className="px-4 py-2 text-gray-600 hover:bg-gray-100 rounded-lg transition-colors"
                disabled={processingId !== null}
              >
                Cancelar
              </button>
              <button
                onClick={confirmDeleteAdmin}
                className="px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700 transition-colors"
                disabled={processingId !== null}
              >
                Excluir
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}


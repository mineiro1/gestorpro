import React, { useState, useEffect, useCallback } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { Wrench, Phone, Plus, Trash2, MessageCircle, RefreshCw } from 'lucide-react';
import { openWhatsApp, normalizePhoneNumber } from '../lib/whatsapp';
import { confirmDialog, toast } from '../lib/feedbackBus';
import {
  listPartnerTechnicians,
  createPartnerTechnician,
  deletePartnerTechnician,
  type PartnerTechnician,
} from '../lib/partnersApi';

export default function PartnerTechnicians() {
  const { userProfile, isAdmin, isManager } = useAuth();
  const isClient = userProfile?.role === 'client';
  const canManage = isAdmin || isManager;

  const [partnerTechnicians, setPartnerTechnicians] = useState<PartnerTechnician[]>([]);
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [loading, setLoading] = useState(false);
  const [fetching, setFetching] = useState(true);

  const fetchTechnicians = useCallback(async () => {
    setFetching(true);
    try {
      const technicians = await listPartnerTechnicians();
      setPartnerTechnicians(technicians);
    } catch (err: any) {
      console.error('Erro ao carregar técnicos parceiros:', err);
      toast.error(err?.message || 'Erro ao carregar técnicos parceiros.');
    } finally {
      setFetching(false);
    }
  }, []);

  useEffect(() => {
    if (userProfile) {
      fetchTechnicians();
    }
  }, [userProfile, fetchTechnicians]);

  const handleAddTechnician = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canManage || !userProfile?.uid) return;

    const cleanName = name.trim();
    const cleanPhone = phone.trim();
    if (!cleanName || !cleanPhone) {
      toast.warning('Preencha o nome e o WhatsApp do técnico parceiro.');
      return;
    }

    setLoading(true);
    try {
      const { technicians } = await createPartnerTechnician({ name: cleanName, phone: cleanPhone });
      setPartnerTechnicians(technicians);
      setName('');
      setPhone('');
      toast.success('Técnico parceiro adicionado com sucesso!');
    } catch (error: any) {
      console.error('Error saving partner technician:', error);
      toast.error('Erro ao salvar técnico parceiro: ' + (error?.message || 'Tente novamente.'));
    } finally {
      setLoading(false);
    }
  };

  const handleDeleteTechnician = async (tech: PartnerTechnician) => {
    if (!canManage || !userProfile?.uid) return;
    const confirmed = await confirmDialog({
      title: 'Remover técnico parceiro',
      message: `Deseja realmente remover "${tech.name}"?`,
      confirmLabel: 'Remover',
      tone: 'danger',
    });
    if (!confirmed) return;

    setLoading(true);
    try {
      const technicians = await deletePartnerTechnician(tech.id);
      setPartnerTechnicians(technicians);
      toast.success('Técnico parceiro removido com sucesso.');
    } catch (error: any) {
      console.error('Error removing partner technician:', error);
      toast.error(error?.message || 'Erro ao remover técnico parceiro.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="max-w-4xl mx-auto space-y-6 pb-8">
      <div className="rs-card overflow-hidden">
        <div className="h-1.5 bg-gradient-to-r from-[#581C87] via-[#6B21A8] to-[#7C3AED]" />
        <div className="p-5 sm:p-6 flex justify-between items-center gap-4">
          <div className="flex items-center space-x-3.5">
            <div className="w-11 h-11 rounded-xl bg-[#6B21A8] text-white flex items-center justify-center shadow-sm shrink-0">
              <Wrench size={22} />
            </div>
            <div>
              <h1 className="text-xl sm:text-2xl font-extrabold text-[#1E1B2E] dark:text-[#F4F1FA]">Técnicos Parceiros</h1>
              <p className="text-xs sm:text-sm text-[#6B6782] dark:text-[#A89EC0]">
                {isClient 
                  ? 'Profissionais qualificados recomendados para reparos e manutenções técnicas' 
                  : 'Gerencie os técnicos e eletricistas parceiros indicados aos clientes'}
              </p>
            </div>
          </div>
          <button
            onClick={fetchTechnicians}
            disabled={fetching}
            className="p-2.5 rounded-xl bg-white dark:bg-[#1E1631] hover:bg-[#F5F0FF] dark:hover:bg-[#2A1D47] text-[#5B21B6] dark:text-[#D8B4FE] border border-[#D8D0E8] dark:border-[#342754] transition-colors disabled:opacity-50 cursor-pointer"
            title="Recarregar técnicos"
          >
            <RefreshCw size={18} className={fetching ? 'animate-spin text-[#6B21A8] dark:text-[#C084FC]' : ''} />
          </button>
        </div>
      </div>

      {canManage && (
        <div className="rs-card p-5 sm:p-6">
          <div className="bg-[#EFEBF7] dark:bg-[#24193D] text-[#2E0B5C] dark:text-[#E9D5FF] font-bold text-xs uppercase tracking-wider px-4 py-2 rounded-lg mb-4 flex items-center">
            <Plus size={16} className="mr-2 text-[#6B21A8] dark:text-[#C084FC]" />
            Adicionar Novo Técnico Parceiro
          </div>
          <form onSubmit={handleAddTechnician} className="grid grid-cols-1 sm:grid-cols-12 gap-4 items-end">
            <div className="sm:col-span-6">
              <label className="block text-xs font-bold text-[#6B6782] dark:text-[#A89EC0] uppercase tracking-wider mb-1.5">Nome do Técnico / Especialidade</label>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="w-full px-3.5 py-2.5 bg-[#FAF9FC] dark:bg-[#1E1631] focus:bg-white dark:focus:bg-[#221938] border border-[#D8D0E8] dark:border-[#342754] rounded-xl text-[#1E1B2E] dark:text-[#F4F1FA] text-sm focus:outline-none focus:ring-2 focus:ring-[#6B21A8]/20 focus:border-[#6B21A8] transition-colors placeholder:text-[#948FA8]"
                placeholder="Ex: Fabiano Ribas (Motores e Bombas)"
              />
            </div>
            <div className="sm:col-span-4">
              <label className="block text-xs font-bold text-[#6B6782] dark:text-[#A89EC0] uppercase tracking-wider mb-1.5">WhatsApp / Telefone com DDD</label>
              <input
                type="text"
                required
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                className="w-full px-3.5 py-2.5 bg-[#FAF9FC] dark:bg-[#1E1631] focus:bg-white dark:focus:bg-[#221938] border border-[#D8D0E8] dark:border-[#342754] rounded-xl text-[#1E1B2E] dark:text-[#F4F1FA] text-sm focus:outline-none focus:ring-2 focus:ring-[#6B21A8]/20 focus:border-[#6B21A8] transition-colors placeholder:text-[#948FA8]"
                placeholder="Ex: (67) 99110-4814"
              />
            </div>
            <div className="sm:col-span-2">
              <button
                type="submit"
                disabled={loading}
                className="w-full bg-[#6B21A8] hover:bg-[#581C87] text-white py-2.5 px-4 rounded-xl font-semibold text-sm transition-all shadow-xs flex items-center justify-center disabled:opacity-50 cursor-pointer"
              >
                <Plus size={16} className="mr-1.5" />
                Salvar
              </button>
            </div>
          </form>
        </div>
      )}

      <div className="rs-card overflow-hidden">
        <div className="p-5 border-b border-[#EFEBF7] dark:border-[#2E2348] bg-[#FAF9FC] dark:bg-[#1E1631] flex items-center justify-between">
          <h2 className="text-base sm:text-lg font-extrabold text-[#1E1B2E] dark:text-[#F4F1FA]">Técnicos Cadastrados</h2>
          <span className="text-xs font-semibold text-[#6B21A8] dark:text-[#D8B4FE] tabular-nums">
            {partnerTechnicians.length} {partnerTechnicians.length === 1 ? 'técnico' : 'técnicos'}
          </span>
        </div>

        {fetching ? (
          <div className="p-5 divide-y divide-[#EFEBF7] dark:divide-[#2E2348]" aria-busy="true">
            {[0, 1, 2].map((i) => (
              <div key={i} className="py-3.5 flex items-center gap-3.5">
                <div className="w-10 h-10 rounded-xl rs-skeleton shrink-0" />
                <div className="space-y-1.5 flex-1">
                  <div className="h-4 w-44 rounded rs-skeleton" />
                  <div className="h-3 w-32 rounded rs-skeleton" />
                </div>
              </div>
            ))}
          </div>
        ) : partnerTechnicians.length > 0 ? (
          <div className="divide-y divide-[#EFEBF7] dark:divide-[#2E2348]">
            {partnerTechnicians.map((tech) => (
              <div key={tech.id} className="p-4 sm:p-5 flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 hover:bg-[#FAF8FF] dark:hover:bg-[#1E1631]/60 transition-colors">
                <div className="flex items-center space-x-3.5">
                  <div className="w-10 h-10 rounded-xl bg-[#F3E8FF] dark:bg-[#2A1D47] text-[#6B21A8] dark:text-[#D8B4FE] flex items-center justify-center shrink-0">
                    <Wrench size={20} />
                  </div>
                  <div>
                    <h3 className="text-sm sm:text-base font-bold text-[#1E1B2E] dark:text-[#F4F1FA]">{tech.name}</h3>
                    <p className="text-xs text-[#6B6782] dark:text-[#A89EC0] flex items-center mt-0.5 tabular-nums">
                      <Phone size={13} className="mr-1.5 text-[#948FA8]" />
                      {normalizePhoneNumber(tech.phone)}
                    </p>
                  </div>
                </div>
                
                <div className="flex items-center gap-2 w-full sm:w-auto">
                  <button
                    onClick={() => openWhatsApp(tech.phone, `Olá ${tech.name}! Sou cliente da RS Piscinas e gostaria de solicitar uma manutenção especializada na minha piscina.`)}
                    className="flex-1 sm:flex-none flex items-center justify-center bg-emerald-600 hover:bg-emerald-500 text-white px-4 py-2 rounded-xl text-xs sm:text-sm font-semibold shadow-xs transition-all cursor-pointer gap-1.5"
                    title="Conversar no WhatsApp"
                  >
                    <MessageCircle size={16} />
                    <span>WhatsApp</span>
                  </button>
                  {canManage && (
                    <button
                      onClick={() => handleDeleteTechnician(tech)}
                      className="p-2 rounded-xl bg-red-50 hover:bg-red-100 text-red-600 border border-red-200 transition-colors cursor-pointer"
                      title="Remover técnico"
                    >
                      <Trash2 size={16} />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="p-12 text-center text-[#6B6782]">
            <Wrench size={44} className="mx-auto mb-3 opacity-30 text-[#6B21A8]" />
            <p className="text-sm font-medium">Nenhum técnico parceiro cadastrado no momento.</p>
          </div>
        )}
      </div>
    </div>
  );
}

import React, { useState, useEffect, useCallback } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { supabase } from '../lib/supabase';
import { Edit2, Trash2, Plus, X, MessageCircle, RefreshCw, Contact } from 'lucide-react';
import { useRealtimeUpdates } from '../hooks/useRealtimeUpdates';
import { ChatModal } from '../components/ChatModal';

export default function Agenda() {
  const { userProfile, isAdmin, isManager } = useAuth();
  
  const adminId = userProfile?.role === 'admin' ? userProfile.uid : userProfile?.adminId;
  const refreshTrigger = useRealtimeUpdates(['agenda_contacts'], 'admin_id', adminId);

  const [contacts, setContacts] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [currentContact, setCurrentContact] = useState<any>(null);
  
  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [contactToDelete, setContactToDelete] = useState<string | null>(null);

  // Chat Modal State
  const [chatModalOpen, setChatModalOpen] = useState(false);
  const [activeChatContact, setActiveChatContact] = useState<any | null>(null);

  // Form state
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [saving, setSaving] = useState(false);

  const fetchAgenda = useCallback(async (isManual = false) => {
    if (!userProfile) return;
    if (isManual) setIsRefreshing(true);
    try {
      if (contacts.length === 0 && !isManual) setLoading(true);
      const adminId = isAdmin ? userProfile.uid : userProfile.adminId;
      const { data, error } = await supabase.from('agenda_contacts').select('*').eq('admin_id', adminId).order('name', { ascending: true });
      if (error) throw error;
      if (data) {
        setContacts(data);
      }
    } catch (error) {
      console.error(error);
    } finally {
      setLoading(false);
      if (isManual) {
        setTimeout(() => setIsRefreshing(false), 400);
      }
    }
  }, [userProfile, isAdmin]);

  useEffect(() => {
    fetchAgenda();

    const handleFocus = () => fetchAgenda();
    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') fetchAgenda();
    });

    return () => {
      window.removeEventListener('focus', handleFocus);
    };
  }, [fetchAgenda, refreshTrigger]);

  const handleOpenChat = (contact: any) => {
    const currentAdminId = isAdmin ? userProfile?.uid : (userProfile?.adminId || userProfile?.uid);
    setActiveChatContact({
      id: contact.id,
      name: contact.name,
      phone: contact.phone,
      admin_id: currentAdminId,
      employee_id: userProfile?.role === 'employee' ? userProfile?.uid : currentAdminId,
      type: 'agenda'
    });
    setChatModalOpen(true);
  };

  const handleOpenModal = (contact = null) => {
    if (contact) {
      setCurrentContact(contact);
      setName(contact.name);
      setPhone(contact.phone);
    } else {
      setCurrentContact(null);
      setName('');
      setPhone('');
    }
    setIsModalOpen(true);
  };

  const handleCloseModal = () => {
    setIsModalOpen(false);
    setCurrentContact(null);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !phone.trim() || !userProfile) return;
    
    // Validate phone length (roughly)
    const phoneInfo = phone.replace(/\D/g, '');
    if (phoneInfo.length < 10) {
      alert("Por favor, insira um telefone válido com DDD.");
      return;
    }

    setSaving(true);
    try {
      const adminId = isAdmin ? userProfile.uid : userProfile.adminId;
      
      const contactData = {
        admin_id: adminId,
        name: name.trim(),
        phone: phone.trim()
      };

      if (currentContact) {
        const { error } = await supabase.from('agenda_contacts').update(contactData).eq('id', currentContact.id);
        if (error) throw error;
      } else {
        const { error } = await supabase.from('agenda_contacts').insert(contactData);
        if (error) throw error;
      }
      
      handleCloseModal();
      fetchAgenda();
    } catch (error) {
      console.error(error);
      alert("Erro ao salvar contato.");
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteClick = (contactId: string) => {
    setContactToDelete(contactId);
    setDeleteModalOpen(true);
  };

  const confirmDelete = async () => {
    if (!contactToDelete) return;
    try {
      const { error } = await supabase.from('agenda_contacts').delete().eq('id', contactToDelete);
      if (error) throw error;
      fetchAgenda();
      setDeleteModalOpen(false);
      setContactToDelete(null);
    } catch (error) {
      console.error(error);
      alert("Erro ao excluir contato.");
    }
  };

  if (!isAdmin && !isManager) return <div className="p-6">Acesso negado.</div>;

  return (
    <div className="max-w-6xl mx-auto space-y-5">
      {/* Header Card with Purple Top Bar */}
      <div className="rs-card overflow-hidden">
        <div className="h-1.5 w-full bg-gradient-to-r from-[#581C87] via-[#6B21A8] to-[#7C3AED]" />
        <div className="p-5 sm:p-6 flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
          <div className="flex items-center gap-3.5">
            <div className="w-11 h-11 rounded-xl bg-[#6B21A8] text-white flex items-center justify-center shadow-xs shrink-0">
              <Contact size={22} />
            </div>
            <div>
              <h1 className="text-xl sm:text-2xl font-extrabold text-[#1E1B2E] dark:text-[#F4F1FA] tracking-tight">Agenda de Contatos</h1>
              <p className="text-[#6B6782] dark:text-[#A89EC0] text-xs sm:text-sm">Salve contatos para enviar mensagens em lote (não contam como clientes).</p>
            </div>
          </div>
          <div className="flex items-center gap-2.5 w-full md:w-auto justify-end">
            <button
              onClick={() => fetchAgenda(true)}
              disabled={isRefreshing}
              className="bg-white dark:bg-[#1E1631] border border-[#D8D0E8] dark:border-[#342754] text-[#5B21B6] dark:text-[#D8B4FE] px-3.5 py-2 rounded-lg flex items-center hover:bg-[#F5F0FF] dark:hover:bg-[#2A1D47] transition-all text-sm font-semibold disabled:opacity-60 shrink-0 whitespace-nowrap cursor-pointer"
              title="Atualizar agenda de contatos"
            >
              <RefreshCw size={16} className={`mr-1.5 text-[#6B21A8] dark:text-[#C084FC] ${isRefreshing ? 'animate-spin' : ''}`} />
              <span>{isRefreshing ? 'Atualizando...' : 'Atualizar'}</span>
            </button>
            <button
              onClick={() => handleOpenModal()}
              className="bg-[#6B21A8] hover:bg-[#581C87] text-white px-4 py-2 rounded-lg flex items-center transition-colors shadow-xs text-sm font-semibold shrink-0 whitespace-nowrap cursor-pointer"
            >
              <Plus size={18} className="mr-1.5" />
              Novo Contato
            </button>
          </div>
        </div>
      </div>

      {loading ? (
        <div className="rs-card p-5 divide-y divide-[#EFEBF7] dark:divide-[#2E2348]" aria-busy="true">
          {[0, 1, 2, 3, 4].map((idx) => (
            <div key={idx} className="py-3.5 flex items-center justify-between gap-4">
              <div className="flex items-center gap-3">
                <div className="w-8 h-8 rounded-lg rs-skeleton" />
                <div className="h-4 w-40 rounded rs-skeleton" />
              </div>
              <div className="h-4 w-28 rounded rs-skeleton" />
            </div>
          ))}
        </div>
      ) : (
        <div className="rs-card overflow-hidden">
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-[#EFEBF7] dark:divide-[#2E2348]">
              <thead className="bg-[#FAF9FC] dark:bg-[#1E1631]">
                <tr>
                  <th className="px-6 py-3.5 text-left text-xs font-bold text-[#4B4463] dark:text-[#C4B8DC] uppercase tracking-wider">Nome</th>
                  <th className="px-6 py-3.5 text-left text-xs font-bold text-[#4B4463] dark:text-[#C4B8DC] uppercase tracking-wider">Telefone</th>
                  <th className="px-6 py-3.5 text-right text-xs font-bold text-[#4B4463] dark:text-[#C4B8DC] uppercase tracking-wider">Ações</th>
                </tr>
              </thead>
              <tbody className="bg-white dark:bg-[#171126] divide-y divide-[#F1EEF8] dark:divide-[#261C3D]">
                {contacts.length === 0 ? (
                  <tr>
                    <td colSpan={3} className="px-6 py-10 text-center text-[#6B6782] dark:text-[#A89EC0] text-sm">
                      Nenhum contato salvo na agenda.
                    </td>
                  </tr>
                ) : (
                  contacts.map((c) => (
                    <tr key={c.id} className="hover:bg-[#FAF8FF] dark:hover:bg-[#1E1631]/70 transition-colors">
                      <td className="px-6 py-3.5 whitespace-nowrap">
                        <div className="flex items-center gap-3">
                          <div className="w-8 h-8 rounded-lg bg-[#F3E8FF] dark:bg-[#2A1D47] text-[#6B21A8] dark:text-[#D8B4FE] flex items-center justify-center font-bold text-xs shrink-0">
                            {c.name?.charAt(0).toUpperCase() || 'C'}
                          </div>
                          <span className="font-bold text-[#1E1B2E] dark:text-[#F4F1FA] text-sm">{c.name}</span>
                        </div>
                      </td>
                      <td className="px-6 py-3.5 whitespace-nowrap text-[#4B4463] dark:text-[#C4B8DC] text-sm font-medium tabular-nums">
                        {c.phone}
                      </td>
                      <td className="px-6 py-3.5 whitespace-nowrap text-right text-sm font-medium">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            onClick={() => handleOpenChat(c)}
                            className="px-2.5 py-1.5 text-emerald-700 bg-emerald-50 hover:bg-emerald-100 rounded-lg inline-flex items-center gap-1.5 font-semibold text-xs transition-colors cursor-pointer"
                            title="Abrir Chat com o contato"
                          >
                            <MessageCircle size={15} />
                            <span className="hidden sm:inline">Chat</span>
                          </button>
                          <button
                            onClick={() => handleOpenModal(c)}
                            className="p-2 text-[#5B21B6] hover:bg-[#F3E8FF] rounded-lg transition-colors cursor-pointer"
                            title="Editar contato"
                          >
                            <Edit2 size={16} />
                          </button>
                          <button
                            onClick={() => handleDeleteClick(c.id)}
                            className="p-2 text-red-600 hover:bg-red-50 rounded-lg transition-colors cursor-pointer"
                            title="Excluir contato"
                          >
                            <Trash2 size={16} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {isModalOpen && (
        <div className="fixed inset-0 bg-[#1B0638]/50 backdrop-blur-xs flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-2xl border border-[#E6E2F0] w-full max-w-md overflow-hidden shadow-2xl">
            <div className="h-1.5 w-full bg-gradient-to-r from-[#581C87] via-[#6B21A8] to-[#7C3AED]" />
            <div className="flex justify-between items-center p-5 border-b border-[#EFEBF7]">
              <h2 className="text-lg font-extrabold text-[#1E1B2E]">
                {currentContact ? 'Editar Contato' : 'Novo Contato'}
              </h2>
              <button onClick={handleCloseModal} className="text-[#8E87A8] hover:text-[#1E1B2E] p-1 rounded-lg hover:bg-[#F5F4F9] cursor-pointer">
                <X size={20} />
              </button>
            </div>

            <form onSubmit={handleSave} className="p-5 space-y-4">
              <div>
                <label className="block text-xs font-bold text-[#4B4463] mb-1.5">Nome</label>
                <input
                  type="text"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="w-full px-3.5 py-2.5 border border-[#DCD6E8] rounded-lg focus:ring-2 focus:ring-[#7C3AED]/20 focus:border-[#6B21A8] outline-none text-sm"
                  placeholder="Nome do contato"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-[#4B4463] mb-1.5">Telefone (WhatsApp)</label>
                <input
                  type="tel"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  className="w-full px-3.5 py-2.5 border border-[#DCD6E8] rounded-lg focus:ring-2 focus:ring-[#7C3AED]/20 focus:border-[#6B21A8] outline-none text-sm"
                  placeholder="(00) 00000-0000"
                  required
                />
              </div>

              <div className="pt-3 flex gap-3">
                <button
                  type="button"
                  onClick={handleCloseModal}
                  className="flex-1 px-4 py-2.5 bg-white border border-[#D8D0E8] text-[#5B21B6] rounded-lg font-semibold text-sm hover:bg-[#F5F0FF] transition-colors cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="flex-1 px-4 py-2.5 bg-[#6B21A8] hover:bg-[#581C87] text-white rounded-lg font-semibold text-sm transition-colors disabled:opacity-50 cursor-pointer"
                >
                  {saving ? 'Salvando...' : 'Salvar'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {deleteModalOpen && (
        <div className="fixed inset-0 bg-[#1B0638]/50 backdrop-blur-xs flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-2xl border border-[#E6E2F0] p-6 max-w-sm w-full shadow-2xl">
            <h3 className="text-lg font-bold text-[#1E1B2E] mb-2">Excluir Contato</h3>
            <p className="text-[#6B6782] text-sm mb-6">Tem certeza que deseja excluir este contato da agenda?</p>
            <div className="flex justify-end space-x-3">
              <button
                onClick={() => setDeleteModalOpen(false)}
                className="px-4 py-2 text-[#5B21B6] bg-white border border-[#D8D0E8] hover:bg-[#F5F0FF] rounded-lg font-semibold text-sm transition-colors cursor-pointer"
              >
                Cancelar
              </button>
              <button
                onClick={confirmDelete}
                className="px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700 font-semibold text-sm transition-colors cursor-pointer"
              >
                Excluir
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Chat Modal for Agenda Contact */}
      {chatModalOpen && activeChatContact && (
        <ChatModal
          isOpen={chatModalOpen}
          onClose={() => {
            setChatModalOpen(false);
            setActiveChatContact(null);
          }}
          client={activeChatContact}
        />
      )}
    </div>
  );
}

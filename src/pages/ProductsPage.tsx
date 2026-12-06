import React, { useEffect, useState, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { supabase } from '../lib/supabase';
import { Package, Send, Settings, Plus, Trash2, X, Save, Search, CheckCircle, RefreshCw } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { openWhatsApp, sendEvolutionMessage, sendMetaMessage, sendAstraCallsMessage, getEffectiveWhatsAppProvider, resolveAdminWhatsAppSettings } from '../lib/whatsapp';
import { GenericPageSkeleton } from '../components/SkeletonLoaders';
import { listPartnerStores, type PartnerStore } from '../lib/partnersApi';

const PREDEFINED_PRODUCTS = [
  'Balde de Cloro 10kg',
  'Sulfato de Aluminio',
  'Barrilha',
  'Bicarbonato',
  'Sulfato de Cobre',
  'Clarificante',
  'Redutor de Ph',
  'Algicida Choque',
  'Algicida Manutenção',
  'Peroxido de Hidrogenio de 5L',
  'Hipoclorito de 5L',
];

const UNITS = ['Un', 'kg', 'Lt', 'Gal'];

type SupplyItem = {
  name: string;
  quantity: string;
  unit: string;
};

export default function ProductsPage() {
  const navigate = useNavigate();
  const { userProfile, isAdmin, isManager } = useAuth();
  
  const [clients, setClients] = useState<any[]>([]);
  const [filteredClients, setFilteredClients] = useState<any[]>([]);
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedClient, setSelectedClient] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  
  const [supplies, setSupplies] = useState<SupplyItem[]>([]);
  const [isManaging, setIsManaging] = useState(false);
  const [customProducts, setCustomProducts] = useState<{name: string, defaultUnit: string}[]>([]);
  const [sendingMessage, setSendingMessage] = useState(false);
  const [waSettings, setWaSettings] = useState<any>(null);
  const [partnerStoresList, setPartnerStoresList] = useState<PartnerStore[]>([]);
  const [showPartnerModal, setShowPartnerModal] = useState(false);
  const [selectedPartners, setSelectedPartners] = useState<string[]>([]);
  const [lastSentData, setLastSentData] = useState<{ client: any, products: SupplyItem[] } | null>(null);

  const fetchClients = useCallback(async (isManual = false) => {
    if (!userProfile?.uid) return;
    if (isManual) setIsRefreshing(true);
    const adminId = isAdmin ? userProfile.uid : userProfile.adminId;
    
    try {
      let queryBuilder = supabase.from('clients').select('*').eq('admin_id', adminId).neq('active', false);
      if (!isAdmin && !isManager) {
        queryBuilder = queryBuilder.eq('employee_id', userProfile.uid);
      }
      
      const { data, error } = await queryBuilder.order('name');
      if (error) throw error;
      
      if (data) {
        setClients(data);
        setFilteredClients(data);
      }
    } catch (error) {
      console.error(error);
    } finally {
      setLoading(false);
      if (isManual) {
        setTimeout(() => setIsRefreshing(false), 400);
      }
    }
  }, [userProfile, isAdmin, isManager]);

  useEffect(() => {
    const fetchSettings = async () => {
      const resolved = await resolveAdminWhatsAppSettings(selectedClient?.admin_id, userProfile);
      if (resolved && Object.keys(resolved).length > 0) {
        setWaSettings(resolved);
      }
      try {
        const stores = await listPartnerStores();
        setPartnerStoresList(stores);
      } catch {
        const legacy = resolved?.partnerStores || (userProfile?.whatsappSettings as any)?.partnerStores || [];
        setPartnerStoresList(Array.isArray(legacy) ? legacy : []);
      }
    };
    if (userProfile || selectedClient) fetchSettings();
  }, [userProfile, selectedClient]);

  useEffect(() => {
    if (userProfile?.customProducts && userProfile.customProducts.length > 0) {
      setSupplies(userProfile.customProducts.map((p: any) => ({
        name: p.name,
        quantity: '',
        unit: p.defaultUnit || 'Un'
      })));
      setCustomProducts(userProfile.customProducts);
    } else {
      const defaultList = PREDEFINED_PRODUCTS.map(p => {
        let defaultUnit = 'Un';
        if (p.includes('Cloro') || p.includes('Un')) defaultUnit = 'Un';
        else if (p.includes('Aluminio') || p.includes('Barrilha') || p.includes('Bicarbonato') || p.includes('Cobre')) defaultUnit = 'kg';
        else if (p.includes('Algicida') || p.includes('Clarificante') || p.includes('Redutor')) defaultUnit = 'Lt';
        else if (p.includes('5L')) defaultUnit = 'Gal';
        
        return {
          name: p,
          quantity: '',
          unit: defaultUnit
        };
      });
      setSupplies(defaultList);
      setCustomProducts(defaultList.map(s => ({name: s.name, defaultUnit: s.unit})));
    }
  }, [userProfile]);

  useEffect(() => {
    fetchClients();

    const handleFocus = () => fetchClients();
    const handleGlobal = () => fetchClients(true);
    window.addEventListener('focus', handleFocus);
    window.addEventListener('app-global-refresh', handleGlobal);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') fetchClients();
    });

    return () => {
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener('app-global-refresh', handleGlobal);
    };
  }, [fetchClients]);

  useEffect(() => {
    if (!searchTerm) {
      setFilteredClients(clients);
      return;
    }
    const lower = searchTerm.toLowerCase();
    setFilteredClients(clients.filter(c => c.name?.toLowerCase().includes(lower) || c.phone?.includes(lower)));
  }, [searchTerm, clients]);

  const handleUpdateSupply = (index: number, field: keyof SupplyItem, value: string) => {
    const updated = [...supplies];
    updated[index] = { ...updated[index], [field]: value };
    setSupplies(updated);
  };

  const handleSaveInventory = async () => {
    try {
      const adminId = userProfile?.role === 'admin' ? userProfile.uid : userProfile?.adminId;
      if (!adminId) return;
      const validProducts = customProducts.filter(p => p.name.trim() !== '');
      
      const { error } = await supabase.from('users').update({
        custom_products: validProducts
      }).eq('id', adminId);
      
      if(error) throw error;
      setSupplies(validProducts.map(p => ({
        name: p.name,
        quantity: '',
        unit: p.defaultUnit || 'Un'
      })));
      
      setIsManaging(false);
      alert('Inventário atualizado!');
    } catch(err) {
      console.error(err);
      alert('Erro ao salvar inventário.');
    }
  };


  const handleSendToPartners = async () => {
    if (selectedPartners.length === 0) {
      alert('Selecione pelo menos uma loja parceira.');
      return;
    }
    
    if (!lastSentData) return;
    
    // Resolve configurações mais recentes do admin dono do cliente
    const resolvedAdmin = await resolveAdminWhatsAppSettings(lastSentData?.client?.admin_id, userProfile);
    const settings = { ...(waSettings || {}), ...(resolvedAdmin || {}) };
    if (resolvedAdmin?.provider) {
      settings.provider = resolvedAdmin.provider;
    }

    const effectiveProvider = getEffectiveWhatsAppProvider(settings);
    const companyName = settings?.companyName || 'nossa empresa';
    const partnerStores = partnerStoresList.length > 0 ? partnerStoresList : (settings?.partnerStores || []);
    
    const storesToSend = partnerStores.filter((p: any) => selectedPartners.includes(p.phone));
    
    const message = `Olá, aqui é a empresa ${companyName}, enviei para você uma lista de produtos que solicitei ao meu cliente, caso deseje enviar um orçamento para ele(a) estou deixando a lista e o contato dele logo abaixo.\n\n` +
      lastSentData.products.map(s => `• ${s.name}: ${s.quantity} ${s.unit}`).join('\n') +
      `\n\nCliente: ${lastSentData.client.name.split(' ')[0]}\nContato: ${lastSentData.client.phone}`;

    // Send to each selected partner
    for (const store of storesToSend) {
      if (effectiveProvider === 'astracalls') {
        try {
          await sendAstraCallsMessage(store.phone, message, settings);
        } catch (err) {
          console.error('Erro ao enviar para loja parceira:', err);
        }
      } else if (effectiveProvider === 'meta') {
        try {
          await sendMetaMessage(store.phone, message, settings);
        } catch (err) {
          console.error('Erro ao enviar para loja parceira:', err);
        }
      } else if (effectiveProvider === 'evolution') {
        try {
          await sendEvolutionMessage(store.phone, message, settings);
        } catch (err) {
          console.error('Erro ao enviar para loja parceira:', err);
        }
      } else {
        openWhatsApp(store.phone, message);
      }
    }
    
    setSupplies(supplies.map(s => ({ ...s, quantity: '' })));
    setSelectedClient(null);
    setShowPartnerModal(false);
    setSelectedPartners([]);
    setLastSentData(null);
    
    if (effectiveProvider !== 'manual') {
      alert('Lista enviada para as lojas parceiras com sucesso via API!');
    }
  };

  const closePartnerModal = () => {
    setSupplies(supplies.map(s => ({ ...s, quantity: '' })));
    setSelectedClient(null);
    setShowPartnerModal(false);
    setSelectedPartners([]);
    setLastSentData(null);
  };

  const handleSend = async () => {
    if (!selectedClient) {
      alert('Selecione um cliente primeiro.');
      return;
    }
    const selected = supplies.filter(s => s.quantity && Number(s.quantity) > 0);
    if (selected.length === 0) {
      alert('Preencha a quantidade de pelo menos um insumo.');
      return;
    }
    const number = selectedClient.phone;
    if (!number) {
      alert('O cliente não possui um número de telefone cadastrado.');
      return;
    }
    const message = `Olá *${selectedClient.name}*, estamos precisando de alguns insumos para a manutenção da sua piscina:\n\n` + 
      selected.map(s => `• ${s.name}: ${s.quantity} ${s.unit}`).join('\n') + 
      `\n\nPor favor, providencie assim que possível para não interrompermos o tratamento.`;
      
    // Garante as credenciais atualizadas do admin dono do cliente selecionado
    const resolvedAdmin = await resolveAdminWhatsAppSettings(selectedClient?.admin_id, userProfile);
    const settings = { ...(waSettings || {}), ...(resolvedAdmin || {}) };
    if (resolvedAdmin?.provider) {
      settings.provider = resolvedAdmin.provider;
    }

    const effectiveProvider = getEffectiveWhatsAppProvider(settings);
    const partnerStores = partnerStoresList.length > 0 ? partnerStoresList : (settings?.partnerStores || []);
    
    setLastSentData({ client: selectedClient, products: selected });
    
    if (effectiveProvider === 'manual') {
       openWhatsApp(number, message);
       if (partnerStores.length > 0) {
         setShowPartnerModal(true);
       } else {
         setSupplies(supplies.map(s => ({ ...s, quantity: '' })));
         setSelectedClient(null);
       }
       return;
    }

    setSendingMessage(true);
    try {
      if (effectiveProvider === 'astracalls') {
        await sendAstraCallsMessage(number, message, settings);
        alert('Mensagem de insumos enviada com sucesso via WhatsApp!');
      } else if (effectiveProvider === 'meta') {
        await sendMetaMessage(number, message, settings);
        alert('Mensagem de insumos enviada com sucesso via Meta API!');
      } else if (effectiveProvider === 'evolution') {
        await sendEvolutionMessage(number, message, settings);
        alert('Mensagem de insumos enviada com sucesso via Evolution API!');
      } else {
        openWhatsApp(number, message);
      }
      
      if (partnerStores.length > 0) {
        setShowPartnerModal(true);
      } else {
        setSupplies(supplies.map(s => ({ ...s, quantity: '' })));
        setSelectedClient(null);
      }
    } catch (error: any) {
      console.error(error);
      alert('Falha ao enviar mensagem: ' + error.message);
    } finally {
      setSendingMessage(false);
    }
  };

  if (loading) {
    return <GenericPageSkeleton rows={5} />;
  }

  return (
    <div className="max-w-5xl mx-auto pb-12 space-y-6">
      <div className="rs-card overflow-hidden">
        <div className="h-1.5 bg-gradient-to-r from-[#581C87] via-[#6B21A8] to-[#7C3AED]" />
        <div className="p-5 sm:p-6 flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
          <div className="flex items-center gap-3.5">
            <div className="w-11 h-11 rounded-xl bg-[#6B21A8] text-white flex items-center justify-center shadow-xs shrink-0">
              <Package size={22} />
            </div>
            <div>
              <h1 className="text-xl sm:text-2xl font-bold text-[#1E1B2E] dark:text-[#F4F1FA] tracking-tight">Produtos / Insumos</h1>
              <p className="text-sm text-[#6B6782] dark:text-[#A89EC0]">Pesquise o cliente e selecione os produtos necessários.</p>
            </div>
          </div>
          <div className="flex items-center gap-2.5">
            <button
              onClick={() => fetchClients(true)}
              disabled={isRefreshing}
              className="flex items-center justify-center bg-white dark:bg-[#1E1631] border border-[#D8D0E8] dark:border-[#342754] text-[#5B21B6] dark:text-[#D8B4FE] px-3.5 py-2 rounded-lg hover:bg-[#F5F0FF] dark:hover:bg-[#2A1D47] transition-all font-semibold text-sm shrink-0 disabled:opacity-60 cursor-pointer"
              title="Atualizar lista de clientes e estoque"
            >
              <RefreshCw size={16} className={`mr-1.5 text-[#6B21A8] dark:text-[#C084FC] ${isRefreshing ? 'animate-spin' : ''}`} />
              <span>{isRefreshing ? 'Atualizando...' : 'Atualizar'}</span>
            </button>
            <button 
              onClick={() => setIsManaging(true)}
              className="flex items-center text-sm bg-[#6B21A8] hover:bg-[#581C87] text-white px-4 py-2 rounded-lg transition-colors font-semibold shadow-xs cursor-pointer"
            >
              <Settings size={16} className="mr-2" />
              Gerenciar Estoque
            </button>
          </div>
        </div>
      </div>

      {!selectedClient ? (
        <div className="rs-card p-6 mb-6">
          <label className="block text-xs font-bold uppercase tracking-wider text-[#6B6782] dark:text-[#A89EC0] mb-2">Selecionar Cliente</label>
          <div className="relative mb-4">
            <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none">
              <Search size={18} className="text-[#948FA8]" />
            </div>
            <input
              type="text"
              placeholder="Buscar cliente por nome ou telefone..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="w-full pl-10 pr-4 py-2.5 bg-[#FAF9FC] border border-[#DDD6EB] rounded-lg text-sm text-[#1E1B2E] placeholder-[#948FA8] focus:bg-white focus:ring-2 focus:ring-[#6B21A8]/20 focus:border-[#6B21A8] outline-none"
            />
          </div>
          
          <div className="max-h-96 overflow-y-auto border border-[#EFEBF7] rounded-xl">
            {filteredClients.length > 0 ? (
              filteredClients.map(c => (
                <div 
                  key={c.id} 
                  onClick={() => setSelectedClient(c)}
                  className="p-3.5 border-b border-[#EFEBF7] hover:bg-[#FAF8FF] cursor-pointer flex justify-between items-center transition-colors"
                >
                  <div>
                    <div className="font-semibold text-[#1E1B2E]">{c.name}</div>
                    {(isAdmin || isManager) && <div className="text-xs text-[#6B6782] mt-0.5">{c.phone}</div>}
                  </div>
                </div>
              ))
            ) : (
              <div className="p-6 text-center text-[#6B6782]">Nenhum cliente encontrado</div>
            )}
          </div>
        </div>
      ) : (
        <div className="bg-white rounded-xl shadow-sm border border-gray-100 overflow-hidden mb-6">
          <div className="p-4 bg-gray-50 border-b border-gray-100 flex justify-between items-center">
            <div>
              <span className="text-sm text-gray-500 block mb-1">Cliente Selecionado:</span>
              <div className="font-bold text-gray-800 text-lg">{selectedClient.name}</div>
            </div>
            <button 
              onClick={() => setSelectedClient(null)}
              className="text-sm text-primary hover:text-primary-dark underline"
            >
              Trocar Cliente
            </button>
          </div>
          <div className="p-6">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="bg-gray-50 border-b border-gray-200">
                    <th className="p-3 font-semibold text-gray-600 w-1/2">Produto</th>
                    <th className="p-3 font-semibold text-gray-600 w-1/4">Quantidade</th>
                    <th className="p-3 font-semibold text-gray-600 w-1/4">Unidade</th>
                  </tr>
                </thead>
                <tbody>
                  {supplies.map((supply, index) => (
                    <tr key={index} className="border-b border-gray-100 hover:bg-gray-50 transition-colors">
                      <td className="p-3 font-medium text-gray-800">{supply.name}</td>
                      <td className="p-3">
                        <input
                          type="number"
                          min="0"
                          step="0.1"
                          placeholder="0"
                          className="w-full px-3 py-2 border border-gray-300 rounded focus:ring-primary focus:border-primary outline-none"
                          value={supply.quantity}
                          onChange={(e) => handleUpdateSupply(index, 'quantity', e.target.value)}
                        />
                      </td>
                      <td className="p-3">
                        <select
                          className="w-full px-3 py-2 border border-gray-300 rounded focus:ring-primary focus:border-primary outline-none bg-white"
                          value={supply.unit}
                          onChange={(e) => handleUpdateSupply(index, 'unit', e.target.value)}
                        >
                          {UNITS.map(u => (
                            <option key={u} value={u}>{u}</option>
                          ))}
                        </select>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            
            <div className="mt-8 flex justify-end">
              <button
                onClick={handleSend}
                disabled={sendingMessage}
                className="flex items-center px-6 py-3 bg-green-500 text-white font-bold rounded-lg hover:bg-green-600 transition-colors shadow-sm disabled:opacity-50"
              >
                <Send size={20} className="mr-2" />
                {sendingMessage ? 'Enviando...' : 'Enviar Lista via WhatsApp'}
              </button>
            </div>
          </div>
        </div>
      )}

      {isManaging && (
        <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-2xl max-h-[90vh] flex flex-col">
            <div className="p-6 border-b border-gray-100 flex justify-between items-center shrink-0">
              <h2 className="text-xl font-bold text-gray-800">Gerenciar Produtos</h2>
              <button onClick={() => setIsManaging(false)} className="text-gray-400 hover:text-gray-600">
                <X size={24} />
              </button>
            </div>
            
            <div className="p-6 overflow-y-auto flex-1">
              <div className="space-y-4">
                {customProducts.map((prod, index) => (
                  <div key={index} className="flex space-x-3 items-center">
                    <input
                      type="text"
                      placeholder="Nome do Produto"
                      className="flex-1 px-3 py-2 border border-gray-300 rounded focus:ring-primary focus:border-primary outline-none"
                      value={prod.name}
                      onChange={(e) => {
                        const newProd = [...customProducts];
                        newProd[index].name = e.target.value;
                        setCustomProducts(newProd);
                      }}
                    />
                    <select
                      className="w-24 px-3 py-2 border border-gray-300 rounded focus:ring-primary focus:border-primary outline-none bg-white"
                      value={prod.defaultUnit}
                      onChange={(e) => {
                        const newProd = [...customProducts];
                        newProd[index].defaultUnit = e.target.value;
                        setCustomProducts(newProd);
                      }}
                    >
                      {UNITS.map(u => (
                        <option key={u} value={u}>{u}</option>
                      ))}
                    </select>
                    <button
                      onClick={() => {
                        const newProd = [...customProducts];
                        newProd.splice(index, 1);
                        setCustomProducts(newProd);
                      }}
                      className="p-2 text-red-500 hover:bg-red-50 rounded"
                    >
                      <Trash2 size={18} />
                    </button>
                  </div>
                ))}
                
                <button
                  onClick={() => setCustomProducts([...customProducts, { name: '', defaultUnit: 'Un' }])}
                  className="flex items-center text-primary font-medium hover:text-primary-dark mt-4"
                >
                  <Plus size={18} className="mr-1" /> Adicionar Produto
                </button>
              </div>
            </div>
            
            <div className="p-6 border-t border-gray-100 flex justify-end shrink-0 bg-gray-50 rounded-b-xl">
              <button
                onClick={() => setIsManaging(false)}
                className="px-4 py-2 text-gray-600 hover:bg-gray-200 rounded-lg transition-colors mr-3"
              >
                Cancelar
              </button>
              <button
                onClick={handleSaveInventory}
                className="flex items-center px-6 py-2 bg-primary text-white font-bold rounded-lg hover:bg-primary-dark transition-colors"
              >
                <Save size={18} className="mr-2" />
                Salvar Inventário
              </button>
            </div>
          </div>
        </div>
      )}

      {showPartnerModal && (
        <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-md flex flex-col overflow-hidden">
            <div className="p-6 border-b border-gray-100 flex justify-between items-center bg-gray-50">
              <h2 className="text-xl font-bold text-gray-800">Enviar para Lojas Parceiras?</h2>
              <button onClick={closePartnerModal} className="text-gray-400 hover:text-gray-600">
                <X size={24} />
              </button>
            </div>
            
            <div className="p-6 overflow-y-auto">
              <p className="text-gray-600 mb-4">
                Deseja enviar a lista de produtos solicitada para suas lojas parceiras cadastradas?
              </p>
              
              <div className="space-y-3">
                {(partnerStoresList.length > 0 ? partnerStoresList : (waSettings?.partnerStores || (userProfile?.whatsappSettings as any)?.partnerStores || [])).map((store: any, idx: number) => (
                  <label key={idx} className="flex items-center p-3 border border-gray-200 rounded-lg cursor-pointer hover:bg-gray-50 transition-colors">
                    <input
                      type="checkbox"
                      className="w-5 h-5 rounded border-gray-300 text-primary focus:ring-primary mr-3"
                      checked={selectedPartners.includes(store.phone)}
                      onChange={(e) => {
                        if (e.target.checked) {
                          setSelectedPartners([...selectedPartners, store.phone]);
                        } else {
                          setSelectedPartners(selectedPartners.filter(p => p !== store.phone));
                        }
                      }}
                    />
                    <div>
                      <div className="font-medium text-gray-800">{store.name}</div>
                      <div className="text-sm text-gray-500">{store.phone}</div>
                    </div>
                  </label>
                ))}
              </div>
            </div>
            
            <div className="p-6 border-t border-gray-100 flex justify-between bg-gray-50 shrink-0">
              <button
                onClick={closePartnerModal}
                className="px-4 py-2 text-gray-600 hover:bg-gray-200 rounded-lg transition-colors font-medium"
              >
                Não, obrigado
              </button>
              <button
                onClick={handleSendToPartners}
                disabled={selectedPartners.length === 0}
                className="flex items-center px-6 py-2 bg-primary text-white font-bold rounded-lg hover:bg-primary-dark transition-colors disabled:opacity-50"
              >
                <Send size={18} className="mr-2" />
                Enviar ({selectedPartners.length})
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
